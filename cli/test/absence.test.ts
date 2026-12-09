/**
 * Recognising "this endpoint is not deployed here".
 *
 * A tool whose job is to certify absence has to know how the host expresses
 * it. This one expresses it as 405, not 404, and `eventium doctor` previously
 * matched only 404 — so against the real production API it would never have
 * reported the gateway as absent, which is the single thing that check exists
 * to do. Found by Phase 7 while probing the same endpoints.
 */

import { describe, expect, it } from 'vitest';

import { isNotRegistered } from '../src/commands/doctor.js';
import { createPkce } from '../src/auth.js';

describe('isNotRegistered', () => {
  it('treats 404 as absent in either route family', () => {
    expect(isNotRegistered(404, '/api/dev/agent/models')).toBe(true);
    expect(isNotRegistered(404, '/v1/approvals')).toBe(true);
  });

  // Measured on production 2026-11-20: a CORS catch-all registers every path
  // under /api for OPTIONS, so a GET fails method matching rather than path
  // matching and Flask answers 405.
  it('treats 405 as absent under /api, which is how that family answers', () => {
    expect(isNotRegistered(405, '/api/dev/agent/models')).toBe(true);
  });

  it('🔴 does NOT treat 405 as absent on /v1, where it means registered', () => {
    // The reason this predicate takes a path. It was family-blind, and the
    // doctor's remote-recovery check probes two `/v1` routes with it — so a
    // registered route that refused the method was reported as
    // "not served ... retrying will not change that". Measured 2026-11-28 on
    // api and api-next: `POST /v1/projects/<uuid>/sessions` answers 405 on a
    // route the proxy table registers GET-only, and a genuinely absent `/v1`
    // path answers 404.
    expect(isNotRegistered(405, '/v1/approvals')).toBe(false);
    expect(isNotRegistered(405, '/v1/sessions/abc/events')).toBe(false);
  });

  it('does not treat a working or failing endpoint as absent', () => {
    for (const status of [200, 201, 401, 403, 429, 500, 502, 503]) {
      expect(isNotRegistered(status, '/api/x'), String(status)).toBe(false);
      expect(isNotRegistered(status, '/v1/x'), String(status)).toBe(false);
    }
  });
});

describe('PKCE method selection', () => {
  // The authorization server advertises both S256 and plain. With plain the
  // challenge IS the verifier, so anyone who sees the authorization request
  // has the secret meant to prove possession later. A client that picked a
  // method from the server's advertised list would be downgradeable; this one
  // does not offer the choice.
  it('always uses S256 and never reads the server\u2019s advertised list', () => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const pkce = createPkce();
      expect(pkce.method).toBe('S256');
      // The challenge must not equal the verifier -- that is what `plain` is.
      expect(pkce.challenge).not.toBe(pkce.verifier);
      // RFC 7636 §4.1: 43-128 characters from the unreserved set.
      expect(pkce.verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
      expect(pkce.challenge).toMatch(/^[A-Za-z0-9\-_]{43}$/);
    }
  });

  it('produces a different verifier every time', () => {
    const seen = new Set(Array.from({ length: 200 }, () => createPkce().verifier));
    expect(seen.size).toBe(200);
  });
});

describe('portal keys URL', () => {
  // Derived from the configured origin rather than hardcoded: pointing a
  // staging user at the production portal is the credentialed-origin mistake
  // in a different coat.
  it('derives the portal host from the configured API origin', async () => {
    const { portalKeysUrl } = await import('../src/commands/logout.js');
    const at = (baseUrl: string) =>
      portalKeysUrl({ endpoint: { baseUrl } } as unknown as Parameters<typeof portalKeysUrl>[0]);

    expect(at('https://api.eventium.ai')).toBe('https://developer.eventium.ai/docs/keys/');
    expect(at('https://api.staging.eventium.ai')).toBe(
      'https://developer.staging.eventium.ai/docs/keys/',
    );
  });

  it('falls back to production rather than producing a broken link', async () => {
    const { portalKeysUrl } = await import('../src/commands/logout.js');
    const at = (baseUrl: string) =>
      portalKeysUrl({ endpoint: { baseUrl } } as unknown as Parameters<typeof portalKeysUrl>[0]);
    expect(at('not a url')).toBe('https://developer.eventium.ai/docs/keys/');
  });
});

