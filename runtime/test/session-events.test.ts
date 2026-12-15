/**
 * Durable replay from a cursor, and the fail-open hazard it exists to catch.
 *
 * `GET /v1/sessions/{id}/events` is in the deployed proxy table, reads
 * `Last-Event-ID`, and streams SSE through an after-cursor filter. Requirement 4's
 * "without starting duplicate execution" is satisfied by the METHOD: a GET
 * cannot have create-if-absent semantics, so replay is safe from a client with
 * no execution transport.
 *
 * THE HAZARD: that filter returns the ENTIRE history for an unknown cursor,
 * with no field saying it did. A client that does not check presents a
 * screenful of already-seen output as progress. The check has to be an
 * inference, because the response cannot be asked.
 */

import { describe, expect, it } from 'vitest';
import { replaySessionEvents } from '../src/session-events.js';

const BASE = 'https://api.example.test';
const SESSION = '22222222-2222-4222-8222-222222222222';

/** An SSE response built from raw frames, so framing is exercised for real. */
function sse(frames: string, status = 200): Response {
  const bytes = new TextEncoder().encode(frames);
  return {
    ok: status >= 200 && status < 300,
    status,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    json: async () => ({}),
  } as unknown as Response;
}

function stub(response: Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const FRAMES = 'id: 1\ndata: a\n\nid: 2\ndata: b\n\nid: 3\ndata: c\n\n';

describe('the request', () => {
  it('GETs the documented path and asks for an event stream', async () => {
    const { impl, calls } = stub(sse(FRAMES));
    await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
    expect(calls[0]?.url).toBe(`${BASE}/v1/sessions/${SESSION}/events`);
    expect(calls[0]?.init?.method).toBe('GET');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Accept).toBe('text/event-stream');
    // No cursor was asked for, so none is sent -- which is unambiguous in a
    // way that an empty header is not.
    expect(headers['Last-Event-ID']).toBeUndefined();
  });

  it('sends Last-Event-ID when a cursor is given', async () => {
    const { impl, calls } = stub(sse('id: 9\ndata: x\n\n'));
    await replaySessionEvents(BASE, 'k', SESSION, { since: '5', fetchImpl: impl });
    expect((calls[0]?.init?.headers as Record<string, string>)['Last-Event-ID']).toBe('5');
  });

  it('REFUSES a malformed cursor instead of sending it', async () => {
    // Sending it would be answered with the entire history and no signal, so
    // refusing turns a silent full replay into a diagnosis.
    const { impl, calls } = stub(sse(FRAMES));
    for (const bad of ['1.5', '-1', 'abc', '12345678901234567890']) {
      const out = await replaySessionEvents(BASE, 'k', SESSION, { since: bad, fetchImpl: impl });
      expect(out.kind, bad).toBe('unreadable');
    }
    expect(calls, 'nothing may be sent').toHaveLength(0);
  });
});

describe('THE FAIL-OPEN CURSOR, detected by inference', () => {
  it('flags a full replay when the first event is AT OR BEFORE the cursor', async () => {
    // The server was asked for events after 5 and answered from 1. There is no
    // field that says so, so this is inferred -- and reported rather than
    // corrected, because the events are real; they are just not new.
    const { impl } = stub(sse(FRAMES));
    const out = await replaySessionEvents(BASE, 'k', SESSION, { since: '5', fetchImpl: impl });
    expect(out.kind).toBe('replayed');
    if (out.kind !== 'replayed') return;
    expect(out.cursorIgnored).toMatch(/FULL REPLAY/);
    expect(out.cursorIgnored).toContain('5');
    // The events are KEPT. Dropping them would be deciding for the caller.
    expect(out.events).toHaveLength(3);
  });

  it('does NOT flag it when the server honoured the cursor', async () => {
    // The vacuity control. A rule that flagged every cursored call would make
    // the signal meaningless.
    const { impl } = stub(sse('id: 6\ndata: f\n\nid: 7\ndata: g\n\n'));
    const out = await replaySessionEvents(BASE, 'k', SESSION, { since: '5', fetchImpl: impl });
    expect(out.kind).toBe('replayed');
    if (out.kind !== 'replayed') return;
    expect(out.cursorIgnored).toBeUndefined();
  });

  it('does not flag anything when NO cursor was sent', async () => {
    // A full history is exactly what was asked for.
    const { impl } = stub(sse(FRAMES));
    const out = await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
    if (out.kind !== 'replayed') return;
    expect(out.cursorIgnored).toBeUndefined();
  });

  it('compares cursors as BIG INTEGERS, not numbers', async () => {
    // 9007199254740993 and ...992 are the same Number. A numeric comparison
    // would call an honoured cursor ignored, or the reverse, at the top of the
    // 19-digit range the grammar allows.
    const { impl } = stub(sse('id: 9007199254740993\ndata: x\n\n'));
    const out = await replaySessionEvents(BASE, 'k', SESSION, {
      since: '9007199254740992',
      fetchImpl: impl,
    });
    if (out.kind !== 'replayed') return;
    // 993 > 992, so the cursor WAS honoured -- which a Number comparison would
    // have got wrong, since both coerce to the same value.
    expect(out.cursorIgnored).toBeUndefined();
    expect(Number('9007199254740993')).toBe(Number('9007199254740992'));
  });
});

