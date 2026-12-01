import cookie from '@fastify/cookie';
import view from '@fastify/view';
import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test, type TestingModule } from '@nestjs/testing';
import { jest } from '@jest/globals';
import { Eta } from 'eta';
import IORedis from 'ioredis';
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWK,
} from 'jose';
import mongoose, { type Model } from 'mongoose';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateToken, sha256 } from '../src/common/crypto/crypto.util';
import { deriveS256Challenge } from '../src/common/crypto/pkce.util';
import { buildCsp } from '../src/common/http/csp';
import { registry as metricsRegistry } from '../src/common/metrics/metrics';
import { OAuthExceptionFilter } from '../src/common/filters/oauth-exception.filter';
import { MODELS } from '../src/database/mongo/models';
import { syncAllIndexes } from '../src/database/mongo/sync-indexes';
import { RedisService } from '../src/database/redis/redis.service';
import { AuthenticationService } from '../src/modules/authentication/authentication.service';
import { LoginThrottleService } from '../src/modules/authentication/login-throttle.service';
import { ClientAuthenticationService } from '../src/modules/clients/client-authentication.service';
import { ClientCorsService } from '../src/modules/clients/client-cors.service';
import { ClientCredentialService } from '../src/modules/clients/client-credential.service';
import { ClientService } from '../src/modules/clients/client.service';
import { FederationController } from '../src/modules/federation/federation.controller';
import { FederationService } from '../src/modules/federation/federation.service';
import {
  FED_LINK_TTL_MS,
  FederationStateStore,
} from '../src/modules/federation/federation-state.store';
import {
  buildFederationProviders,
  FEDERATION_PROVIDERS,
  GITHUB,
  GOOGLE,
  type FederationProviders,
} from '../src/modules/federation/providers';
import { FederatedIdentityService } from '../src/modules/identity/federated-identity.service';
import { DEFAULT_TENANT_ID } from '../src/modules/identity/tenant.service';
import { ADMIN_LOCKED_UNTIL, UserService } from '../src/modules/identity/user.service';
import { UserTenantService } from '../src/modules/identity/user-tenant.service';
import { KEY_PROVIDER } from '../src/modules/keys/key-provider';
import { LocalKeyProvider } from '../src/modules/keys/local-key-provider';
import { TokenSigner } from '../src/modules/keys/token-signer';
import { TokenVerifier } from '../src/modules/keys/token-verifier';
import { MAILER, type MailMessage } from '../src/modules/mailer/mailer';
import { AuthorizeController } from '../src/modules/oauth/authorize/authorize.controller';
import { AuthorizeRequestContextService } from '../src/modules/oauth/authorize/authorize-request-context.service';
import { AuthorizeService } from '../src/modules/oauth/authorize/authorize.service';
import { AuthorizationCodeService } from '../src/modules/oauth/code/authorization-code.service';
import { ConsentService } from '../src/modules/oauth/consent/consent.service';
import { LogoutService } from '../src/modules/oauth/logout/logout.service';
import { RefreshTokenService } from '../src/modules/oauth/token/refresh-token.service';
import { TokenController } from '../src/modules/oauth/token/token.controller';
import { TokenService } from '../src/modules/oauth/token/token.service';
import { ResourceService } from '../src/modules/resources/resource.service';
import { AuditService } from '../src/modules/security/audit/audit.service';
import { RateLimitService } from '../src/modules/security/rate-limit/rate-limit.service';
import { SESSION_COOKIE, SessionCookie } from '../src/modules/sessions/session.cookie';
import { SessionService } from '../src/modules/sessions/session.service';
import { CsrfGuard, CsrfService } from '../src/modules/ui/csrf.service';
import { HtmlExceptionFilter } from '../src/modules/ui/html-exception.filter';
import { UiController } from '../src/modules/ui/ui.controller';
import { AccountController } from '../src/modules/ui/account.controller';
import { UiSessionHelper } from '../src/modules/ui/ui-session.helper';
import { authzBinding } from './oauth-fixtures';
import { mfaTestProviders } from './helpers/mfa';
import { MfaController } from '../src/modules/ui/mfa.controller';
import { MfaService } from '../src/modules/mfa/mfa.service';
import { MfaLoginService } from '../src/modules/mfa/mfa-login.service';
import { totpAt, totpStep } from '../src/modules/mfa/totp';
import { generateRecoveryCodes } from '../src/modules/mfa/recovery-codes';
import { resetByToken } from './helpers/reset-ticket';

/**
 * Run 32 (B5.1 + B5.2): federation broker end to end on real Mongo + Redis, with Google/GitHub
 * replaced by a `node:http` mock on 127.0.0.1 injected through the `FEDERATION_PROVIDERS` DI token
 * (`overrideProvider`, F1). No real provider is ever contacted (F13).
 */
const MONGO_URI =
  process.env.TEST_MONGO_URI ??
  `mongodb://localhost:27117/vg-int-federation-${Date.now()}?directConnection=true`;
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6479';

const ISSUER = 'http://localhost:4000';
const RUN = `fed${Date.now()}`;
const CLIENT = `${RUN}-spa`;
const REDIRECT = 'https://rp.example.com/callback';
const API_AUD = 'https://api.example.com/';
const RP_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RP_STATE = 'rp-state/with+odd=chars&x';
const G_ID = 'mock-google-client-id';
const G_SECRET = 'MOCK-GOOGLE-CLIENT-SECRET-0001';
const GH_ID = 'mock-github-client-id';
const GH_SECRET = 'MOCK-GITHUB-CLIENT-SECRET-0002';
const G_ACCESS = 'MOCK-GOOGLE-ACCESS-TOKEN-0003';

type Res = Awaited<ReturnType<NestFastifyApplication['inject']>>;

interface Grant {
  provider: 'google' | 'github';
  challenge: string;
  redirectUri: string;
  nonce?: string;
  claims?: Record<string, unknown>;
  gh?: { id: number; emails: unknown[] };
}

