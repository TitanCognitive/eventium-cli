/**
 * Approval recovery against the DEPLOYED surface.
 *
 * `GET /v1/approvals` is in the deployed route table (`13c02c4`), so this is
 * the one remote-execution requirement with a product path today — no new
 * deploy, no discovery route, no `/v1` execution transport. A session id is all
 * it needs, and a transferable handle carries one.
 *
 * Every shape here comes from the handler at
 * `Eventium_Apex-phase5/eventium_apex/api/v1.py:2785` and `_approval_payload`
 * at `:3719`, read rather than assumed.
 */

import { describe, expect, it } from 'vitest';
import { describeApproval, fetchSessionApprovals } from '../src/session-approvals.js';

const BASE = 'https://api.example.test';
const SESSION = '22222222-2222-4222-8222-222222222222';
const APPROVAL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const REQUEST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function reply(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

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

/** Exactly the fields `_approval_payload` builds. */
const PENDING = {
  approval_id: APPROVAL,
  request_id: REQUEST,
  session_id: SESSION,
  project_id: '99999999-9999-4999-8999-999999999999',
  kind: 'shell',
  title: 'rm -rf build',
  status: 'pending',
  plan: null,
  decision_note: null,
  created_at: '2026-11-28T01:15:42.123456Z',
  decided_at: null,
};

describe('the request, which needs a session id the handler REQUIRES', () => {
  it('sends session_id as a query parameter and asks for JSON', async () => {
    const { impl, calls } = stub([reply(200, [PENDING])]);
    await fetchSessionApprovals(BASE, 'k', SESSION, impl);
    expect(calls[0]?.url).toBe(`${BASE}/v1/approvals?session_id=${SESSION}`);
    expect(calls[0]?.init?.method).toBe('GET');
  });

  it('refuses an empty session id WITHOUT calling the server', async () => {
    // The server answers a missing session_id with a 422 raised before anything
    // else, which reads like a validation complaint about the session rather
    // than a missing parameter. Refusing locally keeps the diagnosis accurate.
    const { impl, calls } = stub([]);
    const out = await fetchSessionApprovals(BASE, 'k', '   ', impl);
    expect(out.kind).toBe('session-required');
    expect(calls).toHaveLength(0);
  });

  it('names a server 422 as a MISSING PARAMETER, not a refusal', async () => {
    // The shared classifier would call this `forbidden`, which would send a
    // developer to check a credential that is working.
    const { impl } = stub([reply(422, { error: { message: 'session_id is required' } })]);
    const out = await fetchSessionApprovals(BASE, 'k', SESSION, impl);
    expect(out.kind).toBe('session-required');
    if (out.kind !== 'session-required') return;
    expect(out.detail).toMatch(/session_id/);
  });
});

describe('a BARE ARRAY, which is a third envelope shape on this platform', () => {
  it('reads the array directly rather than off a key', async () => {
    // `items` for the resource collections, `sessions` for discovery, and a
    // bare array here. Reading `body.items` would find nothing and report an
    // empty list from a successful non-empty response.
    const { impl } = stub([reply(200, [PENDING])]);
    const out = await fetchSessionApprovals(BASE, 'k', SESSION, impl);
    expect(out.kind).toBe('listed');
    if (out.kind !== 'listed') return;
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0]?.approvalId).toBe(APPROVAL);
    expect(out.approvals[0]?.requestId).toBe(REQUEST);
  });

  it('treats an EMPTY array as "nothing waiting", which is an answer', async () => {
    const { impl } = stub([reply(200, [])]);
    expect((await fetchSessionApprovals(BASE, 'k', SESSION, impl)).kind).toBe('none');
  });

  it('treats a NON-array 200 as unreadable, never as nothing waiting', async () => {
    // The distinction that matters: "nothing is waiting on a human" and "I
    // could not read the answer" are different facts, and only one of them
    // should reassure anyone. An envelope-shaped body is the likely accident.
    for (const body of [{ items: [PENDING] }, { approvals: [PENDING] }, {}, null, 'text']) {
      const { impl } = stub([reply(200, body)]);
      const out = await fetchSessionApprovals(BASE, 'k', SESSION, impl);
      expect(out.kind, JSON.stringify(body)).toBe('unreadable');
    }
  });

  it('counts unusable rows rather than dropping them silently', async () => {
    const { impl } = stub([reply(200, [PENDING, null, { kind: 'shell' }, 'junk'])]);
    const out = await fetchSessionApprovals(BASE, 'k', SESSION, impl);
    expect(out.kind).toBe('listed');
    if (out.kind !== 'listed') return;
    expect(out.approvals).toHaveLength(1);
    expect(out.dropped).toBe(3);
  });
});

