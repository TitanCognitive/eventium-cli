/**
 * Reading the discovery route: classification, retries, and what must NOT happen.
 *
 * The refusal classification is SHARED with the `items`-shaped collections
 * rather than re-derived here, so a mutation that breaks one consumer breaks
 * this one too -- verified by mutation, not assumed from the import.
 *
 * `not-served` is the EXPECTED outcome today: the route is registered in a
 * candidate route table and absent from the deployed `13c02c4`. It is asserted
 * as a first-class answer precisely so the client cannot present the deploy gap
 * as a developer error.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchProjectSessions } from '../src/project-sessions.js';

const PROJECT = '99999999-9999-4999-8999-999999999999';
const BASE = 'https://api.example.test';

function reply(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

/** A fetch that replays a queue, recording every call it received. */
function stub(queue: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next === undefined) throw new Error('stub exhausted');
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const ROW = {
  session_id: '22222222-2222-4222-8222-222222222222',
  status: 'busy',
  request_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  state: 'PRESENT',
  last_sequence: 1234,
  terminal_sequence: null,
  cancelled: false,
  pending_approval_id: null,
};

describe('the request this makes, and the one it must never make', () => {
  it('GETs the documented path with an Accept header', async () => {
    const { impl, calls } = stub([reply(200, { sessions: [ROW] })]);
    await fetchProjectSessions(BASE, 'k-test', PROJECT, impl);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(BASE + '/v1/projects/' + PROJECT + '/sessions');
    expect(calls[0]?.init?.method).toBe('GET');
    expect((calls[0]?.init?.headers as Record<string, string>).Accept).toBe('application/json');
  });

  it('is READ-ONLY in source, which is load-bearing and not incidental', () => {
    // Reconnect is a POST of the same client_request_id: the server tails an id
    // it already holds and REGISTERS AND DISPATCHES one it has never seen. This
    // read is how the client tells those apart, which makes it a PRECONDITION
    // of reattach -- and a write verb here would make the precondition itself
    // capable of starting the work it exists to avoid starting twice.
    const src = readFileSync(new URL('../src/project-sessions.ts', import.meta.url), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
    expect(code).toContain("method: 'GET'");
    for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(code, verb + ' must not appear in this module').not.toContain("'" + verb + "'");
    }
    // Not vacuous: the path literal must be present, assembled nowhere, so the
    // contract scan can see it.
    expect(code).toContain('/v1/projects/');
    expect(code).toContain('/sessions`');
  });
});

describe('a 200, and the THREE empties that are not the same empty', () => {
  it('lists what it got, with the page flag', async () => {
    const { impl } = stub([reply(200, { sessions: [ROW], has_more: true })]);
    const out = await fetchProjectSessions(BASE, 'k', PROJECT, impl);
    expect(out.kind).toBe('listed');
    if (out.kind !== 'listed') return;
    expect(out.sessions).toHaveLength(1);
    expect(out.sessions[0]?.status).toBe('running');
    expect(out.hasMore).toBe(true);
    expect(out.dropped).toBe(0);
  });

  it('treats an empty list at a 200 as NONE, not as not-found', async () => {
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, stub([reply(200, { sessions: [] })]).impl)).kind).toBe(
      'none',
    );
  });

  it('does NOT report `none` when every row was DROPPED', async () => {
    // THE DISTINCTION THAT MATTERS. A document whose rows are all unusable is
    // not an empty project -- reporting it as `none` would turn a parse failure
    // into the confident claim "this project has no sessions", which is the
    // same shape as reading the wrong envelope key.
    const { impl } = stub([reply(200, { sessions: [{ status: 'busy' }, { session_id: '  ' }] })]);
    const out = await fetchProjectSessions(BASE, 'k', PROJECT, impl);
    expect(out.kind).toBe('listed');
    if (out.kind !== 'listed') return;
    expect(out.sessions).toEqual([]);
    expect(out.dropped).toBe(2);
  });

  it('calls an `items` body UNREADABLE, not an empty project', async () => {
    // CORRECTED, AND THIS TEST HAD PINNED THE DEFECT -- in a block named "the
    // empties that are not the same empty", which then asserted that they
    // were.
    //
    // `items` is the OTHER document's key. A body carrying it has no
    // `sessions` array, so this client knows nothing about the project's
    // contents -- and reporting that as `none` is precisely the envelope-key
    // defect that shipped in four official SDKs behind 826 passing tests:
    // an empty collection returned from a successful non-empty response,
    // indistinguishable from an account that has none.
    const { impl } = stub([reply(200, { items: [ROW] })]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('unreadable');
  });

  it('calls an unparseable body UNREADABLE rather than empty', async () => {
    const broken = {
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    } as unknown as Response;
    const out = await fetchProjectSessions(BASE, 'k', PROJECT, stub([broken]).impl);
    expect(out.kind).toBe('unreadable');
    if (out.kind !== 'unreadable') return;
    // The reason must be stated, because "unreadable" without a cause sends
    // someone to look at their project instead of at the response.
    expect(out.detail).toMatch(/no `sessions` array|did not parse/i);
  });

  it('keeps `sessions: []` as a GENUINE none, so the split is not a blanket', async () => {
    // THE INVERSE CONTROL. A rule that called every empty answer unreadable
    // would satisfy both assertions above while destroying the one empty that
    // IS an answer: the server stating this project has no sessions.
    const { impl } = stub([reply(200, { sessions: [] })]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('none');
  });

  it('distinguishes a MISSING collection from an empty one at the parser level', async () => {
    // Asserted on the parser rather than only through the fetch, so the
    // distinction has a home that does not depend on HTTP.
    const { describeProjectSessions } = await import('../src/project-sessions.js');
    expect(describeProjectSessions({ sessions: [] }).collectionPresent).toBe(true);
    expect(describeProjectSessions({}).collectionPresent).toBe(false);
    expect(describeProjectSessions(undefined).collectionPresent).toBe(false);
    expect(
      describeProjectSessions({ items: [ROW] } as unknown as { sessions?: never }).collectionPresent,
    ).toBe(false);
  });
});