describe('Federation broker (run 32, B5.1/B5.2) on real Mongo + Redis + mock providers', () => {
  let moduleRef: TestingModule;
  let app: NestFastifyApplication;
  let redis: IORedis;
  let keyDir: string;
  let server: Server;
  let registry: FederationProviders;
  let googleKey: Parameters<SignJWT['sign']>[0];
  let verifier: TokenVerifier;
  let sessions: SessionService;
  let users: UserService;
  let contexts: AuthorizeRequestContextService;
  let userModel: Model<Record<string, unknown>>;
  let fiModel: Model<Record<string, unknown>>;
  let utModel: Model<Record<string, unknown>>;
  let auditModel: Model<Record<string, unknown>>;

  const mails: MailMessage[] = [];

  // --- mock provider state ---
  const grants = new Map<string, Grant>();
  const ghTokens = new Map<string, NonNullable<Grant['gh']>>();
  const mock = {
    tokenStatus: 200,
    tokenDelayMs: 0,
    tokenPad: 0,
    ghTokenBody: undefined as unknown,
    issuedSecrets: [] as string[],
    // Tester (run 32): raw response override per path (3xx, oversized body); hits for leak checks.
    raw: undefined as
      ((path: string, res: import('node:http').ServerResponse) => boolean) | undefined,
    hits: [] as string[],
  };

  const cfg = {
    getOrThrow: (ns: string) => {
      if (ns === 'app') return { nodeEnv: 'test', issuer: ISSUER };
      if (ns === 'session') return { cookieSecure: false };
      if (ns === 'token')
        return {
          accessTokenTtl: 900,
          refreshTokenTtl: 2592000,
          sessionIdleTtl: 3600,
          sessionAbsoluteTtl: 86400,
        };
      if (ns === 'security')
        return {
          csrfSecret: 'test-csrf-secret',
          rateLimitWindow: 60,
          rateLimitMax: 100000,
          clientAuthFailIpMax: 100000,
          clientAuthFailClientMax: 100000,
          clientAuthFailGlobalMax: 100000,
          clientAuthFailUnknownMax: 100000,
        };
      if (ns === 'client') return { secretGraceTtl: 3600 };
      if (ns === 'consent') return { policyVersion: '1', termsVersion: '1' };
      if (ns === 'federation') return {};
      throw new Error(`Unexpected config namespace: ${ns}`);
    },
  } as unknown as ConfigService;

  const signGoogle = (grant: Grant, sub: string) => {
    const now = Math.floor(Date.now() / 1000);
    const { iss, aud, ...claims } = grant.claims ?? {};
    return new SignJWT({
      nonce: grant.nonce,
      email: `${sub}@example.com`,
      email_verified: true,
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'mock-k1' })
      .setIssuer((iss as string) ?? 'https://accounts.google.com')
      .setAudience((aud as string) ?? G_ID)
      .setSubject((claims.sub as string) ?? sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(googleKey);
  };

  async function handle(
    path: string,
    body: string,
    auth: string | undefined,
  ): Promise<[number, unknown]> {
    if (path === '/g/token' || path === '/gh/token') {
      if (mock.tokenDelayMs) await new Promise((r) => setTimeout(r, mock.tokenDelayMs));
      if (mock.tokenStatus !== 200) return [mock.tokenStatus, { error: 'MOCK-UPSTREAM-DETAIL' }];
      const form = new URLSearchParams(body);
      const code = form.get('code') ?? '';
      const grant = grants.get(code);
      grants.delete(code);
      const secret = path === '/g/token' ? G_SECRET : GH_SECRET;
      if (
        !grant ||
        deriveS256Challenge(form.get('code_verifier') ?? '') !== grant.challenge ||
        form.get('client_secret') !== secret ||
        form.get('redirect_uri') !== grant.redirectUri
      ) {
        return [400, { error: 'invalid_grant' }];
      }
      if (grant.provider === 'github') {
        if (mock.ghTokenBody !== undefined) return [200, mock.ghTokenBody];
        const access = `MOCK-GH-ACCESS-${code}`;
        mock.issuedSecrets.push(access);
        ghTokens.set(access, grant.gh!);
        return [200, { access_token: access, token_type: 'bearer' }];
      }
      const idToken = await signGoogle(grant, (grant.claims?.sub as string) ?? code);
      mock.issuedSecrets.push(idToken);
      return [
        200,
        {
          access_token: G_ACCESS,
          id_token: idToken,
          ...(mock.tokenPad ? { pad: 'p'.repeat(mock.tokenPad) } : {}),
        },
      ];
    }
    const gh = ghTokens.get((auth ?? '').replace(/^Bearer /, ''));
    if (!gh) return [401, { message: 'Bad credentials' }];
    if (path === '/gh/user') return [200, { id: gh.id, login: `login-${gh.id}` }];
    if (path === '/gh/emails') return [200, gh.emails];
    return [404, {}];
  }

  const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
  const cookieOf = (res: Res, name: string) => res.cookies.find((c) => c.name === name);

  const authorizeQuery = (extra: Record<string, string> = {}) =>
    `/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT,
      redirect_uri: REDIRECT,
      scope: 'openid api.read',
      resource: API_AUD,
      state: RP_STATE,
      nonce: 'rp-nonce',
      code_challenge: deriveS256Challenge(RP_VERIFIER),
      code_challenge_method: 'S256',
      ...extra,
    }).toString()}`;

  /**
   * DEBT-413: the `idp_authz` cookie of "the" test browser. Every `/authorize` of this file runs in
   * that one browser (sends it, keeps what is set), every resume forwards it; a test that needs
   * another browser passes its own jar.
   */
  let authzJar: Record<string, string> = {};

  /** RP -> /authorize (signed out) -> 302 /login?returnTo=/authorize?request_id=X; returns X. */
  async function rpAuthorize(extra: Record<string, string> = {}, sessionId?: string) {
    const res = await app.inject({
      method: 'GET',
      url: authorizeQuery(extra),
      cookies: { ...authzJar, ...(sessionId ? { [SESSION_COOKIE]: sessionId } : {}) },
    });
    expect(res.statusCode).toBe(302);
    authzJar = { ...authzJar, ...authzBinding(res) };
    const login = new URL(res.headers.location as string, ISSUER);
    expect(login.pathname).toBe('/login');
    const returnTo = login.searchParams.get('returnTo')!;
    return { requestId: new URL(returnTo, ISSUER).searchParams.get('request_id')!, returnTo };
  }

  const loginPage = (returnTo: string) =>
    app.inject({ method: 'GET', url: `/login?returnTo=${encodeURIComponent(returnTo)}` });

  async function start(provider: string, requestId: string, fed?: string) {
    const res = await app.inject({
      method: 'GET',
      url: `/auth/${provider}/start?request_id=${encodeURIComponent(requestId)}`,
      ...(fed ? { cookies: { idp_fed: fed } } : {}),
    });
    return {
      res,
      location: res.statusCode === 302 ? new URL(res.headers.location as string) : undefined,
      fed: cookieOf(res, 'idp_fed')?.value ?? fed,
    };
  }

  /** The mock "user approved at the provider": register a code bound to this leg. */
  function grant(
    provider: 'google' | 'github',
    location: URL,
    extra: Partial<Pick<Grant, 'claims' | 'gh'>> = {},
  ) {
    const code = `MOCK-CODE-${generateToken(12)}`;
    grants.set(code, {
      provider,
      challenge: location.searchParams.get('code_challenge')!,
      redirectUri: location.searchParams.get('redirect_uri')!,
      nonce: location.searchParams.get('nonce') ?? undefined,
      ...extra,
    });
    return { code, state: location.searchParams.get('state')! };
  }

  const callback = (
    provider: string,
    query: Record<string, string>,
    cookies: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'GET',
      url: `/auth/${provider}/callback?${new URLSearchParams(query).toString()}`,
      cookies,
    });

  /** Full social leg: start -> provider grant -> callback. */
  async function socialLogin(
    provider: 'google' | 'github',
    requestId: string,
    extra: Partial<Pick<Grant, 'claims' | 'gh'>> = {},
    cookies: Record<string, string> = {},
  ) {
    const s = await start(provider, requestId);
    expect(s.res.statusCode).toBe(302);
    const g = grant(provider, s.location!, extra);
    const res = await callback(provider, g, { idp_fed: s.fed!, ...cookies });
    return { res, ...g, fed: s.fed! };
  }

  /** From a signed-in session, resume `/authorize?request_id`, approve consent if shown, return RP redirect. */
  async function resumeToRp(location: string, sessionId: string): Promise<URL> {
    let res = await app.inject({
      method: 'GET',
      url: location,
      cookies: { [SESSION_COOKIE]: sessionId, ...authzJar },
    });
    if (res.statusCode === 200) {
      const requestId = res.body.match(/name="request_id" value="([^"]+)"/)?.[1];
      const csrf = res.body.match(/name="_csrf" value="([^"]+)"/)?.[1];
      res = await app.inject({
        method: 'POST',
        url: '/authorize/consent',
        cookies: { [SESSION_COOKIE]: sessionId },
        payload: { _csrf: csrf!, request_id: requestId!, approve: 'true' },
      });
    }
    expect(res.statusCode).toBe(303);
    return new URL(res.headers.location as string);
  }

  async function exchange(rp: URL) {
    const res = await app.inject({
      method: 'POST',
      url: '/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: form({
        grant_type: 'authorization_code',
        code: rp.searchParams.get('code')!,
        redirect_uri: REDIRECT,
        client_id: CLIENT,
        code_verifier: RP_VERIFIER,
      }),
    });
    expect(res.statusCode).toBe(200);
    return verifier.verify(res.json().id_token, CLIENT);
  }

  const expectNoSession = (res: Res) => {
    expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
    expect(res.headers.location).toBeUndefined();
  };

  beforeAll(async () => {
    redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: 1 });
    keyDir = await mkdtemp(join(tmpdir(), 'vg-federation-int-'));
    const keyProvider = new LocalKeyProvider(keyDir);
    await keyProvider.init();

    // jose 6: generateKeyPair is non-extractable by default; the mock-IdP tests export the private key
    const pair = await generateKeyPair('RS256', { extractable: true });
    googleKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'mock-k1', alg: 'RS256' } as JWK;

    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const path = new URL(req.url!, 'http://127.0.0.1').pathname;
        mock.hits.push(path);
        if (mock.raw?.(path, res)) return;
        void handle(path, body, req.headers.authorization)
          .then(([status, json]) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(json));
          })
          .catch(() => {
            res.writeHead(500);
            res.end();
          });
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    registry = {
      google: {
        name: 'google',
        enabled: true,
        clientId: G_ID,
        clientSecret: G_SECRET,
        authorizeUrl: `${base}/g/authorize`,
        tokenUrl: `${base}/g/token`,
        scopes: GOOGLE.scopes,
        issuers: GOOGLE.issuers,
        timeoutMs: 500,
        jwks: createLocalJWKSet({ keys: [jwk] }),
      },
      github: {
        name: 'github',
        enabled: true,
        clientId: GH_ID,
        clientSecret: GH_SECRET,
        authorizeUrl: `${base}/gh/authorize`,
        tokenUrl: `${base}/gh/token`,
        userUrl: `${base}/gh/user`,
        emailsUrl: `${base}/gh/emails`,
        scopes: GITHUB.scopes,
        timeoutMs: 500,
      },
    };

    moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(MONGO_URI, {
          serverSelectionTimeoutMS: 5000,
          retryAttempts: 5,
          retryDelay: 1000,
        }),
        MongooseModule.forFeature(MODELS),
      ],
      controllers: [
        AuthorizeController,
        TokenController,
        UiController,
        FederationController,
        AccountController,
        MfaController,
      ],
      providers: [
        AuthorizeService,
        AuthorizeRequestContextService,
        AuthorizationCodeService,
        ConsentService,
        CsrfService,
        UiSessionHelper,
        ...mfaTestProviders(),
        CsrfGuard,
        TokenService,
        RefreshTokenService,
        ClientService,
        ClientCredentialService,
        ClientAuthenticationService,
        ClientCorsService,
        ResourceService,
        SessionService,
        SessionCookie,
        AuditService,
        RateLimitService,
        TokenSigner,
        TokenVerifier,
        HtmlExceptionFilter,
        AuthenticationService,
        LoginThrottleService,
        UserService,
        UserTenantService,
        FederatedIdentityService,
        LogoutService,
        FederationService,
        FederationStateStore,
        // The production factory (same shape as FederationModule) — replaced below (F1).
        {
          provide: FEDERATION_PROVIDERS,
          inject: [ConfigService],
          useFactory: () => buildFederationProviders({}),
        },
        { provide: MAILER, useValue: { send: async (m: MailMessage) => void mails.push(m) } },
        { provide: KEY_PROVIDER, useValue: keyProvider },
        { provide: RedisService, useValue: new RedisService(redis) },
        { provide: ConfigService, useValue: cfg },
      ],
    })
      .overrideProvider(FEDERATION_PROVIDERS)
      .useValue(registry)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.register(cookie);
    await app.register(view, {
      engine: { eta: new Eta({ views: join(process.cwd(), 'src/views'), autoEscape: true }) },
      root: join(process.cwd(), 'src/views'),
      layout: 'layout.eta',
    });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new OAuthExceptionFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    verifier = moduleRef.get(TokenVerifier);
    sessions = moduleRef.get(SessionService);
    users = moduleRef.get(UserService);
    contexts = moduleRef.get(AuthorizeRequestContextService);
    userModel = app.get(getModelToken('User'));
    fiModel = app.get(getModelToken('FederatedIdentity'));
    utModel = app.get(getModelToken('UserTenant'));
    auditModel = app.get(getModelToken('AuditLog'));
    await syncAllIndexes(userModel.db);

    await moduleRef.get(ResourceService).create({
      resourceId: 'api',
      identifier: API_AUD,
      scopes: ['api.read'],
    });
    await moduleRef.get(ClientService).create({
      clientId: CLIENT,
      clientType: 'public',
      tokenEndpointAuthMethod: 'none',
      redirectUris: [REDIRECT],
      allowedResources: ['api'],
      scopes: ['openid', 'api.read'],
      // Run 35 (DEBT-116, Q35.2): a provisioned/linked user is a member of `default-tenant` only and
      // membership is never auto-granted, so the RP of these end-to-end flows lives there (as the
      // seeded dev client does). Cross-tenant refusal is covered in oauth-tenant-isolation.int-spec.
      tenantId: DEFAULT_TENANT_ID,
    });
  }, 60_000);

  afterAll(async () => {
    if (redis) {
      for (const p of [
        'authz_ctx:*',
        'authz_code:*',
        'fed_state:*',
        'fed_link:*',
        'sess_rp:*',
        'rl:*',
      ]) {
        const keys = await redis.keys(p);
        if (keys.length) await redis.del(...keys);
      }
    }
    if (userModel) {
      for (const u of await userModel.find({}, { _id: 1 }).lean()) {
        await sessions.revokeAllForUser(String(u._id));
      }
      await userModel.db.dropDatabase();
    }
    if (app) await app.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  });

  afterEach(() => {
    mock.tokenStatus = 200;
    mock.tokenDelayMs = 0;
    mock.tokenPad = 0;
    mock.ghTokenBody = undefined;
    mock.raw = undefined;
    mock.hits = [];
    registry.google.enabled = true;
    registry.github.enabled = true;
    jest.restoreAllMocks();
  });

  // ------------------------------------------------------------------ happy path (F13)
  describe('full flow RP -> /authorize -> /login -> provider -> callback -> consent -> /token', () => {
    it('Google: new user is provisioned, RP state echoed intact, sub = local User._id, amr=[fed]', async () => {
      const { requestId, returnTo } = await rpAuthorize();
      const page = await loginPage(returnTo);
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain(`href="/auth/google/start?request_id=${requestId}"`);
      expect(page.body).toContain(`href="/auth/github/start?request_id=${requestId}"`);
      // F12: the CSP is NOT widened for provider hosts (top-level <a> navigation).
      expect(page.headers['content-security-policy']).toBe(
        buildCsp({ formAction: ['https://rp.example.com'] }),
      );

      const s = await start('google', requestId);
      expect(s.res.statusCode).toBe(302);
      expect(s.res.headers['cache-control']).toBe('no-store');
      expect(s.location!.origin + s.location!.pathname).toBe(registry.google.authorizeUrl);
      const q = Object.fromEntries(s.location!.searchParams);
      expect(q).toMatchObject({
        client_id: G_ID,
        redirect_uri: `${ISSUER}/auth/google/callback`,
        response_type: 'code',
        scope: 'openid email',
        code_challenge_method: 'S256',
      });
      expect(q.state && q.nonce && q.code_challenge).toBeTruthy();
      expect(q).not.toHaveProperty('max_age');
      expect(s.location!.href).not.toContain(requestId);
      const fed = cookieOf(s.res, 'idp_fed')!;
      expect(fed).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 600 });

      const sub = `${RUN}-g-new`;
      const g = grant('google', s.location!, { claims: { sub } });
      const oldSession = await sessions.create('000000000000000000000001', DEFAULT_TENANT_ID);
      const cb = await callback('google', g, {
        idp_fed: s.fed!,
        [SESSION_COOKIE]: oldSession.id,
      });
      expect(cb.statusCode).toBe(302);
      expect(cb.headers['cache-control']).toBe('no-store');
      expect(cb.headers.location).toBe(`/authorize?request_id=${encodeURIComponent(requestId)}`);
      // DEBT-198: only link_required re-sets the binding; a sign-in never touches it.
      expect(cookieOf(cb, 'idp_fed')).toBeUndefined();
      const sessionId = cookieOf(cb, SESSION_COOKIE)!.value;
      expect(sessionId).not.toBe(oldSession.id);
      // Session fixation: the pre-login session id is gone.
      expect(await sessions.get(oldSession.id)).toBeNull();
      const live = await sessions.get(sessionId);
      expect(live?.amr).toEqual(['fed']);
      expect(live?.tenantId).toBe(DEFAULT_TENANT_ID);
      // Run 88 (D88.17): the federated session carries an allowlisted device label, never the raw UA.
      expect(live?.device).toEqual({ label: 'Other on Other' });

      const user = await userModel.findOne({ email: `${sub}@example.com` }).lean();
      expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
      expect(user).not.toHaveProperty('passwordHash');
      expect(live?.userId).toBe(String(user!._id));
      const fi = await fiModel.findOne({ provider: 'google', providerId: sub }).lean();
      expect(String(fi?.userId)).toBe(String(user!._id));
      expect(fi?.lastLoginAt).toBeInstanceOf(Date);
      expect(fi).toMatchObject({ email: `${sub}@example.com`, emailVerified: true });
      expect(await utModel.countDocuments({ userId: user!._id, tenantId: DEFAULT_TENANT_ID })).toBe(
        1,
      );

      const rp = await resumeToRp(cb.headers.location as string, sessionId);
      expect(rp.origin + rp.pathname).toBe(REDIRECT);
      expect(rp.searchParams.get('state')).toBe(RP_STATE);
      const idToken = await exchange(rp);
      expect(idToken.sub).toBe(String(user!._id));
      expect(idToken.sub).not.toBe(sub);
      expect(idToken.amr).toEqual(['fed']);
      expect(idToken.nonce).toBe('rp-nonce');

      const success = await auditModel
        .findOne({ action: 'AUTH_LOGIN_SUCCESS', actorId: String(user!._id) })
        .lean();
      expect(success?.metadata).toEqual({ provider: 'google', newUser: true });
    });

    it('second login of the same identity => same user, no duplicate, newUser=false, lastLoginAt moves', async () => {
      const sub = `${RUN}-g-again`;
      const first = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      expect(first.res.statusCode).toBe(302);
      const fi1 = await fiModel.findOne({ provider: 'google', providerId: sub }).lean();
      await new Promise((r) => setTimeout(r, 5));
      const second = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      expect(second.res.statusCode).toBe(302);
      const uid = (await sessions.get(cookieOf(second.res, SESSION_COOKIE)!.value))!.userId;
      expect(uid).toBe((await sessions.get(cookieOf(first.res, SESSION_COOKIE)!.value))!.userId);
      expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(1);
      const fi2 = await fiModel.findOne({ provider: 'google', providerId: sub }).lean();
      expect((fi2!.lastLoginAt as Date).getTime()).toBeGreaterThan(
        (fi1!.lastLoginAt as Date).getTime(),
      );
      const audits = await auditModel
        .find({ action: 'AUTH_LOGIN_SUCCESS', actorId: uid })
        .sort({ timestamp: 1 })
        .lean();
      expect(audits.map((a) => (a.metadata as { newUser: boolean }).newUser)).toEqual([
        true,
        false,
      ]);
    });

    it('DEBT-413 (8): callback -> resume in the browser that started (idp_authz) => code; the same session from another browser (no / foreign idp_authz) => 400, the context stays', async () => {
      const { requestId } = await rpAuthorize();
      const own = { ...authzJar };
      expect(Object.keys(own)).toEqual(['idp_authz']);
      const { res: cb } = await socialLogin('google', requestId, {
        claims: { sub: `${RUN}-g-413` },
      });
      expect(cb.statusCode).toBe(302);
      expect(cb.headers.location).toBe(`/authorize?request_id=${encodeURIComponent(requestId)}`);
      const sid = cookieOf(cb, SESSION_COOKIE)!.value;
      for (const jar of [{}, { idp_authz: generateToken() }] as Record<string, string>[]) {
        const other = await app.inject({
          method: 'GET',
          url: cb.headers.location as string,
          cookies: { [SESSION_COOKIE]: sid, ...jar },
        });
        expect(other.statusCode).toBe(400);
        expect(other.headers.location).toBeUndefined();
        expect(other.body).not.toContain(RP_STATE);
      }
      expect(await redis.exists(`authz_ctx:${requestId}`)).toBe(1);
      expect(authzJar).toEqual(own);
      const rp = await resumeToRp(cb.headers.location as string, sid);
      expect(rp.origin + rp.pathname).toBe(REDIRECT);
      expect(rp.searchParams.get('code')).toBeTruthy();
      expect(rp.searchParams.get('state')).toBe(RP_STATE);
    });

    it('GitHub: primary+verified email provisions; providerId = numeric id; full flow to /token', async () => {
      const ghId = 900_000 + Math.floor(Math.random() * 1000);
      const email = `${RUN}-gh@example.com`;
      const { requestId } = await rpAuthorize();
      const { res } = await socialLogin('github', requestId, {
        gh: {
          id: ghId,
          emails: [
            { email: `${RUN}-other@example.com`, primary: false, verified: true },
            { email, primary: true, verified: true },
          ],
        },
      });
      expect(res.statusCode).toBe(302);
      const fi = await fiModel.findOne({ provider: 'github', providerId: String(ghId) }).lean();
      const user = await userModel.findOne({ email }).lean();
      expect(String(fi?.userId)).toBe(String(user!._id));
      const rp = await resumeToRp(
        res.headers.location as string,
        cookieOf(res, SESSION_COOKIE)!.value,
      );
      expect(rp.searchParams.get('state')).toBe(RP_STATE);
      const idToken = await exchange(rp);
      expect(idToken.sub).toBe(String(user!._id));
      expect(idToken.amr).toEqual(['fed']);
    });

    it('local password login still yields amr=[pwd] (DEBT-030)', async () => {
      const email = `${RUN}-local@example.com`;
      const local = await users.create({ email, password: 'correct horse battery' });
      await users.verifyEmail(local.sub);
      await moduleRef.get(UserTenantService).addMembership(local.sub, DEFAULT_TENANT_ID);
      const { returnTo } = await rpAuthorize();
      const page = await loginPage(returnTo);
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      const res = await app.inject({
        method: 'POST',
        url: '/login',
        cookies: { idp_csrf: cookieOf(page, 'idp_csrf')!.value },
        payload: { _csrf: csrf, email, password: 'correct horse battery', returnTo },
      });
      expect(res.statusCode).toBe(303);
      const sessionId = cookieOf(res, SESSION_COOKIE)!.value;
      expect((await sessions.get(sessionId))?.amr).toEqual(['pwd']);
      const idToken = await exchange(await resumeToRp(res.headers.location as string, sessionId));
      expect(idToken.amr).toEqual(['pwd']);
    });
  });

  // ------------------------------------------------------------------ negative paths (F14)
  describe('state / binding / context (F5, F6, F14)', () => {
    it('unknown state => 400 first-party page, no session, no redirect', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const res = await callback(
        'google',
        { state: generateToken(), code: 'x' },
        { idp_fed: s.fed! },
      );
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
      expect(res.headers['content-type']).toMatch(/text\/html/);
    });

    it('missing state => 400', async () => {
      const res = await callback('google', { code: 'x' }, { idp_fed: 'x' });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
    });

    it('replayed state (second use) => 400 even after a successful first use', async () => {
      const { requestId } = await rpAuthorize();
      const first = await socialLogin('google', requestId, { claims: { sub: `${RUN}-replay` } });
      expect(first.res.statusCode).toBe(302);
      const again = grant('google', new URL(`http://x/?state=${first.state}&code_challenge=c`));
      const res = await callback(
        'google',
        { state: first.state, code: again.code },
        { idp_fed: first.fed },
      );
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
    });

    it('expired state => 400', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-expired` } });
      expect(await redis.del(`fed_state:${sha256(g.state)}`)).toBe(1); // TTL elapsed
      const res = await callback('google', g, { idp_fed: s.fed! });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
    });

    it('Google state on the GitHub callback route (mix-up) => 400, and the state is dead afterwards', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-mixup` } });
      const wrong = await callback('github', g, { idp_fed: s.fed! });
      expect(wrong.statusCode).toBe(400);
      expectNoSession(wrong);
      const right = await callback('google', g, { idp_fed: s.fed! });
      expect(right.statusCode).toBe(400);
      expectNoSession(right);
      expect(await fiModel.countDocuments({ providerId: `${RUN}-mixup` })).toBe(0);
    });

    it('missing or foreign idp_fed cookie (login CSRF) => 400, state consumed', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-csrf` } });
      const none = await callback('google', g);
      expect(none.statusCode).toBe(400);
      expectNoSession(none);

      const s2 = await start('google', requestId);
      const g2 = grant('google', s2.location!, { claims: { sub: `${RUN}-csrf` } });
      const foreign = await callback('google', g2, { idp_fed: generateToken() });
      expect(foreign.statusCode).toBe(400);
      expectNoSession(foreign);
      // Even the right cookie cannot reuse the state now.
      expect((await callback('google', g2, { idp_fed: s2.fed! })).statusCode).toBe(400);
      expect(await fiModel.countDocuments({ providerId: `${RUN}-csrf` })).toBe(0);
    });

    it('idp_fed is reused across legs (two tabs both complete)', async () => {
      const a = await rpAuthorize();
      const b = await rpAuthorize();
      const s1 = await start('google', a.requestId);
      const s2 = await start('google', b.requestId, s1.fed);
      expect(s2.fed).toBe(s1.fed);
      const g1 = grant('google', s1.location!, { claims: { sub: `${RUN}-tabs` } });
      const g2 = grant('google', s2.location!, { claims: { sub: `${RUN}-tabs` } });
      expect((await callback('google', g2, { idp_fed: s1.fed! })).statusCode).toBe(302);
      expect((await callback('google', g1, { idp_fed: s1.fed! })).statusCode).toBe(302);
    });

    it('start: unknown request_id / consent-kind context / no request_id => 400, no redirect', async () => {
      const consentCtx = await contexts.create({
        kind: 'consent',
        clientId: CLIENT,
        redirectUri: REDIRECT,
        codeChallenge: deriveS256Challenge(RP_VERIFIER),
        scope: 'openid',
      });
      for (const url of [
        `/auth/google/start?request_id=${generateToken()}`,
        `/auth/google/start?request_id=${consentCtx.requestId}`,
        '/auth/google/start',
      ]) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode).toBe(400);
        expect(res.headers.location).toBeUndefined();
        expect(cookieOf(res, 'idp_fed')).toBeUndefined();
      }
    });

    it('context expired between start and callback => session but /authorize resume shows the expired page (no RP redirect)', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      await contexts.consume(requestId); // gone (TTL)
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-ctxgone` } });
      const cb = await callback('google', g, { idp_fed: s.fed! });
      expect(cb.statusCode).toBe(302);
      const resumed = await app.inject({
        method: 'GET',
        url: cb.headers.location as string,
        cookies: { [SESSION_COOKIE]: cookieOf(cb, SESSION_COOKIE)!.value, ...authzJar },
      });
      expect(resumed.statusCode).toBe(400);
      expect(resumed.headers.location).toBeUndefined();
    });
  });

  describe('provider failures (F2, F14)', () => {
    it('error=access_denied => first-party page with a link back to /login, context still usable', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const state = s.location!.searchParams.get('state')!;
      const res = await callback('google', { state, error: 'access_denied' }, { idp_fed: s.fed! });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
      const back = `/login?returnTo=${encodeURIComponent(`/authorize?request_id=${encodeURIComponent(requestId)}`)}`;
      expect(res.body).toContain(`href="${back.replace(/&/g, '&amp;')}"`);
      expect(await contexts.peek(requestId)).not.toBeNull();
      expect(res.body).not.toContain(RP_STATE);
    });

    it('token endpoint 500 => 502, no session, no user', async () => {
      mock.tokenStatus = 500;
      const { requestId } = await rpAuthorize();
      const { res } = await socialLogin('google', requestId, { claims: { sub: `${RUN}-500` } });
      expect(res.statusCode).toBe(502);
      expectNoSession(res);
      expect(res.body).not.toContain('MOCK-UPSTREAM-DETAIL');
      expect(await userModel.countDocuments({ email: `${RUN}-500@example.com` })).toBe(0);
    });

    it('token endpoint timeout => 502, no session', async () => {
      mock.tokenDelayMs = 1500; // registry timeoutMs = 500
      const { requestId } = await rpAuthorize();
      const { res } = await socialLogin('google', requestId, { claims: { sub: `${RUN}-slow` } });
      expect(res.statusCode).toBe(502);
      expectNoSession(res);
    });

    it('GitHub token 200 with an error body => 502, no session', async () => {
      mock.ghTokenBody = { error: 'bad_verification_code' };
      const { requestId } = await rpAuthorize();
      const { res } = await socialLogin('github', requestId, { gh: { id: 1, emails: [] } });
      expect(res.statusCode).toBe(502);
      expectNoSession(res);
    });

    it('Google ID token with a wrong aud => 400 invalid, no session', async () => {
      const { requestId } = await rpAuthorize();
      const { res } = await socialLogin('google', requestId, {
        claims: { sub: `${RUN}-aud`, aud: 'someone-else' },
      });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
    });

    it('Google callback `iss` param from another issuer (RFC 9207) => 400', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-iss` } });
      const res = await callback(
        'google',
        { ...g, iss: 'https://evil.example' },
        { idp_fed: s.fed! },
      );
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
    });
  });

  describe('provisioning rules (F7, F14)', () => {
    it('admin-locked federated user => 403, no session, AUTH_LOGIN_FAILED reason=locked', async () => {
      const sub = `${RUN}-locked`;
      const first = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      const uid = (await sessions.get(cookieOf(first.res, SESSION_COOKIE)!.value))!.userId;
      await users.updateStatus(uid, { lockedUntil: ADMIN_LOCKED_UNTIL });
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      expect(res.statusCode).toBe(403);
      expectNoSession(res);
      expect(
        await auditModel.countDocuments({
          action: 'AUTH_LOGIN_FAILED',
          targetId: uid,
          reason: 'locked',
        }),
      ).toBe(1);
    });

    // Run 36 Task 3 (DEBT-187/141): a lock landing between the pre-check and `establish` wins.
    /** Spy `establish`: run the real one (capture the id), then `lock` the user. */
    const lockAfterEstablish = (lock: (userId: string) => Promise<unknown>) => {
      const created: string[] = [];
      const original = sessions.establish.bind(sessions);
      jest
        .spyOn(sessions, 'establish')
        .mockImplementationOnce(async (...args: Parameters<SessionService['establish']>) => {
          const out = await original(...args);
          created.push(out.id);
          await lock(args[1]);
          return out;
        });
      return created;
    };

    it.each([
      [
        'admin lock + credential sweep',
        async (uid: string) => {
          await users.updateStatus(uid, { lockedUntil: ADMIN_LOCKED_UNTIL });
          await moduleRef.get(AuthenticationService).revokeAllUserCredentials(uid, new Date());
        },
      ],
      [
        'lockedUntil write only (brute-force lock)',
        (uid: string) =>
          userModel.updateOne(
            { _id: uid },
            { $set: { lockedUntil: new Date(Date.now() + 10 * 60_000) } },
          ),
      ],
    ])(
      'race: %s right after establish => account_locked page, the new session is dead, no success audit',
      async (_name, lock) => {
        const sub = `${RUN}-race-${generateToken(6)}`;
        const first = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub },
        });
        const uid = (await sessions.get(cookieOf(first.res, SESSION_COOKIE)!.value))!.userId;
        const successBefore = await auditModel.countDocuments({
          action: 'AUTH_LOGIN_SUCCESS',
          actorId: uid,
        });
        const created = lockAfterEstablish(lock);
        const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub },
        });
        expect(created).toHaveLength(1);
        expect(res.statusCode).toBe(403);
        expectNoSession(res);
        expect(await sessions.exists(sha256(created[0]))).toBe(false);
        expect(
          await auditModel.countDocuments({ action: 'AUTH_LOGIN_SUCCESS', actorId: uid }),
        ).toBe(successBefore);
        expect(
          await auditModel.countDocuments({
            action: 'SESSION_CREATED',
            targetId: sha256(created[0]),
          }),
        ).toBe(0);
        expect(
          await auditModel.countDocuments({
            action: 'AUTH_LOGIN_FAILED',
            targetId: uid,
            reason: 'locked',
          }),
        ).toBe(1);
      },
    );

    it('fail-closed: a DB error re-reading the user after establish => 500, no session cookie, session dead', async () => {
      const sub = `${RUN}-racedb-${generateToken(6)}`;
      await socialLogin('google', (await rpAuthorize()).requestId, { claims: { sub } });
      const created = lockAfterEstablish(async () => {
        jest.spyOn(users, 'findById').mockRejectedValueOnce(new Error('mongo down secret-detail'));
      });
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('secret-detail');
      expectNoSession(res);
      expect(await sessions.exists(sha256(created[0]))).toBe(false);
    });

    it('verified email already used by a local account => 302 /auth/link (pending), 0 new User, 0 FI, no session (no auto-link)', async () => {
      const email = `${RUN}-taken@example.com`;
      const local = await users.create({ email, password: 'some local password' });
      const sub = `${RUN}-taken`;
      const { res, fed } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub, email },
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/auth/link');
      // DEBT-198: the binding is re-set (same value) to live as long as the pending link.
      expect(cookieOf(res, 'idp_fed')).toMatchObject({
        value: fed,
        httpOnly: true,
        sameSite: 'Lax',
        path: '/',
        maxAge: FED_LINK_TTL_MS / 1000,
      });
      expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      expect(await userModel.countDocuments({ email })).toBe(1);
      expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
      expect(await fiModel.countDocuments({ userId: local.sub })).toBe(0);
    });

    // Run 78 tester (DEBT-198): the binding is only ever re-set on a callback whose state was
    // consumed AND matched the binding; replay / foreign / missing binding never (re)plants it.
    describe('run 78 tester: idp_fed re-set only after a matched, fresh state', () => {
      const linkClaims = async (tag: string) => {
        const email = `${RUN}-r78-${tag}@example.com`;
        await users.create({ email, password: 'some local password' });
        return { sub: `${RUN}-r78-${tag}`, email };
      };
      const noFedCookies = (res: Res) => {
        expect(cookieOf(res, 'idp_fed')).toBeUndefined();
        expect(cookieOf(res, 'idp_link')).toBeUndefined();
        expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
        expect(res.headers.location).not.toBe('/auth/link');
      };

      it('replay of the link_required callback (state already consumed) ⇒ error, binding NOT re-set, no new pending link', async () => {
        const claims = await linkClaims('replay');
        const s = await start('google', (await rpAuthorize()).requestId);
        const g = grant('google', s.location!, { claims });
        const first = await callback('google', g, { idp_fed: s.fed! });
        expect(first.headers.location).toBe('/auth/link');
        expect(cookieOf(first, 'idp_fed')?.value).toBe(s.fed);
        // The binding value never leaks to the URL / body.
        expect(String(first.headers.location)).not.toContain(s.fed!);
        expect(first.body).not.toContain(s.fed!);

        const replay = await callback('google', g, { idp_fed: s.fed! });
        expect(replay.statusCode).toBeGreaterThanOrEqual(400);
        noFedCookies(replay);
      });

      it('foreign binding cookie (login-CSRF: attacker cookie in the victim browser) ⇒ error, the attacker value is NOT re-set/extended', async () => {
        const claims = await linkClaims('foreign');
        const s = await start('google', (await rpAuthorize()).requestId);
        const g = grant('google', s.location!, { claims });
        const attacker = generateToken();
        const res = await callback('google', g, { idp_fed: attacker });
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        noFedCookies(res);
        expect(res.body).not.toContain(attacker);
      });

      it('no binding cookie at all ⇒ error, nothing set', async () => {
        const claims = await linkClaims('none');
        const s = await start('google', (await rpAuthorize()).requestId);
        const g = grant('google', s.location!, { claims });
        const res = await callback('google', g);
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        noFedCookies(res);
      });
    });

    it.each([
      ['primary but unverified', [{ email: 'x', primary: true, verified: false }]],
      ['verified but not primary', [{ email: 'y', primary: false, verified: true }]],
    ])('GitHub %s email => 400, nothing created', async (_n, raw) => {
      const id = 700_000 + Math.floor(Math.random() * 100_000);
      const emails = (raw as { email: string }[]).map((e) => ({
        ...e,
        email: `${RUN}-${e.email}-${id}@example.com`,
      }));
      const { res } = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id, emails },
      });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
      expect(await fiModel.countDocuments({ provider: 'github', providerId: String(id) })).toBe(0);
      expect(await userModel.countDocuments({ email: emails[0].email })).toBe(0);
    });

    it('Google email_verified=false => 400, nothing created', async () => {
      const sub = `${RUN}-unverified`;
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub, email_verified: false },
      });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
      expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
      expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
    });

    /** Two callbacks of the same identity at once; returns both responses. */
    async function race(sub: string, emails: [string, string]) {
      const legs = await Promise.all(
        emails.map(async (email) => {
          const s = await start('google', (await rpAuthorize()).requestId);
          return { s, g: grant('google', s.location!, { claims: { sub, email } }) };
        }),
      );
      return Promise.all(legs.map(({ s, g }) => callback('google', g, { idp_fed: s.fed! })));
    }

    async function expectSingleAccount(sub: string, emails: string[], results: Res[]) {
      const fis = await fiModel.find({ provider: 'google', providerId: sub }).lean();
      expect(fis).toHaveLength(1);
      const winner = String(fis[0].userId);
      expect(await userModel.countDocuments({ email: { $in: emails } })).toBe(1);
      expect(String((await userModel.findOne({ email: { $in: emails } }).lean())!._id)).toBe(
        winner,
      );
      expect(await utModel.countDocuments({ userId: fis[0].userId })).toBe(1);
      // DEBT-182/188: User + membership + FI commit together, so the loser always finds the
      // winner's identity and signs in to it (no 503 "retry", no pending /auth/link).
      for (const res of results) {
        expect(res.statusCode).toBe(302);
        expect(res.headers.location).not.toBe('/auth/link');
        const live = await sessions.get(cookieOf(res, SESSION_COOKIE)!.value);
        expect(live?.userId).toBe(winner);
      }
    }

    it('race: 2 parallel callbacks of the same identity x10 => exactly 1 User, 1 FI, 1 membership', async () => {
      for (let i = 0; i < 10; i++) {
        const sub = `${RUN}-race-${i}`;
        const email = `${sub}@example.com`;
        await expectSingleAccount(sub, [email], await race(sub, [email, email]));
      }
    }, 60_000);

    it('race with differing emails (FI E11000) x10 => loser user compensated, no orphan', async () => {
      for (let i = 0; i < 10; i++) {
        const sub = `${RUN}-race2-${i}`;
        const emails: [string, string] = [`${sub}-a@example.com`, `${sub}-b@example.com`];
        await expectSingleAccount(sub, emails, await race(sub, emails));
      }
    }, 60_000);

    // Run 79 tester (DEBT-182): a race where one leg fails mid-transaction (a non-duplicate error on
    // the membership or the FI insert). Invariant: no orphan anywhere — the collection totals grow
    // by exactly one complete account (or none), every FI/membership points at a live user, and a
    // failing leg answers 5xx with no session.
    it.each([
      ['addMembership', UserTenantService.prototype],
      ['link', FederatedIdentityService.prototype],
    ] as const)(
      'race x8 with a mid-transaction %s failure on one leg (same + differing emails) => no orphan User/UserTenant/FI',
      async (method, proto) => {
        for (let i = 0; i < 8; i++) {
          const sub = `${RUN}-racefault-${method}-${i}`;
          const emails: [string, string] =
            i % 2 === 0
              ? [`${sub}@example.com`, `${sub}@example.com`]
              : [`${sub}-a@example.com`, `${sub}-b@example.com`];
          const before = {
            users: await userModel.countDocuments({}),
            memberships: await utModel.countDocuments({}),
            identities: await fiModel.countDocuments({}),
          };
          const spy = jest
            .spyOn(proto as unknown as Record<string, () => Promise<unknown>>, method)
            .mockRejectedValueOnce(new Error(`RACE-${method}-failure`));
          let results: Res[];
          try {
            results = await race(sub, emails);
          } finally {
            spy.mockRestore();
          }
          const fis = await fiModel.find({ provider: 'google', providerId: sub }).lean();
          expect(fis).toHaveLength(1); // the healthy leg always provisions
          const grown = fis.length;
          expect(await userModel.countDocuments({})).toBe(before.users + grown);
          expect(await utModel.countDocuments({})).toBe(before.memberships + grown);
          expect(await fiModel.countDocuments({})).toBe(before.identities + grown);
          expect(await userModel.countDocuments({ email: { $in: emails } })).toBe(grown);
          if (grown === 1) {
            const winner = String(fis[0].userId);
            expect(await userModel.countDocuments({ _id: fis[0].userId })).toBe(1);
            expect(
              await utModel.countDocuments({ userId: fis[0].userId, tenantId: DEFAULT_TENANT_ID }),
            ).toBe(1);
            for (const res of results) {
              if (res.statusCode === 302) {
                expect(res.headers.location).not.toBe('/auth/link');
                const live = await sessions.get(cookieOf(res, SESSION_COOKIE)!.value);
                expect(live?.userId).toBe(winner);
              } else {
                expect(res.statusCode).toBeGreaterThanOrEqual(500);
                expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
                expect(res.body).not.toContain(`RACE-${method}-failure`);
              }
            }
          }
          // Exactly one leg consumed the injected failure ⇒ at least one 5xx without a session.
          expect(results.some((r) => r.statusCode >= 500)).toBe(true);
          for (const res of results.filter((r) => r.statusCode >= 500)) {
            expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
          }
        }
      },
      90_000,
    );
  });

  describe('re-authentication (F8)', () => {
    it('prompt=login: login page hides GitHub; GitHub start is refused', async () => {
      const { requestId, returnTo } = await rpAuthorize({ prompt: 'login' });
      const page = await loginPage(returnTo);
      expect(page.body).toContain('/auth/google/start');
      expect(page.body).not.toContain('/auth/github/start');
      const s = await start('github', requestId);
      expect(s.res.statusCode).toBe(400);
      expect(s.res.headers.location).toBeUndefined();
    });

    it('prompt=login + Google: max_age=0 sent; stale auth_time => refused; fresh => resume issues a code', async () => {
      const sub = `${RUN}-reauth`;
      const { requestId } = await rpAuthorize({ prompt: 'login' });
      const s = await start('google', requestId);
      expect(s.location!.searchParams.get('max_age')).toBe('0');
      const stale = grant('google', s.location!, {
        claims: { sub, auth_time: Math.floor(Date.now() / 1000) - 3600 },
      });
      const refused = await callback('google', stale, { idp_fed: s.fed! });
      expect(refused.statusCode).toBe(400);
      expectNoSession(refused);
      const missing = await start('google', requestId);
      const noAuthTime = grant('google', missing.location!, { claims: { sub } });
      expect((await callback('google', noAuthTime, { idp_fed: missing.fed! })).statusCode).toBe(
        400,
      );

      const s2 = await start('google', requestId);
      const fresh = grant('google', s2.location!, {
        claims: { sub, auth_time: Math.floor(Date.now() / 1000) },
      });
      const ok = await callback('google', fresh, { idp_fed: s2.fed! });
      expect(ok.statusCode).toBe(302);
      const rp = await resumeToRp(
        ok.headers.location as string,
        cookieOf(ok, SESSION_COOKIE)!.value,
      );
      expect(rp.searchParams.get('code')).toBeTruthy();
      expect(rp.searchParams.get('state')).toBe(RP_STATE);
    });

    // ---- run 33 T1 (DEBT-189, F1-F4): max_age without an IdP session
    const nowSec = () => Math.floor(Date.now() / 1000);

    it('max_age=60, no session: start sends max_age~60; auth_time=now-3600 => reauth_required page, no session', async () => {
      const { requestId } = await rpAuthorize({ max_age: '60' });
      const s = await start('google', requestId);
      const sent = Number(s.location!.searchParams.get('max_age'));
      expect(sent).toBeGreaterThanOrEqual(60);
      expect(sent).toBeLessThanOrEqual(62);
      const stale = grant('google', s.location!, {
        claims: { sub: `${RUN}-ma-stale`, auth_time: nowSec() - 3600 },
      });
      const res = await callback('google', stale, { idp_fed: s.fed! });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('requires a fresh sign-in');
      expectNoSession(res);
      expect(await fiModel.countDocuments({ providerId: `${RUN}-ma-stale` })).toBe(0);
    });

    it('max_age=60, no session: auth_time=now-10 => code; ID token auth_time = provider auth_time (not callback time)', async () => {
      const { requestId } = await rpAuthorize({ max_age: '60' });
      const s = await start('google', requestId);
      const authTime = nowSec() - 10;
      const g = grant('google', s.location!, {
        claims: { sub: `${RUN}-ma-fresh`, auth_time: authTime },
      });
      const cb = await callback('google', g, { idp_fed: s.fed! });
      expect(cb.statusCode).toBe(302);
      const sid = cookieOf(cb, SESSION_COOKIE)!.value;
      expect(Math.abs((await sessions.get(sid))!.authTime - authTime * 1000)).toBeLessThanOrEqual(
        1000,
      );
      const idToken = await exchange(await resumeToRp(cb.headers.location as string, sid));
      expect(Math.abs((idToken.auth_time as number) - authTime)).toBeLessThanOrEqual(1);
    });

    it('auth_time inside the 60s skew before reauthAfter => accepted and clamped up, so resume still issues a code (F3)', async () => {
      const { requestId } = await rpAuthorize({ max_age: '60' });
      const ctx = (await contexts.peek(requestId))!;
      const s = await start('google', requestId);
      // 30s older than the demand: within skew, so Google's answer is accepted...
      const authTime = Math.floor((ctx.reauthAfter! - 30_000) / 1000);
      const g = grant('google', s.location!, {
        claims: { sub: `${RUN}-ma-skew`, auth_time: authTime },
      });
      const cb = await callback('google', g, { idp_fed: s.fed! });
      expect(cb.statusCode).toBe(302);
      const sid = cookieOf(cb, SESSION_COOKIE)!.value;
      // ...and the session is clamped to reauthAfter, never earlier (else resume => login_required).
      expect((await sessions.get(sid))!.authTime).toBe(ctx.reauthAfter);
      const rp = await resumeToRp(cb.headers.location as string, sid);
      expect(rp.searchParams.get('code')).toBeTruthy();
      expect(rp.searchParams.get('error')).toBeNull();
    });

    it('a future auth_time is clamped down to now (never later than the callback)', async () => {
      const { requestId } = await rpAuthorize({ max_age: '60' });
      const s = await start('google', requestId);
      const g = grant('google', s.location!, {
        claims: { sub: `${RUN}-ma-future`, auth_time: nowSec() + 30 },
      });
      const before = Date.now();
      const cb = await callback('google', g, { idp_fed: s.fed! });
      expect(cb.statusCode).toBe(302);
      const live = (await sessions.get(cookieOf(cb, SESSION_COOKIE)!.value))!;
      expect(live.authTime).toBeLessThanOrEqual(Date.now());
      expect(live.authTime).toBeGreaterThanOrEqual(before);
    });

    it('max_age without session: GitHub hidden on the login page and its start => 400 reauth_required', async () => {
      const { requestId, returnTo } = await rpAuthorize({ max_age: '3600' });
      const page = await loginPage(returnTo);
      expect(page.body).toContain('/auth/google/start');
      expect(page.body).not.toContain('/auth/github/start');
      const s = await start('github', requestId);
      expect(s.res.statusCode).toBe(400);
      expect(s.res.body).toContain('requires a fresh sign-in');
      expect(s.res.headers.location).toBeUndefined();
    });

    it('no max_age / prompt: Google without auth_time still signs in (session authTime = now)', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      expect(s.location!.searchParams.has('max_age')).toBe(false);
      const before = Date.now();
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-ma-none` } });
      const cb = await callback('google', g, { idp_fed: s.fed! });
      expect(cb.statusCode).toBe(302);
      expect(
        (await sessions.get(cookieOf(cb, SESSION_COOKIE)!.value))!.authTime,
      ).toBeGreaterThanOrEqual(before);
    });
  });

  describe('enabled providers (F1, F11, F14)', () => {
    it('disabled provider => 404 on start and callback, and no button', async () => {
      registry.github.enabled = false;
      const { requestId, returnTo } = await rpAuthorize();
      const page = await loginPage(returnTo);
      expect(page.body).toContain('/auth/google/start');
      expect(page.body).not.toContain('/auth/github/start');
      expect((await start('github', requestId)).res.statusCode).toBe(404);
      expect((await callback('github', { state: 'x', code: 'y' })).statusCode).toBe(404);
      for (const name of ['mock', 'constructor', '__proto__']) {
        expect((await start(name, requestId)).res.statusCode).toBe(404);
      }
    });

    it('no buttons without a resumable context, or when every provider is disabled', async () => {
      const bare = await app.inject({ method: 'GET', url: '/login' });
      expect(bare.body).not.toContain('/auth/');
      const smuggled = await loginPage(`/authorize?request_id=abc&redirect_uri=x`);
      expect(smuggled.body).not.toContain('/auth/');
      registry.google.enabled = false;
      registry.github.enabled = false;
      const { returnTo } = await rpAuthorize();
      const page = await loginPage(returnTo);
      expect(page.body).not.toContain('/auth/');
      expect(page.headers['content-security-policy']).toBe(
        buildCsp({ formAction: ['https://rp.example.com'] }),
      );
    });
  });

  describe('exposure (F9)', () => {
    it('logs, audit and error pages never contain client secrets, provider codes or tokens', async () => {
      const logged: string[] = [];
      for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
          logged.push(JSON.stringify(args));
        });
      }
      const bodies: string[] = [];
      const codes: string[] = [];
      // success + several failures
      const ok = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-expose` },
      });
      codes.push(ok.code);
      mock.tokenStatus = 500;
      const fail = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-expose2` },
      });
      codes.push(fail.code);
      bodies.push(fail.res.body);
      mock.tokenStatus = 200;
      const gh = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id: 31337, emails: [] },
      });
      codes.push(gh.code);
      bodies.push(gh.res.body);
      const bad = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-expose3`, nonce: 'wrong' },
      });
      codes.push(bad.code);
      bodies.push(bad.res.body);
      expect(logged.some((l) => l.includes('federation failed'))).toBe(true);

      const audit = JSON.stringify(await auditModel.find({}).lean());
      const haystacks = [...logged, audit, ...bodies];
      const secrets = [G_SECRET, GH_SECRET, G_ACCESS, ...mock.issuedSecrets, ...codes];
      expect(secrets.length).toBeGreaterThan(6);
      for (const secret of secrets) {
        for (const h of haystacks) expect(h.includes(secret)).toBe(false);
      }
    });
  });

  // ------------------------------------------------------------------ run 33 T2 (B5.3, F5-F14)
  describe('account linking (B5.3, INV-22)', () => {
    const PASSWORD = 'local password 123';
    let seq = 0;

    /** A local account; `password: null` => federated-only (no passwordHash). */
    async function localUser(
      opts: { password?: string | null; verified?: boolean; lockedUntil?: Date } = {},
    ) {
      const email = `${RUN}-link-${++seq}@example.com`;
      const password = opts.password === undefined ? PASSWORD : opts.password;
      const user = await users.create(
        password === null ? { email, emailVerifiedAt: new Date() } : { email, password },
      );
      if (password !== null && opts.verified !== false) await users.verifyEmail(user.sub);
      await moduleRef.get(UserTenantService).addMembership(user.sub, DEFAULT_TENANT_ID);
      if (opts.lockedUntil) await users.updateStatus(user.sub, { lockedUntil: opts.lockedUntil });
      return { ...user, email };
    }

    /** RP -> Google leg with the local email -> pending link. */
    async function linkLeg(email: string, extra: Record<string, string> = {}) {
      const sub = `${RUN}-lk-${generateToken(6)}`;
      const { requestId } = await rpAuthorize(extra);
      const leg = await socialLogin('google', requestId, {
        claims: { sub, email, auth_time: Math.floor(Date.now() / 1000) },
      });
      expect(leg.res.statusCode).toBe(302);
      expect(leg.res.headers.location).toBe('/auth/link');
      expect(cookieOf(leg.res, SESSION_COOKIE)).toBeUndefined();
      const link = cookieOf(leg.res, 'idp_link')!;
      return { sub, requestId, fed: leg.fed, link: link.value, linkCookie: link, res: leg.res };
    }

    const linkPage = (cookies: Record<string, string>) =>
      app.inject({ method: 'GET', url: '/auth/link', cookies });

    /** GET the page (for _csrf + idp_csrf), then POST the password. */
    async function submitLink(
      leg: { link: string; fed: string },
      password: string,
      over: { cookies?: Record<string, string>; payload?: Record<string, string> } = {},
    ) {
      const page = await linkPage({ idp_link: leg.link, idp_fed: leg.fed });
      expect(page.statusCode).toBe(200);
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      return app.inject({
        method: 'POST',
        url: '/auth/link',
        cookies: {
          idp_link: leg.link,
          idp_fed: leg.fed,
          idp_csrf: cookieOf(page, 'idp_csrf')!.value,
          ...over.cookies,
        },
        payload: { _csrf: csrf, password, ...over.payload },
      });
    }

    const linkedAudits = (userId: string) =>
      auditModel.countDocuments({ action: 'ACCOUNT_LINKED', targetId: userId });

    /** Nothing linked for this provider identity / account. */
    async function expectNotLinked(sub: string, userId: string) {
      expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
      expect(await fiModel.countDocuments({ userId })).toBe(0);
      expect(await linkedAudits(userId)).toBe(0);
    }

    const expectFailedPage = (res: Res) => {
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('The account could not be linked. Please sign in again.');
      expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      expect(res.headers.location).toBeUndefined();
    };

    it('(a) happy path: password of THAT account => FI, ACCOUNT_LINKED, resume => code => ID token sub = local user; next social login goes straight in', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      // F6: the token lives only in an HttpOnly cookie (Path=/, DEBT-505) — never in URL/HTML.
      expect(leg.linkCookie).toMatchObject({
        httpOnly: true,
        sameSite: 'Lax',
        path: '/',
        maxAge: 600,
      });
      expect(leg.res.headers.location).not.toContain(leg.link);
      expect(await fiModel.countDocuments({ providerId: leg.sub })).toBe(0);

      const page = await linkPage({ idp_link: leg.link, idp_fed: leg.fed });
      expect(page.statusCode).toBe(200);
      expect(page.headers['cache-control']).toBe('no-store');
      expect(page.headers['content-security-policy']).toBe(
        buildCsp({ formAction: ['https://rp.example.com'] }),
      );
      expect(page.body).toContain(local.email);
      expect(page.body).toContain('Google');
      expect(page.body).not.toContain(leg.link);
      expect(page.body).not.toContain(leg.sub);
      expect(page.body).not.toMatch(/name="email"/);
      expect(page.body).toContain(
        `href="${`/login?returnTo=${encodeURIComponent(`/authorize?request_id=${leg.requestId}`)}`}"`,
      );

      const res = await submitLink(leg, PASSWORD);
      expect(res.statusCode).toBe(303);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers.location).toBe(
        `/authorize?request_id=${encodeURIComponent(leg.requestId)}`,
      );
      expect(cookieOf(res, 'idp_link')).toMatchObject({ value: '', path: '/' });
      const sid = cookieOf(res, SESSION_COOKIE)!.value;
      const live = (await sessions.get(sid))!;
      expect(live.userId).toBe(local.sub);
      expect(live.amr).toEqual(['pwd']);

      const fi = await fiModel.findOne({ provider: 'google', providerId: leg.sub }).lean();
      expect(String(fi?.userId)).toBe(local.sub);
      expect(fi).toMatchObject({ email: local.email, emailVerified: true });
      const audit = await auditModel
        .findOne({ action: 'ACCOUNT_LINKED', targetId: local.sub })
        .lean();
      expect(audit).toMatchObject({
        actorType: 'user',
        actorId: local.sub,
        targetType: 'user',
        result: 'success',
        metadata: { provider: 'google' },
      });
      expect(JSON.stringify(audit)).not.toContain(leg.sub);
      expect(JSON.stringify(audit)).not.toContain(local.email);

      const idToken = await exchange(await resumeToRp(res.headers.location as string, sid));
      expect(idToken.sub).toBe(local.sub);
      expect(idToken.amr).toEqual(['pwd']);

      const again = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: leg.sub, email: local.email },
      });
      expect(again.res.statusCode).toBe(302);
      expect(again.res.headers.location).toMatch(/^\/authorize\?request_id=/);
      expect((await sessions.get(cookieOf(again.res, SESSION_COOKIE)!.value))!.userId).toBe(
        local.sub,
      );
    });

    it('(b) wrong password => generic page, no FI/audit/session; the pending link is burnt (the right password afterwards also fails)', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      const bad = await submitLink(leg, 'not the password');
      expectFailedPage(bad);
      expect(bad.body).toContain(
        `/login?returnTo=${encodeURIComponent(`/authorize?request_id=${leg.requestId}`)}`.replace(
          /&/g,
          '&amp;',
        ),
      );
      expect(await contexts.peek(leg.requestId)).not.toBeNull();
      expect((await linkPage({ idp_link: leg.link, idp_fed: leg.fed })).statusCode).toBe(400);
      // Run 85 (DEBT-575, intentional): a wrong password no longer writes a failure counter/lock.
      expect((await users.findById(local.sub))?.lockedUntil).toBeUndefined();
      await expectNotLinked(leg.sub, local.sub);
    });

    it.each([
      ['admin lock', () => ADMIN_LOCKED_UNTIL],
      ['brute-force lock', () => new Date(Date.now() + 10 * 60_000)],
    ])('(c) %s with the CORRECT password => generic page, not linked', async (_n, until) => {
      const local = await localUser({ lockedUntil: until() });
      const leg = await linkLeg(local.email);
      expectFailedPage(await submitLink(leg, PASSWORD));
      await expectNotLinked(leg.sub, local.sub);
    });

    it('(c2) run 36: lock landing right after establish (login inside the link) => generic page, not linked, session dead', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      const created: string[] = [];
      const original = sessions.establish.bind(sessions);
      jest
        .spyOn(sessions, 'establish')
        .mockImplementationOnce(async (...args: Parameters<SessionService['establish']>) => {
          const out = await original(...args);
          created.push(out.id);
          await users.updateStatus(local.sub, { lockedUntil: ADMIN_LOCKED_UNTIL });
          return out;
        });
      expectFailedPage(await submitLink(leg, PASSWORD));
      expect(created).toHaveLength(1);
      expect(await sessions.exists(sha256(created[0]))).toBe(false);
      await expectNotLinked(leg.sub, local.sub);
    });

    it('(c3) tester run 36: BRUTE-FORCE lock landing right after establish (login inside the link) => generic page, not linked, session dead', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      const created: string[] = [];
      const original = sessions.establish.bind(sessions);
      jest
        .spyOn(sessions, 'establish')
        .mockImplementationOnce(async (...args: Parameters<SessionService['establish']>) => {
          const out = await original(...args);
          created.push(out.id);
          await users.updateStatus(local.sub, { lockedUntil: new Date(Date.now() + 15 * 60_000) });
          return out;
        });
      const res = await submitLink(leg, PASSWORD);
      expectFailedPage(res);
      expect(cookieOf(res, SESSION_COOKIE)?.value ?? '').toBe('');
      expect(created).toHaveLength(1);
      expect(await sessions.exists(sha256(created[0]))).toBe(false);
      await expectNotLinked(leg.sub, local.sub);
    });

    it('(d) federated-only account (no password) => generic page, not linked', async () => {
      const local = await localUser({ password: null });
      const leg = await linkLeg(local.email);
      expectFailedPage(await submitLink(leg, PASSWORD));
      await expectNotLinked(leg.sub, local.sub);
    });

    it('(e) unverified local account (pre-hijack) with the CORRECT password => generic page, never linked', async () => {
      const local = await localUser({ verified: false });
      const leg = await linkLeg(local.email);
      expectFailedPage(await submitLink(leg, PASSWORD));
      await expectNotLinked(leg.sub, local.sub);
    });

    it('F11: link page and failure page are byte-identical for password / federated-only / locked / unverified targets', async () => {
      const targets = [
        await localUser(),
        await localUser({ password: null }),
        await localUser({ lockedUntil: ADMIN_LOCKED_UNTIL }),
        await localUser({ verified: false }),
      ];
      const pages: string[] = [];
      const fails: string[] = [];
      const statuses = new Set<number>();
      for (const t of targets) {
        const leg = await linkLeg(t.email);
        const norm = (body: string) =>
          body
            .replace(/name="_csrf" value="[^"]+"/, '')
            .split(t.email)
            .join('<email>')
            .split(encodeURIComponent(leg.requestId))
            .join('<rid>')
            .split(leg.requestId)
            .join('<rid>');
        const page = await linkPage({ idp_link: leg.link, idp_fed: leg.fed });
        pages.push(norm(page.body));
        const res = await submitLink(leg, 'an attacker guess 1');
        statuses.add(res.statusCode);
        fails.push(norm(res.body));
        await expectNotLinked(leg.sub, t.sub);
      }
      expect(new Set(pages).size).toBe(1);
      expect(new Set(fails).size).toBe(1);
      expect([...statuses]).toEqual([400]);
    });

    it('(f) replay of POST /auth/link after success => generic page, still exactly 1 FI and 1 audit', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      expect((await submitLink(leg, PASSWORD)).statusCode).toBe(303);
      const page = await linkPage({ idp_link: leg.link, idp_fed: leg.fed });
      expect(page.statusCode).toBe(400);
      const replay = await app.inject({
        method: 'POST',
        url: '/auth/link',
        cookies: { idp_link: leg.link, idp_fed: leg.fed, idp_csrf: 'x' },
        payload: { _csrf: (await moduleRef.get(CsrfService)).token('x'), password: PASSWORD },
      });
      expectFailedPage(replay);
      expect(await fiModel.countDocuments({ userId: local.sub })).toBe(1);
      expect(await linkedAudits(local.sub)).toBe(1);
    });

    it('(g) foreign or missing idp_fed => GET 400; POST generic page and the pending link is consumed', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      expect((await linkPage({ idp_link: leg.link, idp_fed: generateToken() })).statusCode).toBe(
        400,
      );
      expect((await linkPage({ idp_link: leg.link })).statusCode).toBe(400);
      const foreign = await submitLink(leg, PASSWORD, { cookies: { idp_fed: generateToken() } });
      expectFailedPage(foreign);
      expect(await redis.exists(`fed_link:${sha256(leg.link)}`)).toBe(0);
      expect((await linkPage({ idp_link: leg.link, idp_fed: leg.fed })).statusCode).toBe(400);
      await expectNotLinked(leg.sub, local.sub);

      const leg2 = await linkLeg(local.email);
      const page = await linkPage({ idp_link: leg2.link, idp_fed: leg2.fed });
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      const missing = await app.inject({
        method: 'POST',
        url: '/auth/link',
        cookies: { idp_link: leg2.link, idp_csrf: cookieOf(page, 'idp_csrf')!.value },
        payload: { _csrf: csrf, password: PASSWORD },
      });
      expectFailedPage(missing);
      await expectNotLinked(leg2.sub, local.sub);
    });

    it('(h) missing or wrong _csrf => 403, nothing consumed or linked', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      for (const payload of [{ password: PASSWORD }, { password: PASSWORD, _csrf: 'forged' }]) {
        const res = await app.inject({
          method: 'POST',
          url: '/auth/link',
          cookies: { idp_link: leg.link, idp_fed: leg.fed, idp_csrf: generateToken() },
          payload,
        });
        expect(res.statusCode).toBe(403);
        expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      }
      await expectNotLinked(leg.sub, local.sub);
      expect(await redis.exists(`fed_link:${sha256(leg.link)}`)).toBe(1);
    });

    it('(i) expired pending link => GET 400 and POST generic page, not linked', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      const page = await linkPage({ idp_link: leg.link, idp_fed: leg.fed });
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      expect(await redis.del(`fed_link:${sha256(leg.link)}`)).toBe(1); // TTL elapsed
      expect((await linkPage({ idp_link: leg.link, idp_fed: leg.fed })).statusCode).toBe(400);
      const res = await app.inject({
        method: 'POST',
        url: '/auth/link',
        cookies: {
          idp_link: leg.link,
          idp_fed: leg.fed,
          idp_csrf: cookieOf(page, 'idp_csrf')!.value,
        },
        payload: { _csrf: csrf, password: PASSWORD },
      });
      expectFailedPage(res);
      await expectNotLinked(leg.sub, local.sub);
    });

    it('(j) email changed between callback and POST => not linked (old email no longer signs in; a new owner of it is a different user)', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      await users.changeEmail(local.sub, `${RUN}-moved-${seq}@example.com`);
      expectFailedPage(await submitLink(leg, PASSWORD));
      await expectNotLinked(leg.sub, local.sub);

      // The email now belongs to someone else who knows their own password: signed in as THEM,
      // but the identity is never attached to either account (user mismatch).
      const victim = await localUser();
      const leg2 = await linkLeg(victim.email);
      await users.changeEmail(victim.sub, `${RUN}-moved2-${seq}@example.com`);
      const other = await users.create({ email: victim.email, password: 'other password 456' });
      await users.verifyEmail(other.sub);
      const res = await submitLink(leg2, 'other password 456');
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('could not be linked');
      expect((await sessions.get(cookieOf(res, SESSION_COOKIE)!.value))!.userId).toBe(other.sub);
      await expectNotLinked(leg2.sub, victim.sub);
      await expectNotLinked(leg2.sub, other.sub);
    });

    it('(k) provider email NOT verified + email of a local account => email_unverified, no pending link', async () => {
      const local = await localUser();
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-lk-unv`, email: local.email, email_verified: false },
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('verified email address is required');
      expect(cookieOf(res, 'idp_link')).toBeUndefined();
      expectNoSession(res);
      await expectNotLinked(`${RUN}-lk-unv`, local.sub);
    });

    it('(l) prompt=login context: linking with the password satisfies the re-auth demand => code', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email, { prompt: 'login' });
      const res = await submitLink(leg, PASSWORD);
      expect(res.statusCode).toBe(303);
      const rp = await resumeToRp(
        res.headers.location as string,
        cookieOf(res, SESSION_COOKIE)!.value,
      );
      expect(rp.searchParams.get('code')).toBeTruthy();
      expect(rp.searchParams.get('error')).toBeNull();
    });

    it('(m) two parallel POSTs of the same pending link => exactly one links', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      const page = await linkPage({ idp_link: leg.link, idp_fed: leg.fed });
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      const post = () =>
        app.inject({
          method: 'POST',
          url: '/auth/link',
          cookies: {
            idp_link: leg.link,
            idp_fed: leg.fed,
            idp_csrf: cookieOf(page, 'idp_csrf')!.value,
          },
          payload: { _csrf: csrf, password: PASSWORD },
        });
      const results = await Promise.all([post(), post(), post()]);
      expect(results.filter((r) => r.statusCode === 303)).toHaveLength(1);
      expect(await fiModel.countDocuments({ userId: local.sub })).toBe(1);
      expect(await linkedAudits(local.sub)).toBe(1);
    });

    it('the email is never taken from the form: an extra `email` field is rejected, nothing linked', async () => {
      const victim = await localUser();
      const attacker = await localUser();
      const leg = await linkLeg(victim.email);
      const res = await submitLink(leg, PASSWORD, { payload: { email: attacker.email } });
      expect(res.statusCode).toBe(400);
      expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      await expectNotLinked(leg.sub, victim.sub);
      await expectNotLinked(leg.sub, attacker.sub);
    });

    it('Redis failure creating the pending link => 500 first-party, no cookie, nothing linked (fail-closed)', async () => {
      const local = await localUser();
      jest
        .spyOn(FederationStateStore.prototype, 'createLink')
        .mockRejectedValueOnce(new Error('redis down'));
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-lk-redis`, email: local.email },
      });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('redis down');
      expect(cookieOf(res, 'idp_link')).toBeUndefined();
      expectNoSession(res);
      await expectNotLinked(`${RUN}-lk-redis`, local.sub);
    });

    it('F12: link failures log fixed codes only (no email, providerId, token)', async () => {
      const logged: string[] = [];
      for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
          logged.push(JSON.stringify(args));
        });
      }
      const local = await localUser();
      const leg = await linkLeg(local.email);
      expectFailedPage(await submitLink(leg, 'not the password'));
      expect(logged.some((l) => l.includes('federation link failed: credentials'))).toBe(true);
      for (const secret of [local.email, leg.sub, leg.link, leg.fed]) {
        for (const l of logged) expect(l.includes(secret)).toBe(false);
      }
    });

    // ---- tester (run 33): risk-matrix additions (abuse linking, max_age local + federation)
    const nowS = () => Math.floor(Date.now() / 1000);

    it('T33-1 max_age=60 context: linking with the password satisfies max_age => code; ID token auth_time = link time', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email, { max_age: '60' });
      const before = nowS();
      const res = await submitLink(leg, PASSWORD);
      expect(res.statusCode).toBe(303);
      const sid = cookieOf(res, SESSION_COOKIE)!.value;
      const rp = await resumeToRp(res.headers.location as string, sid);
      expect(rp.searchParams.get('error')).toBeNull();
      const idToken = await exchange(rp);
      expect(idToken.sub).toBe(local.sub);
      expect(idToken.auth_time as number).toBeGreaterThanOrEqual(before - 1);
    });

    it('T33-2 local login (no federation): max_age=60 without session => code; a session older than max_age cannot resume (login_required, no code)', async () => {
      const local = await localUser();
      const { returnTo } = await rpAuthorize({ max_age: '60' });
      const page = await loginPage(returnTo);
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      const before = nowS();
      const res = await app.inject({
        method: 'POST',
        url: '/login',
        cookies: { idp_csrf: cookieOf(page, 'idp_csrf')!.value },
        payload: { _csrf: csrf, email: local.email, password: PASSWORD, returnTo },
      });
      expect(res.statusCode).toBe(303);
      const sid = cookieOf(res, SESSION_COOKIE)!.value;
      const rp = await resumeToRp(res.headers.location as string, sid);
      expect(rp.searchParams.get('error')).toBeNull();
      const idToken = await exchange(rp);
      expect(idToken.sub).toBe(local.sub);
      expect(idToken.auth_time as number).toBeGreaterThanOrEqual(before - 1);

      // A session authenticated 1 h ago: /authorize?max_age=60 sends it to /login...
      const stale = await sessions.create(local.sub, DEFAULT_TENANT_ID, {
        amr: ['pwd'],
        authTime: Date.now() - 3_600_000,
      });
      const { requestId } = await rpAuthorize({ max_age: '60' }, stale.id);
      // ...and replaying the context with that stale session is refused to the RP (no code).
      const direct = await app.inject({
        method: 'GET',
        url: `/authorize?request_id=${encodeURIComponent(requestId)}`,
        cookies: { [SESSION_COOKIE]: stale.id, ...authzJar },
      });
      expect(direct.statusCode).toBe(302);
      const loc = new URL(direct.headers.location as string);
      expect(loc.searchParams.get('error')).toBe('login_required');
      expect(loc.searchParams.get('code')).toBeNull();
    });

    // Run 85 (DEBT-575, intentional change): /login no longer has the `account` dimension of the
    // shared `login` limiter (a lockout vector, D85.2); /auth/link keeps it (checked BEFORE the
    // pending link is consumed). So an exhausted account bucket still 429s the link, but no longer
    // blocks the owner's own /login.
    it('T33-3 POST /auth/link keeps the `login` account bucket (pending email): exhausted => 429 on the link, NOT on /login, the pending link is NOT consumed', async () => {
      const local = await localUser();
      const leg = await linkLeg(local.email);
      const key = `rl:login:account:${sha256(local.email.trim().toLowerCase())}`;
      await redis.set(key, '999999', 'PX', 60_000);
      try {
        const blocked = await submitLink(leg, PASSWORD);
        expect(blocked.statusCode).toBe(429);
        expect(cookieOf(blocked, SESSION_COOKIE)).toBeUndefined();
        // The password form is not bound by that bucket any more (anti-lockout).
        const { returnTo } = await rpAuthorize();
        const page = await loginPage(returnTo);
        const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
        const viaLogin = await app.inject({
          method: 'POST',
          url: '/login',
          cookies: { idp_csrf: cookieOf(page, 'idp_csrf')!.value },
          payload: { _csrf: csrf, email: local.email, password: PASSWORD, returnTo },
        });
        expect(viaLogin.statusCode).toBe(303);
        await expectNotLinked(leg.sub, local.sub);
        expect((await users.findById(local.sub))?.lockedUntil).toBeUndefined();
      } finally {
        await redis.del(key);
      }
      // 429 happened before consume: the same pending link still completes afterwards.
      expect((await submitLink(leg, PASSWORD)).statusCode).toBe(303);
      expect(await fiModel.countDocuments({ providerId: leg.sub, userId: local.sub })).toBe(1);
    });

    it('T33-4 one provider identity, two pending links (email changed at the provider): first completed wins; the second => signed in but NOT linked, 1 FI, no audit', async () => {
      const a = await localUser();
      const b = await localUser();
      const sub = `${RUN}-dup-${generateToken(6)}`;
      const legFor = async (email: string) => {
        const { requestId } = await rpAuthorize();
        const l = await socialLogin('google', requestId, {
          claims: { sub, email, auth_time: nowS() },
        });
        expect(l.res.headers.location).toBe('/auth/link');
        return { link: cookieOf(l.res, 'idp_link')!.value, fed: l.fed };
      };
      const legA = await legFor(a.email);
      const legB = await legFor(b.email);
      expect((await submitLink(legB, PASSWORD)).statusCode).toBe(303);
      const res = await submitLink(legA, PASSWORD);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('You are signed in, but the account could not be linked.');
      expect((await sessions.get(cookieOf(res, SESSION_COOKIE)!.value))!.userId).toBe(a.sub);
      expect(await fiModel.countDocuments({ providerId: sub })).toBe(1);
      expect(String((await fiModel.findOne({ providerId: sub }).lean())?.userId)).toBe(b.sub);
      expect(await linkedAudits(a.sub)).toBe(0);
      expect(await linkedAudits(b.sub)).toBe(1);
    });

    it('T33-5 a session already in the browser (another user, e.g. planted) is rotated away; the new session belongs to the link target', async () => {
      const other = await localUser();
      const target = await localUser();
      const planted = await sessions.create(other.sub, DEFAULT_TENANT_ID, { amr: ['pwd'] });
      const leg = await linkLeg(target.email);
      const cookies = { idp_link: leg.link, idp_fed: leg.fed, [SESSION_COOKIE]: planted.id };
      const page = await linkPage(cookies);
      expect(page.statusCode).toBe(200);
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      const res = await app.inject({
        method: 'POST',
        url: '/auth/link',
        cookies: {
          ...cookies,
          ...(cookieOf(page, 'idp_csrf') ? { idp_csrf: cookieOf(page, 'idp_csrf')!.value } : {}),
        },
        payload: { _csrf: csrf, password: PASSWORD },
      });
      expect(res.statusCode).toBe(303);
      const sid = cookieOf(res, SESSION_COOKIE)!.value;
      expect(sid).not.toBe(planted.id);
      expect(await sessions.get(planted.id)).toBeNull();
      expect((await sessions.get(sid))!.userId).toBe(target.sub);
      expect(await fiModel.countDocuments({ providerId: leg.sub, userId: target.sub })).toBe(1);
      expect(await fiModel.countDocuments({ userId: other.sub })).toBe(0);
    });

    it('DEBT-186 (F10): a federated-only user sets a password via /forgot => password login works + AUTH_PASSWORD_RESET audited', async () => {
      const local = await localUser({ password: null });
      mails.length = 0;
      await moduleRef.get(AuthenticationService).forgotPassword(local.email);
      await moduleRef.get(AuthenticationService).drainBackgroundWrites(); // run 90 C2
      const token = mails[0]?.text.match(/token=([A-Za-z0-9_-]+)/)?.[1];
      expect(token).toBeTruthy();
      await resetByToken(moduleRef.get(AuthenticationService), token!, 'brand new password 1');
      const established = await moduleRef
        .get(AuthenticationService)
        .login(local.email, 'brand new password 1', {});
      expect(established.kind === 'session' && established.session.userId).toBe(local.sub);
      expect(
        await auditModel.countDocuments({
          action: 'AUTH_PASSWORD_RESET',
          actorId: local.sub,
          result: 'success',
        }),
      ).toBe(1);
    });

    // ---------------------------------------------------------------- run 89 T3 (D89.14/D89.15)
    const MFA_SEED = Buffer.from('r89-federation-seed!', 'ascii');
    const enrollNow = async (userId: string) => {
      // Enrolled with a step well in the past, so every code of the current window is still new.
      const r = await moduleRef
        .get(MfaService)
        .enroll(userId, MFA_SEED, totpStep(Date.now()) - 10, generateRecoveryCodes());
      expect(r.ok).toBe(true);
    };
    const finishMfa = async (ticket: string, offset = 0) => {
      const form = await app.inject({
        method: 'GET',
        url: '/login/mfa',
        cookies: { idp_mfa: ticket },
      });
      expect(form.statusCode).toBe(200);
      return app.inject({
        method: 'POST',
        url: '/login/mfa',
        cookies: { idp_mfa: ticket },
        payload: {
          _csrf: form.body.match(/name="_csrf" value="([^"]+)"/)![1],
          code: totpAt(MFA_SEED, totpStep(Date.now()) + offset),
        },
      });
    };

    it('run 89 AC8 federation callback, user enrolled => ticket + /login/mfa, NO session before the code; then amr fed+otp+mfa, upstream auth_time kept', async () => {
      const sub = `${RUN}-mfa-${generateToken(6)}`;
      const first = await rpAuthorize();
      const provision = await socialLogin('google', first.requestId, {
        claims: { sub, email: `${sub}@example.com`, auth_time: nowS() },
      });
      const userId = (await sessions.get(cookieOf(provision.res, SESSION_COOKIE)!.value))!.userId;
      await enrollNow(userId);
      const before = (await sessions.listByUser(userId)).length;

      const upstream = nowS() - 20;
      const { requestId } = await rpAuthorize();
      const leg = await socialLogin('google', requestId, {
        claims: { sub, email: `${sub}@example.com`, auth_time: upstream },
      });
      expect(leg.res.statusCode).toBe(302);
      expect(leg.res.headers.location).toBe('/login/mfa');
      expect(cookieOf(leg.res, SESSION_COOKIE)).toBeUndefined();
      const ticket = cookieOf(leg.res, 'idp_mfa')!;
      expect(ticket.httpOnly).toBe(true);
      expect((await sessions.listByUser(userId)).length).toBe(before);

      const done = await finishMfa(ticket.value);
      expect(done.statusCode).toBe(303);
      expect(done.headers.location).toBe(`/authorize?request_id=${encodeURIComponent(requestId)}`);
      const s = (await sessions.get(cookieOf(done, SESSION_COOKIE)!.value))!;
      expect(s.amr).toEqual(['fed', 'otp', 'mfa']);
      expect(Math.floor(s.authTime / 1000)).toBe(upstream);
      expect(typeof s.mfaAt).toBe('number');
    });

    it('run 89 DEBT-637 an enrollment racing the callback (read null, then enrolled after establish) => the fed-only session dies, 503 retry', async () => {
      const sub = `${RUN}-race-${generateToken(6)}`;
      const first = await rpAuthorize();
      const provision = await socialLogin('google', first.requestId, {
        claims: { sub, email: `${sub}@example.com`, auth_time: nowS() },
      });
      const userId = (await sessions.get(cookieOf(provision.res, SESSION_COOKIE)!.value))!.userId;
      await sessions.revokeAllForUser(userId);
      const spy = jest
        .spyOn(users, 'mfaEnrolledAt')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(new Date());
      const { requestId } = await rpAuthorize();
      const leg = await socialLogin('google', requestId, {
        claims: { sub, email: `${sub}@example.com`, auth_time: nowS() },
      });
      spy.mockRestore();
      expect(leg.res.statusCode).toBe(503);
      expect(cookieOf(leg.res, SESSION_COOKIE)).toBeUndefined();
      expect(await sessions.listByUser(userId)).toHaveLength(0);
    });

    it('run 89 AC8 federation, user NOT enrolled => unchanged (session at once)', async () => {
      const sub = `${RUN}-nomfa-${generateToken(6)}`;
      const { requestId } = await rpAuthorize();
      const leg = await socialLogin('google', requestId, {
        claims: { sub, email: `${sub}@example.com`, auth_time: nowS() },
      });
      expect(cookieOf(leg.res, SESSION_COOKIE)).toBeDefined();
      expect(cookieOf(leg.res, 'idp_mfa')).toBeUndefined();
    });

    // ---------------------------------------------------------------- run 102 T1 (D102.1–D102.6, DEBT-633)
    /** Enrolled local account -> Google leg -> right password => MFA ticket (nothing linked yet). */
    async function mfaLinkLeg() {
      const local = await localUser();
      const codes = generateRecoveryCodes();
      const r = await moduleRef
        .get(MfaService)
        .enroll(local.sub, MFA_SEED, totpStep(Date.now()) - 10, codes);
      expect(r.ok).toBe(true);
      const leg = await linkLeg(local.email);
      const res = await submitLink(leg, PASSWORD);
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe('/login/mfa');
      expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      const ticket = cookieOf(res, 'idp_mfa')!.value;
      // D102.5: no identity and no session before step 2.
      await expectNotLinked(leg.sub, local.sub);
      expect(await sessions.listByUser(local.sub)).toHaveLength(0);
      return { local, leg, ticket, codes };
    }

    /** POST /login/mfa with any code (the form's CSRF token is the HMAC of the ticket). */
    const postMfa = (ticket: string, code: string) =>
      app.inject({
        method: 'POST',
        url: '/login/mfa',
        cookies: { idp_mfa: ticket },
        payload: { _csrf: moduleRef.get(CsrfService).token(ticket), code },
      });
    const wrongCode = () => totpAt(MFA_SEED, totpStep(Date.now()) + 40);
    const linkedAudit = (userId: string) =>
      auditModel.findOne({ action: 'ACCOUNT_LINKED', targetId: userId }).lean();
    const expectFi = async (sub: string, userId: string) => {
      const fi = await fiModel.findOne({ provider: 'google', providerId: sub }).lean();
      expect(String(fi?.userId)).toBe(userId);
      expect(await fiModel.countDocuments({ providerId: sub })).toBe(1);
    };

    it('run 102 T1-1 (AC9 changed): enrolled account, right password => ticket, NOT linked; right TOTP => linked after step 2, ACCOUNT_LINKED {mfa:totp}, code; next Google login => MFA ticket', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      const done = await finishMfa(ticket);
      expect(done.statusCode).toBe(303);
      expect(done.headers.location).toBe(
        `/authorize?request_id=${encodeURIComponent(leg.requestId)}`,
      );
      const sid = cookieOf(done, SESSION_COOKIE)!.value;
      const live = (await sessions.get(sid))!;
      expect(live.userId).toBe(local.sub);
      expect(live.amr).toEqual(['pwd', 'otp', 'mfa']);
      await expectFi(leg.sub, local.sub);
      expect(await linkedAudits(local.sub)).toBe(1);
      const audit = await linkedAudit(local.sub);
      expect(audit).toMatchObject({
        actorType: 'user',
        actorId: local.sub,
        targetType: 'user',
        result: 'success',
        metadata: { provider: 'google', mfa: 'totp' },
      });
      // D102.4: written after the sign-in audits.
      const created = await auditModel
        .findOne({ action: 'SESSION_CREATED', actorId: local.sub })
        .sort({ _id: -1 })
        .lean();
      expect(String(created!._id) < String(audit!._id)).toBe(true);

      const idToken = await exchange(await resumeToRp(done.headers.location as string, sid));
      expect(idToken.sub).toBe(local.sub);

      const again = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: leg.sub, email: local.email },
      });
      expect(again.res.statusCode).toBe(302);
      expect(again.res.headers.location).toBe('/login/mfa');
      expect(cookieOf(again.res, SESSION_COOKIE)).toBeUndefined();
    });

    it('run 102 T1-2: a recovery code is a valid second factor => linked, MFA_RECOVERY_USED + ACCOUNT_LINKED {mfa:recovery}', async () => {
      const { local, leg, ticket, codes } = await mfaLinkLeg();
      const done = await postMfa(ticket, codes[0]);
      expect(done.statusCode).toBe(303);
      expect((await sessions.get(cookieOf(done, SESSION_COOKIE)!.value))!.amr).toEqual([
        'pwd',
        'mfa',
      ]);
      await expectFi(leg.sub, local.sub);
      expect(
        await auditModel.countDocuments({ action: 'MFA_RECOVERY_USED', targetId: local.sub }),
      ).toBe(1);
      expect((await linkedAudit(local.sub))?.metadata).toEqual({
        provider: 'google',
        mfa: 'recovery',
      });
    });

    it('run 102 T1-3: one wrong TOTP => 400, nothing linked; the right one on the same ticket => linked', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      const bad = await postMfa(ticket, wrongCode());
      expect(bad.statusCode).toBe(400);
      expect(cookieOf(bad, SESSION_COOKIE)).toBeUndefined();
      await expectNotLinked(leg.sub, local.sub);
      expect((await finishMfa(ticket)).statusCode).toBe(303);
      await expectFi(leg.sub, local.sub);
    });

    it('run 102 T1-4: five wrong TOTPs => restart, the intent dies with the ticket; POST /auth/link again => generic page (pending consumed)', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      let last: Res | undefined;
      for (let i = 0; i < 5; i++) last = await postMfa(ticket, wrongCode());
      expect(last!.statusCode).toBe(303);
      expect(last!.headers.location).toMatch(/^\/login\?returnTo=/);
      expect(await redis.exists(`mfa_pend:${sha256(ticket)}`)).toBe(0);
      await expectNotLinked(leg.sub, local.sub);
      const anon = generateToken();
      const again = await app.inject({
        method: 'POST',
        url: '/auth/link',
        cookies: { idp_link: leg.link, idp_fed: leg.fed, idp_csrf: anon },
        payload: { _csrf: moduleRef.get(CsrfService).token(anon), password: PASSWORD },
      });
      expectFailedPage(again);
      await expectNotLinked(leg.sub, local.sub);
    });

    it('run 102 T1-5: expired ticket (key gone) => back to /login, nothing linked, no session', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      await redis.del(`mfa_pend:${sha256(ticket)}`);
      const res = await postMfa(ticket, totpAt(MFA_SEED, totpStep(Date.now())));
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe('/login');
      expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      await expectNotLinked(leg.sub, local.sub);
    });

    it('run 102 T1-6: replay of POST /login/mfa after success => /login, still exactly 1 FI and 1 ACCOUNT_LINKED', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      expect((await finishMfa(ticket)).statusCode).toBe(303);
      const replay = await postMfa(ticket, totpAt(MFA_SEED, totpStep(Date.now()) + 1));
      expect(replay.statusCode).toBe(303);
      expect(replay.headers.location).toBe('/login');
      expect(cookieOf(replay, SESSION_COOKIE)).toBeUndefined();
      await expectFi(leg.sub, local.sub);
      expect(await linkedAudits(local.sub)).toBe(1);
    });

    it('run 102 T1-7: two parallel POSTs of the same ticket with the right code => exactly 1 session, 1 FI, 1 audit', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      const code = totpAt(MFA_SEED, totpStep(Date.now()));
      const results = await Promise.all([postMfa(ticket, code), postMfa(ticket, code)]);
      expect(results.filter((r) => cookieOf(r, SESSION_COOKIE)?.value).length).toBe(1);
      expect(await sessions.listByUser(local.sub)).toHaveLength(1);
      await expectFi(leg.sub, local.sub);
      expect(await linkedAudits(local.sub)).toBe(1);
    });

    it('run 102 T1-8: email moved to another enrolled user between callback and POST => that user signs in after step 2, nothing linked to either', async () => {
      const victim = await localUser();
      const leg = await linkLeg(victim.email);
      await users.changeEmail(victim.sub, `${RUN}-moved102-${seq}@example.com`);
      const other = await users.create({ email: victim.email, password: 'other password 456' });
      await users.verifyEmail(other.sub);
      await moduleRef.get(UserTenantService).addMembership(other.sub, DEFAULT_TENANT_ID);
      await enrollNow(other.sub);
      const res = await submitLink(leg, 'other password 456');
      expect(res.headers.location).toBe('/login/mfa');
      const ticket = cookieOf(res, 'idp_mfa')!.value;
      // D102.2: the ticket carries no intent at all.
      expect(await redis.hexists(`mfa_pend:${sha256(ticket)}`, 'link')).toBe(0);
      const done = await finishMfa(ticket);
      expect(done.statusCode).toBe(303);
      expect((await sessions.get(cookieOf(done, SESSION_COOKIE)!.value))!.userId).toBe(other.sub);
      await expectNotLinked(leg.sub, victim.sub);
      await expectNotLinked(leg.sub, other.sub);
    });

    it('run 102 T1-9: the identity is attached to another user between POST and step 2 => signed in, "could not be linked" page, no ACCOUNT_LINKED', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      const thief = await localUser();
      await moduleRef
        .get(FederatedIdentityService)
        .link({ userId: thief.sub, provider: 'google', providerId: leg.sub });
      const done = await finishMfa(ticket);
      expect(done.statusCode).toBe(400);
      expect(done.headers['cache-control']).toBe('no-store');
      expect(done.body).toContain('You are signed in, but the account could not be linked.');
      expect(done.body).toContain(
        `href="/authorize?request_id=${encodeURIComponent(leg.requestId)}"`,
      );
      expect((await sessions.get(cookieOf(done, SESSION_COOKIE)!.value))!.userId).toBe(local.sub);
      expect(String((await fiModel.findOne({ providerId: leg.sub }).lean())?.userId)).toBe(
        thief.sub,
      );
      expect(await fiModel.countDocuments({ userId: local.sub })).toBe(0);
      expect(await linkedAudits(local.sub)).toBe(0);
    });

    it('run 102 T1-10/11/12: lock, password change, or MFA reset + re-enroll between the two steps => failed, nothing linked, no session', async () => {
      const change = {
        lock: (id: string) =>
          users.updateStatus(id, { lockedUntil: new Date(Date.now() + 60_000) }),
        password: (id: string) =>
          userModel.updateOne(
            { _id: new mongoose.Types.ObjectId(id) },
            { $set: { passwordHash: 'changed-elsewhere' } },
          ),
        reenroll: async (id: string) => {
          const mfa = moduleRef.get(MfaService);
          const state = await mfa.state(id);
          expect(state.enrolled && (await mfa.disable(id, state.enrolledAt))).toBe(true);
          await new Promise((r) => setTimeout(r, 5));
          expect(
            (await mfa.enroll(id, MFA_SEED, totpStep(Date.now()) - 10, generateRecoveryCodes())).ok,
          ).toBe(true);
        },
      };
      for (const [what, apply] of Object.entries(change)) {
        const { local, leg, ticket } = await mfaLinkLeg();
        await apply(local.sub);
        const res = await finishMfa(ticket);
        // A re-enrolled factor refuses the old ticket's code (400) or fails the re-check (401).
        expect(what === 'reenroll' ? [400, 401] : [401]).toContain(res.statusCode);
        expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
        expect(await sessions.listByUser(local.sub)).toHaveLength(0);
        await expectNotLinked(leg.sub, local.sub);
      }
    });

    it('run 102 T1-13: identities.link failing (not a duplicate) => 500, the new session is killed, no session cookie, nothing linked', async () => {
      const { local, leg, ticket } = await mfaLinkLeg();
      jest
        .spyOn(moduleRef.get(FederatedIdentityService), 'link')
        .mockRejectedValueOnce(new Error('mongo down'));
      const res = await finishMfa(ticket);
      expect(res.statusCode).toBe(500);
      expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      expect(await sessions.listByUser(local.sub)).toHaveLength(0);
      await expectNotLinked(leg.sub, local.sub);
    });

    it('run 102 T1-14: exposure: /login/mfa HTML, logs and audits never carry the provider id or the pending email', async () => {
      const logged: string[] = [];
      for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
          logged.push(JSON.stringify(args));
        });
      }
      const { local, leg, ticket } = await mfaLinkLeg();
      const page = await app.inject({
        method: 'GET',
        url: '/login/mfa',
        cookies: { idp_mfa: ticket },
      });
      expect(page.statusCode).toBe(200);
      // Duplicate path too (logs `duplicate`).
      const thief = await localUser();
      await moduleRef
        .get(FederatedIdentityService)
        .link({ userId: thief.sub, provider: 'google', providerId: leg.sub });
      expect((await finishMfa(ticket)).statusCode).toBe(400);
      expect(logged.some((l) => l.includes('federation link failed: duplicate'))).toBe(true);
      const audits = JSON.stringify(
        await auditModel.find({ $or: [{ actorId: local.sub }, { targetId: local.sub }] }).lean(),
      );
      for (const secret of [leg.sub, local.email, leg.link]) {
        expect(page.body.includes(secret)).toBe(false);
        for (const l of logged) expect(l.includes(secret)).toBe(false);
        expect(audits.includes(secret)).toBe(false);
      }
    });

    // ---------------------------------------------------------------- run 104 T1 (D104.1–D104.6, DEBT-719)
    describe('run 104 T1: notice mail when a sign-in method is attached (DEBT-719)', () => {
      const SUBJECT = 'A new sign-in method was added to your account';
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const noticesOf = (to?: string) =>
        mails.filter((m) => m.subject === SUBJECT && (to === undefined || m.to === to));
      /** Notices to `to`: waits up to 2 s for `expected`, then 150 ms more so a stray extra lands. */
      async function notices(to: string, expected: number) {
        for (const end = Date.now() + 2000; noticesOf(to).length < expected && Date.now() < end;) {
          await sleep(10);
        }
        await sleep(150);
        return noticesOf(to);
      }
      const authMailFailures = async () =>
        (
          await metricsRegistry.getSingleMetric('sso_background_write_failures_total')!.get()
        ).values.find((v) => v.labels.what === 'auth_mail')?.value ?? 0;
      const expectNotice = (m: MailMessage, secrets: string[]) => {
        expect(m.text).toContain('Google');
        expect(m.text).toMatch(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \(UTC\)/);
        expect(m.text).toContain(`${ISSUER}/account/sessions`);
        expect(m.html).toContain(`<a href="${ISSUER}/account/sessions">`);
        for (const s of secrets) {
          expect(m.text).not.toContain(s);
          expect(m.html).not.toContain(s);
        }
      };

      it('(a) no MFA: exactly 1 notice to the account email; Google + UTC time + /account/sessions; no email / provider id', async () => {
        const local = await localUser();
        const leg = await linkLeg(local.email);
        expect((await submitLink(leg, PASSWORD)).statusCode).toBe(303);
        const sent = await notices(local.email, 1);
        expect(sent).toHaveLength(1);
        expectNotice(sent[0], [local.email, leg.sub, leg.link]);
      });

      it('(f) replay of POST /auth/link after success => still exactly 1 notice', async () => {
        const local = await localUser();
        const leg = await linkLeg(local.email);
        expect((await submitLink(leg, PASSWORD)).statusCode).toBe(303);
        expect(await notices(local.email, 1)).toHaveLength(1);
        const replay = await app.inject({
          method: 'POST',
          url: '/auth/link',
          cookies: { idp_link: leg.link, idp_fed: leg.fed, idp_csrf: 'x' },
          payload: { _csrf: moduleRef.get(CsrfService).token('x'), password: PASSWORD },
        });
        expectFailedPage(replay);
        expect(await notices(local.email, 2)).toHaveLength(1);
      });

      it('nothing linked => no notice: wrong password (b), email moved (j), duplicate (T33-4), new user provisioned', async () => {
        const before = noticesOf().length;
        const wrong = await localUser();
        expectFailedPage(await submitLink(await linkLeg(wrong.email), 'not the password'));

        const moved = await localUser();
        const movedLeg = await linkLeg(moved.email);
        await users.changeEmail(moved.sub, `${RUN}-moved104-${seq}@example.com`);
        expectFailedPage(await submitLink(movedLeg, PASSWORD));

        const a = await localUser();
        const b = await localUser();
        const sub = `${RUN}-dup104-${generateToken(6)}`;
        const legFor = async (email: string) => {
          const l = await socialLogin('google', (await rpAuthorize()).requestId, {
            claims: { sub, email, auth_time: nowS() },
          });
          return { link: cookieOf(l.res, 'idp_link')!.value, fed: l.fed };
        };
        const legA = await legFor(a.email);
        const legB = await legFor(b.email);
        expect((await submitLink(legB, PASSWORD)).statusCode).toBe(303);
        expect((await submitLink(legA, PASSWORD)).body).toContain(
          'You are signed in, but the account could not be linked.',
        );

        const fresh = `${RUN}-new104-${generateToken(6)}`;
        const prov = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub: fresh, email: `${fresh}@example.com`, auth_time: nowS() },
        });
        expect(prov.res.headers.location).toMatch(/^\/authorize\?request_id=/);

        // Only the one real link (legB => b) sent a notice.
        expect((await notices(b.email, 1)).length).toBe(1);
        expect(
          noticesOf()
            .slice(before)
            .map((m) => m.to),
        ).toEqual([b.email]);
      });

      it('T1-1 MFA: 0 notice after POST /auth/link, 1 after the right TOTP; T1-6 replay => still 1', async () => {
        const { local, ticket } = await mfaLinkLeg();
        expect(await notices(local.email, 1)).toHaveLength(0);
        expect((await finishMfa(ticket)).statusCode).toBe(303);
        const sent = await notices(local.email, 1);
        expect(sent).toHaveLength(1);
        expectNotice(sent[0], [local.email]);
        const replay = await postMfa(ticket, totpAt(MFA_SEED, totpStep(Date.now()) + 1));
        expect(replay.headers.location).toBe('/login');
        expect(await notices(local.email, 2)).toHaveLength(1);
      });

      it('T1-2 MFA with a recovery code => 1 notice', async () => {
        const { local, ticket, codes } = await mfaLinkLeg();
        expect((await postMfa(ticket, codes[0])).statusCode).toBe(303);
        expect(await notices(local.email, 1)).toHaveLength(1);
      });

      it('MFA, nothing linked => no notice: T1-8 email moved, T1-9 duplicate, T1-13 link error', async () => {
        const before = noticesOf().length;
        const victim = await localUser();
        const leg = await linkLeg(victim.email);
        await users.changeEmail(victim.sub, `${RUN}-moved104m-${seq}@example.com`);
        const other = await users.create({ email: victim.email, password: 'other password 456' });
        await users.verifyEmail(other.sub);
        await moduleRef.get(UserTenantService).addMembership(other.sub, DEFAULT_TENANT_ID);
        await enrollNow(other.sub);
        const res = await submitLink(leg, 'other password 456');
        expect((await finishMfa(cookieOf(res, 'idp_mfa')!.value)).statusCode).toBe(303);

        const dup = await mfaLinkLeg();
        const thief = await localUser();
        await moduleRef
          .get(FederatedIdentityService)
          .link({ userId: thief.sub, provider: 'google', providerId: dup.leg.sub });
        expect((await finishMfa(dup.ticket)).statusCode).toBe(400);

        const broken = await mfaLinkLeg();
        jest
          .spyOn(moduleRef.get(FederatedIdentityService), 'link')
          .mockRejectedValueOnce(new Error('mongo down'));
        expect((await finishMfa(broken.ticket)).statusCode).toBe(500);

        await sleep(150);
        expect(noticesOf().slice(before)).toHaveLength(0);
      });

      it.each([
        ['no MFA', false],
        ['MFA', true],
      ])(
        '%s: the mailer rejecting => still linked, auth_mail +1, fixed log without the email',
        async (_n, mfa) => {
          const logged: string[] = [];
          jest.spyOn(Logger.prototype, 'error').mockImplementation((...args: unknown[]) => {
            logged.push(JSON.stringify(args));
          });
          const failuresBefore = await authMailFailures();
          const target = mfa ? await mfaLinkLeg() : { local: await localUser(), ticket: undefined };
          const leg = mfa
            ? (target as Awaited<ReturnType<typeof mfaLinkLeg>>).leg
            : await linkLeg(target.local.email);
          jest
            .spyOn(moduleRef.get<{ send: (m: MailMessage) => Promise<void> }>(MAILER), 'send')
            .mockRejectedValueOnce(new Error(`smtp down for ${target.local.email}`));
          const res = target.ticket
            ? await finishMfa(target.ticket)
            : await submitLink(leg, PASSWORD);
          expect(res.statusCode).toBe(303);
          expect(cookieOf(res, SESSION_COOKIE)?.value).toBeTruthy();
          expect(await fiModel.countDocuments({ providerId: leg.sub })).toBe(1);
          for (const end = Date.now() + 2000; Date.now() < end; await sleep(10)) {
            if ((await authMailFailures()) > failuresBefore) break;
          }
          expect(await authMailFailures()).toBe(failuresBefore + 1);
          expect(logged).toContainEqual(
            expect.stringContaining('Account linked notice delivery failed'),
          );
          for (const l of logged) {
            expect(l).not.toContain(target.local.email);
            expect(l).not.toContain(leg.sub);
          }
        },
      );
    });
  });

  // ------------------------------------------------------------------ run 102 T2 (D102.7–D102.15)
  describe('run 102 T2: Google re-authentication of /account/* for passwordless accounts (DEBT-622)', () => {
    const nowSec = () => Math.floor(Date.now() / 1000);
    const STALE_MS = 360_000;
    const SEED = Buffer.from('r102-reauth-seed-01!', 'ascii');
    let n = 0;

    /** A user with (by default) no password, a Google identity and a session authenticated 6' ago. */
    async function account(opts: { password?: string; google?: boolean } = {}) {
      const email = `${RUN}-ra-${++n}@example.com`;
      const sub = `${RUN}-ra-sub-${n}-${generateToken(4)}`;
      const user = await users.create(
        opts.password ? { email, password: opts.password } : { email, emailVerifiedAt: new Date() },
      );
      if (opts.password) await users.verifyEmail(user.sub);
      await moduleRef.get(UserTenantService).addMembership(user.sub, DEFAULT_TENANT_ID);
      if (opts.google !== false) {
        await moduleRef.get(FederatedIdentityService).link({
          userId: user.sub,
          provider: 'google',
          providerId: sub,
          email,
          emailVerified: true,
        });
      }
      const s = await sessions.create(user.sub, DEFAULT_TENANT_ID, {
        amr: ['fed'],
        authTime: Date.now() - STALE_MS,
      });
      return { userId: user.sub, email, sub, sid: s.id, ref: s.session.ref };
    }
    type Account = Awaited<ReturnType<typeof account>>;

    const googleOrigin = () => new URL(registry.google.authorizeUrl).origin;
    const markOf = (ref: string) => redis.exists(`sess_reauth:${ref}`);
    const stateCount = async () => (await redis.keys('fed_state:*')).length;
    const csrfOf = (identity: string) => moduleRef.get(CsrfService).token(identity);
    const page = (sid: string, url = '/account/sessions') =>
      app.inject({ method: 'GET', url, cookies: { [SESSION_COOKIE]: sid } });
    const revokeOthers = (sid: string) =>
      app.inject({
        method: 'POST',
        url: '/account/sessions/revoke-others',
        cookies: { [SESSION_COOKIE]: sid },
        payload: { _csrf: csrfOf(sid) },
      });
    /** DEBT-721: a failed leg renders in the account context, never the sign-in wording. */
    const expectReauthPage = (
      res: Res,
      status: number,
      text: string,
      back = '/account/sessions',
    ) => {
      expect(res.statusCode).toBe(status);
      expect(res.body).toContain('<h1>Confirmation failed</h1>');
      expect(res.body).toContain(text);
      expect(res.body).toContain(`href="${back}">Back to your account</a>`);
      expect(res.body).not.toContain('Sign-in failed');
      expect(res.body).not.toContain('another sign-in method');
      expect(res.body).not.toContain('/login');
    };
    const failedAudits = (userId: string, reason: string) =>
      auditModel.countDocuments({
        action: 'AUTH_REAUTH_FAILED',
        targetId: userId,
        reason,
        metadata: { provider: 'google', via: 'federation' },
      });

    async function reauthStart(
      sid: string,
      payload: Record<string, string> = {},
      provider = 'google',
    ) {
      const res = await app.inject({
        method: 'POST',
        url: `/auth/${provider}/reauth`,
        cookies: { [SESSION_COOKIE]: sid },
        payload: { _csrf: csrfOf(sid), ...payload },
      });
      const location =
        res.statusCode === 303 && String(res.headers.location).startsWith('http')
          ? new URL(res.headers.location as string)
          : undefined;
      return { res, location, fed: cookieOf(res, 'idp_fed')?.value };
    }

    /** Start -> Google approves (fresh `auth_time` unless told otherwise) -> callback, same browser. */
    async function reauthLeg(
      u: Account,
      opts: {
        authTime?: number | null;
        sub?: string;
        returnTo?: string;
        cookies?: Record<string, string>;
        before?: () => Promise<unknown>;
      } = {},
    ) {
      const s = await reauthStart(
        u.sid,
        opts.returnTo !== undefined ? { returnTo: opts.returnTo } : {},
      );
      expect(s.res.statusCode).toBe(303);
      const claims: Record<string, unknown> = { sub: opts.sub ?? u.sub, email: u.email };
      if (opts.authTime !== null) claims.auth_time = opts.authTime ?? nowSec();
      const g = grant('google', s.location!, { claims });
      await opts.before?.();
      const res = await callback('google', g, {
        idp_fed: s.fed!,
        [SESSION_COOKIE]: u.sid,
        ...opts.cookies,
      });
      return { res, g, fed: s.fed!, start: s };
    }

    it('T2-1 happy: form + CSP form-action Google; POST => Google max_age=0/nonce/S256; fresh auth_time => mark, back to the page; revoke-others works; authTime/amr/ref unchanged', async () => {
      const u = await account();
      const other = await sessions.create(u.userId, DEFAULT_TENANT_ID, { amr: ['fed'] });
      const before = (await sessions.get(u.sid))!;

      const p = await page(u.sid);
      expect(p.statusCode).toBe(200);
      expect(p.headers['content-security-policy']).toBe(buildCsp({ formAction: [googleOrigin()] }));
      expect(p.body).toContain('action="/auth/google/reauth"');
      expect(p.body).toContain('name="returnTo" value="/account/sessions"');
      expect(p.body).toContain('Confirm with Google');
      expect(p.body).not.toContain('action="/account/sessions/revoke-others"');
      expect((await revokeOthers(u.sid)).statusCode).toBe(400);

      const leg = await reauthLeg(u);
      const q = Object.fromEntries(leg.start.location!.searchParams);
      expect(leg.start.location!.origin + leg.start.location!.pathname).toBe(
        registry.google.authorizeUrl,
      );
      expect(leg.start.res.headers['cache-control']).toBe('no-store');
      expect(q).toMatchObject({
        max_age: '0',
        code_challenge_method: 'S256',
        redirect_uri: `${ISSUER}/auth/google/callback`,
      });
      expect(q.nonce && q.state && q.code_challenge).toBeTruthy();
      expect(leg.res.statusCode).toBe(302);
      expect(leg.res.headers.location).toBe('/account/sessions');
      expect(cookieOf(leg.res, SESSION_COOKIE)).toBeUndefined();
      expect(await markOf(u.ref)).toBe(1);

      const after = (await sessions.get(u.sid))!;
      expect(after.ref).toBe(before.ref);
      expect(after.authTime).toBe(before.authTime);
      expect(after.amr).toEqual(['fed']);
      expect(after.mfaAt).toBeUndefined();

      const fresh = await page(u.sid);
      expect(fresh.body).toContain('action="/account/sessions/revoke-others"');
      expect(fresh.body).not.toContain('/auth/google/reauth');
      const done = await revokeOthers(u.sid);
      expect(done.statusCode).toBe(303);
      expect(done.headers.location).toBe('/account/sessions?done=others');
      expect(await sessions.get(other.id)).toBeNull();
      expect(await sessions.get(u.sid)).not.toBeNull();
    });

    it('T2-2 stale or missing Google auth_time => reauth_required page, no mark, still refused', async () => {
      for (const authTime of [nowSec() - 120, null]) {
        const u = await account();
        const leg = await reauthLeg(u, { authTime });
        expectReauthPage(leg.res, 400, 'The provider did not confirm a fresh sign-in.');
        expect(await markOf(u.ref)).toBe(0);
        expect((await revokeOthers(u.sid)).statusCode).toBe(400);
      }
    });

    it('T2-2b DEBT-721: a failure of a leg started from /account/mfa links back to /account/mfa', async () => {
      const u = await account();
      const leg = await reauthLeg(u, { authTime: nowSec() - 120, returnTo: '/account/mfa' });
      expectReauthPage(leg.res, 400, 'did not confirm a fresh sign-in', '/account/mfa');
    });

    it('T2-3 the Google identity of ANOTHER user => identity_mismatch audit, no mark, session untouched', async () => {
      const u = await account();
      const b = await account();
      const before = (await sessions.get(u.sid))!;
      const leg = await reauthLeg(u, { sub: b.sub });
      expect(leg.res.statusCode).toBe(400);
      expectReauthPage(leg.res, 400, 'The confirmation could not be completed.');
      expect(await failedAudits(u.userId, 'identity_mismatch')).toBe(1);
      expect(await markOf(u.ref)).toBe(0);
      expect(await markOf(b.ref)).toBe(0);
      const after = (await sessions.get(u.sid))!;
      expect([after.authTime, after.amr]).toEqual([before.authTime, before.amr]);
      const audit = JSON.stringify(
        await auditModel.find({ action: 'AUTH_REAUTH_FAILED', targetId: u.userId }).lean(),
      );
      for (const s of [u.email, b.sub, u.sub, leg.g.state]) expect(audit.includes(s)).toBe(false);
    });

    it('T2-4 an unknown Google sub carrying the user email => refused; no user, no identity, no pending link', async () => {
      const u = await account();
      const counts = async () => [
        await userModel.countDocuments({}),
        await fiModel.countDocuments({}),
        (await redis.keys('fed_link:*')).length,
      ];
      const before = await counts();
      const leg = await reauthLeg(u, { sub: `${RUN}-stranger-${generateToken(4)}` });
      expect(leg.res.statusCode).toBe(400);
      expect(cookieOf(leg.res, 'idp_link')).toBeUndefined();
      expect(await counts()).toEqual(before);
      expect(await failedAudits(u.userId, 'identity_mismatch')).toBe(1);
      expect(await markOf(u.ref)).toBe(0);
    });

    it('T2-5 missing or wrong _csrf => 403, no state created', async () => {
      const u = await account();
      const states = await stateCount();
      for (const payload of [{}, { _csrf: csrfOf('someone-else') }]) {
        const res = await app.inject({
          method: 'POST',
          url: '/auth/google/reauth',
          cookies: { [SESSION_COOKIE]: u.sid },
          payload,
        });
        expect(res.statusCode).toBe(403);
      }
      expect(await stateCount()).toBe(states);
    });

    it('T2-6 no session (anonymous or dead cookie) => 303 /login, no state, never 5xx', async () => {
      const states = await stateCount();
      const anon = generateToken();
      const res = await app.inject({
        method: 'POST',
        url: '/auth/google/reauth',
        cookies: { idp_csrf: anon },
        payload: { _csrf: csrfOf(anon), returnTo: '/account/mfa' },
      });
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe('/login?returnTo=%2Faccount%2Fmfa');
      const dead = generateToken();
      const res2 = await reauthStart(dead, { returnTo: '//evil.example' });
      expect(res2.res.statusCode).toBe(303);
      expect(res2.res.headers.location).toBe('/login?returnTo=%2Faccount%2Fsessions');
      expect(await stateCount()).toBe(states);
    });

    it('T2-7 an account WITH a password (and a Google identity) => refused, no state; its page keeps the password field', async () => {
      const u = await account({ password: 'local password 123' });
      const p = await page(u.sid);
      expect(p.body).toContain('Enter your current password to sign out a session');
      expect(p.body).not.toContain('/auth/google/reauth');
      const states = await stateCount();
      const s = await reauthStart(u.sid);
      expect(s.res.statusCode).toBe(400);
      expectReauthPage(s.res, 400, 'This confirmation is not available for this account.');
      expect(await stateCount()).toBe(states);
    });

    it('T2-8 GitHub => reauth_required; no Google identity or Google disabled => no button, refused, no state', async () => {
      const u = await account();
      const states = await stateCount();
      const gh = await reauthStart(u.sid, {}, 'github');
      expect(gh.res.statusCode).toBe(400);
      expectReauthPage(gh.res, 400, 'The provider did not confirm a fresh sign-in.');

      const ghOnly = await account({ google: false });
      const p = await page(ghOnly.sid);
      expect(p.body).not.toContain('/auth/google/reauth');
      expect(p.body).toContain('href="/forgot"');
      expect(p.headers['content-security-policy']).toBeUndefined();
      expect((await reauthStart(ghOnly.sid)).res.statusCode).toBe(400);

      registry.google.enabled = false;
      expect((await page(u.sid)).body).not.toContain('/auth/google/reauth');
      expect((await reauthStart(u.sid)).res.statusCode).toBe(404);
      expect(await stateCount()).toBe(states);
    });

    it('T2-9 returnTo: only the exact /account/sessions or /account/mfa; anything else => /account/sessions; the callback query is ignored', async () => {
      const u = await account();
      expect((await reauthLeg(u, { returnTo: '/account/mfa' })).res.headers.location).toBe(
        '/account/mfa',
      );
      for (const returnTo of [
        '//evil.example',
        'https://evil.example',
        '/authorize?request_id=x',
        '/account/sessions/../x',
        '/account/apps',
        '/account/sessions?x=1',
      ]) {
        expect([returnTo, (await reauthLeg(u, { returnTo })).res.headers.location]).toEqual([
          returnTo,
          '/account/sessions',
        ]);
      }
      const s = await reauthStart(u.sid, { returnTo: '/account/mfa' });
      const g = grant('google', s.location!, { claims: { sub: u.sub, auth_time: nowSec() } });
      const res = await callback(
        'google',
        { ...g, returnTo: 'https://evil.example' },
        { idp_fed: s.fed!, [SESSION_COOKIE]: u.sid },
      );
      expect(res.headers.location).toBe('/account/mfa');
    });

    it('T2-10 state replay => 400; missing or foreign idp_fed => 400 and the state is burnt', async () => {
      const u = await account();
      const leg = await reauthLeg(u);
      expect(leg.res.statusCode).toBe(302);
      const replay = await callback('google', leg.g, { idp_fed: leg.fed, [SESSION_COOKIE]: u.sid });
      expect(replay.statusCode).toBe(400);
      for (const fed of [undefined, generateToken()]) {
        const v = await account();
        const s = await reauthStart(v.sid);
        const g = grant('google', s.location!, { claims: { sub: v.sub, auth_time: nowSec() } });
        const res = await callback('google', g, {
          ...(fed ? { idp_fed: fed } : {}),
          [SESSION_COOKIE]: v.sid,
        });
        expect(res.statusCode).toBe(400);
        expect(await markOf(v.ref)).toBe(0);
        const again = await callback('google', g, { idp_fed: s.fed!, [SESSION_COOKIE]: v.sid });
        expect(again.statusCode).toBe(400);
        expect(await markOf(v.ref)).toBe(0);
      }
    });

    it('T2-11 callback carrying ANOTHER session (other user signed in in this browser) => session_mismatch, no mark for anyone', async () => {
      const u = await account();
      const b = await account();
      const leg = await reauthLeg(u, { cookies: { [SESSION_COOKIE]: b.sid } });
      expect(leg.res.statusCode).toBe(400);
      expect(await failedAudits(u.userId, 'session_mismatch')).toBe(1);
      expect(await markOf(u.ref)).toBe(0);
      expect(await markOf(b.ref)).toBe(0);
      const noCookie = await account();
      const s = await reauthStart(noCookie.sid);
      const g = grant('google', s.location!, {
        claims: { sub: noCookie.sub, auth_time: nowSec() },
      });
      expect((await callback('google', g, { idp_fed: s.fed! })).statusCode).toBe(400);
      expect(await failedAudits(noCookie.userId, 'session_mismatch')).toBe(1);
    });

    it('T2-11b (tester) callback carrying a SIBLING session of the SAME user => session_mismatch (sessionRef binding), no mark for either', async () => {
      const u = await account();
      const sibling = await sessions.create(u.userId, DEFAULT_TENANT_ID, {
        amr: ['fed'],
        authTime: Date.now() - STALE_MS,
      });
      const leg = await reauthLeg(u, { cookies: { [SESSION_COOKIE]: sibling.id } });
      expect(leg.res.statusCode).toBe(400);
      expect(await failedAudits(u.userId, 'session_mismatch')).toBe(1);
      expect(await markOf(u.ref)).toBe(0);
      expect(await markOf(sibling.session.ref)).toBe(0);
      expect((await revokeOthers(sibling.id)).statusCode).toBe(400);
    });

    it('T2-12 the session is revoked between start and callback => session_mismatch, no mark', async () => {
      const u = await account();
      const leg = await reauthLeg(u, { before: () => sessions.revoke(u.sid) });
      expect(leg.res.statusCode).toBe(400);
      expect(await failedAudits(u.userId, 'session_mismatch')).toBe(1);
      expect(await markOf(u.ref)).toBe(0);
    });

    it('T2-13 the user is locked between start and callback => 403, locked audit, no mark', async () => {
      const u = await account();
      const leg = await reauthLeg(u, {
        before: () => users.updateStatus(u.userId, { lockedUntil: new Date(Date.now() + 60_000) }),
      });
      expectReauthPage(leg.res, 403, 'Sign-in is not possible for this account.');
      expect(await failedAudits(u.userId, 'locked')).toBe(1);
      expect(await markOf(u.ref)).toBe(0);
    });

    it('T2-14 the mark lives <= 300 s and only for THIS session; once gone the confirmation is needed again', async () => {
      const u = await account();
      expect((await reauthLeg(u)).res.statusCode).toBe(302);
      const ttl = await redis.pttl(`sess_reauth:${u.ref}`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(300_000);
      const sibling = await sessions.create(u.userId, DEFAULT_TENANT_ID, {
        amr: ['fed'],
        authTime: Date.now() - STALE_MS,
      });
      expect((await page(sibling.id)).body).toContain('/auth/google/reauth');
      expect((await revokeOthers(sibling.id)).statusCode).toBe(400);
      await redis.del(`sess_reauth:${u.ref}`);
      expect((await page(u.sid)).body).toContain('/auth/google/reauth');
      expect((await revokeOthers(u.sid)).statusCode).toBe(400);
    });

    it('T2-15 the mark never satisfies an RP max_age: /authorize max_age=60 on that session => /login', async () => {
      const u = await account();
      expect((await reauthLeg(u)).res.statusCode).toBe(302);
      expect(await markOf(u.ref)).toBe(1);
      await rpAuthorize({ max_age: '60' }, u.sid);
    });

    it('T2-16 Google-only user with MFA: button on /account/mfa; mark + code => turned off; mark without a code => 400', async () => {
      const u = await account();
      expect(
        (
          await moduleRef
            .get(MfaService)
            .enroll(u.userId, SEED, totpStep(Date.now()) - 10, generateRecoveryCodes())
        ).ok,
      ).toBe(true);
      const disable = (code?: string) =>
        app.inject({
          method: 'POST',
          url: '/account/mfa/disable',
          cookies: { [SESSION_COOKIE]: u.sid },
          payload: { _csrf: csrfOf(u.sid), ...(code ? { code } : {}) },
        });
      const p = await page(u.sid, '/account/mfa');
      expect(p.body).toContain('action="/auth/google/reauth"');
      expect(p.body).toContain('name="returnTo" value="/account/mfa"');
      expect(p.headers['content-security-policy']).toBe(buildCsp({ formAction: [googleOrigin()] }));
      expect((await disable(totpAt(SEED, totpStep(Date.now())))).statusCode).toBe(400);
      expect(await moduleRef.get(MfaService).state(u.userId)).toMatchObject({ enrolled: true });

      expect((await reauthLeg(u, { returnTo: '/account/mfa' })).res.headers.location).toBe(
        '/account/mfa',
      );
      const noCode = await disable();
      expect(noCode.statusCode).toBe(400);
      expect(noCode.body).toContain('Enter a code');
      const off = await disable(totpAt(SEED, totpStep(Date.now())));
      expect(off.statusCode).toBe(200);
      expect(off.body).toContain('Two-step verification is off');
      expect(await moduleRef.get(MfaService).state(u.userId)).toMatchObject({ enrolled: false });
    });

    it('T2-17 Redis failing to write the mark => 500, no fake success, no mark', async () => {
      const u = await account();
      jest.spyOn(sessions, 'markReauthenticated').mockRejectedValueOnce(new Error('redis down'));
      const leg = await reauthLeg(u);
      expect(leg.res.statusCode).toBe(500);
      expect(leg.res.headers.location).toBeUndefined();
      expect(await markOf(u.ref)).toBe(0);
    });

    it('T2-18 Google answers error=access_denied => page back to the account page, never /login?returnTo=/authorize', async () => {
      const u = await account();
      const s = await reauthStart(u.sid);
      const res = await callback(
        'google',
        { state: s.location!.searchParams.get('state')!, error: 'access_denied' },
        { idp_fed: s.fed!, [SESSION_COOKIE]: u.sid },
      );
      expectReauthPage(res, 400, 'The confirmation with the provider was cancelled.');
      expect(await markOf(u.ref)).toBe(0);
    });
  });

  // ------------------------------------------------------------------ run 33 T4' (DEBT-190a, DEBT-191)
  describe('provisioning compensation + provider fetch limits (F15, F16)', () => {
    it.each([
      ['link', FederatedIdentityService.prototype],
      ['addMembership', UserTenantService.prototype],
    ] as const)(
      'DEBT-182: %s failing (not a duplicate) => original error propagates, nothing provisioned (one transaction)',
      async (method, proto) => {
        const sub = `${RUN}-tx-${method}`;
        const s = await start('google', (await rpAuthorize()).requestId);
        const g = grant('google', s.location!, { claims: { sub } });
        jest
          .spyOn(proto as unknown as Record<string, () => Promise<unknown>>, method)
          .mockRejectedValueOnce(new Error(`ORIGINAL-${method}-failure`));
        // DEBT-528 (run 79 tester): read the id of the user created INSIDE the aborted transaction
        // (pass-through spy) so the membership count targets it, plus whole-collection totals.
        const created = jest.spyOn(UserService.prototype, 'create');
        const totals = async () => ({
          users: await userModel.countDocuments({}),
          memberships: await utModel.countDocuments({}),
          identities: await fiModel.countDocuments({}),
        });
        const before = await totals();
        try {
          await expect(
            moduleRef.get(FederationService).callback('google', g, { binding: s.fed }, {}),
          ).rejects.toThrow(`ORIGINAL-${method}-failure`);
          expect(created).toHaveBeenCalledTimes(1);
          const { sub: userId } = (await created.mock.results[0].value) as { sub: string };
          const email = `${sub}@example.com`;
          expect(await userModel.countDocuments({ email })).toBe(0);
          expect(await userModel.countDocuments({ _id: userId })).toBe(0);
          expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
          expect(await utModel.countDocuments({ userId })).toBe(0);
          expect(await totals()).toEqual(before);
        } finally {
          created.mockRestore();
        }
      },
    );

    it('DEBT-530: COMMIT failing (not labelled transient) => original error propagates, nothing provisioned (FI inside the transaction too)', async () => {
      const sub = `${RUN}-tx-commit`;
      const s = await start('google', (await rpAuthorize()).requestId);
      const g = grant('google', s.location!, { claims: { sub } });
      const commit = jest
        .spyOn(mongoose.mongo.ClientSession.prototype, 'commitTransaction')
        // A driver error WITHOUT labels (a plain Error breaks withTransaction's `hasErrorLabel`):
        // not transient, not unknown-commit-result => withTransaction gives up and rethrows it.
        .mockRejectedValueOnce(
          new mongoose.mongo.MongoServerError({ message: 'ORIGINAL-commit-failure' }),
        );
      const created = jest.spyOn(UserService.prototype, 'create');
      const totals = async () => ({
        users: await userModel.countDocuments({}),
        memberships: await utModel.countDocuments({}),
        identities: await fiModel.countDocuments({}),
      });
      const before = await totals();
      try {
        await expect(
          moduleRef.get(FederationService).callback('google', g, { binding: s.fed }, {}),
        ).rejects.toThrow('ORIGINAL-commit-failure');
        // Guard against a false green: the driver really went through the public commit method.
        expect(commit).toHaveBeenCalled();
        expect(created).toHaveBeenCalledTimes(1);
        const { sub: userId } = (await created.mock.results[0].value) as { sub: string };
        expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
        expect(await userModel.countDocuments({ _id: userId })).toBe(0);
        expect(await utModel.countDocuments({ userId })).toBe(0);
        expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
        expect(await totals()).toEqual(before);
      } finally {
        commit.mockRestore();
        created.mockRestore();
      }
    });

    it('F16: an 8 MB streamed token body => 502 and the IdP stops reading early (socket closed)', async () => {
      let written = 0;
      let closed = false;
      mock.raw = (path, res) => {
        if (path !== '/g/token') return false;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.on('close', () => (closed = true));
        const chunk = Buffer.alloc(64 * 1024, 0x41);
        void (async () => {
          res.write('{"x":"');
          for (let i = 0; i < 128 && !closed; i++) {
            written += chunk.length;
            if (!res.write(chunk)) {
              await new Promise((r) => {
                res.once('drain', r);
                res.once('close', r);
              });
            }
          }
          if (!closed) res.end('"}');
        })();
        return true;
      };
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-cap` },
      });
      expect(res.statusCode).toBe(502);
      expectNoSession(res);
      for (let i = 0; i < 50 && !closed; i++) await new Promise((r) => setTimeout(r, 20));
      expect(closed).toBe(true);
      expect(written).toBeLessThan(8 * 1024 * 1024);
    });

    it('F16: a valid token response just under 64 KB still signs in', async () => {
      mock.tokenPad = 60 * 1024;
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-undercap` },
      });
      expect(res.statusCode).toBe(302);
    });

    it('F16: remote JWKS refusing connections (ECONNREFUSED) => 502, no session, no user', async () => {
      const probe = createServer();
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
      const port = (probe.address() as AddressInfo).port;
      await new Promise((r) => probe.close(r));
      const original = registry.google.jwks;
      registry.google.jwks = createRemoteJWKSet(new URL(`http://127.0.0.1:${port}/certs`), {
        timeoutDuration: 500,
      });
      try {
        const sub = `${RUN}-jwks-refused`;
        const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub },
        });
        expect(res.statusCode).toBe(502);
        expectNoSession(res);
        expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
      } finally {
        registry.google.jwks = original;
      }
    });

    // run 59 (DEBT-197): the JWKS endpoint answers, but with a provider fault (non-200 / non-JSON)
    // => 502 provider_unavailable, never 400; no session, no user, no link.
    it.each([
      ['503', 503, '{"error":"unavailable"}'],
      ['200 broken JSON', 200, 'not json'],
    ])(
      'DEBT-197: remote JWKS %s => 502, no session, no user, no link',
      async (label, status, body) => {
        const jwksServer = createServer((_req, r) => {
          r.writeHead(status, { 'content-type': 'application/json' });
          r.end(body);
        });
        await new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r));
        const port = (jwksServer.address() as AddressInfo).port;
        const original = registry.google.jwks;
        registry.google.jwks = createRemoteJWKSet(new URL(`http://127.0.0.1:${port}/certs`), {
          timeoutDuration: 500,
        });
        try {
          const sub = `${RUN}-jwks-${label.replace(/\W+/g, '-')}`;
          const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
            claims: { sub },
          });
          expect(res.statusCode).toBe(502);
          expectNoSession(res);
          expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
          expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
        } finally {
          registry.google.jwks = original;
          await new Promise((r) => jwksServer.close(r));
        }
      },
    );
  });

  // ------------------------------------------------------------------ run 59 tester (DEBT-197)
  // A REAL remote JWKS (`createRemoteJWKSet` on a 127.0.0.1 server) behind the full callback: every
  // provider-side JWKS fault => 502, every token-side fault => 400 (never lifted to 502), and in both
  // cases no session, no user, no link; the provider body never reaches the page or the audit trail.
  describe('run 59 tester: remote Google JWKS classification (DEBT-197)', () => {
    const MARK = `MOCK-JWKS-MARK-${RUN}`;
    let publicJwk: JWK;

    beforeAll(async () => {
      const { d, p, q, dp, dq, qi, ...pub } = await exportJWK(googleKey as never);
      void [d, p, q, dp, dq, qi];
      publicJwk = { ...pub, kid: 'mock-k1', alg: 'RS256' } as JWK;
    });

    /** Serve `handler` as the Google JWKS for one login; returns the callback response. */
    async function withRemoteJwks(
      label: string,
      handler: (res: import('node:http').ServerResponse) => void,
    ) {
      const jwksServer = createServer((_req, r) => handler(r));
      await new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', r));
      const port = (jwksServer.address() as AddressInfo).port;
      const original = registry.google.jwks;
      registry.google.jwks = createRemoteJWKSet(new URL(`http://127.0.0.1:${port}/certs`), {
        timeoutDuration: 300,
      });
      const sub = `${RUN}-t59-${label}`;
      try {
        const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub },
        });
        return { res, sub };
      } finally {
        registry.google.jwks = original;
        jwksServer.closeAllConnections();
        await new Promise((r) => jwksServer.close(r));
      }
    }
    const json = (status: number, body: string) => (r: import('node:http').ServerResponse) => {
      r.writeHead(status, { 'content-type': 'application/json' });
      r.end(body);
    };

    async function expectNothingCreated(res: Res, sub: string) {
      expectNoSession(res);
      expect(cookieOf(res, 'idp_link')).toBeUndefined();
      expect(res.body).not.toContain(MARK);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
      expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
      expect(JSON.stringify(await auditModel.find({}).lean())).not.toContain(MARK);
    }

    it('control: healthy remote JWKS + valid token => signs in (302), so the negatives below are real', async () => {
      const { res } = await withRemoteJwks('ok', json(200, JSON.stringify({ keys: [publicJwk] })));
      expect(res.statusCode).toBe(302);
    });

    it.each([
      ['503', json(503, JSON.stringify({ error: MARK }))],
      ['500-html', json(500, `<html>${MARK}</html>`)],
      ['200-not-json', json(200, `not json ${MARK}`)],
      ['200-keys-string', json(200, JSON.stringify({ keys: 'x', mark: MARK }))],
      ['200-keys-missing', json(200, JSON.stringify({ mark: MARK }))],
      ['200-json-array', json(200, JSON.stringify([MARK]))],
      ['timeout', () => undefined], // never answers: jose ERR_JWKS_TIMEOUT
    ] as const)('provider JWKS fault %s => 502, nothing created', async (label, handler) => {
      const { res, sub } = await withRemoteJwks(label, handler);
      expect(res.statusCode).toBe(502);
      expect(res.body).toContain('The sign-in provider is unavailable');
      await expectNothingCreated(res, sub);
    });

    it('JWKS publishing a PRIVATE key (ERR_JWKS_INVALID) => 502, nothing created', async () => {
      const priv = { ...(await exportJWK(googleKey as never)), kid: 'mock-k1', alg: 'RS256' };
      const { res, sub } = await withRemoteJwks(
        'private',
        json(200, JSON.stringify({ keys: [priv] })),
      );
      expect(res.statusCode).toBe(502);
      await expectNothingCreated(res, sub);
    });

    it.each([
      ['other-key-same-kid', 'mock-k1'],
      ['unknown-kid', 'some-other-kid'],
    ])(
      'token fault %s on a healthy JWKS => 400 invalid_identity (never 502), nothing created',
      async (label, kid) => {
        const other = await generateKeyPair('RS256');
        const jwk = { ...(await exportJWK(other.publicKey)), kid, alg: 'RS256' };
        const { res, sub } = await withRemoteJwks(
          label,
          json(200, JSON.stringify({ keys: [jwk] })),
        );
        expect(res.statusCode).toBe(400);
        expect(res.body).toContain('The sign-in could not be verified');
        await expectNothingCreated(res, sub);
      },
    );

    it('DEBT-445: an EMPTY key set ({"keys":[]}) is a provider fault => 502, nothing created', async () => {
      const { res, sub } = await withRemoteJwks('empty', json(200, JSON.stringify({ keys: [] })));
      expect(res.statusCode).toBe(502);
      expect(res.body).toContain('The sign-in provider is unavailable');
      await expectNothingCreated(res, sub);
    });
  });

  // ------------------------------------------------------------------ tester risk matrix (run 32)
  describe('tester risk matrix (run 32)', () => {
    const now = () => Math.floor(Date.now() / 1000);

    it('state: N concurrent callbacks with the same state+code => exactly 1 session (atomic consume)', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-conc-replay` } });
      const results = await Promise.all(
        Array.from({ length: 6 }, () => callback('google', g, { idp_fed: s.fed! })),
      );
      expect(results.filter((r) => r.statusCode === 302)).toHaveLength(1);
      for (const r of results.filter((x) => x.statusCode !== 302)) {
        expect(r.statusCode).toBe(400);
        expectNoSession(r);
      }
      expect(await fiModel.countDocuments({ providerId: `${RUN}-conc-replay` })).toBe(1);
    });

    it('state: duplicated `state` query params => 400, no session (arrays ignored)', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-dupstate` } });
      const res = await app.inject({
        method: 'GET',
        url: `/auth/google/callback?state=${g.state}&state=${g.state}&code=${g.code}`,
        cookies: { idp_fed: s.fed! },
      });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
    });

    it('state: idp_fed of ANOTHER browser that also has a live leg => 400 (binding is per state)', async () => {
      const a = await start('google', (await rpAuthorize()).requestId);
      const b = await start('google', (await rpAuthorize()).requestId);
      expect(b.fed).not.toBe(a.fed);
      const g = grant('google', a.location!, { claims: { sub: `${RUN}-othertab` } });
      const res = await callback('google', g, { idp_fed: b.fed! });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
      expect(await fiModel.countDocuments({ providerId: `${RUN}-othertab` })).toBe(0);
    });

    it('provider error + code together => denied page, no session; error with a replayed state => 400', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-errcode` } });
      const res = await callback('google', { ...g, error: 'access_denied' }, { idp_fed: s.fed! });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
      expect(res.body).toContain('/login?returnTo=');
      const again = await callback('google', { state: g.state, error: 'x' }, { idp_fed: s.fed! });
      expect(again.statusCode).toBe(400);
      expect(again.body).not.toContain('/login?returnTo=');
      expect(await fiModel.countDocuments({ providerId: `${RUN}-errcode` })).toBe(0);
    });

    it('provider 3xx on the token endpoint is never followed (redirect:error) => 502, no session', async () => {
      mock.raw = (path, res) => {
        if (path !== '/g/token') return false;
        res.writeHead(302, { location: '/g/token-evil' });
        res.end();
        return true;
      };
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-3xx` },
      });
      expect(res.statusCode).toBe(502);
      expectNoSession(res);
      expect(mock.hits).toContain('/g/token');
      expect(mock.hits).not.toContain('/g/token-evil');
    });

    it('GitHub API 3xx (/user) => 502, the redirect target is never contacted', async () => {
      mock.raw = (path, res) => {
        if (path !== '/gh/user') return false;
        res.writeHead(307, { location: '/gh/user-evil' });
        res.end();
        return true;
      };
      const id = 600_000 + Math.floor(Math.random() * 100_000);
      const { res } = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id, emails: [{ email: `${RUN}-gh3xx@example.com`, primary: true, verified: true }] },
      });
      expect(res.statusCode).toBe(502);
      expectNoSession(res);
      expect(mock.hits).toContain('/gh/user');
      expect(mock.hits).not.toContain('/gh/user-evil');
      expect(await fiModel.countDocuments({ provider: 'github', providerId: String(id) })).toBe(0);
    });

    it('oversized (8 MB) non-JSON token response => 502, no session, body not echoed', async () => {
      const junk = 'A'.repeat(8 * 1024 * 1024);
      mock.raw = (path, res) => {
        if (path !== '/g/token') return false;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(junk);
        return true;
      };
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-big` },
      });
      expect(res.statusCode).toBe(502);
      expectNoSession(res);
      expect(res.body).not.toContain('AAAAAAAA');
    });

    it('GitHub /user/emails returns an object (not an array) or [] => no account created', async () => {
      const id1 = 500_000 + Math.floor(Math.random() * 100_000);
      const r1 = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id: id1, emails: { email: `${RUN}-obj@example.com` } as unknown as unknown[] },
      });
      expect(r1.res.statusCode).toBe(502);
      expectNoSession(r1.res);
      const id2 = id1 + 1;
      const r2 = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id: id2, emails: [] },
      });
      expect(r2.res.statusCode).toBe(400);
      expectNoSession(r2.res);
      expect(
        await fiModel.countDocuments({
          provider: 'github',
          providerId: { $in: [String(id1), String(id2)] },
        }),
      ).toBe(0);
    });

    it('Google JWKS unavailable (non-timeout network error) => 502 fail-closed (no session, no user) (DEBT-191)', async () => {
      const original = registry.google.jwks;
      registry.google.jwks = (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof original;
      try {
        const sub = `${RUN}-jwksdown`;
        const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub },
        });
        expect(res.statusCode).toBe(502);
        expectNoSession(res);
        expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
      } finally {
        registry.google.jwks = original;
      }
    });

    it('Google ID token: attacker nonce / look-alike iss at the full callback => 400, nothing created', async () => {
      const cases: [string, Record<string, unknown>][] = [
        // `exp`/`iat` are not controllable here (the mock signer always sets them): unit spec covers.
        ['nonce', { nonce: 'attacker-nonce' }],
        ['iss', { iss: 'https://accounts.google.com.evil.example' }],
      ];
      for (const [label, claims] of cases) {
        const sub = `${RUN}-idt-${label}`;
        const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub, ...claims },
        });
        expect(res.statusCode).toBe(400);
        expectNoSession(res);
        expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
      }
    });

    it('email match is case-insensitive and also applies to an UNVERIFIED local account (pending link only, no FI)', async () => {
      const lower = `${RUN}-case@example.com`;
      const local = await users.create({ email: lower, password: 'local password 123' });
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: `${RUN}-case`, email: lower.toUpperCase() },
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/auth/link');
      expect(cookieOf(res, SESSION_COOKIE)).toBeUndefined();
      expect(await fiModel.countDocuments({ userId: local.sub })).toBe(0);
      expect(await fiModel.countDocuments({ providerId: `${RUN}-case` })).toBe(0);
      expect(await userModel.countDocuments({ email: lower })).toBe(1);
      expect((await userModel.findOne({ email: lower }).lean())?.emailVerifiedAt).toBeUndefined();
    });

    it('cross-provider: same numeric id at Google and GitHub => two distinct accounts; GitHub with a Google-provisioned email => pending link, no FI (no auto-link)', async () => {
      const id = 400_000 + Math.floor(Math.random() * 100_000);
      const gEmail = `${RUN}-xp-g@example.com`;
      const g = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub: String(id), email: gEmail },
      });
      expect(g.res.statusCode).toBe(302);
      const gh = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id, emails: [{ email: `${RUN}-xp-gh@example.com`, primary: true, verified: true }] },
      });
      expect(gh.res.statusCode).toBe(302);
      const gUser = (await sessions.get(cookieOf(g.res, SESSION_COOKIE)!.value))!.userId;
      const ghUser = (await sessions.get(cookieOf(gh.res, SESSION_COOKIE)!.value))!.userId;
      expect(ghUser).not.toBe(gUser);

      const conflict = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id: id + 1, emails: [{ email: gEmail, primary: true, verified: true }] },
      });
      expect(conflict.res.statusCode).toBe(302);
      expect(conflict.res.headers.location).toBe('/auth/link');
      expect(cookieOf(conflict.res, SESSION_COOKIE)).toBeUndefined();
      expect(await fiModel.countDocuments({ provider: 'github', providerId: String(id + 1) })).toBe(
        0,
      );
      const gDoc = await userModel.findOne({ email: gEmail }).lean();
      expect(await fiModel.countDocuments({ userId: gDoc!._id })).toBe(1);
    });

    it('FI whose user was deleted => 400, never silently re-provisioned', async () => {
      const sub = `${RUN}-orphanfi`;
      const first = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      expect(first.res.statusCode).toBe(302);
      await userModel.deleteOne({ email: `${sub}@example.com` });
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      expect(res.statusCode).toBe(400);
      expectNoSession(res);
      expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
    });

    it('brute-force lock (lockedUntil in the near future) also blocks federated login', async () => {
      const sub = `${RUN}-bflock`;
      const first = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      const uid = (await sessions.get(cookieOf(first.res, SESSION_COOKIE)!.value))!.userId;
      await users.updateStatus(uid, { lockedUntil: new Date(Date.now() + 10 * 60_000) });
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      expect(res.statusCode).toBe(403);
      expectNoSession(res);
    });

    it('dependency failure: Redis state store throws => 500 first-party, no session, no redirect', async () => {
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub: `${RUN}-redisdown` } });
      jest
        .spyOn(FederationStateStore.prototype, 'consume')
        .mockRejectedValueOnce(new Error('redis down'));
      const res = await callback('google', g, { idp_fed: s.fed! });
      expect(res.statusCode).toBe(500);
      expectNoSession(res);
      expect(res.body).not.toContain('redis down');
    });

    it('dependency failure: Mongo FI lookup throws => 500, no session, no user (not masked)', async () => {
      const sub = `${RUN}-mongodown`;
      const { requestId } = await rpAuthorize();
      const s = await start('google', requestId);
      const g = grant('google', s.location!, { claims: { sub } });
      jest
        .spyOn(FederatedIdentityService.prototype, 'findByProvider')
        .mockRejectedValueOnce(new Error('mongo down'));
      const res = await callback('google', g, { idp_fed: s.fed! });
      expect(res.statusCode).toBe(500);
      expectNoSession(res);
      expect(res.body).not.toContain('mongo down');
      expect(await userModel.countDocuments({ email: `${sub}@example.com` })).toBe(0);
    });

    it('max_age=0 WITH a live IdP session => reauth leg: Google gets max_age=0 + stale auth_time refused, GitHub refused', async () => {
      const sub = `${RUN}-maxage-sess`;
      const first = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub },
      });
      const sid = cookieOf(first.res, SESSION_COOKIE)!.value;
      const { requestId } = await rpAuthorize({ max_age: '0' }, sid);
      const s = await start('google', requestId);
      expect(s.location!.searchParams.get('max_age')).toBe('0');
      const stale = grant('google', s.location!, { claims: { sub, auth_time: now() - 86400 } });
      const refused = await callback('google', stale, { idp_fed: s.fed! });
      expect(refused.statusCode).toBe(400);
      expectNoSession(refused);
      expect((await start('github', requestId)).res.statusCode).toBe(400);
    });

    it('DEBT-189 closed (run 33): max_age WITHOUT an IdP session is forwarded; a 30-day-old Google auth is refused', async () => {
      const sub = `${RUN}-debt189`;
      for (const maxAge of ['60', '0']) {
        const { requestId } = await rpAuthorize({ max_age: maxAge });
        const s = await start('google', requestId);
        expect(s.location!.searchParams.get('max_age')).not.toBeNull();
        const old = grant('google', s.location!, {
          claims: { sub, auth_time: now() - 30 * 86400 },
        });
        const cb = await callback('google', old, { idp_fed: s.fed! });
        expect(cb.statusCode).toBe(400);
        expectNoSession(cb);
      }
    });
  });

  // ------------------------------------------------------------------ cross-tenant (run 35 tester)
  // DEBT-212 + senior nit 1: the real login legs (password form and federated Google) into an RP of
  // ANOTHER tenant. The user only ever holds `default-tenant` (Q35.2: never auto-granted), so the
  // resume after login must end in access_denied at the RP with the original state and no code.
  describe('cross-tenant RP after a real login (run 35, DEBT-116/212, MT1)', () => {
    const CLIENT_B = `${RUN}-spa-b`;

    beforeAll(async () => {
      await moduleRef.get(ClientService).create({
        clientId: CLIENT_B,
        clientType: 'public',
        tokenEndpointAuthMethod: 'none',
        redirectUris: [REDIRECT],
        allowedResources: ['api'],
        scopes: ['openid', 'api.read'],
        tenantId: 'tenant-B',
      });
    });

    const codeCount = async () => (await redis.keys('authz_code:*')).length;

    const expectDeniedAtRp = (res: { statusCode: number; headers: Record<string, unknown> }) => {
      expect(res.statusCode).toBe(302);
      const rp = new URL(res.headers.location as string);
      expect(rp.origin + rp.pathname).toBe(REDIRECT);
      expect(rp.searchParams.get('error')).toBe('access_denied');
      expect(rp.searchParams.get('state')).toBe(RP_STATE);
      expect(rp.searchParams.get('iss')).toBe(ISSUER);
      expect(rp.searchParams.get('code')).toBeNull();
      expect(rp.href).not.toContain('tenant-B');
    };

    async function passwordLogin(email: string, password: string, returnTo: string) {
      const page = await loginPage(returnTo);
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      const res = await app.inject({
        method: 'POST',
        url: '/login',
        cookies: { idp_csrf: cookieOf(page, 'idp_csrf')!.value },
        payload: { _csrf: csrf, email, password, returnTo },
      });
      expect(res.statusCode).toBe(303);
      return {
        location: res.headers.location as string,
        sid: cookieOf(res, SESSION_COOKIE)!.value,
      };
    }

    it('password login form => resume => access_denied for a default-tenant-only user, no code, no membership granted', async () => {
      const email = `${RUN}-xt-local@example.com`;
      const local = await users.create({ email, password: 'correct horse battery' });
      await users.verifyEmail(local.sub);
      await moduleRef.get(UserTenantService).addMembership(local.sub, DEFAULT_TENANT_ID);
      const { returnTo } = await rpAuthorize({ client_id: CLIENT_B });
      const { location, sid } = await passwordLogin(email, 'correct horse battery', returnTo);
      expect(location).toBe(returnTo);
      const before = await codeCount();
      expectDeniedAtRp(
        await app.inject({
          method: 'GET',
          url: location,
          cookies: { [SESSION_COOKIE]: sid, ...authzJar },
        }),
      );
      expect(await codeCount()).toBe(before);
      expect(await utModel.countDocuments({ tenantId: 'tenant-B', userId: local.sub })).toBe(0);
      const audit = await auditModel
        .findOne({ action: 'OAUTH_AUTHORIZE', actorId: local.sub, result: 'failure' })
        .lean();
      expect(audit).toMatchObject({
        reason: 'not_member',
        tenantId: 'tenant-B',
        clientId: CLIENT_B,
      });
    });

    it('Google federated (new user) => resume => access_denied; provisioned into default-tenant only', async () => {
      const sub = `${RUN}-xt-g`;
      const { requestId } = await rpAuthorize({ client_id: CLIENT_B });
      const { res } = await socialLogin('google', requestId, { claims: { sub } });
      expect(res.statusCode).toBe(302);
      const sid = cookieOf(res, SESSION_COOKIE)!.value;
      const user = await userModel.findOne({ email: `${sub}@example.com` }).lean();
      expect(user).toBeTruthy();
      const before = await codeCount();
      expectDeniedAtRp(
        await app.inject({
          method: 'GET',
          url: res.headers.location as string,
          cookies: { [SESSION_COOKIE]: sid, ...authzJar },
        }),
      );
      expect(await codeCount()).toBe(before);
      expect(await utModel.countDocuments({ userId: user!._id })).toBe(1);
      expect(await utModel.countDocuments({ userId: user!._id, tenantId: 'tenant-B' })).toBe(0);
      // A fresh /authorize to the same tenant-B RP with the live federated session is refused too.
      expectDeniedAtRp(
        await app.inject({
          method: 'GET',
          url: authorizeQuery({ client_id: CLIENT_B }),
          cookies: { [SESSION_COOKIE]: sid },
        }),
      );
    });

    it('control: a password user who IS an active member of tenant-B resumes to a code at the tenant-B RP', async () => {
      const email = `${RUN}-xt-member@example.com`;
      const member = await users.create({ email, password: 'correct horse battery' });
      await users.verifyEmail(member.sub);
      await moduleRef.get(UserTenantService).addMembership(member.sub, 'tenant-B');
      const { returnTo } = await rpAuthorize({ client_id: CLIENT_B });
      const { location, sid } = await passwordLogin(email, 'correct horse battery', returnTo);
      const rp = await resumeToRp(location, sid);
      expect(rp.origin + rp.pathname).toBe(REDIRECT);
      expect(rp.searchParams.get('code')).toBeTruthy();
      expect(rp.searchParams.get('state')).toBe(RP_STATE);
    });
  });

  // ------------------------------------------------------------------ DEBT-505 (run 74)
  describe('DEBT-505: Secure => __Host-idp_fed / __Host-idp_link with Path=/, old names never read', () => {
    const HOST_FED = '__Host-idp_fed';
    const HOST_LINK = '__Host-idp_link';
    const HOST_SESSION = `__Host-${SESSION_COOKIE}`;
    let secureApp: NestFastifyApplication;

    beforeAll(async () => {
      // Same services and stores as `app`; only the federation controller + cookies run Secure.
      const secureCfg = {
        getOrThrow: (ns: string) =>
          ns === 'session' ? { cookieSecure: true } : cfg.getOrThrow(ns),
      } as unknown as ConfigService;
      const ref = await Test.createTestingModule({
        controllers: [FederationController],
        providers: [
          { provide: FederationService, useValue: moduleRef.get(FederationService) },
          { provide: MfaLoginService, useValue: moduleRef.get(MfaLoginService) },
          { provide: RateLimitService, useValue: moduleRef.get(RateLimitService) },
          { provide: CsrfService, useValue: moduleRef.get(CsrfService) },
          { provide: SessionService, useValue: moduleRef.get(SessionService) },
          { provide: ConfigService, useValue: secureCfg },
          SessionCookie,
          CsrfGuard,
          HtmlExceptionFilter,
        ],
      }).compile();
      secureApp = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
      await secureApp.register(cookie);
      await secureApp.register(view, {
        engine: { eta: new Eta({ views: join(process.cwd(), 'src/views'), autoEscape: true }) },
        root: join(process.cwd(), 'src/views'),
        layout: 'layout.eta',
      });
      secureApp.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
      );
      await secureApp.init();
      await secureApp.getHttpAdapter().getInstance().ready();
    });

    afterAll(async () => {
      if (secureApp) await secureApp.close();
    });

    async function secureStart(requestId: string) {
      const res = await secureApp.inject({
        method: 'GET',
        url: `/auth/google/start?request_id=${encodeURIComponent(requestId)}`,
      });
      expect(res.statusCode).toBe(302);
      return {
        res,
        location: new URL(res.headers.location as string),
        fed: cookieOf(res, HOST_FED)!.value,
      };
    }

    const secureCallback = (query: Record<string, string>, cookies: Record<string, string>) =>
      secureApp.inject({
        method: 'GET',
        url: `/auth/google/callback?${new URLSearchParams(query).toString()}`,
        cookies,
      });

    it('(s1) start sets __Host-idp_fed: Path=/, HttpOnly, Secure, SameSite=Lax, no Domain; never idp_fed', async () => {
      const { requestId } = await rpAuthorize();
      const s = await secureStart(requestId);
      expect(cookieOf(s.res, HOST_FED)).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        path: '/',
        maxAge: 600,
      });
      expect(cookieOf(s.res, HOST_FED)!.domain).toBeUndefined();
      expect(cookieOf(s.res, 'idp_fed')).toBeUndefined();
    });

    it('(s2) callback carrying only the old name idp_fed => 400, state consumed', async () => {
      const { requestId } = await rpAuthorize();
      const s = await secureStart(requestId);
      const g = grant('google', s.location, { claims: { sub: `${RUN}-s2` } });
      const old = await secureCallback(g, { idp_fed: s.fed });
      expect(old.statusCode).toBe(400);
      expect(cookieOf(old, HOST_SESSION)).toBeUndefined();
      expect(old.headers.location).toBeUndefined();
      expect((await secureCallback(g, { [HOST_FED]: s.fed })).statusCode).toBe(400);
      expect(await fiModel.countDocuments({ providerId: `${RUN}-s2` })).toBe(0);
    });

    it('(s3) right __Host-idp_fed + a tossed idp_fed => 302 signed in (the tossed name is ignored)', async () => {
      const { requestId } = await rpAuthorize();
      const s = await secureStart(requestId);
      const g = grant('google', s.location, { claims: { sub: `${RUN}-s3` } });
      const res = await secureCallback(g, { [HOST_FED]: s.fed, idp_fed: generateToken() });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(`/authorize?request_id=${encodeURIComponent(requestId)}`);
      expect(cookieOf(res, HOST_SESSION)?.value).toBeTruthy();
      expect(await fiModel.countDocuments({ providerId: `${RUN}-s3` })).toBe(1);
    });

    it('(s4) link_required => __Host-idp_link Path=/; the old name idp_link => 400; POST clears __Host-idp_link Path=/', async () => {
      const password = 'local password 123';
      const email = `${RUN}-s4@example.com`;
      const local = await users.create({ email, password });
      await users.verifyEmail(local.sub);
      await moduleRef.get(UserTenantService).addMembership(local.sub, DEFAULT_TENANT_ID);
      const { requestId } = await rpAuthorize();
      const s = await secureStart(requestId);
      const g = grant('google', s.location, {
        claims: { sub: `${RUN}-s4`, email, auth_time: Math.floor(Date.now() / 1000) },
      });
      const leg = await secureCallback(g, { [HOST_FED]: s.fed });
      expect(leg.statusCode).toBe(302);
      expect(leg.headers.location).toBe('/auth/link');
      const link = cookieOf(leg, HOST_LINK)!;
      expect(link).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
      expect(link.domain).toBeUndefined();
      expect(cookieOf(leg, 'idp_link')).toBeUndefined();
      // DEBT-198: the binding is extended under its __Host- name (same value), never as idp_fed.
      expect(cookieOf(leg, HOST_FED)).toMatchObject({
        value: s.fed,
        secure: true,
        path: '/',
        maxAge: FED_LINK_TTL_MS / 1000,
      });
      expect(cookieOf(leg, 'idp_fed')).toBeUndefined();

      const linkPage = (cookies: Record<string, string>) =>
        secureApp.inject({ method: 'GET', url: '/auth/link', cookies });
      expect((await linkPage({ idp_link: link.value, [HOST_FED]: s.fed })).statusCode).toBe(400);
      const page = await linkPage({ [HOST_LINK]: link.value, [HOST_FED]: s.fed });
      expect(page.statusCode).toBe(200);
      const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)![1];
      const res = await secureApp.inject({
        method: 'POST',
        url: '/auth/link',
        cookies: {
          [HOST_LINK]: link.value,
          [HOST_FED]: s.fed,
          '__Host-idp_csrf': cookieOf(page, '__Host-idp_csrf')!.value,
        },
        payload: { _csrf: csrf, password },
      });
      expect(res.statusCode).toBe(303);
      expect(cookieOf(res, HOST_LINK)).toMatchObject({ value: '', path: '/' });
      expect(await fiModel.countDocuments({ providerId: `${RUN}-s4`, userId: local.sub })).toBe(1);
    });
  });

  /**
   * Run 84 T1 (D84.1, DEBT-550/556): a provider-verified email outside the narrow grammar never
   * creates or links an account (F5 => `email_unverified`, before any lookup by email); an identity
   * that is ALREADY linked keeps signing in (lookup by providerId only).
   */
  describe('run 84 T1: provider email grammar on new/link (D84.1)', () => {
    const HOSTILE = '"x>attacker@evil.test"@good.test';
    const linkKeys = async () => (await redis.keys('fed_link:*')).length;

    const expectRefused = async (res: Res, providerId: string, email: string) => {
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('verified email address is required');
      expect(res.body).not.toContain('evil.test');
      expect(cookieOf(res, 'idp_link')).toBeUndefined();
      expectNoSession(res);
      expect(await fiModel.countDocuments({ providerId })).toBe(0);
      expect(await userModel.countDocuments({ email })).toBe(0);
    };

    it.each([
      HOSTILE,
      '"a;attacker@evil.test"@good.test',
      'victim%evil.test@good.test',
      'victim@bücher.de',
    ])(
      'Google new identity with verified %j => email_unverified, 0 user, 0 FI, 0 pending link',
      async (email) => {
        const sub = `${RUN}-r84-${generateToken(6)}`;
        const links = await linkKeys();
        const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
          claims: { sub, email, email_verified: true },
        });
        await expectRefused(res, sub, email);
        expect(await linkKeys()).toBe(links);
      },
    );

    it('GitHub new identity with primary+verified quoted email => email_unverified, nothing created', async () => {
      const id = 840_000 + Math.floor(Math.random() * 10_000);
      const { res } = await socialLogin('github', (await rpAuthorize()).requestId, {
        gh: { id, emails: [{ email: HOSTILE, primary: true, verified: true }] },
      });
      await expectRefused(res, String(id), HOSTILE);
    });

    it('legacy local account whose stored email is the same hostile string => no pending link', async () => {
      const email = `"r84-${generateToken(4).toLowerCase()}>attacker@evil.test"@good.test`;
      const local = await users.create({ email, password: 'local password 123' });
      const sub = `${RUN}-r84-link-${generateToken(6)}`;
      const links = await linkKeys();
      const { res } = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub, email, email_verified: true },
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('verified email address is required');
      expect(cookieOf(res, 'idp_link')).toBeUndefined();
      expectNoSession(res);
      expect(await linkKeys()).toBe(links);
      expect(await fiModel.countDocuments({ providerId: sub })).toBe(0);
      expect(await fiModel.countDocuments({ userId: local.sub })).toBe(0);
    });

    it('an ALREADY linked identity still signs in when the provider now sends an email outside the grammar', async () => {
      const sub = `${RUN}-r84-old-${generateToken(6)}`;
      const first = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub, email: `${sub.toLowerCase()}@example.com`, email_verified: true },
      });
      expect(first.res.statusCode).toBe(302);
      const renamed = `"${sub.toLowerCase()}>attacker@evil.test"@good.test`;
      const users0 = await userModel.countDocuments({});
      const again = await socialLogin('google', (await rpAuthorize()).requestId, {
        claims: { sub, email: renamed, email_verified: true },
      });
      expect(again.res.statusCode).toBe(302);
      expect(cookieOf(again.res, SESSION_COOKIE)?.value).toBeTruthy();
      expect(await userModel.countDocuments({})).toBe(users0);
      expect(await userModel.countDocuments({ email: renamed })).toBe(0);
    });
  });
});
