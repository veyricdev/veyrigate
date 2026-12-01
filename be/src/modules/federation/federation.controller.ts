import {
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { IsOptional, IsString, Length } from 'class-validator';
import { ConfigService } from '@nestjs/config';
import { generateToken } from '../../common/crypto/crypto.util';
import { buildCsp } from '../../common/http/csp';
import type { HttpReply, HttpRequest } from '../../common/http/http.types';
import type { SessionConfig } from '../../config/configuration';
import { MfaLoginService } from '../mfa/mfa-login.service';
import { RateLimitService } from '../security/rate-limit/rate-limit.service';
import { hostCookieName, SessionCookie } from '../sessions/session.cookie';
import { SessionService } from '../sessions/session.service';
import { CsrfGuard, CsrfService, formCsrfIdentity } from '../ui/csrf.service';
import { HtmlExceptionFilter } from '../ui/html-exception.filter';
import { FederationError, type FederationErrorCode } from './federation.errors';
import { FED_LINK_TTL_MS, FED_STATE_TTL_MS } from './federation-state.store';
import { FederationService, reauthReturnTo, type LinkOutcome } from './federation.service';

/** Browser-binding cookie of the provider leg (anti login-CSRF, F5). `Path=/`, `__Host-` when Secure (DEBT-505). */
export const FED_BINDING_COOKIE = 'idp_fed';
/** Opaque handle of a pending account link (B5.3, F6). Never in a URL or HTML. */
export const FED_LINK_COOKIE = 'idp_link';

/** Only the password: the email to sign in with comes from the server-side pending link (F7). */
class LinkDto {
  @IsOptional() @IsString() _csrf?: string;
  @IsString() @Length(8, 128) password!: string;
}

/** Run 102 (D102.7): `returnTo` is reduced to a fixed `/account/*` set by the service. */
class ReauthDto {
  @IsOptional() @IsString() _csrf?: string;
  @IsOptional() @IsString() @Length(0, 2048) returnTo?: string;
}

const PROVIDER_LABELS = { google: 'Google', github: 'GitHub' } as const;

/** First-party error page per fixed code (generic wording, no provider detail, F6/F9). */
const ERROR_PAGES: Record<FederationErrorCode, { status: number; message: string }> = {
  not_found: { status: 404, message: 'The request could not be completed.' },
  context_expired: {
    status: 400,
    message: 'This sign-in request has expired. Please start again from the application.',
  },
  invalid_state: {
    status: 400,
    message: 'This sign-in attempt is invalid or has expired. Please start again.',
  },
  provider_denied: { status: 400, message: 'Sign-in with the provider was cancelled.' },
  provider_unavailable: {
    status: 502,
    message: 'The sign-in provider is unavailable. Please try again later.',
  },
  invalid_identity: { status: 400, message: 'The sign-in could not be verified.' },
  reauth_required: {
    status: 400,
    message: 'This application requires a fresh sign-in. Please use another sign-in method.',
  },
  reauth_unavailable: {
    status: 400,
    message: 'This confirmation is not available for this account.',
  },
  reauth_failed: {
    status: 400,
    message: 'The confirmation could not be completed. Please sign out and sign in again.',
  },
  email_unverified: {
    status: 400,
    message: 'A verified email address is required to create an account.',
  },
  account_locked: { status: 403, message: 'Sign-in is not possible for this account.' },
  retry: { status: 503, message: 'Sign-in could not be completed. Please try again.' },
};

/** DEBT-721: wording of a re-auth leg where the sign-in text would be wrong. */
const REAUTH_MESSAGES: Partial<Record<FederationErrorCode, string>> = {
  provider_denied: 'The confirmation with the provider was cancelled.',
  reauth_required: 'The provider did not confirm a fresh sign-in. Please try again.',
};

/** A single string query value, or undefined (arrays/duplicates are ignored). */
const one = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Federation routes (B5.2, spec §9.9): `/auth/:provider/start` and `/auth/:provider/callback`.
 * Every failure renders a first-party page: this leg NEVER redirects to an RP, and the only
 * redirect targets are the registry's provider URL or `/authorize?request_id` built server-side.
 */
@Controller('auth')
@UseFilters(HtmlExceptionFilter)
export class FederationController {
  private readonly logger = new Logger(FederationController.name);
  private readonly secure: boolean;
  private readonly bindingCookie: string;
  private readonly linkCookie: string;

  constructor(
    private readonly federation: FederationService,
    private readonly mfaLogin: MfaLoginService,
    private readonly sessionCookie: SessionCookie,
    private readonly rateLimit: RateLimitService,
    private readonly csrf: CsrfService,
    config: ConfigService,
    private readonly sessions: SessionService,
  ) {
    this.secure = config.getOrThrow<SessionConfig>('session').cookieSecure;
    // Hard cut like DEBT-008: when Secure only the `__Host-` names are read, never the old ones.
    this.bindingCookie = hostCookieName(FED_BINDING_COOKIE, this.secure);
    this.linkCookie = hostCookieName(FED_LINK_COOKIE, this.secure);
  }

  @Get(':provider/start')
  async start(
    @Param('provider') provider: string,
    @Query('request_id') requestId: unknown,
    @Req() req: HttpRequest,
    @Res() reply: HttpReply,
  ): Promise<unknown> {
    reply.header('Cache-Control', 'no-store');
    await this.limit(req);
    try {
      // Reuse the binding cookie (not rotated per leg, so two tabs do not break each other).
      const binding = req.cookies?.[this.bindingCookie] || generateToken();
      const location = await this.federation.start(provider, one(requestId), binding);
      reply.setCookie(this.bindingCookie, binding, this.bindingCookieOptions(FED_STATE_TTL_MS));
      return reply.redirect(location, 302);
    } catch (err) {
      return this.fail(reply, err);
    }
  }

  @Get(':provider/callback')
  async callback(
    @Param('provider') provider: string,
    @Query() query: Record<string, unknown>,
    @Req() req: HttpRequest,
    @Res() reply: HttpReply,
  ): Promise<unknown> {
    reply.header('Cache-Control', 'no-store');
    await this.limit(req);
    try {
      const outcome = await this.federation.callback(
        provider,
        {
          state: one(query.state),
          code: one(query.code),
          error: one(query.error),
          iss: one(query.iss),
        },
        { binding: req.cookies?.[this.bindingCookie], session: this.sessionCookie.read(req) },
        {
          ip: req.ip,
          userAgent: String(req.headers['user-agent'] ?? ''),
          requestId: req.id,
        },
      );
      if (outcome.kind === 'reauthenticated') return reply.redirect(outcome.location, 302);
      if (outcome.kind === 'reauth_denied') {
        return this.reauthPage(reply, 'provider_denied', outcome.returnTo);
      }
      if (outcome.kind === 'denied') {
        return this.page(reply, 'provider_denied', {
          actionUrl: outcome.loginUrl,
          actionLabel: 'Choose another sign-in method',
        });
      }
      if (outcome.kind === 'link_required') {
        // DEBT-198: the pending link outlives the leg's state, so extend the binding (the SAME value
        // the service just matched against the state; never a new one) to the link TTL.
        const binding = req.cookies?.[this.bindingCookie];
        if (binding) {
          reply.setCookie(this.bindingCookie, binding, this.bindingCookieOptions(FED_LINK_TTL_MS));
        }
        reply.setCookie(
          this.linkCookie,
          outcome.linkToken,
          this.bindingCookieOptions(FED_LINK_TTL_MS),
        );
        return reply.redirect('/auth/link', 302);
      }
      if (outcome.kind === 'mfa') {
        this.mfaLogin.setTicketCookie(reply, outcome.ticketId);
        return reply.redirect('/login/mfa', 302);
      }
      this.sessionCookie.set(reply, outcome.sessionId);
      return reply.redirect(outcome.location, 302);
    } catch (err) {
      return this.fail(reply, err);
    }
  }

  /**
   * Run 102 (D102.7, DEBT-622): "Confirm with Google" from `/account/sessions` or `/account/mfa`.
   * CSRF bound to the session cookie; the identity is the live session (never a form field). No
   * session => back to `/login`; every refusal => first-party page, no state created.
   */
  @Post(':provider/reauth')
  @UseGuards(CsrfGuard)
  async reauth(
    @Param('provider') provider: string,
    @Body() body: ReauthDto,
    @Req() req: HttpRequest,
    @Res() reply: HttpReply,
  ): Promise<unknown> {
    reply.header('Cache-Control', 'no-store');
    const sessionId = this.sessionCookie.read(req);
    const session = sessionId ? await this.sessions.get(sessionId) : null;
    await this.limit(req, 'federation', session?.userId);
    if (!session) {
      return reply.redirect(
        `/login?returnTo=${encodeURIComponent(reauthReturnTo(body.returnTo))}`,
        303,
      );
    }
    try {
      const binding = req.cookies?.[this.bindingCookie] || generateToken();
      const location = await this.federation.startReauth(provider, session, binding, body.returnTo);
      reply.setCookie(this.bindingCookie, binding, this.bindingCookieOptions(FED_STATE_TTL_MS));
      return reply.redirect(location, 303);
    } catch (err) {
      return this.fail(reply, err);
    }
  }

  /**
   * B5.3 (F7): "an account already uses this email — enter its password to link". Only the browser
   * that ran the provider leg (`idp_fed`) sees it. The page is identical for every kind of target
   * account (F11): no lock/password/verification state is consulted here.
   */
  @Get('link')
  async linkForm(@Req() req: HttpRequest, @Res() reply: HttpReply): Promise<unknown> {
    reply.header('Cache-Control', 'no-store');
    await this.limit(req);
    try {
      const page = await this.federation.linkPage(
        req.cookies?.[this.linkCookie],
        req.cookies?.[this.bindingCookie],
      );
      // DEBT-084: the form POSTs, then 303s via `/authorize` to the RP; Chromium applies THIS
      // page's `form-action` to the whole chain, so allow the single already-matched RP origin.
      reply.header(
        'Content-Security-Policy',
        buildCsp({ formAction: page.formAction ? [page.formAction] : [] }),
      );
      const identity = formCsrfIdentity(this.sessionCookie.read(req), req, reply, this.secure);
      return reply.view('link.eta', {
        title: 'Link your account',
        provider: PROVIDER_LABELS[page.provider],
        email: page.email,
        loginUrl: page.loginUrl,
        csrf: this.csrf.token(identity),
      });
    } catch (err) {
      return this.fail(reply, err);
    }
  }

  /**
   * B5.3 (F8): rate-limit (`federation` + `login` keyed by the pending email) BEFORE the pending
   * link is consumed; the service then consumes it (single-use), checks the binding and signs in
   * with the password. The `idp_link` cookie is cleared whatever happens.
   */
  @Post('link')
  @UseGuards(CsrfGuard)
  async linkSubmit(
    @Body() body: LinkDto,
    @Req() req: HttpRequest,
    @Res() reply: HttpReply,
  ): Promise<unknown> {
    reply.header('Cache-Control', 'no-store');
    await this.limit(req);
    const token = req.cookies?.[this.linkCookie];
    const pending = await this.federation.pendingLink(token);
    if (pending) await this.limit(req, 'login', pending.email);
    reply.clearCookie(this.linkCookie, this.bindingCookieOptions(FED_LINK_TTL_MS));
    const outcome = await this.federation.completeLink(
      token,
      req.cookies?.[this.bindingCookie],
      body.password,
      {
        oldSessionId: this.sessionCookie.read(req),
        ip: req.ip,
        userAgent: String(req.headers['user-agent'] ?? ''),
        requestId: req.id,
      },
    );
    if (outcome.kind === 'mfa') {
      this.mfaLogin.setTicketCookie(reply, outcome.ticketId);
      return reply.redirect('/login/mfa', 303);
    }
    if (outcome.kind !== 'failed') this.sessionCookie.set(reply, outcome.sessionId);
    if (outcome.kind === 'linked') return reply.redirect(outcome.location, 303);
    return this.linkFailedPage(reply, outcome);
  }

  /** One generic page per failure class, whatever the account state (F8/F11). */
  private linkFailedPage(
    reply: HttpReply,
    outcome: Exclude<LinkOutcome, { kind: 'linked' | 'mfa' }>,
  ) {
    if (outcome.kind === 'failed') {
      return reply.status(400).view('error.eta', {
        title: 'Account not linked',
        message: 'The account could not be linked. Please sign in again.',
        actionUrl: outcome.loginUrl,
        actionLabel: 'Return to sign in',
      });
    }
    return reply.status(400).view('error.eta', {
      title: 'Account not linked',
      message: 'You are signed in, but the account could not be linked.',
      actionUrl: outcome.location,
      actionLabel: 'Continue',
    });
  }

  private bindingCookieOptions(maxAgeMs: number) {
    return {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: maxAgeMs / 1000,
    } as const;
  }

  private async limit(req: HttpRequest, name = 'federation', account?: string): Promise<void> {
    const result = await this.rateLimit.hit(
      { name },
      { ip: req.ip, account, deviceId: req.cookies?.[this.bindingCookie] },
    );
    if (!result.allowed)
      throw new HttpException({ retryAfter: result.retryAfterSec }, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** Known failures => fixed page + fixed log code; anything else => HtmlExceptionFilter (500). */
  private fail(reply: HttpReply, err: unknown): unknown {
    if (!(err instanceof FederationError)) throw err;
    this.logger.warn(`federation failed: ${err.code}`);
    return err.returnTo
      ? this.reauthPage(reply, err.code, err.returnTo)
      : this.page(reply, err.code);
  }

  /** DEBT-721: a failed "Confirm with Google" leg: its own wording, a link back to that page. */
  private reauthPage(reply: HttpReply, code: FederationErrorCode, returnTo: string) {
    return reply.status(ERROR_PAGES[code].status).view('error.eta', {
      title: 'Confirmation failed',
      message: REAUTH_MESSAGES[code] ?? ERROR_PAGES[code].message,
      actionUrl: returnTo,
      actionLabel: 'Back to your account',
    });
  }

  private page(reply: HttpReply, code: FederationErrorCode, extra: Record<string, string> = {}) {
    const { status, message } = ERROR_PAGES[code];
    return reply.status(status).view('error.eta', { title: 'Sign-in failed', message, ...extra });
  }
}