describe('MCP refusals repeat what the server said, rather than guessing', () => {
  // CORRECTED 2026-11-29, and the previous version is worth stating because
  // it was wrong in the direction that reads as caution.
  //
  // It listed three possible causes and ended "the server does not say
  // which, so none of these is ruled out here". The server DOES say. The
  // owner ran `eventium mcp` on Windows and got:
  //
  //   "A valid narrow product assertion or registered developer credential
  //    is required."
  //
  // which names both lanes exactly. So the client was asserting silence
  // where the server had spoken, and its three guesses did not contain the
  // real cause -- the key's account is registered on neither lane, and
  // `unified_chat/developer_sandbox_http.py` says the developer lane needs
  // an `mcp_user_roles` row, which is not a scope and not the Atlas
  // entitlement.
  //
  // Refusing to pick among causes was right when the server was silent. It
  // became a way of ignoring the answer once the server gave one.

  // 2026-11-29 \u2014 the lane explanation is now CONDITIONAL, which is what was
  // promised to Phase 2 as a self-limiting re-raise condition.
  //
  // The tests below used to pass `'anything'` as the server's sentence and
  // require the full two-lane paragraph. That encoded the bug: the paragraph
  // is a detailed claim about the server's authorization architecture and it
  // was emitted for EVERY 401/403, including refusals from gates that have
  // nothing to do with MCP lanes. Each property is kept and re-expressed
  // against the real sentence; the converse arms are new.
  const LANE_SENTENCE =
    'A valid narrow product assertion or registered developer credential is required.';

  it('leads with the server\u2019s own sentence, verbatim', async () => {
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    for (const kind of ['api-key', 'memory-token'] as const) {
      for (const status of [401, 403]) {
        const message = explainMcpRefusal(status, kind, { said: LANE_SENTENCE })!;
        expect(message, `${kind} ${status}`).toContain(LANE_SENTENCE);
      }
    }
  });

  it('names BOTH lanes when the server names both', async () => {
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    const message = explainMcpRefusal(401, 'api-key', { said: LANE_SENTENCE })!;
    expect(message).toMatch(/PRODUCT lane/);
    expect(message).toMatch(/DEVELOPER lane/);
    // And the distinction that makes the advice actionable: scope is not
    // what is missing. A key can hold every memory scope and still be
    // refused, because registration is a different object.
    expect(message).toMatch(/registration is a different object/i);
  });

  it('does NOT assert the two lanes when the server did not name them', async () => {
    // THE CONVERSE ARM, and the reason this change exists. A sentence that
    // does not corroborate the architecture must not produce a confident
    // description of it -- that is an assertion about the server written in
    // the client, tested by nothing, which this codebase has already paid
    // for once in the flat-dialect `retryable` read.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    for (const said of [undefined, '', 'Unauthorized', 'Forbidden']) {
      const message = explainMcpRefusal(401, 'api-key', { said })!;
      expect(message, `said=${String(said)}`).not.toMatch(/PRODUCT lane/);
      expect(message, `said=${String(said)}`).not.toMatch(/DEVELOPER lane/);
      // It must still be USEFUL, not merely silent. Whitespace-tolerant
      // because the message is hard-wrapped and `not` / `established` land
      // on different lines -- a literal-space regex here tests the wrapping,
      // not the wording.
      expect(message).toMatch(/not\s+established/i);
    }
  });

  it('says the Atlas entitlement alone will NOT clear a LANE refusal', async () => {
    // The sequencing trap. The entitlement grant is in flight, and someone
    // watching it land would otherwise expect MCP to start working. It will
    // not: `atlas_api_access` and `mcp_user_roles` are a matched pair written
    // from one grant, and the second is a separate owner decision.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    const message = explainMcpRefusal(401, 'api-key', { said: LANE_SENTENCE })!;
    expect(message).toMatch(/Atlas entitlement on its own/i);
    expect(message).toMatch(/separate\s+grant/i);
  });

  it('names the ENTITLEMENT gate, not the lanes, when that gate refused', async () => {
    // NEW, and the sharpest of the bugs this change fixes. The old code told
    // someone whose entitlement had lapsed to ask for MCP access: advice for
    // a problem they did not have, while the one they did have went
    // unmentioned. A refusal naming the wrong gate is worse than no advice.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    for (const code of [
      'ATLAS_ENTITLEMENT_ABSENT',
      'ATLAS_ENTITLEMENT_INACTIVE',
      'ATLAS_ENTITLEMENT_UNVERIFIED',
      'ATLAS_ENTITLEMENT_UNSPECIFIED',
    ]) {
      const message = explainMcpRefusal(403, 'api-key', {
        said: 'Atlas access required',
        code,
      })!;
      expect(message, code).toMatch(/ENTITLEMENT gate/);
      expect(message, code).not.toMatch(/PRODUCT lane/);
      // And it must not claim the account IS registered for MCP either --
      // this refusal is silent on that, and saying so is the point.
      expect(message, code).toMatch(/says nothing about whether/i);
    }
  });

  it('does not say \u201cscope is not the missing part\u201d when scope IS', async () => {
    // NEW. The lane paragraph asserts scope is irrelevant. For
    // KEY_SCOPE_INSUFFICIENT that is plainly false, and the old code emitted
    // it anyway -- a true-sounding sentence that contradicts the very code
    // the server returned.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    const message = explainMcpRefusal(403, 'api-key', {
      said: 'Capability not in key scopes',
      code: 'KEY_SCOPE_INSUFFICIENT',
    })!;
    expect(message).toMatch(/scope IS the missing part/i);
    expect(message).not.toMatch(/Scope is not the missing part/);
  });

  it('says so when the server really DID give no reason', async () => {
    // The honest other half: the old claim was wrong because the server
    // spoke, not because servers always do. With nothing to quote, the
    // message must not imply a quote.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    const message = explainMcpRefusal(401, 'api-key')!;
    expect(message).toMatch(/gave no reason/i);
    expect(message, 'an empty quotation reads as a server saying nothing of substance')
      .not.toMatch(/\u201c\u201d/);
  });

  it('says re-authenticating cannot fix a KNOWN lane refusal', async () => {
    // Property kept from the old test, now scoped to the case where it is
    // actually true. Without it, a developer repeats a step that cannot help
    // while the real cause stays unexamined.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    const message = explainMcpRefusal(401, 'api-key', { said: LANE_SENTENCE })!;
    expect(message).toContain('will NOT help');
  });

  it('but OFFERS re-authentication when the cause is unknown', async () => {
    // The old test asserted `will NOT help` with NO evidence at all, which
    // made the client wrong about the commonest real case: an expired or
    // mistyped credential, where logging in again is exactly the fix. A flat
    // "that will not help" is a false statement when nothing is known.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    const message = explainMcpRefusal(401, 'api-key')!;
    expect(message).not.toContain('will NOT help');
    expect(message).toMatch(/invalid or expired/i);
    expect(message).toMatch(/login/);
  });

  it('no longer claims the server was silent', async () => {
    // THE RETIRED ASSERTION, kept as its inverse so the claim cannot come
    // back. This test used to REQUIRE the sentence "none of these is ruled
    // out here", which was the client telling a developer the server had
    // said nothing while the server was saying exactly what was wrong.
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    const message = explainMcpRefusal(403, 'memory-token', { said: LANE_SENTENCE })!;
    expect(message).not.toMatch(/does not say which/i);
    expect(message).not.toMatch(/none of these is ruled out/i);
  });

  it('tolerates the server REWORDING the lane sentence', async () => {
    // The corroboration check is deliberately loose: two independent markers,
    // not the whole sentence. A server dropping "narrow" must not silently
    // demote a corroborated explanation to a hedged one -- that failure would
    // be invisible, because the hedged text is also reasonable prose.
    const { namesBothLanes } = await import('../src/commands/mcp.js');
    expect(namesBothLanes('A product assertion or developer credential is required.')).toBe(true);
    expect(namesBothLanes(LANE_SENTENCE)).toBe(true);
    // And the negative control, so the predicate is not simply true:
    expect(namesBothLanes('A product assertion is required.')).toBe(false);
    expect(namesBothLanes('Unauthorized')).toBe(false);
    expect(namesBothLanes(undefined)).toBe(false);
  });

  it('does not blame atlas_only, which refuses a lane no developer uses', async () => {
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    for (const kind of ['api-key', 'memory-token'] as const) {
      expect(explainMcpRefusal(401, kind)).not.toMatch(/atlas.?only/i);
      // And it must not single out the API key as unsupported: both
      // credentials authenticate through the same lane.
      expect(explainMcpRefusal(401, kind)).not.toContain('does not accept a developer API key');
    }
  });

  it('names the credential that was actually used', async () => {
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    expect(explainMcpRefusal(401, 'api-key')).toContain('developer API key');
    expect(explainMcpRefusal(401, 'memory-token')).toContain('memory token');
  });

  it('says nothing for a status that is not a refusal', async () => {
    const { explainMcpRefusal } = await import('../src/commands/mcp.js');
    for (const status of [200, 404, 429, 500, 502]) {
      expect(explainMcpRefusal(status, 'api-key'), String(status)).toBeNull();
    }
  });
});

