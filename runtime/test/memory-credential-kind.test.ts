/**
 * `memoryTools` must be able to present either MCP credential kind.
 *
 * ## The gap, and why it stayed invisible
 *
 * `McpClient`'s `kind` defaults to the OAuth header when omitted, and
 * `memoryTools` omitted it — so **the product path could only ever send
 * `Authorization: Bearer`**. The two MCP lanes were measured: the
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
 * ## The lane is now SETTLED (2026-12-11), but the DEFAULT kind is not the lever
 *
 * Measured against production with a registered developer key: a dev-lane
 * `memory_recall` returns real memories while the OAuth memory token is
 * refused 401 on the same host in the same minute (see `MEMORY_LANE_NOTE`).
 * So the lane choice is settled — the developer lane — and the real callers
 * (CLI `agent.ts`, the extension controller) now choose the API key
 * explicitly via `memoryCredential()`.
 *
 * `memoryTools`' OWN default `kind` still stays `oauth-token`: it is a
 * conservative fallback for a hypothetical caller that passes no kind, not a
 * recommendation, and the shipped surfaces no longer rely on it. The
 * default-behaviour tests below therefore still hold unchanged — what moved
 * is which credential the callers hand in, not what the parameter defaults to.
 */

import { describe, expect, it } from 'vitest';

import { MEMORY_LANE_NOTE, memoryCredential, memoryTools } from '../src/memory/tools.js';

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
    // remedies. A whole debugging session once went by unable to tell them apart.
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

  it('records that the lane choice is SETTLED on the developer lane', async () => {
    // The note is now a decision, not a holding pattern. If the lane ever
    // changes again, this constant is what should change, and this assertion
    // is what makes someone notice it needs to.
    expect(MEMORY_LANE_NOTE).toMatch(/settled/i);
    expect(MEMORY_LANE_NOTE).toMatch(/developer lane/i);
    // It must still carry the evidence that settled it — a dev key reaching
    // memory while the OAuth token is refused — so the claim is checkable and
    // not just asserted.
    expect(MEMORY_LANE_NOTE, 'it must carry the measurement that settled it').toMatch(
      /401|refused/i,
    );
  });
});

describe('memoryCredential chooses the developer lane first', () => {
  it('🔴 prefers the API key and labels it the api-key kind', () => {
    // THE SETTLED PREFERENCE. An API key present means the developer lane,
    // whatever else is held — this is the choice `MEMORY_LANE_NOTE` records.
    expect(memoryCredential({ apiKey: 'ev_live_abc', memoryToken: 'tok_xyz' })).toEqual({
      token: 'ev_live_abc',
      kind: 'api-key',
    });
    expect(memoryCredential({ apiKey: 'ev_live_abc' })).toEqual({
      token: 'ev_live_abc',
      kind: 'api-key',
    });
  });

  it('presents an ACCOUNT sign-in token on the developer lane when no API key is held', () => {
    // Since 2026-12-23 an account sign-in is an alternative to a key. Its token
    // is an api_keys row, and the product lane refuses it as a Bearer (the
    // note), so it goes in X-Api-Key like a key. Still second to a key.
    expect(memoryCredential({ memoryToken: 'tok_xyz' })).toEqual({
      token: 'tok_xyz',
      kind: 'api-key',
    });
  });

  it('returns null when neither credential exists — the ordinary unauthenticated state', () => {
    // Distinct from "tried and refused": the caller must be able to stay
    // silent here rather than emit a spurious memory warning on every run.
    expect(memoryCredential({})).toBeNull();
    expect(memoryCredential({ apiKey: undefined, memoryToken: undefined })).toBeNull();
  });

  it('treats a blank or whitespace credential as absent', () => {
    // A stored-but-empty secret is not a credential; a trimmed empty string
    // must not be presented as a bearer the server will only 401.
    expect(memoryCredential({ apiKey: '   ' })).toBeNull();
    expect(memoryCredential({ apiKey: '  ', memoryToken: 'tok_xyz' })).toEqual({
      token: 'tok_xyz',
      kind: 'api-key',
    });
    expect(memoryCredential({ apiKey: '', memoryToken: '  ' })).toBeNull();
  });
});
