import { describe, expect, it } from 'vitest';

import { readSSE } from '../src/transport/sse.js';

/** Build a stream that delivers `chunks` as separate reads. */
function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index]!));
      index += 1;
    },
  });
}

async function collect(chunks: readonly string[]): Promise<{ event?: string; data: string }[]> {
  const out: { event?: string; data: string }[] = [];
  for await (const message of readSSE(streamOf(chunks))) {
    out.push({ event: message.event, data: message.data });
  }
  return out;
}

describe('readSSE', () => {
  it('reads one event per block', async () => {
    const messages = await collect(['data: {"a":1}\n\ndata: {"a":2}\n\n']);
    expect(messages.map((message) => message.data)).toEqual(['{"a":1}', '{"a":2}']);
  });

  // The failure that breaks most hand-rolled SSE clients: a `data:` field
  // arriving across two TCP reads.
  it('reassembles an event split across reads', async () => {
    const messages = await collect(['data: {"ty', 'pe":"text_delta","te', 'xt":"hi"}\n\n']);
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!.data)).toEqual({ type: 'text_delta', text: 'hi' });
  });

  it('handles a block boundary split across reads', async () => {
    const messages = await collect(['data: one\n', '\ndata: two\n\n']);
    expect(messages.map((message) => message.data)).toEqual(['one', 'two']);
  });

  it('accepts CRLF line endings from a rewriting proxy', async () => {
    const messages = await collect(['data: {"a":1}\r\n\r\ndata: {"a":2}\r\n\r\n']);
    expect(messages.map((message) => message.data)).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('ignores comment heartbeats that keep the connection open', async () => {
    const messages = await collect([': heartbeat\n\n', 'data: real\n\n', ':\n\n']);
    expect(messages.map((message) => message.data)).toEqual(['real']);
  });

  it('tolerates a missing space after the colon', async () => {
    const messages = await collect(['data:{"a":1}\n\n']);
    expect(messages[0]!.data).toBe('{"a":1}');
  });

  it('joins multi-line data fields with a newline', async () => {
    const messages = await collect(['data: first\ndata: second\n\n']);
    expect(messages[0]!.data).toBe('first\nsecond');
  });

  it('reads the event name and ignores unknown fields', async () => {
    const messages = await collect(['event: turn_end\nfoo: bar\ndata: {}\n\n']);
    expect(messages[0]!.event).toBe('turn_end');
    expect(messages[0]!.data).toBe('{}');
  });

  // A server that closes straight after its last event is common; dropping
  // that event would lose the turn's result.
  it('yields a final block that has no terminating blank line', async () => {
    const messages = await collect(['data: last\n']);
    expect(messages.map((message) => message.data)).toEqual(['last']);
  });

  it('yields nothing for an empty stream', async () => {
    expect(await collect([])).toEqual([]);
    expect(await collect(['\n\n', '   '])).toEqual([]);
  });

  it('decodes a multi-byte character split across reads', async () => {
    const encoder = new TextEncoder();
    const full = encoder.encode('data: "café"\n\n');
    const split = full.length - 8;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(full.subarray(0, split));
        controller.enqueue(full.subarray(split));
        controller.close();
      },
    });

    const out: string[] = [];
    for await (const message of readSSE(stream)) out.push(message.data);
    expect(out).toEqual(['"café"']);
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    const stream = streamOf(['data: one\n\n', 'data: two\n\n', 'data: three\n\n']);

    const out: string[] = [];
    for await (const message of readSSE(stream, controller.signal)) {
      out.push(message.data);
      controller.abort();
    }
    expect(out).toEqual(['one']);
  });
});