describe('doctor probe tuning', () => {
  it('waits longer than the slowest response measured on this edge', async () => {
    // Phase 7 measured 6.8s, 12.3s and 15.8s on the MCP health path in one
    // pass. A cutoff near that spread reports a slow service as no service.
    const source = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../src/commands/doctor.ts', import.meta.url), 'utf8'),
    );
    const timeout = /const PROBE_TIMEOUT_MS = ([\d_]+);/.exec(source)?.[1]?.replace(/_/g, '');
    expect(Number(timeout)).toBeGreaterThanOrEqual(30_000);

    const attempts = /const PROBE_ATTEMPTS = (\d+);/.exec(source)?.[1];
    expect(Number(attempts)).toBeGreaterThanOrEqual(3);
  });
});

describe('authorization advice', () => {
  /**
   * This exists because the advice it tests was claimed in a commit message
   * and was not in the code. A patch silently failed to apply, the script
   * reported success unconditionally, and no test asserted the behaviour —
   * so three signals agreed and all three were empty.
   */
  it('gives a different, actionable remedy for each reason', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');

    const scope = authorizationAdvice('KEY_SCOPE_INSUFFICIENT')!;
    const classified = authorizationAdvice('OUTSIDE_PUBLISHED_CONTRACT')!;
    const undescribed = authorizationAdvice('OPERATION_NOT_DESCRIBED')!;
    const session = authorizationAdvice('CREDENTIAL_MANAGEMENT_SESSION_ONLY')!;

    // Each names the thing to do, and they are genuinely different things.
    expect(scope).toContain('does not carry the scope');
    expect(scope).toContain('eventium login --api-key');

    // The two contract refusals. Both say no key helps; they differ on whether
    // anything helps, which is what a developer actually needs to know.
    expect(classified).toContain('administrative or internal');
    expect(classified).toContain('product decision');
    expect(undescribed).toContain('not described in the published API');
    expect(undescribed).toContain('added to the published contract');

    expect(session).toContain('signed-in browser session');
    expect(session).toContain('no key may enumerate or');

    expect(new Set([scope, classified, undescribed, session]).size).toBe(4);
  });

  it('does not send either contract refusal to mint a key', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    // The remedy that cannot work, for the reason it cannot work.
    for (const code of ['OUTSIDE_PUBLISHED_CONTRACT', 'OPERATION_NOT_DESCRIBED']) {
      expect(authorizationAdvice(code), code).not.toContain('Create a key');
    }
  });

  it('says nothing for codes it does not recognise', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    for (const code of ['UNAUTHENTICATED', 'QUOTA_EXCEEDED', 'HTTP_500', 'some_future_code']) {
      expect(authorizationAdvice(code), code).toBeNull();
    }
  });

  it('covers every reason the runtime maps', async () => {
    // The real guard: if the runtime learns a fifth reason, this fails until
    // the CLI learns what to say about it.
    const { AUTHORIZATION_REASON_CODES } = await import('@eventium/agent-runtime');
    const { authorizationAdvice } = await import('../src/advice.js');

    const mapped = [...new Set(Object.values(AUTHORIZATION_REASON_CODES))];

    // The floor. This derives entirely from the reason map, so emptying that
    // map would produce an empty `uncovered` and a green test -- every
    // refusal reaching a developer with no advice, and the suite reporting
    // full coverage of nothing.
    expect(mapped.length).toBeGreaterThan(4);
    expect(mapped).toContain('KEY_SCOPE_INSUFFICIENT');

    const uncovered = mapped.filter((code) => authorizationAdvice(code) === null);
    expect(uncovered, `mapped by the runtime, no advice in the CLI: ${uncovered.join(', ')}`).toEqual([]);
  });
});

