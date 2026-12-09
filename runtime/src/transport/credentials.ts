/**
 * Which header carries which kind of credential.
 *
 * ## Why this is a module and not four call sites
 *
 * It was four call sites, and they drifted: five of them sent a developer API
 * key as `Authorization: Bearer`, one sent `X-Api-Key`, and nothing compared
 * them. Production accepts exactly one of those.
 *
 * Measured against `api.eventium.ai` on 2026-11-20, unauthenticated, on a
 * route carrying the same `require_user` dependency as the agent gateway:
 *
 * ```
 * GET /api/api-keys                           -> 401 "Missing bearer token or API key"
 * GET /api/api-keys  -H 'X-Api-Key: garbage'  -> 401 "Invalid API key"
 * GET /api/api-keys  -H 'Authorization: Bearer garbage'
 *                    -> 401 AUTHENTICATION_REQUIRED
 *                       "Bearer compatibility has expired.
 *                        Exchange it through /api/auth/session."
 * ```
 *
 * The three messages say three different things, and the difference is the
 * whole point:
 *
 *  - "Missing bearer token or API key" — `require_user` accepts two KINDS.
 *  - "Invalid API key" — the `X-Api-Key` kind was accepted and the value was
 *    looked up and rejected. That is a working header with a bad value.
 *  - "Bearer compatibility has expired" — the Bearer kind is refused
 *    *as a kind*, before any value is considered.
 *
 * So a developer API key presented as a Bearer token is refused on production
 * no matter how valid it is. Every one of this client's authenticated calls
 * was built that way, which means the agent gateway would have returned 401
 * for a perfectly good key from the moment it deployed — and a 401 is
 * indistinguishable from "deployed and guarded", which is the signal the
 * release was going to be verified by.
 *
 * ## Why the test suite did not catch it
 *
 * Because the fixture was written from this client rather than from the
 * server. `contract/ev-gw-1/local_gateway.py` REQUIRED a Bearer header, so
 * 800-odd green tests confirmed the client agreed with a fixture that agreed
 * with the client. The fixture now refuses Bearer the way production does,
 * which makes it an instrument that can fail rather than a mirror.
 *
 * ## The distinction that matters
 *
 * An OAuth access token is a bearer token and `Authorization: Bearer` is its
 * correct kind — this is not a rule that Bearer is wrong. It is a rule that an
 * API key is not a bearer token. Keeping both kinds in one table makes the
 * choice explicit at every call site instead of implicit in whichever line
 * someone copied.
 *
 * Note for anyone reading this while a sign-in is failing: Bearer
 * compatibility being expired on production means an OAuth token is refused
 * there too, by the same gate. That is a platform state rather than a client
 * defect, and no header choice here works around it.
 *
 * ## The two hosts disagree, and in the direction that punishes portability
 *
 * Measured by Phase 1 at the deployed MCP pin `40a50ac`:
 *
 * | host | X-Api-Key | Bearer | both present |
 * |---|---|---|---|
 * | `api.eventium.ai` | accepted | **refused as a kind** | Bearer **pre-empts** — fails |
 * | `mcp.eventium.ai` | accepted | accepted, same key | X-API-Key **wins** — succeeds |
 *
 * So the obvious portable client — send both and let each host take what it
 * understands — works on MCP and fails on the gateway. That is why
 * `credentials.test.ts` asserts exactly ONE credential header per request
 * rather than asserting the right one is present.
 *
 * MCP's acceptance of Bearer is not a second scheme: `http_server.py` reads
 * `X-API-Key` and falls back to the Bearer value, converging both on one
 * credential before any validation. Which is also why all three credential
 * kinds get a byte-identical refusal there — the uniformity is an
 * implementation property, and was never evidence that a kind was rejected.
 */

/**
 * The kinds of credential this client can present.
 *
 * Deliberately not a boolean. `isApiKey: true` reads fine at the one call site
 * that writes it and tells a reader nothing at the five that pass it through.
 */
export type CredentialKind =
  /** A developer API key from the Portal, `ev_live_…` / `ev_test_…`. */
  | 'api-key'
  /** An OAuth access token from the authorization server. */
  | 'oauth-token';

/**
 * Headers presenting `credential` as `kind`.
 *
 * Returns only the authentication header, so a caller composes it with its own
 * `Accept`/`Content-Type` rather than having them chosen here.
 */
export function authorizationHeaders(
  credential: string,
  kind: CredentialKind,
): Record<string, string> {
  return kind === 'api-key'
    ? { 'X-Api-Key': credential }
    : { Authorization: `Bearer ${credential}` };
}

/**
 * True when a refusal is about the credential's KIND rather than its value.
 *
 * Worth having as a predicate because the remedy is completely different and
 * the status code is identical. A rejected value means sign in again; a
 * refused kind means signing in again produces another credential of the same
 * unusable kind, and the developer needs to be told that rather than sent
 * round the loop.
 *
 * Matches on the server's own sentence. That is a weaker contract than a code
 * and it is what the server offers: the code is `AUTHENTICATION_REQUIRED` for
 * both cases, so the message is the only discriminator available. Written to
 * fail open — an unrecognised message is treated as a value problem, which is
 * the commoner case and the advice that does no harm if wrong.
 */
export function isCredentialKindRefused(message: string): boolean {
  return /compatibility has expired/i.test(message);
}
