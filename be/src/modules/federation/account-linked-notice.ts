import { Logger } from '@nestjs/common';
import { observeBackgroundWriteFailure } from '../../common/metrics/metrics';
import type { UserService } from '../identity/user.service';
import type { Mailer } from '../mailer/mailer';
import { accountLinkedMessage } from '../mailer/templates';
import { PROVIDER_LABELS, type ProviderName } from './providers';

const logger = new Logger('AccountLinkedNotice');

/**
 * Run 104 (D104.2–D104.5, DEBT-719): tell the owner a federated identity was just attached. Called
 * right after `identities.link` resolved (no-MFA `/auth/link` and the MFA ticket), never on
 * provisioning. Fire-and-forget: the recipient is the CURRENT email of `userId` in the DB, and a
 * failure (Mongo, SMTP, full queue) is counted as `auth_mail` and logged with a fixed text only;
 * it never changes the link outcome.
 */
export function sendAccountLinkedNotice(
  users: Pick<UserService, 'findById'>,
  mailer: Mailer,
  issuer: string,
  userId: string,
  provider: ProviderName,
): void {
  const at = new Date().toISOString();
  // Started inside a `then`: even a synchronous throw stays in this chain, never in the caller's.
  void Promise.resolve()
    .then(() => users.findById(userId))
    .then((user) => {
      if (!user) return;
      const url = new URL('/account/sessions', issuer).href;
      return mailer.send(accountLinkedMessage(user.email, PROVIDER_LABELS[provider], at, url));
    })
    .catch(() => {
      observeBackgroundWriteFailure('auth_mail'); // counted before logging (D104.5)
      logger.error('Account linked notice delivery failed');
    })
    .catch(() => undefined);
}