/**
 * The two dead ends the advice has to name.
 *
 * Both were measured, not assumed, and both are things a developer would
 * otherwise spend time discovering: there is no published way for a key to
 * read its own scopes, and "the published contract" is a fetchable document
 * rather than a policy.
 */
describe('authorization advice names the dead ends', () => {
  it('says the CLI cannot show a key its own scopes', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    const advice = authorizationAdvice('KEY_SCOPE_INSUFFICIENT') ?? '';
    expect(advice).toMatch(/cannot show what your current key carries/);
    // The remedy that does work must still be there.
    expect(advice).toMatch(/eventium login --api-key/);
  });

  it('names the contract document for the refusal a document would fix', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    const advice = authorizationAdvice('OPERATION_NOT_DESCRIBED') ?? '';
    expect(advice).toContain('/api/openapi.json');
    // The distinction that makes the refusal comprehensible: the request is
    // fine, the document is the problem.
    expect(advice).toMatch(/simply absent from it/);
    expect(advice).not.toMatch(/Create a key/);
  });

  it('does NOT send a classified-out route to read the contract', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    const advice = authorizationAdvice('OUTSIDE_PUBLISHED_CONTRACT') ?? '';
    // Pointing here would say the remedy is a description. It is not: the
    // route is classified out of the developer surface, and no document
    // changes that. The near-identical wording of the two refusals is exactly
    // why this is asserted rather than assumed.
    expect(advice).not.toContain('/api/openapi.json');
    expect(advice).toContain('product decision');
  });
});

/**
 * A single-use code rejected moments after it was issued.
 *
 * `exchangeCode` performs exactly one request and never retries, which is the
 * right design — an authorization code is single-use, so retrying the exchange
 * cannot succeed — but it means the failure reaches the developer verbatim and
 * reads as permanent. "invalid_grant" with a 400 is correctly not retryable
 * and correctly NOT a dead end: the flow can be run again.
 *
 * The distinction the advice has to carry is between "retry this request"
 * (impossible) and "start over" (the actual remedy), because a developer told
 * a 400 is permanent will stop.
 */
describe('a rejected authorization code', () => {
  it('maps to a code the advice can key on', async () => {
    const { exchangeCode } = await import('../src/auth.js');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Unknown code' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    await expect(
      exchangeCode({
        metadata: {
          issuer: 'https://example.test',
          authorization_endpoint: 'https://example.test/authorize',
          token_endpoint: 'https://example.test/token',
        },
        code: 'code',
        redirectUri: 'http://127.0.0.1:1/callback',
        pkce: { verifier: 'v'.repeat(43), challenge: 'c'.repeat(43), method: 'S256' },
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'OAUTH_INVALID_GRANT', retryable: false });
  });

  it('tells the developer to start over, not to retry', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    const advice = authorizationAdvice('OAUTH_INVALID_GRANT') ?? '';
    expect(advice).toMatch(/single-use/);
    expect(advice).toMatch(/eventium login\u2019 again/);
    // The discrimination that matters: once is start-over, repeatedly is a bug.
    expect(advice).toMatch(/repeatedly rather than occasionally/);
  });

  it('does not speculate about the server to the developer', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    const advice = authorizationAdvice('OAUTH_INVALID_GRANT') ?? '';
    // Phase 1's per-worker-storage mechanism is their finding to confirm, and
    // a sentence about gunicorn workers helps nobody who is trying to log in.
    for (const leak of ['worker', 'gunicorn', 'process', 'dict']) {
      expect(advice.toLowerCase()).not.toContain(leak);
    }
  });
});