describe('503 approval authority, which must not be retried into a success', () => {
  it('reports it as its own outcome and does NOT retry', async () => {
    // The handler raises this when a returned approval's project_id disagrees
    // with the session's. That is a server-side integrity statement, not a
    // transient outage -- retrying it would eventually report success for a
    // condition the server told us about.
    const { impl, calls } = stub([
      reply(503, { error: { message: 'Approval authority is inconsistent' } }),
    ]);
    const out = await fetchSessionApprovals(BASE, 'k', SESSION, impl);
    expect(out.kind).toBe('authority-inconsistent');
    expect(calls).toHaveLength(1);
  });

  it('still retries an ORDINARY 503, so the carve-out is narrow', async () => {
    // The inverse control. A rule that stopped retrying every 503 would turn
    // this platform's CPU-starved edge proxy into a permanent failure.
    const { impl, calls } = stub([
      reply(503, { error: { message: 'upstream temporarily unavailable' } }),
      reply(200, [PENDING]),
    ]);
    expect((await fetchSessionApprovals(BASE, 'k', SESSION, impl)).kind).toBe('listed');
    expect(calls).toHaveLength(2);
  });
});

describe('awaiting a decision, derived from decided_at rather than the status word', () => {
  it('reads a pending approval as awaiting a decision', () => {
    const described = describeApproval(PENDING);
    expect(described?.awaitingDecision).toBe(true);
    // The server's own word is passed through, never remapped: this client
    // cannot enumerate that vocabulary and a second one would disagree the
    // first time a status is added.
    expect(described?.status).toBe('pending');
  });

  it('reads a DECIDED approval as not awaiting, from decided_at', () => {
    const described = describeApproval({
      ...PENDING,
      status: 'approved',
      decided_at: '2026-11-28T01:16:00+00:00',
      decision_note: 'fine',
    });
    expect(described?.awaitingDecision).toBe(false);
    expect(described?.decisionNote).toBe('fine');
  });

  it('does not derive it from an UNKNOWN status word', () => {
    // A status this client has never seen must not flip the derivation. Only
    // `decided_at` decides, so a new status word cannot silently make a
    // pending approval look decided or the reverse.
    const described = describeApproval({ ...PENDING, status: 'escalated_to_owner' });
    expect(described?.awaitingDecision).toBe(true);
    expect(described?.status).toBe('escalated_to_owner');
  });

  it('REPORTS a row that claims both a decision time and a pending status', () => {
    // Self-contradictory. Resolving it either way would be a guess about an
    // authorization decision, so it is disclosed instead.
    const described = describeApproval({
      ...PENDING,
      status: 'pending',
      decided_at: '2026-11-28T01:16:00+00:00',
    });
    expect(described?.nonconforming).toMatch(/decision time and a pending status/);
  });

  it('says nothing for a consistent row, so the report is not noise', () => {
    expect(describeApproval(PENDING)?.nonconforming).toBeUndefined();
    expect(
      describeApproval({ ...PENDING, status: 'approved', decided_at: '2026-11-28T01:16:00Z' })
        ?.nonconforming,
    ).toBeUndefined();
  });

  it('parses NO timestamp, only presence', () => {
    // `_approval_timestamp` renders the same instant as `Z` on the stream
    // channel and `+00:00` on the HTTP channel, so a client comparing the text
    // would see two different values for one moment. Presence is safe to read;
    // the value is not safe to compare, which is why correlation is by
    // approval_id alone.
    const src = readSource();
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
    expect(code).not.toMatch(/Date\.parse|new Date\(|getTime\(\)/);
    // Not vacuous: the module does read the field.
    expect(code).toContain('decided_at');
  });

  it('drops a non-object row rather than dereferencing it', () => {
    for (const row of [null, 'x', 7, [], true]) {
      expect(() => describeApproval(row as never)).not.toThrow();
      expect(describeApproval(row as never)).toBeUndefined();
    }
  });
});

function readSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('node:fs').readFileSync(
    new URL('../src/session-approvals.ts', import.meta.url),
    'utf8',
  ) as string;
}
