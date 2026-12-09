/**
 * `memoryTools` must be able to present either MCP credential kind.
 *
 * ## The gap, and why it stayed invisible
 *
 * `McpClient`'s `kind` defaults to the OAuth header when omitted, and
 * `memoryTools` omitted it — so **the product path could only ever send
 * `Authorization: Bearer`**. Phase 2 measured the two MCP lanes: the
 * developer lane takes `X-Api-Key` plus an `mcp_user_roles` row, the product
 * lane takes a server-minted `X-Eventium-MCP-Assertion`. A bearer is neither
 * header, so memory would have kept failing even after the missing grant
 * landed.
 *
 * `eventium doctor` had it right the whole time — it passes `kind` and retries
 * the other kind in the other header. **The diagnostic was more capable than
 * the thing it diagnoses**, which is exactly how this stayed hidden: doctor
 * truthfully reported a 401 for each kind while the product path could only
 * present one of them. Two gaps, and the louder one masked the quieter one.
 *
 * ## What these tests do NOT decide
 *
 * The default stays `oauth-token`. That an OAuth bearer reaches neither lane
 * is Phase 2's source measurement, relayed; this lane's own evidence is that
 * BOTH credentials were refused 401, which cannot separate "wrong header"
 * from "missing grant". So the capability is tested and the preference is
 * not changed — see `MEMORY_LANE_NOTE`.
 */

import { describe, expect, it } from 'vitest';

import { MEMORY_LANE_NOTE, memoryTools } from '../src/memory/tools.js';

/** Captures the headers the client actually sends. */
function capturingFetch(): { calls: Headers[]; impl: typeof fetch } {
  const calls: Headers[] = [];
  const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(new Headers(init?.headers));
    // A refusal, so `memoryTools` takes its failure path and no tools are
    // registered. The header is what is under test, not the happy path.
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe('memoryTools presents the credential kind it is told to', () => {
  it('🔴 sends X-Api-Key when the kind is api-key', async () => {
    // THE CAPABILITY THAT DID NOT EXIST. Without `kind`, this request went
    // out as a bearer no matter what the caller held.
    const { calls, impl } = capturingFetch();
    await memoryTools({ token: 'ev_live_abc', kind: 'api-key', fetchImpl: impl });

    expect(calls.length, 'no request was made').toBeGreaterThan(0);
    expect(calls[0]!.get('x-api-key')).toBe('ev_live_abc');
    expect(calls[0]!.get('authorization'), 'must NOT also send a bearer').toBeNull();
  });

  it('sends Authorization: Bearer when the kind is oauth-token', async () => {
    const { calls, impl } = capturingFetch();
    await memoryTools({ token: 'tok_abc', kind: 'oauth-token', fetchImpl: impl });

    expect(calls[0]!.get('authorization')).toBe('Bearer tok_abc');
    expect(calls[0]!.get('x-api-key')).toBeNull();
  });

  it('defaults to the bearer header, preserving existing behaviour exactly', async () => {
    // Asserted rather than assumed: the default is a COMPATIBILITY decision,
    // not a recommendation, and a silent change to it would alter what both
    // shipped surfaces send.
    const { calls, impl } = capturingFetch();
    await memoryTools({ token: 'tok_abc', fetchImpl: impl });

    expect(calls[0]!.get('authorization')).toBe('Bearer tok_abc');
    expect(calls[0]!.get('x-api-key')).toBeNull();
  });

  it('🔴 names the header it presented in the failure reason', async () => {
    // A refusal that does not say which kind it refused cannot distinguish a
    // wrong header from a missing grant, and those have completely different
    // remedies. This lane spent a session unable to tell them apart.
    const asKey = await memoryTools({
      token: 'ev_live_abc',
      kind: 'api-key',
      fetchImpl: capturingFetch().impl,
    });
    const asBearer = await memoryTools({
      token: 'tok_abc',
      kind: 'oauth-token',
      fetchImpl: capturingFetch().impl,
    });

    expect(asKey.unavailableReason).toContain('X-Api-Key');
    expect(asBearer.unavailableReason).toContain('Authorization: Bearer');
    // And the two reasons must differ, or the attribution is decorative.
    expect(asKey.unavailableReason).not.toBe(asBearer.unavailableReason);
  });

  it('registers no tools on a refusal, whichever kind was presented', async () => {
    for (const kind of ['api-key', 'oauth-token'] as const) {
      const result = await memoryTools({
        token: 'x',
        kind,
        fetchImpl: capturingFetch().impl,
      });
      expect(result.tools, kind).toEqual([]);
      expect(result.client, kind).toBeNull();
      expect(result.unavailableReason, kind).toBeTruthy();
    }
  });

  it('records that the lane choice is UNSETTLED rather than implying one', async () => {
    // The note exists so the default is not mistaken for a decision. If the
    // lane is ever settled, this constant is what should change — and this
    // assertion is what makes someone notice it needs to.
    expect(MEMORY_LANE_NOTE).toMatch(/unsettled/i);
    expect(MEMORY_LANE_NOTE).toMatch(/developer lane/);
    expect(MEMORY_LANE_NOTE, 'it must say WHY the default is unchanged').toMatch(
      /cannot distinguish|missing grant/i,
    );
  });
});