/**
 * Reporting what `/api/health` said, as the service's own claim.
 *
 * The bodies below are real shapes, not invented ones. The production
 * response was fetched on 2026-11-20 and the mismatch/declared shapes come
 * from the resolver in `backend/app.py` on the lineage production actually
 * runs — which is `feat/devx-sandbox-20261108`, not `main`. `main`'s response
 * has no `commit_sha_source` at all, so its absence is a case rather than an
 * oversight.
 */
describe('describeHealth', () => {
  it('labels a build-derived commit as build-derived', async () => {
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({
        commit_sha: 'c1c4b7633bded568f682e87563c42f307646cd8b',
        commit_sha_source: 'build',
        service: 'eventium-api',
        status: 'ok',
      }),
    );
    expect(result.status).toBe('ok');
    // Measured stale on production while a newer commit was serving, so the
    // label names the speaker instead of ranking the claim.
    expect(result.detail).toBe(
      'reachable c1c4b76 (build \u2014 self-reported, not verifiable from here)',
    );
    expect(result.note).toBeUndefined();
  });

  it('says a declared pin is not verified against the running build', async () => {
    // The distinction that matters: a declared pin is a claim about
    // configuration, not about running code.
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({ commit_sha: 'abc1234def', commit_sha_source: 'declared', status: 'ok' }),
    );
    expect(result.status).toBe('ok');
    expect(result.detail).toMatch(/declared pin/);
    expect(result.detail).toMatch(/not verified/);
  });

  it('warns, and names both commits, when the service reports a mismatch', async () => {
    // This is the recorded incident on this platform: an API advertising a
    // commit it was not running. The service detects it; the client was
    // discarding it and printing a confident SHA.
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({
        commit_sha: 'aaaaaaa1111',
        commit_sha_source: 'build',
        declared_commit_sha: 'bbbbbbb2222',
        commit_sha_mismatch: true,
        status: 'ok',
      }),
    );
    expect(result.status).toBe('warn');
    expect(result.note).toMatch(/aaaaaaa/);
    expect(result.note).toMatch(/bbbbbbb/);
    expect(result.note).toMatch(/unattributed/);
  });

  it('warns when the body contradicts the 200', async () => {
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(JSON.stringify({ commit_sha: 'abc1234', status: 'degraded' }));
    expect(result.status).toBe('warn');
    expect(result.note).toMatch(/degraded/);
    expect(result.note).toMatch(/despite answering 200/);
  });

  it('claims no source when the service states none', async () => {
    // `main`'s shape. Assuming "build" here would upgrade the claim on the
    // strength of nothing.
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(JSON.stringify({ commit_sha: 'abc1234def', status: 'ok' }));
    expect(result.status).toBe('ok');
    expect(result.detail).toBe('reachable abc1234');
    expect(result.detail).not.toMatch(/build/);
  });

  it('treats an unreadable or commit-less body as merely reachable', async () => {
    const { describeHealth } = await import('../src/commands/doctor.js');
    for (const raw of ['', 'not json', '{}', JSON.stringify({ status: 'ok' })]) {
      const result = describeHealth(raw);
      expect(result.status, raw).toBe('ok');
      expect(result.detail, raw).toBe('reachable');
    }
  });

  it('does not print "unknown" as though it were a commit', async () => {
    // The resolver sends `commit_sha: "unknown"` with source `unavailable`
    // when it cannot determine its own build. "reachable unknown" would read
    // as a seven-character sha.
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({ commit_sha: 'unknown', commit_sha_source: 'unavailable', status: 'ok' }),
    );
    expect(result.detail).toBe('reachable');
  });
});

/**
 * The browser launcher must not hand the URL to a shell.
 *
 * `eventium login` failed with `unauthorized_client`, and two sessions spent
 * an hour looking for a client-registration problem that did not exist.
 * Phase 1 proved the server accepts the CLI's request shape; the cause was
 * this client handing an OAuth authorize URL to `cmd.exe`, where `&` is a
 * command separator.
 *
 * Measured against a server recording what arrived:
 *
 *   cmd /c start "" <url>         1 parameter  (?response_type=code)
 *   cmd /c start "" "<url>"       0 parameters (nothing arrived)
 *   rundll32 url.dll,...  <url>   7 parameters (complete)
 *
 * An authorize URL is almost entirely `&`, so the server saw one parameter
 * and answered exactly as it should have.
 *
 * These assert the launch cannot be shell-parsed, which is cheap and catches
 * the whole class. Actually opening a browser needs a desktop and is not
 * something a suite should do.
 */
