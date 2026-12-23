/**
 * The model-allowance refusal (429 PROVIDER_ALLOWANCE_EXHAUSTED) is advised
 * by the window that refused it.
 *
 * Bodies follow the refusal shape the service emits as of 2026-12-23. They
 * were built from that shape, not captured from the wire. `details.window` is
 * `account`, `platform` or `concurrency`; `details.unit` says what `limit`
 * counts.
 *
 * The defect: a concurrency refusal carries `limit: 2` (calls in flight), and
 * `limit` alone made it read as a spent budget, so the developer was told to
 * wait for the window to reset when one call finishing was enough.
 */

import { describe, expect, it } from 'vitest';

import { normaliseGatewayError, quotaAdvice, quotaDetail } from '../src/errors.js';

function refusal(details: Record<string, unknown>, retryable: boolean, retryAfterMs?: number) {
  return normaliseGatewayError({
    status: 429,
    payload: {
      error: {
        schema_version: 'eventium.error.v1',
        code: 'PROVIDER_ALLOWANCE_EXHAUSTED',
        message: 'The model allowance for this window is used up.',
        retryable,
        request_id: 'req_test',
        details,
      },
    },
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

describe('concurrency window', () => {
  it('is a wait, not a spent budget, even with a limit and no scope', () => {
    const error = refusal(
      { window: 'concurrency', unit: 'requests_in_flight', requested: 1, remaining: 0, limit: 2 },
      true,
      3000,
    );
    expect(quotaDetail(error)?.kind).toBe('rate');
    expect(quotaAdvice(error)).toBe(
      'Another model call on this account is still running (at most 2 at once). Try again in about 3s. ' +
        'A request you just stopped can keep its place for a few seconds.',
    );
  });

  it('says the same with the scope the server now sends', () => {
    const error = refusal({ window: 'concurrency', scope: 'rate', limit: 2 }, true, 3000);
    expect(quotaAdvice(error)).toContain('still running');
    expect(quotaAdvice(error)).not.toContain('Budget');
  });
});

describe('account and platform windows', () => {
  it('names the unit beside the limit', () => {
    const error = refusal(
      { window: 'account', scope: 'budget', unit: 'tokens', limit: 1_000_000, resets_at: '2026-12-24T00:00:00Z' },
      false,
    );
    expect(quotaDetail(error)?.kind).toBe('budget');
    expect(quotaAdvice(error)).toBe(
      'Budget limit — the allowance for this window is spent, so retrying now will not help. ' +
        'Limit: 1000000 tokens. Resets at 2026-12-24T00:00:00Z.',
    );
  });

  it("says when the refusal is the platform's allowance rather than the account's", () => {
    const error = refusal({ window: 'platform', scope: 'budget', unit: 'tokens', limit: 10_000_000 }, false);
    expect(quotaAdvice(error)).toContain("not your account's own limit");
  });

  it('keeps the old wording when no unit or window is sent', () => {
    const error = refusal({ scope: 'budget', limit: 200 }, false);
    expect(quotaAdvice(error)).toBe(
      'Budget limit — the allowance for this window is spent, so retrying now will not help. Limit: 200.',
    );
  });
});