describe('deduplication, counted rather than silent', () => {
  it('drops a repeated id and COUNTS it', async () => {
    const { impl } = stub(sse('id: 1\ndata: a\n\nid: 1\ndata: a\n\nid: 2\ndata: b\n\n'));
    const out = await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
    if (out.kind !== 'replayed') return;
    expect(out.events).toHaveLength(2);
    expect(out.duplicates).toBe(1);
  });

  it('REPORTS an out-of-order id and keeps the event', async () => {
    // The server orders its durable history, so this means something is wrong
    // upstream. Dropping it silently would hide that; the count surfaces it.
    const { impl } = stub(sse('id: 5\ndata: a\n\nid: 3\ndata: b\n\n'));
    const out = await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
    if (out.kind !== 'replayed') return;
    expect(out.outOfOrder).toBe(1);
    expect(out.events).toHaveLength(2);
  });

  it('counts an event with NO id rather than assuming it is unique', async () => {
    // It cannot be deduplicated, so assuming would hide a repeat.
    const { impl } = stub(sse('data: no id here\n\nid: 1\ndata: a\n\n'));
    const out = await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
    if (out.kind !== 'replayed') return;
    expect(out.unusableIds).toBe(1);
    expect(out.events).toHaveLength(2);
  });

  it('reports the LAST id, for the next call cursor', async () => {
    const { impl } = stub(sse(FRAMES));
    const out = await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
    if (out.kind !== 'replayed') return;
    expect(out.lastId).toBe('3');
  });

  it('survives SSE framing that a naive split would break', async () => {
    // \r\n from a rewriting proxy, a `:heartbeat` comment, and a final frame
    // with no terminating blank line -- all measured hazards this decoder was
    // written for.
    const { impl } = stub(stub0());
    const out = await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
    if (out.kind !== 'replayed') return;
    expect(out.events.map((event) => event.id)).toEqual(['1', '2']);
  });
});

/** CRLF line endings, a comment line, and an unterminated final frame. */
function stub0(): Response {
  return sse(':heartbeat\r\n\r\nid: 1\r\ndata: a\r\n\r\nid: 2\r\ndata: b\r\n');
}

describe('refusals', () => {
  it('classifies them through the shared classifier', async () => {
    const cases: [number, unknown, string][] = [
      [401, { error: { code: 'unauthenticated' } }, 'unauthenticated'],
      [403, { error: { code: 'atlas_entitlement_absent' } }, 'entitlement'],
      [404, { error: 'missing' }, 'not-served'],
    ];
    for (const [status, body, want] of cases) {
      const response = {
        ok: false,
        status,
        json: async () => body,
        body: null,
      } as unknown as Response;
      const { impl } = stub(response);
      const out = await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl });
      expect(out.kind, String(status)).toBe(want);
    }
  });

  it('refuses an empty session id without calling out', async () => {
    const { impl, calls } = stub(sse(FRAMES));
    expect((await replaySessionEvents(BASE, 'k', '  ', { fetchImpl: impl })).kind).toBe('unreadable');
    expect(calls).toHaveLength(0);
  });

  it('reports a 200 with no body as unreadable, not as no events', async () => {
    const response = { ok: true, status: 200, body: null, json: async () => ({}) } as unknown as Response;
    const { impl } = stub(response);
    expect((await replaySessionEvents(BASE, 'k', SESSION, { fetchImpl: impl })).kind).toBe(
      'unreadable',
    );
  });
});
