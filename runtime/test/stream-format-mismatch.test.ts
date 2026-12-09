/**
 * An NDJSON body must be diagnosed, not waited out.
 *
 * ## Why this exists -- and a RETRACTED premise, kept visible
 *
 * This file was written on a claim that turned out to be misattributed: that
 * the `/v1` session API streams NDJSON. **It does not, as far as anyone has
 * measured.** `_governed_replay_ndjson` and `application/x-ndjson` live in
 * `unified_chat/chat.py` and serve **`/api/chat/stream`**. `/v1/chat/stream` is
 * a PROXIED route (`eventium_v1.py:49`) whose handler FORWARDS the upstream
 * Content-Type from Apex (`:1310`), so no layer we control declares it.
 *
 * Content-types, with provenance kept separate because it matters here:
 *
 * | operation | content-type | how known |
 * |---|---|---|
 * | `/api/dev/agent/turn` | `text/event-stream` | source, `dev_agent/routes.py:521` |
 * | `/api/chat/stream` | `application/x-ndjson` | source, `unified_chat/chat.py:2402` |
 * | `/v1/chat/stream` | forwarded from Apex | UNKNOWN |
 * | `/v1/sessions/{id}/events` | forwarded from Apex | UNKNOWN |
 *
 * So **this client's SSE parsing is correct for the endpoint it actually**
 *
 * That correctness has TWO independent supports, which is worth separating:
 * Phase 2 read the mimetype from source, and this session put **12 successful
 * turns** through this parser against production on 2026-11-28 (5 burst + 2
 * tool-using + 6 rate-arm, all HTTP 200 with parsed answers). The second is the
 * stronger evidence for the question that matters: a mimetype says what the
 * server INTENDED to send, whereas twelve parsed turns prove the server and
 * this parser AGREE. The live response content-type has still never been
 * captured here, because this client does not record response headers -- by
 * design, since the trace is the only place unauthored text reaches a
 * developer's disk.
 * **calls**, and the guard below is defensive rather than a fix for a known
 * live mismatch. It stays, for two reasons that do not depend on the retracted
 * premise: the two `/v1` streaming content-types are genuinely unknown, and the
 * messages it replaces were wrong about the cause regardless of format.
 *
 * **The design decision is what survived the error.** A content-type ALLOWLIST
 * was considered and declined, because the live turn endpoint's content-type
 * had never been captured here and a strict check would have been an untested
 * bet against the only working path. Had it been built against the retracted
 * claim it would now be asserting NDJSON on an endpoint that sends SSE --
 * breaking the working path on the strength of a relayed mistake. The condition
 * actually implemented, **bytes arrived AND zero messages parsed**, is correct
 * whichever format any of these endpoints turns out to use.
 *
 * ## What the guard replaces
 *
 * Measured against a stub serving NDJSON to this SSE parser, before the guard:
 * Measured 2026-11-28 against a stub, before this guard existed:
 *
 * | stream | behaviour |
 * |---|---|
 * | NDJSON, server closes | error at 3.5s: "closed the stream without ending the turn" |
 * | NDJSON, server holds open | **total silence**, then the 180s idle timeout |
 *
 * Both messages were true of the symptom and wrong about the cause. The first
 * reads as a truncated turn; the second says "a stalled connection, not a
 * failed turn" when bytes had in fact been delivered and discarded — it would
 * send someone to inspect the network for three minutes.
 *
 * The hold-open case is the dangerous one. It was also described here as the
 * NORMAL one for `/v1`, on a second relayed claim that has since been
 * withdrawn: `X-Eventium-Disconnect-Policy: continue-background` is absent from
 * the proxy response forward list (`eventium_v1.py:1305-1312`), so it cannot
 * reach a `/v1` client even if Apex sets it. **Session continuity on `/v1` is
 * therefore UNVERIFIED**, not declared. The hold-open arm stays because a
 * stream that stops without closing is a real failure mode regardless of who
 * declares what.
 *
 * ## The condition, and why it is not a content-type allowlist
 *
 * The guard fires on **bytes arrived AND zero messages parsed**. That is
 * measurable without assuming anything about the server. A strict content-type
 * allowlist would risk refusing a production content-type this client has never
 * observed — and the live turn endpoint's content-type has not been captured
 * here, so an allowlist would be an untested bet against the one path that
 * currently works.
 */

import { describe, expect, it } from 'vitest';
import { EventiumGatewayTransport } from '../src/index.js';
import { EventiumRuntimeError } from '../src/errors.js';

