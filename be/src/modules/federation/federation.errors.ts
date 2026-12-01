/**
 * Fixed, non-secret failure codes of the federation leg (B5.1/B5.2, F2/F9). Rendered as a
 * first-party HTML page — never a redirect to the RP, never provider bodies or `err.message`.
 */
export type FederationErrorCode =
  /** Unknown or disabled provider route. */
  | 'not_found'
  /** `request_id` missing/expired or not a login context. */
  | 'context_expired'
  /** IdP `state` missing/expired/replayed, provider mix-up, or binding cookie mismatch. */
  | 'invalid_state'
  /** Provider returned `error` (e.g. `access_denied`). */
  | 'provider_denied'
  /** Network error, timeout, non-2xx, bad JSON or an error body from the provider. */
  | 'provider_unavailable'
  /** ID token / identity failed verification. */
  | 'invalid_identity'
  /** Re-authentication demanded but the provider cannot prove it. */
  | 'reauth_required'
  /** Run 102 (D102.8): provider re-auth of `/account/*` not offered to this account (password / no identity). */
  | 'reauth_unavailable'
  /** Run 102 (D102.10): provider re-auth leg proved another session, identity or user. */
  | 'reauth_failed'
  /** No provider-verified email for a new account. */
  | 'email_unverified'
  /** Account locked (admin or brute-force). */
  | 'account_locked'
  /** Lost a provisioning race and could not recover; the user may simply retry. */
  | 'retry';

export class FederationError extends Error {
  /**
   * DEBT-721: set when the failure belongs to a re-auth leg of `/account/*` (already one of the fixed
   * `reauthReturnTo` pages): the page is rendered in that context with a link back to it.
   */
  constructor(
    readonly code: FederationErrorCode,
    readonly returnTo?: string,
  ) {
    super(`federation: ${code}`);
    this.name = 'FederationError';
  }
}