describe('browser launch', () => {
  const AUTHORIZE =
    'https://api.eventium.ai/oauth/authorize?response_type=code&client_id=eventium-cli' +
    '&redirect_uri=http%3A%2F%2F127.0.0.1%3A8976%2Fcallback&state=s&code_challenge=c' +
    '&code_challenge_method=S256&scope=memory.read';

  it('never invokes a shell on Windows', async () => {
    const { browserCommand } = await import('../src/auth.js');
    const [command] = browserCommand('win32', AUTHORIZE);
    // The specific regression: cmd.exe splits the URL at its first `&`.
    expect(command.toLowerCase()).not.toContain('cmd');
    expect(command.toLowerCase()).not.toContain('powershell');
    expect(command.toLowerCase()).not.toContain('start');
  });

  it('passes the URL as ONE intact argument on every platform', async () => {
    const { browserCommand } = await import('../src/auth.js');
    for (const platform of ['win32', 'darwin', 'linux'] as NodeJS.Platform[]) {
      const [, args] = browserCommand(platform, AUTHORIZE);
      // Exactly one argument equals the URL, byte for byte. A split or a
      // re-quoted copy would both fail here.
      const intact = args.filter((arg) => arg === AUTHORIZE);
      expect(intact, `${platform} did not pass the URL intact`).toHaveLength(1);
    }
  });

  it('keeps every query parameter', async () => {
    const { browserCommand } = await import('../src/auth.js');
    const [, args] = browserCommand('win32', AUTHORIZE);
    const passed = args.find((arg) => arg.includes('oauth/authorize'));
    expect(passed).toBeDefined();
    // Seven, counted from the URL itself rather than hardcoded, so the test
    // does not need editing when a parameter is added.
    const expected = AUTHORIZE.split('?')[1]!.split('&').length;
    expect(passed!.split('?')[1]!.split('&')).toHaveLength(expected);
    // The parameters whose absence produced the error.
    expect(passed).toContain('client_id=');
    expect(passed).toContain('redirect_uri=');
    expect(passed).toContain('code_challenge=');
  });

  it('uses the platform-conventional opener elsewhere', async () => {
    const { browserCommand } = await import('../src/auth.js');
    expect(browserCommand('darwin', AUTHORIZE)[0]).toBe('open');
    expect(browserCommand('linux', AUTHORIZE)[0]).toBe('xdg-open');
  });
});

/**
 * The three new gateway codes need advice, not just classification.
 *
 * `TURN_TOO_LARGE` in particular points at a defect in the CLIENT — a
 * conversation growing without bound — and the ceiling is above the widest
 * routed context window, so it can only refuse a turn no model would have
 * accepted. "Retry later" would be exactly wrong.
 */
describe('advice for the sandbox and size codes', () => {
  it('sends an oversized turn to fork, not to retry', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    const advice = authorizationAdvice('TURN_TOO_LARGE') ?? '';
    // Matched case-insensitively and across the hard wrap. These advice
    // strings are manually line-broken, and the phrase now straddles a break,
    // so an exact-literal match fails on wrapping alone. The PROPERTY this row
    // asserts is that the user is told retrying is pointless; the capitalisation
    // and the break position are not the contract.
    //
    // It broke when R1X-089 reworded the sentence, and it broke HERE while the
    // runtime suite stayed green: the advice table lives in the runtime and
    // cli/src/advice.ts re-exports it, so a shared string carries assertions in
    // BOTH packages and one suite cannot clear a change to it.
    expect(advice).toMatch(/retrying\s+will not help/i);
    expect(advice).toMatch(/resent and grown each turn/);
    // The remedy that exists, named by the command that does it.
    expect(advice).toContain('eventium sessions --fork');
  });

  it('tells apart the sandbox failure that IS transient from the one that is not', async () => {
    const { authorizationAdvice } = await import('../src/advice.js');
    const transient = authorizationAdvice('SANDBOX_DEPENDENCY_UNAVAILABLE') ?? '';
    const permanent = authorizationAdvice('SANDBOX_STEP_FAILED') ?? '';

    expect(transient).toMatch(/transient/);
    expect(transient).toMatch(/again is the right response/);

    // The neighbouring 502 that must NOT be looped on — the status says retry
    // and the code says otherwise.
    expect(permanent).toMatch(/not a transient/);
    expect(permanent).toMatch(/keep failing/);
    expect(transient).not.toBe(permanent);
  });
});

