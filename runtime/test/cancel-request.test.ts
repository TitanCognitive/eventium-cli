/**
 * Explicit cancellation on the DEPLOYED `/v1` surface.
 *
 * Every shape here comes from the handler at
 * `Eventium_Apex-phase5/eventium_apex/api/v1.py:3012`, read rather than
 * assumed. Two of its properties are the whole point of this file:
 *
 * * `status: "completed"` means the execution **had already finished
 *   successfully and nothing was cancelled.** Reporting that as a cancellation
 *   would tell a developer this client stopped work that had completed — the
 *   reassuring direction, which is the one to distrust.
 * * A replay answers `cancelled` too, so a caller **cannot** distinguish "I
 *   just cancelled it" from "it was already cancelled". The client must not
 *   claim authorship.
 */

import { describe, expect, it } from 'vitest';
import { cancelRequest, describeCancelOutcome } from '../src/cancel-request.js';

const BASE = 'https://api.example.test';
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

describe('the request', () => {
  it('POSTs the documented path', async () => {
    const { impl, calls } = stub([reply(200, { request_id: REQUEST, status: 'cancelled' })]);
    await cancelRequest(BASE, 'k', REQUEST, impl);
    expect(calls[0]?.url).toBe(`${BASE}/v1/requests/${REQUEST}/cancel`);
    expect(calls[0]?.init?.method).toBe('POST');
  });

  it('refuses an empty request id WITHOUT calling the server', async () => {
    const { impl, calls } = stub([]);
    expect((await cancelRequest(BASE, 'k', '  ', impl)).kind).toBe('unreadable');
    expect(calls).toHaveLength(0);
  });
});

describe('the two statuses, kept apart', () => {
  it('reads `cancelled` as cancelled', async () => {
    const { impl } = stub([reply(200, { request_id: REQUEST, status: 'cancelled' })]);
    expect((await cancelRequest(BASE, 'k', REQUEST, impl)).kind).toBe('cancelled');
  });

  it('reads `completed` as ALREADY COMPLETED, not as a cancellation', async () => {
    // THE GUARD. The handler reserves `completed` for a request whose durable
    // terminal was successful BEFORE cancellation was attempted -- nothing was
    // stopped. Collapsing it into `cancelled` would claim this client stopped
    // finished work.
    const { impl } = stub([reply(200, { request_id: REQUEST, status: 'completed' })]);
    const out = await cancelRequest(BASE, 'k', REQUEST, impl);
    expect(out.kind).toBe('already-completed');
    expect(out.kind).not.toBe('cancelled');
  });

  it('tolerates casing and surrounding space in the status', async () => {
    const { impl } = stub([reply(200, { status: '  CANCELLED ' })]);
    expect((await cancelRequest(BASE, 'k', REQUEST, impl)).kind).toBe('cancelled');
  });

  it('does NOT read an unrecognised status as success', async () => {
    // A cancel whose outcome this client cannot determine must not report the
    // execution as stopped. Any of these would be a new server vocabulary.
    for (const status of ['stopping', 'pending', '', null, 7, undefined]) {
      const { impl } = stub([reply(200, { request_id: REQUEST, status })]);
      const out = await cancelRequest(BASE, 'k', REQUEST, impl);
      expect(out.kind, JSON.stringify(status)).toBe('unreadable');
    }
  });

  it('does not read a non-JSON 200 as success either', async () => {
    const broken = {
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    } as unknown as Response;
    expect((await cancelRequest(BASE, 'k', REQUEST, stub([broken]).impl)).kind).toBe('unreadable');
  });
});

