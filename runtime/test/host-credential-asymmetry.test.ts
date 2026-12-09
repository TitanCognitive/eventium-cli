/**
 * The two hosts disagree about Bearer ON PURPOSE, and this is the file that
 * makes a "consolidation" of that difference fail.
 *
 * ## The gap this closes
 *
 * The client side is well covered: `credentials.test.ts` pins that an API key
 * goes in `X-Api-Key` and an OAuth token in `Authorization: Bearer`, and
 * `credential-header-census.test.ts` pins that exactly ONE credential header
 * leaves on any request. What was recorded only as PROSE, in the header
 * comment of `transport/credentials.ts`, is the reason those rules exist: the
 * two hosts genuinely behave differently, and the obvious portable client
 * fails on one of them.
 *
 * Prose does not fail. But 🔴 I first wrote here that the existing suite would
 * ACCEPT a client converged onto Bearer, "because the census asserts the COUNT
 * of credential headers, not the KIND". **That was false, and measuring it is
 * the only reason I know.** Converging `authorizationHeaders` onto Bearer fails
 * 12 tests across this package, the census among them, because
 * `credential-header-census.test.ts:81` asserts
 * `request.credentials).toEqual(['x-api-key'])` — the header's NAME, not its
 * count. I had generalised from the test's TITLE ("sends exactly ONE credential
 * header") instead of reading its assertion, and then written the generalisation
 * down as a fact about someone else's instrument.
 *
 * So the gap is narrower and different from the one I described. The CLIENT
 * direction is thoroughly covered. What nothing covered is the HOST CONTRACT
 * itself: that the two hosts differ, which way round, and which inferences each
 * one supports. That lived only in a header comment, so a future reader could
 * hold a wrong model of the hosts and meet nothing that failed. Converging the
 * table below fires only this file — not because other tests are weak, but
 * because before this file there was no record to converge.
 *
 * Requested by Phase 2 on 2026-12-02, after this module's header comment
 * corrected an error they had already shipped into an owner-facing package.
 *
 * ## 🔴 Provenance, and what this session did NOT do
 *
 * Both rows are PRIOR measurements, pinned here rather than re-measured:
 * `api.eventium.ai` on 2026-11-20 by this lane, `mcp.eventium.ai` by Phase 1
 * at the deployed MCP pin `40a50ac`. **Nothing was measured against either
 * host on 2026-12-02.** A unit test cannot establish a host's behaviour, and
 * this one does not pretend to — it holds the recorded contract still so that
 * changing it has to be deliberate. If the platform converges the two hosts,
 * this test SHOULD fail, and the fix is to re-measure both and edit the table,
 * not to delete the assertion.
 */

import { describe, expect, it } from 'vitest';

import { authorizationHeaders } from '../src/transport/credentials.js';

/** How a host treats each credential kind. */
interface HostContract {
  readonly host: string;
  readonly apiKeyHeader: 'accepted';
  readonly bearer: 'accepted' | 'refused-as-a-kind';
  /** Which header wins when both are present. */
  readonly bothPresent: 'x-api-key-wins' | 'bearer-pre-empts-and-fails';
  /** Whether a refusal body there tells you WHICH kind was rejected. */
  readonly refusalDiscriminates: boolean;
  readonly measured: string;
}

const CONTRACTS: readonly HostContract[] = [
  {
    host: 'api.eventium.ai',
    apiKeyHeader: 'accepted',
    // "Bearer compatibility has expired. Exchange it through
    // /api/auth/session." Refused BEFORE any value is considered, which is why
    // a perfectly valid API key sent as a Bearer is still a 401.
    bearer: 'refused-as-a-kind',
    bothPresent: 'bearer-pre-empts-and-fails',
    // Three distinct messages: missing / "Invalid API key" / "Bearer
    // compatibility has expired". The body says which kind was at fault.
    refusalDiscriminates: true,
    measured: '2026-11-20, this lane, unauthenticated on GET /api/api-keys',
  },
  {
    host: 'mcp.eventium.ai',
    apiKeyHeader: 'accepted',
    // NOT a second auth scheme: `http_server.py` reads X-API-Key and falls
    // back to the Bearer value, converging both onto one credential before any
    // validation happens.
    bearer: 'accepted',
    bothPresent: 'x-api-key-wins',
    // All three credential kinds get a byte-identical refusal, because they
    // converge before validation. So a refusal body here carries NO
    // information about which kind was rejected: the uniformity is an
    // implementation property and was never evidence that a kind was refused.
    refusalDiscriminates: false,
    measured: 'Phase 1, deployed MCP pin 40a50ac',
  },
];

