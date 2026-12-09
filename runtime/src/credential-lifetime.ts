/**
 * What is actually known about a stored token's lifetime.
 *
 * ## Why this lives in the runtime rather than in one client
 *
 * It did live in one client, and the other had the defect this fixes. The CLI
 * classified four outcomes; the VS Code extension carried its own two-valued
 * `tokenExpired`, which returns `false` both for a stated expiry in the future
 * **and for no expiry ever stated** — so its "Atlas memory available" message
 * reported an unknown lifetime as a working one, and it had no pre-lapse
 * warning at all. Two surfaces, one question, two answers.
 *
 * So the classification is shared and both surfaces consume it. The clients
 * keep their own wording; what they must not keep is their own idea of what
 * the record supports.
 *
 * ## Why a boolean was never enough
 *
 * RFC 6749 §5.1 makes `expires_in` only RECOMMENDED, so a server omitting it
 * is legitimate — and the record then cannot distinguish "this token does not
 * expire" from "nobody told us when it does". A boolean collapses them to the
 * favourable reading, permanently. Phase 5 named the family: **a single field
 * carrying two questions, defaulting toward the favourable one.**
 *
 * ## And there is no refresh token, which is what makes the clock matter
 *
 * Measured on 2026-12-02 against the live metadata at
 * `/.well-known/oauth-authorization-server`:
 * `grant_types_supported: ["authorization_code"]`, no `refresh_token`, and no
 * `revocation_endpoint` at all. Nothing renews a token in the background, so a
 * lapse is an interactive sign-in. A surface that mentions the lifetime only
 * on the day it is issued leaves the developer to discover that at the worst
 * possible moment.
 */

/** The fields this reads. Deliberately not the whole credential record. */
export interface TokenLifetimeInput {
  readonly accessToken?: string;
  /** Unix seconds. Present only when the server stated `expires_in`. */
  readonly expiresAt?: number;
}

export type TokenLifetime =
  /** No token at all. */
  | 'absent'
  /** A stated expiry has passed, or is within the skew window. */
  | 'expired'
  /** A stated expiry is still in the future. */
  | 'valid'
  /**
   * A token exists and NO expiry was ever stated.
   *
   * NOT the same as `valid`. The token may work indefinitely or may have
   * stopped working an hour ago, and this record cannot tell — so a caller
   * that needs to act should treat it as usable while SAYING it is unverified,
   * rather than reporting it as valid.
   */
  | 'unstated';

export function tokenLifetime(
  credential: TokenLifetimeInput,
  skewSeconds = 60,
): TokenLifetime {
  if (!credential.accessToken) return 'absent';
  if (credential.expiresAt === undefined) return 'unstated';
  return credential.expiresAt - skewSeconds <= Math.floor(Date.now() / 1000)
    ? 'expired'
    : 'valid';
}

/**
 * Whether a token is KNOWN to be past, or nearly past, its lifetime.
 *
 * A DERIVATION of {@link tokenLifetime}, not a second judgement — which is the
 * whole point of it living here. Both surfaces previously defined their own,
 * and the VS Code copy did its own `expiresAt` arithmetic; one of the two then
 * drifted, because a predicate with no single owner has no single answer.
 *
 * Behaviour is deliberately two-valued: every call site gates an ACTION on it,
 * and flipping `unstated` to "expired" would start refusing tokens that work.
 * Use `tokenLifetime` when the answer will be REPORTED rather than acted on,
 * because this function cannot tell a reader which of its two false cases
 * they are in.
 */
export function tokenExpired(credential: TokenLifetimeInput, skewSeconds = 60): boolean {
  const lifetime = tokenLifetime(credential, skewSeconds);
  return lifetime === 'absent' || lifetime === 'expired';
}

/**
 * Seconds until a STATED expiry, or `undefined` when none was stated.
 *
 * `undefined` rather than `0` or `Infinity`: either number would be a
 * fabricated measurement, and both would render as a lifetime in any caller
 * that formats the result.
 */
export function secondsUntilLapse(credential: TokenLifetimeInput): number | undefined {
  if (credential.expiresAt === undefined) return undefined;
  return credential.expiresAt - Math.floor(Date.now() / 1000);
}

/**
 * How long before a lapse is worth telling someone about.
 *
 * Fourteen days: long enough to act inside a normal working cycle, short
 * enough that it is not advice they learn to scroll past — and then miss in
 * the fortnight it matters.
 */
export const LAPSE_WARNING_SECONDS = 14 * 24 * 3600;

export function lapseIsNear(
  credential: TokenLifetimeInput,
  withinSeconds = LAPSE_WARNING_SECONDS,
): boolean {
  const remaining = secondsUntilLapse(credential);
  // An unstated expiry is NOT near. There is nothing to be near to, and
  // warning about it would turn an absence into a deadline.
  if (remaining === undefined) return false;
  return remaining > 0 && remaining <= withinSeconds;
}

/**
 * A lifetime in the largest unit that still reads as a quantity.
 *
 * Deliberately not always hours: "expires in about 8760h" is technically true
 * and tells a developer nothing about whether they are holding a session or a
 * year-long key.
 */
export function describeLifetime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'immediately';

  // Each branch tests the value it would DISPLAY, not the raw one. Testing
  // the raw value lets 11.99 months pass a `< 12` check and then render as
  // "12 months" — true, and the wrong unit.
  const minutes = seconds / 60;
  if (Math.round(minutes) < 90) return `in about ${Math.round(minutes)} minutes`;

  const hours = seconds / 3600;
  if (Math.round(hours) < 48) return `in about ${Math.round(hours)} hours`;

  const days = seconds / 86_400;
  if (Math.round(days) < 60) return `in about ${Math.round(days)} days`;
  if (Math.round(days / 30.44) < 12) return `in about ${Math.round(days / 30.44)} months`;
  return `in about ${(days / 365.25).toFixed(1)} years`;
}