describe('the doctor summary counts what did not run', () => {
  /**
   * Found by Phase 7 driving `doctor` with no credential: the summary read
   * `0 failed, 1 need attention` while **4 of 8 checks never executed**. The
   * body was scrupulous -- every skip marked, every skip explained -- which is
   * what makes this shape dangerous: the record is honest and the summary is
   * not, and the summary is the line a person pastes into a readiness note.
   *
   * Worse, found while fixing it: with skips and no failures the code took the
   * all-clear branch and printed "Everything checked is working." True as
   * written and read as "everything is working" by anyone not parsing the
   * participle.
   *
   * Extracted from the command to be asserted. It was inline in a function
   * that writes through a context, which is why the one line most likely to be
   * quoted was the one line never tested.
   */
  const check = (status: 'ok' | 'warn' | 'fail' | 'skip') => ({
    name: status,
    status,
    detail: status,
  });

  it('names the unexecuted checks beside the failed ones', async () => {
    const { summarise } = await import('../src/commands/doctor.js');
    const summary = summarise([
      check('ok'),
      check('ok'),
      check('warn'),
      check('skip'),
      check('skip'),
    ]);

    expect(summary.tally).toBe('0 failed, 1 need attention, 2 of 5 did not run.');
    expect(summary.clean).toBe(false);
    expect(summary.note).toContain('proves nothing');
  });

  it('never calls it an all-clear while a check was skipped', async () => {
    // The specific regression: no failures, no warnings, and four skips must
    // not reach the all-clear branch.
    const { summarise } = await import('../src/commands/doctor.js');
    const summary = summarise([check('ok'), check('skip'), check('skip')]);

    expect(summary.clean).toBe(false);
    expect(summary.tally).not.toContain('Everything');
    expect(summary.tally).toContain('2 of 3 did not run');
  });

  it('does not call an empty set an all-clear', async () => {
    // Phase 7 measured this on the shipped source: `summarise([])` returned
    // `clean: true` with "everything was checked". `all()` over an empty
    // sequence, inside the fix for that family, and the cases this file
    // covered were ok/ok, ok/skip, ok/skip/skip and fail -- never [].
    const { summarise } = await import('../src/commands/doctor.js');
    const summary = summarise([]);

    expect(summary.clean).toBe(false);
    expect(summary.tally).toBe('No checks ran.');
    expect(summary.note).toBe('That is not a pass.');
    // The specific false assertion the strengthened wording introduced.
    expect(summary.tally).not.toContain('everything was checked');
  });

  it('gives an unqualified all-clear only when everything ran', async () => {
    const { summarise } = await import('../src/commands/doctor.js');
    const summary = summarise([check('ok'), check('ok')]);

    expect(summary.clean).toBe(true);
    expect(summary.tally).toBe('Everything checked is working, and everything was checked.');
    expect(summary.note).toBeNull();
  });

  it('mentions the edge proxy only when something actually failed', async () => {
    // The retry note was unconditional on the non-clean branch, which put an
    // excuse for a failure next to a tally with no failures in it.
    const { summarise } = await import('../src/commands/doctor.js');
    expect(summarise([check('ok'), check('skip')]).note).not.toContain('edge proxy');
    expect(summarise([check('fail')]).note).toContain('edge proxy');
  });
});



describe('the service can say its own identity is not trustworthy', () => {
  /**
   * Measured on production 2026-11-21, after `cdfcbf5`:
   *
   * ```json
   * {"commit_sha":"c1c4b76...","commit_sha_source":"declared_source_commit",
   *  "identity_verifiable":false,"identity_note":"Set from the environment,
   *  not derived from the running build...","status":"ok"}
   * ```
   *
   * The day before, this endpoint reported `commit_sha_source: "build"` four
   * minutes after a different commit went live, and two sessions' wait scripts
   * read that as a failed deploy. `doctor` grew its own hedge in response,
   * because the service offered no way to ask.
   *
   * Now it answers. A client that keeps printing its own guess while ignoring
   * the server's explicit disclaimer is reading past the thing it asked for.
   */
  it('prefers the service’s disclaimer over any label this client would pick', async () => {
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({
        commit_sha: 'c1c4b7633bded568f682e87563c42f307646cd8b',
        commit_sha_source: 'declared_source_commit',
        identity_verifiable: false,
        identity_note: 'Set from the environment, not derived from the running build.',
        status: 'ok',
      }),
    );

    expect(result.detail).toBe('reachable c1c4b76 (the service says this is not verifiable)');
    expect(result.note).toBe('Set from the environment, not derived from the running build.');
    // Reported, not condemned. A service saying its identity cannot be
    // verified is being honest rather than unhealthy, and colouring that as a
    // fault trains people to ignore the one field telling the truth here.
    expect(result.status).toBe('ok');
  });

  it('keeps its own hedge when the service does not say', async () => {
    // Older deployments send no `identity_verifiable`. Absence is absence: the
    // client falls back to naming the speaker rather than assuming either
    // answer.
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({ commit_sha: 'c1c4b76', commit_sha_source: 'build', status: 'ok' }),
    );

    expect(result.detail).toBe(
      'reachable c1c4b76 (build \u2014 self-reported, not verifiable from here)',
    );
    expect(result.note).toBeUndefined();
  });

  it('treats identity_verifiable: true as a claim it does not have to hedge', async () => {
    // The other polarity, so the field is READ rather than merely triggering
    // on its presence. A test covering only `false` would pass if the code
    // checked `'identity_verifiable' in body`.
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({
        commit_sha: 'c1c4b76',
        commit_sha_source: 'build',
        identity_verifiable: true,
        identity_note: 'should not be shown',
        status: 'ok',
      }),
    );

    // The client keeps its own hedge even here, and that is deliberate.
    // `identity_verifiable: true` is still a claim a subject makes about
    // itself, and yesterday proved exactly such a claim false: this endpoint
    // reported `commit_sha_source: "build"` four minutes after a different
    // commit went live. "not verifiable FROM HERE" is a statement about this
    // client's ability, which stays true whatever the service asserts.
    //
    // What changes is that there is no disclaimer to relay.
    expect(result.detail).toBe(
      'reachable c1c4b76 (build — self-reported, not verifiable from here)',
    );
    expect(result.detail).not.toContain('the service says');
    expect(result.note).toBeUndefined();
  });

  it('still warns when the service reports a mismatch, disclaimer or not', async () => {
    // The disclaimer must not outrank a stated contradiction. A service saying
    // "my identity is unverifiable AND my build does not match my pin" is
    // reporting a deployment problem, and that is the louder fact.
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({
        commit_sha: 'aaaaaaa',
        declared_commit_sha: 'bbbbbbb',
        commit_sha_mismatch: true,
        identity_verifiable: false,
        identity_note: 'ignored here',
        status: 'ok',
      }),
    );

    expect(result.status).toBe('warn');
    expect(result.note).toContain('does not match its declared pin');
  });

  it('still warns when the service says it is not ok', async () => {
    const { describeHealth } = await import('../src/commands/doctor.js');
    const result = describeHealth(
      JSON.stringify({ commit_sha: 'c1c4b76', identity_verifiable: false, status: 'degraded' }),
    );

    expect(result.status).toBe('warn');
  });
});