describe('refusals, classified by the SHARED classifier', () => {
  it('names a 401 as unauthenticated', async () => {
    const { impl } = stub([reply(401, { error: { code: 'unauthenticated', message: 'no' } })]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('unauthenticated');
  });

  it('names an entitlement 403 as an account grant, not an authorization failure', async () => {
    // The entitlement gate runs BEFORE authorization on this platform, so this
    // is the likeliest 403 here. Calling it `forbidden` would send a developer
    // to check their key when the answer is an account grant.
    const { impl } = stub([
      reply(403, { error: { code: 'atlas_entitlement_absent', message: 'no grant' } }),
    ]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('entitlement');
  });

  it('keeps a NON-entitlement 403 as forbidden', async () => {
    const { impl } = stub([reply(403, { error: { code: 'scope_denied', message: 'nope' } })]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('forbidden');
  });

  it('reports a 404 as NOT-SERVED and does not retry it', async () => {
    // The expected answer today: the route is in a CANDIDATE table and absent
    // from the deployed 13c02c4. This outcome exists so the client states the
    // deploy gap rather than blaming the credential -- and retrying cannot
    // change whether a deployment serves a path.
    const { impl, calls } = stub([reply(404, { error: 'not found' })]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('not-served');
    expect(calls).toHaveLength(1);
  });

  it('🔴 reports a 405 as METHOD-NOT-ALLOWED, because on /v1 the route exists', async () => {
    // THIS TEST USED TO ASSERT `not-served`, AND THAT WAS THE DEFECT.
    //
    // The 404/405 mapping is per-family and the two families are reversed.
    // Under `/api` a CORS catch-all makes every path match a rule, so absence
    // shows as 405. This route is `/v1/projects/{id}/sessions`, where no
    // catch-all applies and the ordinary meanings hold: 405 means the route IS
    // registered and refused the method. Measured 2026-11-28 on api and
    // api-next, 3/3 stable, including `POST /v1/projects/<uuid>/sessions -> 405`
    // on a route that is registered GET-only.
    //
    // So the old assertion made the client say "this deployment does not serve
    // remote session discovery and retrying cannot change that" about a route
    // that is there -- which sends the developer to the deployment, the one
    // place the answer is not.
    //
    // 🔴 And the fixture held its own refutation the whole time: the body it
    // replies with is `method not allowed`. The test read the status and
    // asserted a meaning the body contradicted.
    const { impl } = stub([reply(405, { error: 'method not allowed' })]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe(
      'method-not-allowed',
    );
  });
});

describe('one 502 is not a verdict on this infrastructure', () => {
  it('RETRIES a 5xx and succeeds rather than reporting a failure', async () => {
    // The shared edge proxy is CPU-starved and returns intermittent 502s.
    // Treating the first as an answer would report a working service as broken
    // -- measured behaviour of this platform, not a defensive guess.
    const { impl, calls } = stub([reply(502, { error: 'bad gateway' }), reply(200, { sessions: [ROW] })]);
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('listed');
    expect(calls).toHaveLength(2);
  });

  it('gives up after the shared attempt budget and REPORTS the count', async () => {
    const { impl, calls } = stub([
      reply(502, { error: 'a' }),
      reply(502, { error: 'b' }),
      reply(502, { error: 'c' }),
    ]);
    const out = await fetchProjectSessions(BASE, 'k', PROJECT, impl);
    expect(out.kind).toBe('unreachable');
    if (out.kind !== 'unreachable') return;
    // Reported so a reader can tell "tried three times" from "tried once",
    // which is the difference between a verdict and a glance.
    expect(out.attempts).toBe(3);
    expect(calls).toHaveLength(3);
  });

  it('retries a thrown transport error as well as a 5xx', async () => {
    const seen: string[] = [];
    let n = 0;
    const impl = (async (url: string) => {
      seen.push(url);
      n += 1;
      if (n < 3) throw new Error('ECONNRESET');
      return reply(200, { sessions: [ROW] });
    }) as unknown as typeof fetch;
    expect((await fetchProjectSessions(BASE, 'k', PROJECT, impl)).kind).toBe('listed');
    expect(seen).toHaveLength(3);
  });
});

describe("against Phase 2's real contract fixtures, through the fetch path", () => {
  // In-repo at devtools/contract/v1-discovery/fixtures.json; resolved RELATIVE to
  // this test file so it is found on CI and any checkout, not just the author's host.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const FIXTURES = path.resolve(here, '..', '..', 'contract', 'v1-discovery', 'fixtures.json');

  function discovery(): { name?: string; conforms?: boolean; body?: unknown }[] {
    const file = JSON.parse(readFileSync(FIXTURES, 'utf8')) as {
      discovery?: { documents?: { name?: string; conforms?: boolean; body?: unknown }[] };
    };
    return file.discovery?.documents ?? [];
  }

  it('serves every conforming document end to end', async () => {
    const docs = discovery().filter((d) => d.conforms !== false);
    expect(docs.length).toBeGreaterThanOrEqual(7);

    const statuses: Record<string, string> = {};
    for (const doc of docs) {
      const { impl } = stub([reply(200, doc.body)]);
      const out = await fetchProjectSessions(BASE, 'k', PROJECT, impl);
      if (doc.name === 'empty_project') {
        expect(out.kind, 'an empty project is a successful empty answer').toBe('none');
        continue;
      }
      expect(out.kind, String(doc.name)).toBe('listed');
      if (out.kind !== 'listed') continue;
      expect(out.dropped, String(doc.name)).toBe(0);
      statuses[String(doc.name)] = out.sessions[0]?.status ?? 'MISSING';
    }

    // SET-EQUALITY, so a new fixture document fails here until someone says
    // what it classifies as -- rather than being walked over in silence.
    expect(statuses).toEqual({
      no_execution_attached: 'disconnected',
      running_execution: 'running',
      awaiting_approval_cross_surface: 'awaiting-approval',
      terminal_execution: 'completed',
      cancelled_execution: 'completed',
      paged: 'running',
    });
  });

  it('carries the non-conforming row through as a REPORT, not a refusal', async () => {
    const bad = discovery().find((d) => d.conforms === false);
    expect(bad, 'a conforms:false document must exist').toBeDefined();
    const { impl } = stub([reply(200, bad?.body)]);
    const out = await fetchProjectSessions(BASE, 'k', PROJECT, impl);
    // A contract violation is still a 200 with a readable row. Turning it into
    // a refusal would hide a live execution; inventing an end would misreport
    // it. So: listed, reported, and no ending claimed.
    expect(out.kind).toBe('listed');
    if (out.kind !== 'listed') return;
    expect(out.sessions[0]?.nonconforming).toBeDefined();
    expect(out.sessions[0]?.ending).toBeUndefined();
    expect(out.sessions[0]?.outcomeUnknown).toBe(true);
  });
});