const NDJSON =
  `${JSON.stringify({ type: 'turn_start', turn_id: 't-1', model: 'm' })}\n` +
  `${JSON.stringify({ type: 'text_delta', text: 'ok' })}\n` +
  `${JSON.stringify({ type: 'turn_end', stop_reason: 'end_turn', turn_id: 't-1' })}\n`;

const SSE =
  'event: turn_start\ndata: {"type":"turn_start","turn_id":"t-1","model":"m"}\n\n' +
  'event: text_delta\ndata: {"type":"text_delta","text":"ok"}\n\n' +
  'event: turn_end\ndata: {"type":"turn_end","stop_reason":"end_turn","turn_id":"t-1"}\n\n';

function turnRequest() {
  return {
    model: 'm',
    client: { name: 'fmt-test', version: '0.0.0', surface: 'test' },
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
  };
}

/**
 * A body that emits `chunk` and then either ends or holds open forever. The
 * hold-open arm is what makes this test about the real failure rather than a
 * convenient one.
 */
function streamOf(chunk: string, close: boolean): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(chunk));
      if (close) controller.close();
      // Otherwise: never closes, never enqueues again.
    },
  });
}

function respondWith(body: string, close: boolean, contentType: string): typeof fetch {
  return (async () =>
    new Response(streamOf(body, close), {
      status: 200,
      headers: { 'Content-Type': contentType, 'X-Request-Id': 'fmt-1' },
    })) as unknown as typeof fetch;
}

async function runTurn(fetchImpl: typeof fetch, idleTimeoutMs: number): Promise<unknown[]> {
  const transport = new EventiumGatewayTransport({
    baseUrl: 'https://api.eventium.ai',
    apiKey: 'k',
    maxRetries: 0,
    idleTimeoutMs,
    fetchImpl,
  });
  const events: unknown[] = [];
  for await (const event of transport.turn(turnRequest() as never)) events.push(event);
  return events;
}

describe('an NDJSON body is diagnosed as a format mismatch', () => {
  it('reports the mismatch when the server CLOSES, not a truncated turn', async () => {
    await expect(
      runTurn(respondWith(NDJSON, true, 'application/x-ndjson'), 5_000),
    ).rejects.toThrow(/no event-stream messages/);
  });

  it('reports it when the server HOLDS THE STREAM OPEN, which is the normal /v1 case', async () => {
    // THE ARM THAT MATTERS. Before the guard this produced total silence until
    // the idle timeout, and then blamed the connection. A short timeout here so
    // the test takes a second rather than three minutes -- the production
    // default is 180_000ms.
    await expect(
      runTurn(respondWith(NDJSON, false, 'application/x-ndjson'), 600),
    ).rejects.toThrow(/no event-stream messages/);
  });

  it('names the content-type and the byte count, so the cause is actionable', async () => {
    // A diagnosis that does not say what arrived leaves the reader to guess
    // between a proxy, a gateway and a client bug.
    const error = await runTurn(respondWith(NDJSON, true, 'application/x-ndjson'), 5_000).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(EventiumRuntimeError);
    const runtimeError = error as EventiumRuntimeError;
    expect(runtimeError.code).toBe('STREAM_FORMAT_MISMATCH');
    expect(runtimeError.retryable).toBe(false); // retrying a format mismatch loops forever
    expect(runtimeError.message).toContain('application/x-ndjson');
    expect(runtimeError.message).toMatch(/\d+ bytes/);
  });

  it('says so when the Content-Type header is ABSENT rather than inventing one', async () => {
    const error = await runTurn(respondWith(NDJSON, true, ''), 5_000).catch(
      (caught: unknown) => caught,
    );
    expect((error as EventiumRuntimeError).message).toMatch(/none sent|Content-Type was:/);
  });

  it('does NOT fire on real SSE — the regression that would matter most', async () => {
    // THE VACUITY-INVERSE GUARD. A condition that fired on healthy traffic
    // would break the one path that currently works, and it would do so on a
    // content-type this client has never captured from production. So the
    // guard is proven silent on a good stream, not merely loud on a bad one.
    const events = await runTurn(respondWith(SSE, true, 'text/event-stream'), 5_000);
    expect(events.length).toBeGreaterThan(0);
  });

  it('does not fire when NOTHING arrives, which really is a stall', async () => {
    // Zero bytes and zero messages is a stalled connection, and the existing
    // UPSTREAM_TIMEOUT message is correct for it. Conflating the two would
    // trade one wrong diagnosis for another.
    const empty = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start() {
            // nothing, ever
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )) as unknown as typeof fetch;

    const error = await runTurn(empty, 600).catch((caught: unknown) => caught);
    expect((error as EventiumRuntimeError).code).toBe('UPSTREAM_TIMEOUT');
  });
});