describe('the token exchange sends every parameter the server binds on', () => {
  /**
   * RFC 6749 4.1.3 makes `client_id` REQUIRED for a public client and
   * `redirect_uri` REQUIRED whenever it appeared in the authorization request.
   * A conforming client sends both; this one does, and now says so where a
   * change can break it.
   *
   * The reason this is worth a test rather than a glance: Phase 1 tightened
   * the token endpoint so that an omitted parameter is a REFUSAL rather than a
   * skipped check. Before that, omitting `client_id` silently bypassed the
   * client allow-list, the client-secret check and the client binding at once
   * -- four gates disabled by sending nothing. Our correctness here was
   * previously indistinguishable from our luck.
   */
  async function sentBody(): Promise<URLSearchParams> {
    const { exchangeCode } = await import('../src/auth.js');
    let captured = '';

    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      captured = String(init?.body ?? '');
      return new Response(JSON.stringify({ access_token: 't', token_type: 'Bearer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    await exchangeCode({
      metadata: {
        issuer: 'https://example.test',
        authorization_endpoint: 'https://example.test/authorize',
        token_endpoint: 'https://example.test/token',
      },
      code: 'the-code',
      redirectUri: 'http://127.0.0.1:8765/callback',
      pkce: { verifier: 'v'.repeat(43), challenge: 'c'.repeat(43), method: 'S256' },
      fetchImpl,
    });

    return new URLSearchParams(captured);
  }

  it('sends client_id and redirect_uri, which an omission-tolerant server made optional', async () => {
    const body = await sentBody();

    expect(body.get('client_id')).toBe('eventium-cli');
    expect(body.get('redirect_uri')).toBe('http://127.0.0.1:8765/callback');
  });

  it('sends the grant, the code and the PKCE verifier', async () => {
    const body = await sentBody();

    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('the-code');
    // PKCE is optional on the server today and Phase 1 has recommended making
    // it mandatory. This client sends S256 regardless, so that change is not
    // a break here -- asserted, because "we were going to be fine anyway" is
    // the claim most worth checking before someone else ships the change.
    expect(body.get('code_verifier')).toBe('v'.repeat(43));
  });

  it('names every parameter it sends, so an addition is a decision', async () => {
    // The whole set, not just the presence of the interesting ones. A client
    // that quietly grew a sixth parameter -- a secret, say -- would otherwise
    // pass every assertion above.
    const body = await sentBody();

    expect([...body.keys()].sort()).toEqual([
      'client_id',
      'code',
      'code_verifier',
      'grant_type',
      'redirect_uri',
    ]);
  });

  it('posts form-encoded, which is the only shape the endpoint parses', async () => {
    const { exchangeCode } = await import('../src/auth.js');
    let contentType = '';

    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      contentType = String((init?.headers as Record<string, string>)?.['Content-Type'] ?? '');
      return new Response(JSON.stringify({ access_token: 't', token_type: 'Bearer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    await exchangeCode({
      metadata: {
        issuer: 'https://example.test',
        authorization_endpoint: 'https://example.test/authorize',
        token_endpoint: 'https://example.test/token',
      },
      code: 'c',
      redirectUri: 'http://127.0.0.1:1/callback',
      pkce: { verifier: 'v'.repeat(43), challenge: 'c'.repeat(43), method: 'S256' },
      fetchImpl,
    });

    expect(contentType).toBe('application/x-www-form-urlencoded');
  });
});
