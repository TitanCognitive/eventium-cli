/**
 * `503 {"error": "Plan limits not configured", "plan": ...}` is a REFUSAL,
 * not an outage.
 *
 * The server answers it when an account has no request allowance configured
 * for the operation. No allowance configured means the service fails closed,
 * so asking again cannot succeed until someone configures the account.
 *
 * Measured against the built CLI before this file existed (a local stub
 * answering every request with that body): the turn was sent FOUR times, each
 * retry saying "The gateway did not answer ... edge proxy returns
 * intermittent 502s" (it did answer), and the run ended with "This looked
 * transient. Running the command again may work." That is a retry loop,
 * driven by copy that sends the developer round it again. Found in a review of
 * limit and refusal handling, 2026-12-24.
 *
 * Scope: the developer-agent lane has a metered floor, so this cannot reach
 * `/api/dev/agent/` on today's server. Every other route the runtime calls
 * (memory, MCP, scopes) can receive it.
 */

import { describe, expect, it } from 'vitest';

import { authorizationAdvice } from '../src/advice.js';
import { CLIENT_SYNTHESISED_CODES, normaliseGatewayError } from '../src/errors.js';

function planLimits(status = 503, error = 'Plan limits not configured') {
  return normaliseGatewayError({ status, payload: { error, plan: null } });
}

describe('Plan limits not configured', () => {
  it('is its own code, not a generic refusal', () => {
    expect(planLimits().code).toBe('PLAN_LIMITS_NOT_CONFIGURED');
    expect(CLIENT_SYNTHESISED_CODES).toContain('PLAN_LIMITS_NOT_CONFIGURED');
  });

  it('is never retried, although 503 would infer retryable', () => {
    const error = planLimits();
    expect(error.retryable).toBe(false);
    // The server stated nothing about retryability, and saying it did would
    // be false provenance.
    expect(error.retryableStated).toBe(false);
  });

  it('has advice that says it is not an outage and retrying will not help', () => {
    const advice = authorizationAdvice('PLAN_LIMITS_NOT_CONFIGURED');
    expect(advice).not.toBeNull();
    expect(advice).toMatch(/not an outage/);
    expect(advice).toMatch(/retrying will not/i);
    // Not the API-key remedy: the credential was accepted.
    expect(advice).not.toMatch(/login --api-key|Create a key/);
  });

  it('matches only this refusal: another 503, or the same words at another status, are untouched', () => {
    // A genuine outage stays retryable.
    const outage = normaliseGatewayError({ status: 503, payload: { error: 'Service Unavailable' } });
    expect(outage.code).not.toBe('PLAN_LIMITS_NOT_CONFIGURED');
    expect(outage.retryable).toBe(true);
    // The text alone is not enough; the server sends it only as a 503.
    expect(planLimits(500).code).not.toBe('PLAN_LIMITS_NOT_CONFIGURED');
  });
});
