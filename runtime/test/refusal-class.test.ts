/**
 * What a caller must DO about a refusal: the class behind the CLI's exit
 * codes 77, 80 and 81, read from the code and the refusal's shape.
 *
 * Every case goes through the real error reader with the body shape the
 * deployed service sends, so a change in how a body is read shows up here
 * rather than as a wrong exit code in someone's script.
 */

import { describe, expect, it } from 'vitest';

import { normaliseGatewayError, refusalClass } from '../src/errors.js';

const envelope = (status: number, code: string, details: Record<string, unknown> = {}, retryable = false) =>
  normaliseGatewayError({
    status,
    payload: {
      error: {
        schema_version: 'eventium.error.v1',
        code,
        message: 'refused',
        retryable,
        request_id: 'req-test',
        details,
      },
    },
  });

describe('allowance_spent: a counted allowance refused, and it resets on its own', () => {
  it('the daily token allowance (PROVIDER_ALLOWANCE_EXHAUSTED, scope budget)', () => {
    const error = envelope(429, 'PROVIDER_ALLOWANCE_EXHAUSTED', {
      window: 'account',
      scope: 'budget',
      unit: 'tokens',
      requested: 4000,
      remaining: 0,
      limit: 1_000_000,
      resets_at: '2026-12-25T00:00:00Z',
    });
    expect(refusalClass(error)).toBe('allowance_spent');
  });

  it("the platform's daily ceiling is the same class: it resets on its own too", () => {
    const error = envelope(429, 'PROVIDER_ALLOWANCE_EXHAUSTED', {
      window: 'platform',
      scope: 'budget',
      unit: 'tokens',
      limit: 10_000_000,
      resets_at: '2026-12-25T00:00:00Z',
    });
    expect(refusalClass(error)).toBe('allowance_spent');
  });

  it('the developer-agent request floor (QUOTA_EXCEEDED with a limit and window)', () => {
    const error = envelope(429, 'QUOTA_EXCEEDED', { limit: 200, window_seconds: 86_400 });
    expect(refusalClass(error)).toBe('allowance_spent');
  });

  it('the flat daily-limit body, which carries no code at all', () => {
    // Measured live on 2026-11-27.
    const error = normaliseGatewayError({
      status: 429,
      payload: { day: '2026-11-27', limit: 200, accounting: 'account', error: 'Daily limit reached' },
    });
    expect(refusalClass(error)).toBe('allowance_spent');
  });
});

describe('no_allowance: nothing resets it, the account has to change', () => {
  it('503 "Plan limits not configured"', () => {
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: 'Plan limits not configured', plan: null },
    });
    expect(refusalClass(error)).toBe('no_allowance');
  });

  it('CONTROL: a genuine 503 is not classified, so it keeps retrying as transient', () => {
    const error = normaliseGatewayError({ status: 503, payload: { error: 'Service Unavailable' } });
    expect(refusalClass(error)).toBeNull();
  });
});

describe('not_permitted: the credential was refused, or the action is not granted', () => {
  it.each([
    ['AUTHENTICATION_REQUIRED', 401],
    ['CAPABILITY_DENIED', 403],
    ['SUBSCRIPTION_REQUIRED', 403],
    ['SCOPE_DENIED', 403],
    ['ENTITLEMENT_REQUIRED', 403],
    ['KEY_SCOPE_INSUFFICIENT', 403],
    ['SANDBOX_CREDENTIAL_NOT_ACCEPTED', 403],
    ['EXTERNAL_ACCESS_REQUIRES_SESSION', 403],
    ['CREDENTIAL_MANAGEMENT_SESSION_ONLY', 403],
  ])('%s', (code, status) => {
    expect(refusalClass(envelope(status, code))).toBe('not_permitted');
  });

  it('a flat 401 with no code (the server\'s "Missing bearer token or API key")', () => {
    const error = normaliseGatewayError({
      status: 401,
      payload: { error: 'AUTHENTICATION_REQUIRED', detail: 'Missing bearer token or API key' },
    });
    expect(error.code).toBe('AUTHENTICATION_REQUIRED');
    expect(refusalClass(error)).toBe('not_permitted');
  });

  it('the session-only refusal in its deployed FLAT form, keyed on `reason`', () => {
    const error = normaliseGatewayError({
      status: 403,
      payload: {
        error: 'Credential management requires a signed-in session',
        detail: 'An API key cannot create, list or revoke credentials.',
        reason: 'credential_management_requires_session',
      },
    });
    expect(refusalClass(error)).toBe('not_permitted');
  });

  it('SUBSCRIPTION_REQUIRED is NOT a financial class: the server returns it for a role, readiness or the plan', () => {
    const error = envelope(403, 'SUBSCRIPTION_REQUIRED');
    expect(refusalClass(error)).not.toBe('no_allowance');
    expect(refusalClass(error)).not.toBe('allowance_spent');
  });
});

describe('deliberately NOT classified: these keep their exit status', () => {
  it('a concurrency refusal (scope rate): waiting seconds works, so it is not financial', () => {
    const error = envelope(
      429,
      'PROVIDER_ALLOWANCE_EXHAUSTED',
      { window: 'concurrency', scope: 'rate', unit: 'requests_in_flight', limit: 2 },
      true,
    );
    expect(refusalClass(error)).toBeNull();
  });

  it('RATE_LIMITED', () => {
    expect(refusalClass(envelope(429, 'RATE_LIMITED', { scope: 'rate' }, true))).toBeNull();
  });

  it('a 429 that names neither rate nor budget: the client will not guess "financial"', () => {
    expect(refusalClass(normaliseGatewayError({ status: 429, payload: { error: 'Too Many Requests' } }))).toBeNull();
  });

  it("PROVIDER_CREDITS_EXHAUSTED: the PLATFORM's provider credits, never the customer's allowance", () => {
    expect(refusalClass(envelope(503, 'PROVIDER_CREDITS_EXHAUSTED'))).toBeNull();
  });

  it('QUOTA_EXCEEDED_HARD, which nothing in the service emits today', () => {
    expect(refusalClass(envelope(429, 'QUOTA_EXCEEDED_HARD'))).toBeNull();
  });

  it('ATLAS_ENTITLEMENT_UNVERIFIED: the lookup failed, so retrying is the right response', () => {
    expect(refusalClass(envelope(503, 'ATLAS_ENTITLEMENT_UNVERIFIED', {}, true))).toBeNull();
  });

  it('a stream frame with a code only reads a code-named class, and nothing from shape', () => {
    expect(refusalClass({ code: 'CAPABILITY_DENIED' })).toBe('not_permitted');
    // A budget is read from its details, which a frame does not carry.
    expect(refusalClass({ code: 'PROVIDER_ALLOWANCE_EXHAUSTED' })).toBeNull();
  });
});
