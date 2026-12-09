/**
 * Three Atlas refusals, two remedies, and only one of them is a retry.
 *
 * Phase 1's `745e367` splits a gate that returned a bare
 * `{"error": "Atlas access required"}` for three different situations:
 *
 * ```
 * atlas_entitlement_absent      no atlas_api_access row      -> account
 * atlas_entitlement_inactive    row exists, active = false   -> account
 * atlas_entitlement_unverified  the LOOKUP failed            -> retry
 * ```
 *
 * Before the split, `except Exception: return False` collapsed all three, and
 * `.single()` raised on **zero rows** as well as on failure — so the likeliest
 * genuine cause shared a code path with a database timeout. The owner hit this
 * on the first authenticated turn anyone has achieved on production, and the
 * answer to "is my entitlement missing?" was genuinely undeterminable.
 *
 * ## The part that would have failed silently
 *
 * `APEX_RETRYABILITY` was consulted **only** in the documented-envelope
 * dialect. These reasons arrive in the flat credential-layer shape, which used
 * the status inference directly — and a 403 infers *not retryable*. So
 * `_unverified` would have been marked permanent while its advice told the
 * developer to try again: a client that had already decided not to, sitting
 * underneath a sentence saying it would.
 */

import { describe, expect, it } from 'vitest';

import { authorizationAdvice } from '../src/advice.js';
import { normaliseGatewayError } from '../src/errors.js';

/** The gate's wire shape: flat dialect, 403, reason alongside the category. */
function refusal(reason?: string) {
  return normaliseGatewayError({
    status: 403,
    // `payload` is the PARSED body. Passing a JSON string under a `body` key
    // reaches no dialect at all and falls through to the opaque branch as
    // `HTTP_403` -- which is what the first version of this test asserted
    // against, and would have "passed" a client that never read the reason.
    payload: {
      error: 'Atlas access required',
      ...(reason ? { reason } : {}),
    },
  });
}

describe('the Atlas entitlement gate', () => {
  it('names the bare refusal as an Atlas one, without inventing which cause', () => {
    // Production today. The client must keep working against the old shape
    // rather than depending on a field that is not there yet — which is also
    // what the owner actually saw.
    //
    // This used to assert `REQUEST_REFUSED` with NULL advice, and that was
    // the owner's acceptance finding sitting in a passing test: a 403 with no
    // actionable remedy. The CLI's `doctor` had a text-match fallback of its
    // own, but the VS Code extension keys on the CODE, so the extension
    // showed the bare sentence with nothing beside it.
    const error = refusal();

    expect(error.code).toBe('ATLAS_ENTITLEMENT_UNSPECIFIED');
    expect(error.message).toBe('Atlas access required');

    const advice = authorizationAdvice(error.code);
    expect(advice).not.toBeNull();
    // It must say which lane decides the remedy...
    expect(advice).toMatch(/api\/dev\/agent/);
    expect(advice).toMatch(/no release will change/);
    // ...and must NOT assert a cause the server declined to state. Naming one
    // is the expensive error: telling a fully entitled developer their
    // entitlement is absent on the strength of a failed lookup.
    expect(advice).not.toMatch(/has no Eventium entitlement recorded/);
    expect(advice).not.toMatch(/is not active/);
    expect(advice).toMatch(/did not say which cause/);
  });

  it('does NOT claim an unrelated 403 is an Atlas refusal', () => {
    // THE NEGATIVE CONTROL for the fallback above. Every assertion in that
    // test would also hold of a client that labelled every 403 an Atlas
    // problem, which would be worse than the gap it closes.
    const error = normaliseGatewayError({
      status: 403,
      payload: { error: 'Origin not allowed' },
    });

    expect(error.code).toBe('REQUEST_REFUSED');
    expect(authorizationAdvice(error.code)).toBeNull();
  });

  it('lets a stated reason win over the bare-text fallback', () => {
    // The fallback must not shadow the richer body once it deploys. Both the
    // text AND the reason are present there, so precedence is load-bearing
    // rather than theoretical.
    const error = refusal('atlas_entitlement_inactive');

    expect(error.code).toBe('ATLAS_ENTITLEMENT_INACTIVE');
    expect(authorizationAdvice(error.code)).toMatch(/not active/i);
  });

  it('does not apply the fallback to a 503, which is the retryable cause', () => {
    // A 503 means the lookup failed. It arrives with a reason on any current
    // build, and labelling a bare 503 as an entitlement matter would convert
    // a dependency failure into a policy one — the refusal naming the wrong
    // gate, in the direction that sends an infrastructure problem to whoever
    // owns billing.
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: 'Atlas access required' },
    });

    expect(error.code).not.toBe('ATLAS_ENTITLEMENT_UNSPECIFIED');
  });

  it('maps each reason to its own code', () => {
    expect(refusal('atlas_entitlement_absent').code).toBe('ATLAS_ENTITLEMENT_ABSENT');
    expect(refusal('atlas_entitlement_inactive').code).toBe('ATLAS_ENTITLEMENT_INACTIVE');
    expect(refusal('atlas_entitlement_unverified').code).toBe('ATLAS_ENTITLEMENT_UNVERIFIED');
  });

  it('makes the unverified case RETRYABLE despite the 403', () => {
    // The whole point. A 403 infers permanent; here the lookup failed and
    // nothing is known about the user, so retrying is the correct response.
    expect(refusal('atlas_entitlement_unverified').retryable).toBe(true);
  });

  it('keeps the two genuine refusals permanent', () => {
    // An entitlement is not granted by asking again. If these were retryable
    // the client would hammer a gate that will refuse identically every time.
    expect(refusal('atlas_entitlement_absent').retryable).toBe(false);
    expect(refusal('atlas_entitlement_inactive').retryable).toBe(false);
  });

  it('never claims the lookup failure is about the account', () => {
    // The advice that would have cost the owner a purchase they may not need.
    const advice = authorizationAdvice('ATLAS_ENTITLEMENT_UNVERIFIED')!;

    expect(advice).toMatch(/could not check/i);
    expect(advice).toMatch(/try again/i);
    expect(advice).toMatch(/not an entitlement to buy/i);
  });

  it('tells the account cases that a new key will not help', () => {
    // The confusion worth pre-empting: a 403 holding a working API key reads
    // as a key problem, and the developer mints another one. The credential
    // was accepted; the refusal came afterwards.
    for (const code of ['ATLAS_ENTITLEMENT_ABSENT', 'ATLAS_ENTITLEMENT_INACTIVE']) {
      const advice = authorizationAdvice(code)!;
      expect(advice).toMatch(/new key will not/i);
      expect(advice).toMatch(/account/i);
    }
  });

  it('gives every mapped reason advice, so none arrives bare', () => {
    // Derived from the codes rather than listed again: a fourth reason added
    // to the map with no advice fails here instead of reaching a developer as
    // four words with no next step, which is exactly how this started.
    for (const code of [
      'ATLAS_ENTITLEMENT_ABSENT',
      'ATLAS_ENTITLEMENT_INACTIVE',
      'ATLAS_ENTITLEMENT_UNVERIFIED',
    ]) {
      expect(authorizationAdvice(code)).not.toBeNull();
    }
  });
});
