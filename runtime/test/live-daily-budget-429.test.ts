/**
 * The live daily-budget 429, which the client used to report as silence.
 *
 * WHY THIS FILE EXISTS. On 2026-11-27 the account's daily dev-agent allowance
 * was genuinely spent — Phase 7 drove it to the ceiling to close a
 * certification row — which made a refusal observable that nobody on this
 * program had ever seen. Running the shipped CLI against it printed:
 *
 *     Quota refused, and the service did not say whether this is a rate
 *     limit or a spent budget.
 *
 * The service HAD said. The body names the limit, the day and what the
 * allowance is counted across. The client asserted an absence it never
 * looked for, which is the worst kind of wrong answer: confident, specific,
 * and about the service rather than about itself.
 *
 * THE MECHANISM, because it generalises. `quotaDetail` read `error.details`
 * — the ENVELOPE dialect, where facts live under a `details` object. This
 * refusal is FLAT: `limit`, `day` and `accounting` are siblings of a string
 * `error`. The flat branch of `normaliseGatewayError` carried only `reason`
 * and `detail` and dropped every other sibling, so by the time the quota
 * classifier ran there was nothing left to classify. The parser was shaped
 * for one dialect and reported the other dialect's content as missing.
 *
 * Exactly the flat-versus-envelope split already pinned for the 401 in
 * `live-401-envelope.test.ts`. Handled there, missed here.
 *
 * THIS MEASUREMENT HAD A LIFETIME. The allowance resets at the day boundary,
 * after which this refusal cannot be produced again without spending another
 * 200 turns on a shared account. The fixture below is therefore captured, not
 * reconstructed, and it is the only copy.
 */

import { describe, expect, it } from 'vitest';

import { normaliseGatewayError, quotaAdvice, quotaDetail } from '../src/errors.js';

/**
 * Captured 2026-11-27 from `GET /api/dev/agent/models` at deployed
 * `src-0e8f092d07a2`, on an account whose daily allowance was spent.
 *
 * PROVENANCE, stated because this is the one fixture here I did not capture
 * end to end myself: the full body was captured by Phase 7 on the first
 * refusal before any retry. My own client, in the same window against the
 * same host, printed the `error` string verbatim from its own request
 * (`doctor` rendered "Daily limit reached [REQUEST_REFUSED (HTTP 429)]"), so
 * two independent requests agree on it. `Retry-After`, `X-RateLimit-Limit`,
 * `-Remaining` and `-Reset` were all ABSENT — which is why nothing here
 * derives a reset time.
 */
const DAILY_BUDGET_429 = {
  accounting: 'account',
  day: '2026-11-27',
  error: 'Daily limit reached',
  limit: 200,
  plan: null,
};

function refusal() {
  return normaliseGatewayError({ status: 429, payload: DAILY_BUDGET_429 });
}

describe('the live daily-budget 429', () => {
  it('keeps the service’s own sentence', () => {
    expect(refusal().message).toContain('Daily limit reached');
  });

  it('classifies it as a BUDGET, not as unknown', () => {
    // THE DEFECT. This returned `kind: 'unknown'` before the flat branch
    // carried its siblings.
    const detail = quotaDetail(refusal());
    expect(detail).not.toBeNull();
    expect(detail?.kind).toBe('budget');
  });

  it('reads the limit, the day and the accounting scope off a FLAT body', () => {
    const detail = quotaDetail(refusal());
    expect(detail?.limit).toBe(200);
    expect(detail?.day).toBe('2026-11-27');
    // The field that pre-empts the wrong remedy: usage sums across every key
    // the account holds, including revoked ones.
    expect(detail?.accounting).toBe('account');
  });

  it('no longer tells the developer the service was silent', () => {
    // The exact sentence the shipped build printed, asserted ABSENT. A
    // regression here is not cosmetic: it is the client making a false claim
    // about the service.
    const advice = quotaAdvice(refusal());
    expect(advice).not.toBeNull();
    expect(advice).not.toContain('did not say');
    expect(advice).toContain('Budget limit');
    expect(advice).toContain('200');
    expect(advice).toContain('2026-11-27');
    // And it names the remedy that does NOT work, because minting a fresh key
    // is the obvious thing to try and it is refused immediately.
    expect(advice).toContain('new API key gets the same refusal');
  });

  it('does NOT invent a reset time the service never sent', () => {
    // The honest limit of this fixture. A date plus a limit does not say when
    // the window rolls — that needs a timezone — and the refusal carried no
    // Retry-After and no reset header. Naming a clock time would be a guess
    // rendered as a fact, which is the same defect in the other direction.
    const detail = quotaDetail(refusal());
    expect(detail?.resetsAt).toBeUndefined();
    expect(quotaAdvice(refusal())).toContain('rolls over');
  });

  it('is NOT treated as transient, though the service stated no retryability', () => {
    // The shipped client called this "transient from the HTTP status, not
    // stated by the service" — honest about the PROVENANCE and wrong about
    // the EFFECT. 429 is in the inferred-retryable set because most 429s are
    // bursts; a daily budget cannot succeed at any delay before the day
    // rolls, so retrying it wastes requests against an exhausted counter.
    const error = refusal();

    expect(error.retryable).toBe(false);
    // And the honesty is preserved rather than traded away: the service sent
    // no `retryable` field, so the provenance must still say so. This is
    // non-retryability DERIVED from facts the service did state (a calendar
    // day and a limit), not a retryability the service asserted.
    expect(error.retryableStated).toBe(false);
    expect(error.retryableProvenance).toBe('unstated');
  });

  it('leaves a BARE 429 retryable, so the derivation is not a blanket rule', () => {
    // THE NEGATIVE CONTROL for the change above. If every 429 became
    // non-retryable, the transport would stop retrying genuine bursts and the
    // assertion above would be measuring a constant rather than a decision.
    const bare = normaliseGatewayError({ status: 429, payload: { error: 'Too many requests' } });
    expect(bare.retryable).toBe(true);

    // An explicit rate scope stays retryable too, even next to a limit —
    // `scope: "rate"` wins over budget-shaped fields rather than losing to
    // them, because a burst limiter may well state its ceiling.
    const rateWithLimit = normaliseGatewayError({
      status: 429,
      payload: { error: { code: 'RATE_LIMITED', message: 'Slow down', details: { scope: 'rate', limit: 60 } } },
    });
    expect(rateWithLimit.retryable).toBe(true);
  });

  it('still reports UNKNOWN when the body really says nothing', () => {
    // THE NEGATIVE CONTROL, and the reason the assertions above are not
    // vacuous. If carrying siblings made everything look like a budget, a
    // genuinely uninformative 429 would be misclassified — and the honest
    // "the service did not say" sentence must survive for the case it was
    // written for.
    const bare = normaliseGatewayError({ status: 429, payload: { error: 'Too many requests' } });
    const detail = quotaDetail(bare);
    expect(detail?.kind).toBe('unknown');
    expect(quotaAdvice(bare)).toContain('did not say');
  });

  it('still recognises a RATE refusal, so the two are not collapsed', () => {
    // The other negative control. A rate limiter speaks in seconds, never in
    // dates, and the advice differs completely: wait a moment versus wait
    // hours. Collapsing them is the failure the QuotaKind type exists for.
    const rate = normaliseGatewayError({
      status: 429,
      payload: { error: { code: 'RATE_LIMITED', message: 'Slow down', details: { scope: 'rate' } } },
    });
    expect(quotaDetail(rate)?.kind).toBe('rate');
    expect(quotaAdvice(rate)).toContain('Rate limit');
  });
});