const api = CONTRACTS[0]!;
const mcp = CONTRACTS[1]!;

describe('the two hosts disagree about Bearer, and the difference is load-bearing', () => {
  it('🔴 the hosts are recorded as DIFFERENT, so convergence cannot pass quietly', () => {
    // If this fails, someone has edited the table so the two hosts agree. That
    // is a PRODUCT change observed on two hosts, not a tidy-up: re-measure
    // both and update `measured`, or restore the row. Making the client
    // uniform because the table was made uniform is how one side breaks.
    expect(
      api.bearer === mcp.bearer,
      'The table now says both hosts treat Bearer the same way. That is a claim about ' +
        'production, and this file holds only PRIOR measurements, so it cannot have been ' +
        'verified here. Re-measure both hosts before changing this row.',
    ).toBe(false);
  });

  it('🔴 X-Api-Key is the only kind that works on BOTH hosts', () => {
    // The reason `authorizationHeaders` is not host-aware. There is exactly
    // one choice that is correct everywhere, so the client does not need to
    // know which host it is talking to, and a reviewer tempted to add that
    // branching should see here that there is nothing to branch on.
    for (const contract of CONTRACTS) {
      expect(contract.apiKeyHeader, contract.host).toBe('accepted');
    }
    const headers = authorizationHeaders('ev_live_portable', 'api-key');
    expect(Object.keys(headers)).toEqual(['X-Api-Key']);
  });

  it('🔴 an API key is NEVER sent as a Bearer, which one host refuses outright', () => {
    // The defect this whole module came out of: five call sites sent a
    // developer key as `Authorization: Bearer`, and the gateway would have
    // answered 401 for a good key from the moment it deployed. A 401 being
    // indistinguishable from "deployed and guarded", which was the signal the
    // release was going to be verified by.
    expect(api.bearer).toBe('refused-as-a-kind');
    expect(authorizationHeaders('ev_live_x', 'api-key').Authorization).toBeUndefined();
  });

  it('🔴 the PORTABLE-looking client, send both, fails on the gateway', () => {
    // Sending both headers is the natural way to be host-agnostic, and it is
    // wrong here in the direction that punishes portability: MCP lets
    // X-API-Key win, the gateway lets Bearer PRE-EMPT and then refuses it. So
    // "send both" works when tested against MCP and fails against the gateway.
    expect(mcp.bothPresent).toBe('x-api-key-wins');
    expect(api.bothPresent).toBe('bearer-pre-empts-and-fails');
    for (const kind of ['api-key', 'oauth-token'] as const) {
      expect(Object.keys(authorizationHeaders('c', kind)), kind).toHaveLength(1);
    }
  });

  it('an OAuth token still belongs in Bearer: this is not a rule against Bearer', () => {
    // The distinction that keeps the rule from being over-applied. An OAuth
    // access token IS a bearer token and Bearer is its correct kind. The rule
    // is that an API KEY is not a bearer token.
    expect(authorizationHeaders('oauth_tok', 'oauth-token')).toEqual({
      Authorization: 'Bearer oauth_tok',
    });
  });

  it('🔴 an MCP refusal body cannot be read as naming a credential KIND', () => {
    // Recorded because it has already misled once, in the opposite direction:
    // a uniform refusal looks like strong evidence and is the absence of it.
    // All three kinds converge before validation there, so the identical body
    // is an implementation property. Any inference of the form "MCP refused
    // this kind, because the body says X" is unsound on that host and sound on
    // the gateway.
    expect(mcp.refusalDiscriminates).toBe(false);
    expect(api.refusalDiscriminates).toBe(true);
  });

  it('every row states who measured it and when', () => {
    // A table of host behaviour with no provenance becomes folklore: the next
    // reader cannot tell a measurement from an assumption, which is exactly
    // the failure the `401 = registered` convention went through before Phase 1
    // took the negative control that validated it.
    for (const contract of CONTRACTS) {
      expect(contract.measured, contract.host).toMatch(/\d{4}|Phase|pin/);
      expect(contract.measured.length, contract.host).toBeGreaterThan(12);
    }
  });
});
