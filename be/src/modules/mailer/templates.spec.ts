import { describe, expect, it } from '@jest/globals';
import {
  accountLinkedMessage,
  mfaDisabledMessage,
  mfaEnabledMessage,
  mfaLockedMessage,
  mfaRecoveryRegeneratedMessage,
  mfaResetByAdminMessage,
} from './templates';

/** Run 89 T2 (D89.18): the MFA notices carry a fixed text and the account link, never a secret. */
describe('MFA notice mails', () => {
  const URL_ = 'https://idp.example.com/account/mfa';
  it.each([
    ['enabled', mfaEnabledMessage, /turned on/],
    ['disabled', mfaDisabledMessage, /turned off/],
    ['recovery regenerated', mfaRecoveryRegeneratedMessage, /recovery codes/],
    ['reset by an administrator (T4)', mfaResetByAdminMessage, /reset by an administrator/],
    ['authenticator codes blocked (DEBT-640)', mfaLockedMessage, /blocked/],
  ])('%s: subject + link, no code / secret / otpauth', (_n, build, re) => {
    const m = build('u@example.com', '2026-11-12T10:00:00.000Z', URL_);
    expect(m.to).toBe('u@example.com');
    expect(m.subject).toMatch(re);
    expect(m.text).toContain(URL_);
    expect(m.html).toContain(`href="${URL_}"`);
    for (const body of [m.text, m.html]) {
      expect(body).not.toMatch(/otpauth|secret=|[A-Z2-7]{16,}|\b\d{6}\b|[0-9A-Z]{4}-[0-9A-Z]{4}/);
    }
  });
});

/** Run 104 (D104.4, DEBT-719): a new sign-in method was attached; no email, provider id or token. */
describe('accountLinkedMessage', () => {
  const URL_ = 'https://idp.example.com/account/sessions';
  it('fixed subject, provider label, UTC time, sessions link and what to do; no address', () => {
    const m = accountLinkedMessage('u@example.com', 'GitHub', '2026-12-01T10:00:00.000Z', URL_);
    expect(m.to).toBe('u@example.com');
    expect(m.subject).toBe('A new sign-in method was added to your account');
    for (const body of [m.text, m.html]) {
      expect(body).toContain('GitHub');
      expect(body).toContain('2026-12-01T10:00:00.000Z');
      expect(body).toMatch(/reset your password/);
      expect(body).toMatch(/administrator/);
      expect(body).not.toContain('u@example.com');
      expect(body).not.toContain('@');
    }
    expect(m.text).toContain(URL_);
    expect(m.html).toContain(`<a href="${URL_}">`);
  });

  it('escapes every interpolated part in the HTML', () => {
    const m = accountLinkedMessage('u@example.com', '<b>"x"</b>', '<t>', 'https://i/a?x=1&y="2"');
    expect(m.html).not.toMatch(/<b>|<t>|"2"/);
    expect(m.html).toContain('&lt;b&gt;&quot;x&quot;&lt;/b&gt;');
    expect(m.html).toContain('&lt;t&gt;');
    expect(m.html).toContain('href="https://i/a?x=1&amp;y=&quot;2&quot;"');
  });
});
