/**
 * A capability refusal names the capability, and SUBSCRIPTION_REQUIRED is not
 * read as "buy something".
 *
 * The deployed capability gate answers 403 with the v1 envelope, the refused
 * capability inside `error`:
 *
 *   {"error": {"code": "SUBSCRIPTION_REQUIRED" | "CAPABILITY_DENIED",
 *              "message": "This action is not available for the selected scope.",
 *              "capability": "apex_workspace", ...}}
 *
 * SUBSCRIPTION_REQUIRED is chosen by WHICH capability was refused (six of
 * them), whatever the cause: a role, a deployment that is not ready, or the
 * plan. So it is never, by itself, evidence of a billing gate.
 * The runtime calls bare `/v1/` paths (sessions, projects, approvals, events,
 * cancel, chat stream) that the route table guards with `apex_workspace`.
 *
 * Measured before this file, with the built CLI's `approvals` and `events`:
 * "Refused. This action is not available for the selected scope.
 * [SUBSCRIPTION_REQUIRED]". It does not name the capability, and the bracketed
 * code alone invites the purchase reading.
 */

import { describe, expect, it } from 'vitest';

import { classifyRefusal, refusalDetail } from '../src/collections.js';

function envelope(code: string, capability?: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        schema_version: 'eventium.error.v1',
        code,
        message: 'This action is not available for the selected scope.',
        retryable: false,
        request_id: '00000000-0000-4000-8000-000000000000',
        details: {},
        ...(capability ? { capability } : {}),
      },
    }),
    { status: 403, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('a capability refusal', () => {
  it('names the refused capability', async () => {
    const detail = await refusalDetail(envelope('CAPABILITY_DENIED', 'atlas_rule_write'));
    expect(detail).toContain('[CAPABILITY_DENIED]');
    expect(detail).toContain('atlas_rule_write');
  });

  it('says SUBSCRIPTION_REQUIRED does not by itself mean a purchase', async () => {
    const detail = await refusalDetail(envelope('SUBSCRIPTION_REQUIRED', 'apex_workspace'));
    expect(detail).toContain('[SUBSCRIPTION_REQUIRED]');
    expect(detail).toContain('apex_workspace');
    expect(detail).toMatch(/not by itself mean a purchase/);
    // And it stays an authorization refusal, not an entitlement one: the
    // added words must not trip the entitlement classifier.
    expect(classifyRefusal(403, detail, '/v1/approvals')?.kind).toBe('forbidden');
  });

  it('adds nothing when the body names no capability', async () => {
    expect(await refusalDetail(envelope('CAPABILITY_DENIED'))).toBe(
      'This action is not available for the selected scope. [CAPABILITY_DENIED]',
    );
  });
});
