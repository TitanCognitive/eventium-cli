/**
 * Remote execution START transport. The high-value assertions are the three framing traps
 * (read from the deployed service): dispatch on `data.type` while the SSE `event:` line is the
 * constant `eventium`; `response.delta` text is `payload.delta`; and `data.payload.type`
 * (`agent_end`) is NOT the dispatch field. Each would break a correct-looking client silently.
 */

import { describe, expect, it } from 'vitest';
import {
  mapStreamEvent,
  startRemoteExecution,
  type RemoteTurnEvent,
} from '../src/remote-turn.js';

const BASE = 'https://api.example.test';
const CRID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SESSION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

/** Fake a non-stream Response (refusal cases). */
function reply(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

/** One Apex SSE frame: the `event:` line is ALWAYS `eventium`; the real type is inside `data`. */
function frame(type: string, payload: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}): string {
  const data = JSON.stringify({ schema: 'eventium.stream.v1', type, sequence: 1, payload, ...envelope });
  return `id: ${crypto.randomUUID()}\nevent: eventium\ndata: ${data}\n\n`;
}

/** A 200 whose body is a ReadableStream of SSE bytes. */
function streamReply(frames: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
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

async function drain(start: Awaited<ReturnType<typeof startRemoteExecution>>): Promise<RemoteTurnEvent[]> {
  if (start.kind !== 'streaming') throw new Error(`expected streaming, got ${start.kind}`);
  const out: RemoteTurnEvent[] = [];
  for await (const event of start.events) out.push(event);
  return out;
}

const req = { projectId: PROJECT, sessionId: SESSION, message: 'hello', clientRequestId: CRID };

describe('mapStreamEvent — the framing traps', () => {
  it('TRAP 1: dispatches on data.type, ignoring the constant `event: eventium` line', () => {
    // The envelope type is what matters; the SSE event name is a constant and never reaches here.
    expect(mapStreamEvent({ type: 'pi.agent.started', payload: {} })).toEqual({ type: 'agent-started' });
  });

  it('TRAP 3: pi.agent.completed dispatches on the TOP-LEVEL type, not payload.type (agent_end)', () => {
    const e = mapStreamEvent({ type: 'pi.agent.completed', payload: { type: 'agent_end', result: 42, willRetry: false } });
    expect(e.type).toBe('agent-completed');
    // payload.type must NOT have routed this as something else, and result comes through.
    expect(e).toEqual({ type: 'agent-completed', result: 42, willRetry: false });
  });

  it('response.delta reads payload.delta (NOT text/content)', () => {
    expect(mapStreamEvent({ type: 'response.delta', payload: { delta: 'abc', text: 'WRONG', content: 'WRONG' } })).toEqual({
      type: 'response-delta',
      delta: 'abc',
    });
    // A missing delta is the empty string, never undefined — a renderer can concatenate safely.
    expect(mapStreamEvent({ type: 'response.delta', payload: {} })).toEqual({ type: 'response-delta', delta: '' });
  });

  it('approval.required surfaces the ids the recovery commands take, plus kind/title', () => {
    expect(
      mapStreamEvent({
        type: 'approval.required',
        payload: { approval_id: 'ap1', request_id: 'rq1', kind: 'shell', title: 'rm -rf', status: 'pending' },
      }),
    ).toEqual({ type: 'approval-required', approvalId: 'ap1', requestId: 'rq1', kind: 'shell', title: 'rm -rf', status: 'pending' });
  });

  it('error reads code/message/retryable from payload', () => {
    expect(mapStreamEvent({ type: 'error', payload: { code: 'SANDBOX_UNAVAILABLE', message: 'no sandbox', retryable: true } })).toEqual({
      type: 'error',
      code: 'SANDBOX_UNAVAILABLE',
      message: 'no sandbox',
      retryable: true,
    });
  });

  it('EMPTY_AGENT_RESPONSE has TWO producers with opposite retryable — reads the FIELD, never the code', () => {
    // Server-side: one producer (fail-closed, retryable false, "did not return a verified terminal
    // result") and another (completed-but-empty, retryable true) share the code. Only message +
    // retryable distinguish them, so deriving retryability from the code would be wrong on one
    // path every time — dangerously so on the fail-closed one. Both must flow through faithfully.
    expect(mapStreamEvent({ type: 'error', payload: { code: 'EMPTY_AGENT_RESPONSE', message: 'did not return a verified terminal result', retryable: false } })).toEqual({
      type: 'error',
      code: 'EMPTY_AGENT_RESPONSE',
      message: 'did not return a verified terminal result',
      retryable: false,
    });
    expect(mapStreamEvent({ type: 'error', payload: { code: 'EMPTY_AGENT_RESPONSE', message: 'completed without returning an answer', retryable: true } })).toEqual({
      type: 'error',
      code: 'EMPTY_AGENT_RESPONSE',
      message: 'completed without returning an answer',
      retryable: true,
    });
  });

  it('done is a bare marker', () => {
    expect(mapStreamEvent({ type: 'done', payload: {} })).toEqual({ type: 'done' });
  });

  it('pi.agent.invalid / pi.agent.failed are terminal PRECURSORS, not the error itself', () => {
    // Pinned by the service contract: these PRECEDE the authoritative error+done pair. Not the ignorable unknown
    // (the renderer should stop deltas), and NOT synthesised into an error here — the real `error`
    // that follows carries the code/retryable (EMPTY_AGENT_RESPONSE, false), and synthesising
    // would hard-code a retry disposition the server deliberately chose fail-closed.
    expect(mapStreamEvent({ type: 'pi.agent.invalid', payload: {} })).toEqual({ type: 'agent-terminal', reason: 'pi.agent.invalid' });
    expect(mapStreamEvent({ type: 'pi.agent.failed', payload: {} })).toEqual({ type: 'agent-terminal', reason: 'pi.agent.failed' });
  });

  it('atlas.evidence maps the list; request.accepted carries sequence + request_id', () => {
    expect(mapStreamEvent({ type: 'atlas.evidence', payload: { evidence: [{ evidence_id: 'e1', content: 'c1' }] } })).toEqual({
      type: 'atlas-evidence',
      evidence: [{ evidenceId: 'e1', content: 'c1' }],
    });
    expect(mapStreamEvent({ type: 'request.accepted', sequence: 1, request_id: CRID, payload: { atlas_recall: 'attempted' } })).toEqual({
      type: 'request-accepted',
      sequence: 1,
      requestId: CRID,
      atlasRecall: 'attempted',
    });
  });

  it('an unknown type is surfaced, never dropped', () => {
    const e = mapStreamEvent({ type: 'pi.tool.weird', payload: { x: 1 } });
    expect(e.type).toBe('unknown');
    expect(e).toMatchObject({ rawType: 'pi.tool.weird', payload: { x: 1 } });
  });
});

describe('startRemoteExecution — the request', () => {
  it('POSTs /v1/chat/stream with the key path, the defaults, and NO atlas_context', async () => {
    const { impl, calls } = stub([streamReply([frame('done')])]);
    await drain(await startRemoteExecution(BASE, 'k', req, impl));
    expect(calls[0]?.url).toBe(`${BASE}/v1/chat/stream`);
    expect(calls[0]?.init?.method).toBe('POST');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['X-Api-Key'] ?? headers['x-api-key']).toBe('k');
    expect(headers.Accept).toBe('text/event-stream');
    const sent = JSON.parse(String(calls[0]?.init?.body));
    expect(sent).toMatchObject({ project_id: PROJECT, session_id: SESSION, message: 'hello', client_request_id: CRID, workflow_mode: 'chat', approval_policy: 'ask' });
    expect('atlas_context' in sent).toBe(false);
  });

  it('streams mapped events in order on a 200', async () => {
    const { impl } = stub([
      streamReply([
        frame('request.accepted', { atlas_recall: 'attempted' }),
        frame('response.delta', { delta: 'he' }),
        frame('response.delta', { delta: 'llo' }),
        frame('pi.agent.completed', { type: 'agent_end', result: 'ok' }),
        frame('done'),
      ]),
    ]);
    const events = await drain(await startRemoteExecution(BASE, 'k', req, impl));
    expect(events.map((e) => e.type)).toEqual(['request-accepted', 'response-delta', 'response-delta', 'agent-completed', 'done']);
    const text = events.filter((e): e is Extract<RemoteTurnEvent, { type: 'response-delta' }> => e.type === 'response-delta').map((e) => e.delta).join('');
    expect(text).toBe('hello');
  });

  it('a new event type immediately before `done` (execution.verified) neither ends nor breaks the stream', async () => {
    // Apex is adding `execution.verified`, emitted once right before the
    // terminal `done` on a successful engineer turn. This client knows nothing
    // of it, and must carry on to `done` and keep the answer intact.
    const { impl } = stub([
      streamReply([
        frame('request.accepted'),
        frame('response.delta', { delta: 'hello' }),
        frame('pi.agent.completed', { type: 'agent_end', result: 'ok' }),
        frame('execution.verified', { verified: true, checks: [] }, { source: 'apex' }),
        frame('done'),
      ]),
    ]);
    const events = await drain(await startRemoteExecution(BASE, 'k', req, impl));
    expect(events.map((e) => e.type)).toEqual(['request-accepted', 'response-delta', 'agent-completed', 'unknown', 'done']);
    expect(events[3]).toMatchObject({ type: 'unknown', rawType: 'execution.verified' });
  });

  it('streams the invalid→error→done terminal sequence, taking the REAL code/retryable from error', async () => {
    const { impl } = stub([
      streamReply([
        frame('response.delta', { delta: 'partial' }),
        frame('pi.agent.invalid'),
        frame('error', { code: 'EMPTY_AGENT_RESPONSE', message: 'no verified terminal', retryable: false }),
        frame('done'),
      ]),
    ]);
    const events = await drain(await startRemoteExecution(BASE, 'k', req, impl));
    expect(events.map((e) => e.type)).toEqual(['response-delta', 'agent-terminal', 'error', 'done']);
    const err = events.find((e): e is Extract<RemoteTurnEvent, { type: 'error' }> => e.type === 'error');
    expect(err).toEqual({ type: 'error', code: 'EMPTY_AGENT_RESPONSE', message: 'no verified terminal', retryable: false });
  });

  it('classifies refusals: 422 invalid-request, 401 unauthenticated, 403 entitlement', async () => {
    expect((await startRemoteExecution(BASE, 'k', req, stub([reply(422, { detail: 'message too long' })]).impl)).kind).toBe('invalid-request');
    expect((await startRemoteExecution(BASE, 'k', req, stub([reply(401, { error: 'nope' })]).impl)).kind).toBe('unauthenticated');
    expect((await startRemoteExecution(BASE, 'k', req, stub([reply(403, { reason: 'atlas_entitlement_absent' })]).impl)).kind).toBe('entitlement');
  });

  it('does NOT retry a start on a network error (non-idempotent): one attempt, then unreachable', async () => {
    const calls: unknown[] = [];
    const impl = (async () => {
      calls.push(1);
      throw new Error('socket hangup');
    }) as unknown as typeof fetch;
    const out = await startRemoteExecution(BASE, 'k', req, impl);
    expect(out.kind).toBe('unreachable');
    expect(calls).toHaveLength(1);
  });
});