describe('a write is NOT retried, and says so', () => {
  it('sends a 5xx ONCE and reports one attempt', async () => {
    // The read paths retry three times because this platform's edge proxy
    // returns intermittent 502s. A write is different: re-sending one whose
    // outcome is unknown is the caller's decision, not a transport default.
    const { impl, calls } = stub([reply(502, { error: 'bad gateway' })]);
    const out = await cancelRequest(BASE, 'k', REQUEST, impl);
    expect(out.kind).toBe('unreachable');
    if (out.kind !== 'unreachable') return;
    expect(calls).toHaveLength(1);
    // Reported as ONE attempt. Claiming three would misstate what was sent.
    expect(out.attempts).toBe(1);
  });

  it('sends a thrown transport error ONCE too', async () => {
    let n = 0;
    const impl = (async () => {
      n += 1;
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    const out = await cancelRequest(BASE, 'k', REQUEST, impl);
    expect(out.kind).toBe('unreachable');
    expect(n).toBe(1);
    // The REPORTED count too, not just the real one. A mutation that changed
    // the reported attempts from 1 to 3 passed until this line existed: the
    // call count was asserted and the number the caller READS was not, so the
    // client could have misstated what it sent.
    if (out.kind !== 'unreachable') return;
    expect(out.attempts).toBe(1);
  });

  it('classifies refusals through the shared classifier', async () => {
    const cases: [number, unknown, string][] = [
      [401, { error: { code: 'unauthenticated' } }, 'unauthenticated'],
      [403, { error: { code: 'atlas_entitlement_absent' } }, 'entitlement'],
      [403, { error: { code: 'nope' } }, 'forbidden'],
      [404, { error: 'missing' }, 'not-served'],
    ];
    for (const [status, body, want] of cases) {
      const { impl } = stub([reply(status, body)]);
      expect((await cancelRequest(BASE, 'k', REQUEST, impl)).kind, String(status)).toBe(want);
    }
  });
});

describe('what the client says, which must not overclaim', () => {
  it('never claims AUTHORSHIP of the cancellation', () => {
    // A replay answers `cancelled` identically, so "I stopped it" is a claim
    // this client cannot make. The caveat ships with every success.
    const verdict = describeCancelOutcome({ kind: 'cancelled', requestId: REQUEST });
    expect(verdict.exitCode).toBe(0);
    expect(verdict.detail).toMatch(/earlier request|cannot claim/i);
  });

  it('does not use the word `cancelled` for an already-completed execution', () => {
    const verdict = describeCancelOutcome({ kind: 'already-completed', requestId: REQUEST });
    expect(verdict.headline).toMatch(/Nothing was cancelled/i);
    expect(verdict.headline).toMatch(/already completed/i);
    // Exit 0, because the request succeeded and the state is known -- but WARN,
    // because the developer's intent was not carried out.
    expect(verdict.exitCode).toBe(0);
    expect(verdict.severity).toBe('warn');
  });

  it('says the outcome is UNKNOWN when the write did not complete', () => {
    // The honest answer. "Not cancelled" would be a claim this client cannot
    // make about a write it could not confirm.
    const verdict = describeCancelOutcome({
      kind: 'unreachable',
      detail: 'bad gateway',
      attempts: 1,
    });
    expect(verdict.exitCode).toBe(75);
    expect(verdict.detail).toMatch(/may or may not be cancelled/i);
    expect(verdict.detail).not.toMatch(/was not cancelled/i);
  });

  it('covers every outcome kind with a usable verdict', () => {
    const kinds = [
      { kind: 'cancelled', requestId: REQUEST },
      { kind: 'already-completed', requestId: REQUEST },
      { kind: 'unreadable', detail: 'd' },
      { kind: 'unauthenticated', detail: 'd' },
      { kind: 'entitlement', detail: 'd' },
      { kind: 'forbidden', detail: 'd' },
      { kind: 'not-served', status: 404 },
      { kind: 'unreachable', detail: 'd', attempts: 1 },
    ] as Parameters<typeof describeCancelOutcome>[0][];
    for (const k of kinds) {
      const v = describeCancelOutcome(k);
      expect(typeof v.exitCode, String(k.kind)).toBe('number');
      expect(v.headline.length, String(k.kind)).toBeGreaterThan(0);
    }
  });
});
