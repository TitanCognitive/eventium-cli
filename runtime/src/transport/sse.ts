/**
 * Server-sent events reader.
 *
 * Written out rather than taken from a dependency because the framing details
 * are where SSE clients break: a `data:` field split across two TCP reads, the
 * optional space after the colon, `\r\n` line endings from a proxy that
 * rewrote them, and comment lines (`:heartbeat`) that keep an idle connection
 * open through the CPU-starved edge proxy in front of this platform.
 */

export interface SSEMessage {
  event?: string;
  data: string;
  id?: string;
  retryMs?: number;
}

/**
 * Decode a byte stream into SSE messages.
 *
 * Yields one message per blank-line-terminated block. A trailing block without
 * its terminating blank line is yielded on stream end, because a server that
 * closes immediately after the final event is common and dropping that event
 * would lose the turn's result.
 */
export async function* readSSE(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SSEMessage> {
  const decoder = new TextDecoder('utf8');
  const reader = stream.getReader();
  let buffer = '';

  try {
    for (;;) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Normalise CRLF and lone CR so the block split below is reliable.
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

      let separator = buffer.indexOf('\n\n');
      while (separator !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const message = parseBlock(block);
        if (message) yield message;
        separator = buffer.indexOf('\n\n');
      }
    }

    buffer += decoder.decode();
    const tail = parseBlock(buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
    if (tail) yield tail;
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* the stream may already be closed */
    }
  }
}

function parseBlock(block: string): SSEMessage | null {
  if (block.trim() === '') return null;

  const dataLines: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  let retryMs: number | undefined;

  for (const rawLine of block.split('\n')) {
    if (rawLine === '' || rawLine.startsWith(':')) continue; // comment / heartbeat

    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'data':
        dataLines.push(value);
        break;
      case 'event':
        event = value;
        break;
      case 'id':
        id = value;
        break;
      case 'retry': {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0) retryMs = parsed;
        break;
      }
      default:
        break; // unknown fields are ignored, per the spec
    }
  }

  if (dataLines.length === 0 && event === undefined) return null;
  const message: SSEMessage = { data: dataLines.join('\n') };
  if (event !== undefined) message.event = event;
  if (id !== undefined) message.id = id;
  if (retryMs !== undefined) message.retryMs = retryMs;
  return message;
}
