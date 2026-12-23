/**
 * EV-GW-1 client conformance.
 *
 * Driven against a real `node:http` server that replays the wire contract in
 * the gateway contract document — the SSE framing, the `tool_use` round
 * trip, and each error class with its retry semantics.
 *
 * What this proves: the client conforms to the contract. What it does NOT
 * prove: that the production endpoint exists. `EV-GW-1` is implemented on this
 * branch and not deployed, so `eventium doctor` probes the real gateway rather
 * than inferring availability from these tests.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { EventiumRuntimeError } from '../src/errors.js';
import { EventiumGatewayTransport, MODELS_PATH } from '../src/transport/gateway.js';
import type { RequestTrace } from '../src/transport/gateway.js';
import type { ClientIdentity, TransportEvent, TurnRequest } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

interface Handler {
  (request: {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }): {
    status?: number;
    headers?: Record<string, string>;
    /** SSE frames, sent in order. */
    sse?: string[];
    json?: unknown;
    /**
     * Drop the socket after writing the frames, without ending the response.
     * Delayed by a tick so the frames actually flush first — destroying
     * immediately after `write` races the flush and the client sees a failed
     * connection rather than a truncated stream.
     */
    dropAfterFlush?: boolean;
    /** Write the frames and then neither send nor close: a stalled stream. */
    hang?: boolean;
  };
}

let server: Server | undefined;
const received: { method: string; url: string; headers: Record<string, unknown>; body: string }[] = [];

async function start(handler: Handler): Promise<string> {
  received.length = 0;
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers as Record<string, unknown>,
        body,
      });

      const result = handler({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
      });

      const status = result.status ?? 200;

      if (result.json !== undefined) {
        const payload = JSON.stringify(result.json);
        response.writeHead(status, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
          ...(result.headers ?? {}),
        });
        response.end(payload);
        return;
      }

      response.writeHead(status, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        ...(result.headers ?? {}),
      });

      for (const sseFrame of result.sse ?? []) {
        response.write(sseFrame);
      }

      if (result.hang === true) {
        // Deliberately no end() and no destroy(): the socket stays open and
        // silent, which is what the idle-timeout guard exists for.
        return;
      }
      if (result.dropAfterFlush === true) {
        // Give the written frames a tick to reach the client before the
        // connection dies, so this exercises a truncated stream rather than a
        // failed connection.
        setTimeout(() => response.destroy(), 50);
        return;
      }
      response.end();
    });
  });

  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server!.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  if (server) {
    // The `hang` handler deliberately leaves a socket open, and `close()`
    // alone waits for it forever. Drop live connections first.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

/**
 * Assert the typed error code rather than matching the message text.
 * The message is the service's own words; the code is the contract.
 */
async function expectGatewayError(
  promise: Promise<unknown>,
  code: string,
): Promise<EventiumRuntimeError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EventiumRuntimeError);
    expect((error as EventiumRuntimeError).code).toBe(code);
    return error as EventiumRuntimeError;
  }
  throw new Error(`expected the turn to fail with ${code}`);
}

function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function turnRequest(overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    model: 'claude-opus-5',
    system: 'be useful',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file.',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    client,
    ...overrides,
  };
}

async function drain(iterable: AsyncIterable<TransportEvent>): Promise<TransportEvent[]> {
  const out: TransportEvent[] = [];
  for await (const event of iterable) out.push(event);
  return out;
}

describe('exactly one credential header', () => {
  /**
   * The failure mode was raised in review and the mechanism then measured:
   * production's Bearer branch PRE-EMPTS, so a request carrying both
   * `X-Api-Key` and `Authorization: Bearer` is refused on the Bearer path
   * however valid the key is. The error then reads "Bearer compatibility has
   * expired", which is true and points nowhere near the key the developer
   * believes they are using.
   *
   * This client holds both an OAuth token and an API key for the same origin,
   * so the obvious implementation -- attach the token when the keychain has
   * one, attach the key as well -- is the broken one. A stale token would
   * silently disable a working key.
   *
   * Asserted as an invariant over EVERY request the transport makes rather
   * than on one call, because the defect being prevented is a second call site
   * choosing differently. That is precisely how the original went in: six
   * places, five wrong, nothing comparing them.
   */
  it('sends one credential header on every request, never both', async () => {
    // Branching on the path, because `json` takes precedence over `sse` in
    // this harness: one responder for both calls served the model list to the
    // turn, which then failed for want of a terminal frame. The failure was
    // the test's, and it is the reason both routes are exercised here rather
    // than assumed to behave alike.
    const baseUrl = await start(({ url }) =>
      url === MODELS_PATH
        ? { json: { models: [{ id: 'claude-opus-5', available: true }] } }
        : { sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] },
    );

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'ev_test_abc123',
      baseUrl,
    });

    await transport.listModels();
    await drain(transport.turn(turnRequest()));

    // Both routes exercised, so neither can be the one that passes vacuously.
    expect(received.length).toBe(2);
    for (const call of received) {
      const kinds = ['x-api-key', 'authorization'].filter(
        (header) => call.headers[header] !== undefined,
      );
      expect(kinds).toEqual(['x-api-key']);
    }
  });
});

describe('request shape', () => {
  it('sends the contract request with an API-key header and the workspace header', async () => {
    const baseUrl = await start(() => ({
      sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })],
    }));

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'ev_test_abc123',
      baseUrl,
      workspaceId: 'ws-1',
    });
    await drain(transport.turn(turnRequest()));

    const call = received[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe('/api/dev/agent/turn');
    expect(call.headers['x-api-key']).toBe('ev_test_abc123');
    expect(call.headers.authorization).toBeUndefined();
    expect(call.headers['x-eventium-workspace-id']).toBe('ws-1');
    expect(call.headers.accept).toBe('text/event-stream');

    const body = JSON.parse(call.body) as Record<string, unknown>;
    expect(body.model).toBe('claude-opus-5');
    expect(body.system).toBe('be useful');
    expect(body.tools).toHaveLength(1);
    expect(body.client).toEqual(client);
    expect(body.tool_choice).toBeUndefined();
  });

  it('sends an idempotency key when one is supplied', async () => {
    const baseUrl = await start(() => ({ sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] }));
    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    await drain(transport.turn(turnRequest({ idempotencyKey: 'idem-1' })));
    expect(received[0]!.headers['idempotency-key']).toBe('idem-1');
    // The key is a header, not a body field.
    expect(JSON.parse(received[0]!.body).idempotencyKey).toBeUndefined();
  });

  it('refuses to construct without a key rather than sending an unauthenticated request', () => {
    expect(() => new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: '' })).toThrow(EventiumRuntimeError);
    expect(() => new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: '   ' })).toThrow(/API key is required/);
  });
});

describe('streaming', () => {
  it('decodes a text turn', async () => {
    const baseUrl = await start(() => ({
      sse: [
        frame({ type: 'turn_start', turn_id: 't1', model: 'claude-opus-5', provider: 'anthropic' }),
        frame({ type: 'text_delta', text: 'Hello' }),
        frame({ type: 'text_delta', text: ', world' }),
        frame({ type: 'usage', usage: { input_tokens: 12, output_tokens: 3 } }),
        frame({ type: 'turn_end', stop_reason: 'end_turn', turn_id: 't1' }),
      ],
    }));

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    const events = await drain(transport.turn(turnRequest()));

    expect(events.map((event) => event.type)).toEqual([
      'turn_start',
      'text_delta',
      'text_delta',
      'usage',
      'turn_end',
    ]);
    expect(events[0]).toMatchObject({ provider: 'anthropic' });
    expect(events[3]).toMatchObject({ usage: { input_tokens: 12, output_tokens: 3 } });
    expect(events[4]).toMatchObject({ stop_reason: 'end_turn' });
  });

  it('decodes a tool_use turn with incremental arguments', async () => {
    const baseUrl = await start(() => ({
      sse: [
        frame({ type: 'turn_start', turn_id: 't1', model: 'm' }),
        frame({ type: 'text_delta', text: 'Let me read that.' }),
        frame({ type: 'tool_use_start', id: 'tu_1', name: 'read_file' }),
        frame({ type: 'tool_use_delta', id: 'tu_1', partial_json: '{"path":' }),
        frame({ type: 'tool_use_delta', id: 'tu_1', partial_json: '"src/x.ts"}' }),
        frame({ type: 'tool_use_end', id: 'tu_1', name: 'read_file', input: { path: 'src/x.ts' } }),
        frame({ type: 'turn_end', stop_reason: 'tool_use' }),
      ],
    }));

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    const events = await drain(transport.turn(turnRequest()));

    const end = events.find((event) => event.type === 'tool_use_end');
    expect(end).toEqual({ type: 'tool_use_end', id: 'tu_1', name: 'read_file', input: { path: 'src/x.ts' } });
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', stop_reason: 'tool_use' });
  });

  it('round-trips a tool_result on the next turn', async () => {
    const baseUrl = await start(() => ({ sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] }));
    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });

    await drain(
      transport.turn(
        turnRequest({
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'read it' }] },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.ts' } }],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tu_1',
                  content: [{ type: 'text', text: 'file body' }],
                  is_error: false,
                },
              ],
            },
          ],
        }),
      ),
    );

    const body = JSON.parse(received[0]!.body) as { messages: unknown[] };
    expect(body.messages).toHaveLength(3);
    expect(body.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'file body' }], is_error: false },
      ],
    });
  });

  it('reports a malformed frame without abandoning the turn', async () => {
    const baseUrl = await start(() => ({
      sse: [
        'data: this is not json\n\n',
        frame({ type: 'text_delta', text: 'still here' }),
        frame({ type: 'turn_end', stop_reason: 'end_turn' }),
      ],
    }));

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    const events = await drain(transport.turn(turnRequest()));

    expect(events[0]).toMatchObject({ type: 'error', code: 'MALFORMED_EVENT', retryable: false });
    expect(events.some((event) => event.type === 'text_delta')).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'turn_end' });
  });

  // A client that throws on an event type it has never seen turns a server
  // release into an outage for every installed CLI.
  it('ignores an unknown event type instead of failing', async () => {
    const baseUrl = await start(() => ({
      sse: [
        frame({ type: 'some_future_event', detail: 'from a later gateway' }),
        frame({ type: 'turn_end', stop_reason: 'end_turn' }),
      ],
    }));

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    const events = await drain(transport.turn(turnRequest()));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'turn_end' });
  });

  it('normalises an unrecognised stop reason to end_turn', async () => {
    const baseUrl = await start(() => ({
      sse: [frame({ type: 'turn_end', stop_reason: 'something_new' })],
    }));
    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    const events = await drain(transport.turn(turnRequest()));
    expect(events[0]).toMatchObject({ stop_reason: 'end_turn' });
  });

  it('surfaces a gateway error frame', async () => {
    const baseUrl = await start(() => ({
      sse: [frame({ type: 'error', code: 'PROVIDER_UNAVAILABLE', message: 'upstream down', retryable: true })],
    }));
    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    const events = await drain(transport.turn(turnRequest()));
    expect(events[0]).toEqual({
      type: 'error',
      code: 'PROVIDER_UNAVAILABLE',
      message: 'upstream down',
      retryable: true,
    });
  });
});

describe('error classification and retry', () => {
  it('retries a 502 and succeeds, because this edge proxy returns intermittent 502s', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      if (attempts < 3) {
        return { status: 502, json: { error: { code: 'PROVIDER_UNAVAILABLE', message: 'bad gateway' } } };
      }
      return { sse: [frame({ type: 'text_delta', text: 'ok' }), frame({ type: 'turn_end', stop_reason: 'end_turn' })] };
    });

    const slept: number[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      sleep: async (ms) => {
        slept.push(ms);
      },
      random: () => 0.5,
    });

    const events = await drain(transport.turn(turnRequest()));
    expect(attempts).toBe(3);
    expect(events.filter((event) => event.type === 'retry')).toHaveLength(2);
    expect(events.some((event) => event.type === 'text_delta')).toBe(true);
    // Backoff grows.
    expect(slept).toHaveLength(2);
    expect(slept[1]!).toBeGreaterThan(slept[0]!);
  });

  it('does not retry a 401', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return { status: 401, json: { error: { code: 'UNAUTHENTICATED', message: 'bad key' } } };
    });

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl, sleep: async () => {} });
    await expectGatewayError(drain(transport.turn(turnRequest())), 'UNAUTHENTICATED');
    expect(attempts).toBe(1);
  });

  it('does not retry a 422 schema rejection', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return { status: 422, json: { error: { code: 'INVALID_TOOL_SCHEMA', message: 'bad schema' } } };
    });
    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl, sleep: async () => {} });
    await expectGatewayError(drain(transport.turn(turnRequest())), 'INVALID_TOOL_SCHEMA');
    expect(attempts).toBe(1);
  });

  // The important one: credits exhausted arrives as a 503, which is normally
  // retryable, but funding the provider is an account-level action. Retrying would
  // report a provider outage instead of the real blocker.
  it('does not retry PROVIDER_CREDITS_EXHAUSTED even though it is a 503', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return {
        status: 503,
        json: { error: { code: 'PROVIDER_CREDITS_EXHAUSTED', message: 'prepaid credits exhausted' } },
      };
    });

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl, sleep: async () => {} });
    const error = await expectGatewayError(
      drain(transport.turn(turnRequest())),
      'PROVIDER_CREDITS_EXHAUSTED',
    );
    expect(error.retryable).toBe(false);
    expect(attempts).toBe(1);
  });

  it('honours Retry-After on a 429 instead of its own backoff', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      if (attempts === 1) {
        return {
          status: 429,
          headers: { 'Retry-After': '2' },
          json: { error: { code: 'RATE_LIMITED', message: 'slow down' } },
        };
      }
      return { sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] };
    });

    const slept: number[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    await drain(transport.turn(turnRequest()));
    expect(slept).toEqual([2000]);
  });

  it('names a concurrency wait on the retry event, and waits the Retry-After', async () => {
    // The allowance refusal the service sends when the account already has
    // its most model calls in flight: retryable, about 3 s, window named.
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      if (attempts === 1) {
        return {
          status: 429,
          headers: { 'Retry-After': '3' },
          json: {
            error: {
              code: 'PROVIDER_ALLOWANCE_EXHAUSTED',
              message: 'Another model call on this account is still running. Try again in a few seconds.',
              retryable: true,
              details: { window: 'concurrency', scope: 'rate', unit: 'requests_in_flight', limit: 2 },
            },
          },
        };
      }
      return { sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] };
    });

    const slept: number[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    const events = await drain(transport.turn(turnRequest()));
    expect(slept).toEqual([3000]);
    expect(events.find((event) => event.type === 'retry')).toMatchObject({
      code: 'PROVIDER_ALLOWANCE_EXHAUSTED',
      window: 'concurrency',
      delayMs: 3000,
    });
  });

  it('never retries faster than half a second, even on Retry-After: 0', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      if (attempts === 1) {
        return { status: 429, headers: { 'Retry-After': '0' }, json: { error: { code: 'RATE_LIMITED', message: 'x' } } };
      }
      return { sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] };
    });
    const slept: number[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await drain(transport.turn(turnRequest()));
    expect(slept).toEqual([500]);
  });

  it('gives up after maxRetries and reports the last failure', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return { status: 503, json: { error: { code: 'PROVIDER_UNAVAILABLE', message: 'down' } } };
    });

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      maxRetries: 2,
      sleep: async () => {},
    });
    await expectGatewayError(drain(transport.turn(turnRequest())), 'PROVIDER_UNAVAILABLE');
    expect(attempts).toBe(3); // the first try plus two retries
  });

  it('treats a refused connection as retryable and names the endpoint', async () => {
    // A valid port with nothing listening: a genuine ECONNREFUSED.
    const slept: number[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl: 'http://127.0.0.1:59999',
      maxRetries: 2,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    await expect(drain(transport.turn(turnRequest()))).rejects.toThrow(
      /Could not reach the Eventium gateway at http:\/\/127\.0\.0\.1:59999\/api\/dev\/agent\/turn.*ECONNREFUSED/s,
    );
    // It retried rather than concluding the service is down from one attempt.
    expect(slept).toHaveLength(2);
  });

  // A malformed base URL is the user's typo, not a transient outage. Retrying
  // it would hide the mistake behind a plausible-looking network error.
  it('does not retry a malformed URL, and surfaces the real reason', async () => {
    const slept: number[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl: 'http://127.0.0.1:1',
      maxRetries: 2,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    // `fetch` says only "fetch failed"; the cause ("bad port") is what the
    // user needs, so the message must carry it.
    await expect(drain(transport.turn(turnRequest()))).rejects.toThrow(/bad port/);
    expect(slept).toHaveLength(0);
  });

  // Once content has been delivered the caller has already acted on it, so
  // replaying the request would duplicate work.
  it('does not retry after events have already been delivered', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return { sse: [frame({ type: 'text_delta', text: 'partial' })], dropAfterFlush: true };
    });

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl, sleep: async () => {} });
    const events: TransportEvent[] = [];
    await expect(
      (async () => {
        for await (const event of transport.turn(turnRequest())) events.push(event);
      })(),
    ).rejects.toThrow();

    expect(events.some((event) => event.type === 'text_delta')).toBe(true);
    expect(attempts).toBe(1);
  });
});

describe('listModels', () => {
  it('returns the model catalogue with availability reasons intact', async () => {
    const baseUrl = await start(() => ({
      json: {
        models: [
          { id: 'claude-opus-5', provider: 'anthropic', available: true, supports_tools: true, default: true },
          {
            id: 'gemini-2.5-flash-lite',
            provider: 'gemini',
            available: false,
            unavailable_reason: 'PROVIDER_CREDITS_EXHAUSTED',
            supports_tools: true,
          },
        ],
      },
    }));

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    const models = await transport.listModels();

    expect(received[0]!.url).toBe('/api/dev/agent/models');
    expect(models).toHaveLength(2);
    // An unavailable model is reported with its reason, never hidden and never
    // silently substituted.
    expect(models[1]).toMatchObject({ available: false, unavailable_reason: 'PROVIDER_CREDITS_EXHAUSTED' });
  });

  it('fails loudly when the gateway returns no list', async () => {
    const baseUrl = await start(() => ({ json: { ok: true } }));
    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    await expect(transport.listModels()).rejects.toThrow(/no model list/);
  });
});

describe('stalled streams', () => {
  it('abandons a stream that goes silent, and says it stalled rather than failed', async () => {
    const baseUrl = await start(() => ({
      // Send the opening frame, then never close and never send anything else.
      sse: [frame({ type: 'turn_start', turn_id: 't1', model: 'm' })],
      hang: true,
    }));

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      idleTimeoutMs: 150,
      maxRetries: 0,
      sleep: async () => {},
    });

    const events: TransportEvent[] = [];
    await expect(
      (async () => {
        for await (const event of transport.turn(turnRequest())) events.push(event);
      })(),
    ).rejects.toThrow(/stalled connection|sent nothing/);
  });

  // The quiet failure that matters most: a stream that simply stops is not a
  // finished turn. If it passed as one, a dropped connection would look
  // exactly like a model that had nothing more to say, and the agent loop
  // would report the task complete.
  it('refuses to treat a stream that ends without turn_end as a finished turn', async () => {
    const baseUrl = await start(() => ({
      sse: [
        frame({ type: 'turn_start', turn_id: 't1', model: 'm' }),
        frame({ type: 'text_delta', text: 'half an ans' }),
      ],
      // Ends the response cleanly, but never sends turn_end.
    }));

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      maxRetries: 0,
      sleep: async () => {},
    });

    await expect(drain(transport.turn(turnRequest()))).rejects.toThrow(/without ending the turn/);
  });

  it('retries an incomplete stream when nothing was delivered yet', async () => {
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      if (attempts === 1) return { sse: [] }; // empty stream, no turn_end
      return { sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] };
    });

    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl, sleep: async () => {} });
    const events = await drain(transport.turn(turnRequest()));
    expect(attempts).toBe(2);
    expect(events.at(-1)).toMatchObject({ type: 'turn_end' });
  });
});

describe('request tracing', () => {
  // The client's own record of what it sent and what came back. During an
  // enforcement rollout this is not a convenience: the authorization gate logs
  // its WOULD-DENY lines for undescribed operations and unscoped keys at INFO,
  // which the service discards, so the client holds evidence the server does
  // not keep.
  it('reports a successful request with the gateway request id', async () => {
    const baseUrl = await startGateway([{ type: 'turn_end', stop_reason: 'end_turn' }], 'req-ok');

    const traces: RequestTrace[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      onRequest: (trace) => traces.push(trace),
    });
    await drain(transport.turn(turnRequest()));

    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      method: 'POST',
      path: '/api/dev/agent/turn',
      status: 200,
      ok: true,
      requestId: 'req-ok',
    });
  });

  it('reports an authorization refusal with its reason', async () => {
    const baseUrl = await startFailing(403, 'req-denied', {
      error: 'API key is not authorized for this operation',
      reason: 'capability_not_in_key_scopes',
      detail: { capability: 'single_agent' },
    });

    const traces: RequestTrace[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      maxRetries: 0,
      sleep: async () => {},
      onRequest: (trace) => traces.push(trace),
    });

    await expect(drain(transport.turn(turnRequest()))).rejects.toThrow();

    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      status: 403,
      ok: false,
      requestId: 'req-denied',
      reason: 'capability_not_in_key_scopes',
      code: 'KEY_SCOPE_INSUFFICIENT',
    });
  });

  it('carries no credential into the trace', async () => {
    const baseUrl = await startGateway([{ type: 'turn_end', stop_reason: 'end_turn' }], 'req-ok');
    const traces: RequestTrace[] = [];
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'ev_live_must_not_appear',
      baseUrl,
      onRequest: (trace) => traces.push(trace),
    });
    await drain(transport.turn(turnRequest()));
    expect(JSON.stringify(traces)).not.toContain('ev_live_must_not_appear');
  });

  it('does not let a throwing observer break the request', async () => {
    const baseUrl = await startGateway([{ type: 'turn_end', stop_reason: 'end_turn' }], 'req-ok');
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      onRequest: () => {
        throw new Error('the observer exploded');
      },
    });
    const events = await drain(transport.turn(turnRequest()));
    expect(events.at(-1)).toMatchObject({ type: 'turn_end' });
  });
});

/** A gateway that answers one SSE turn, with a fixed request id. */
async function startGateway(
  frames: readonly Record<string, unknown>[],
  requestId: string,
): Promise<string> {
  server = createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'X-Request-Id': requestId,
    });
    for (const payload of frames) response.write(`data: ${JSON.stringify(payload)}\n\n`);
    response.end();
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function startFailing(status: number, requestId: string, body: unknown): Promise<string> {
  server = createServer((_request, response) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'X-Request-Id': requestId });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

/**
 * The transport must USE the sequence tracker, not merely contain one.
 *
 * A unit test of `SequenceTracker` says nothing about whether the stream loop
 * calls it — which is exactly how a correct, fully-tested function came to be
 * wired into a code path that could never fire earlier today. These drive the
 * real transport against a real server.
 */
describe('stream sequence, end to end', () => {
  const collect = async (frames: readonly Record<string, unknown>[]) => {
    const baseUrl = await startGateway(frames, 'req-seq');
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });
    const events = [];
    for await (const event of transport.turn(turnRequest())) events.push(event);
    return events;
  };

  it('reports a gap, naming the missing events', async () => {
    const events = await collect([
      { type: 'turn_start', turn_id: 't1', model: 'm', sequence: 1 },
      { type: 'text_delta', text: 'a', sequence: 2 },
      // 3, 4 and 5 never arrive.
      { type: 'text_delta', text: 'b', sequence: 6 },
      { type: 'turn_end', stop_reason: 'end_turn', sequence: 7 },
    ]);

    const gap = events.find((e) => e.type === 'error' && e.code === 'STREAM_GAP');
    expect(gap, 'no STREAM_GAP was emitted').toBeDefined();
    expect((gap as { message: string }).message).toMatch(/3 stream events never arrived/);
    expect((gap as { message: string }).message).toMatch(/#2 was followed by #6/);
    // Retryable: a turn with a hole is not a turn that failed on its merits,
    // and this platform's edge drops frames.
    expect((gap as { retryable: boolean }).retryable).toBe(true);

    // The content that DID arrive is still delivered. Discarding it would
    // make a partial turn worse than a failed one.
    expect(events.some((e) => e.type === 'text_delta')).toBe(true);
    expect(events.some((e) => e.type === 'turn_end')).toBe(true);
  }, 30_000);

  it('says nothing about a contiguous sequenced stream', async () => {
    const events = await collect([
      { type: 'turn_start', turn_id: 't1', model: 'm', sequence: 1 },
      { type: 'text_delta', text: 'a', sequence: 2 },
      { type: 'turn_end', stop_reason: 'end_turn', sequence: 3 },
    ]);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
  }, 30_000);

  it('is unchanged for an UNSEQUENCED stream, which is what EV-GW-1 sends today', async () => {
    // The regression that would matter most: the field does not exist yet, so
    // adding this must not alter a single existing stream.
    const events = await collect([
      { type: 'turn_start', turn_id: 't1', model: 'm' },
      { type: 'text_delta', text: 'a' },
      { type: 'turn_end', stop_reason: 'end_turn' },
    ]);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(['turn_start', 'text_delta', 'turn_end']);
  }, 30_000);

  it('refuses to certify a stream that loses the field halfway', async () => {
    const events = await collect([
      { type: 'turn_start', turn_id: 't1', model: 'm', sequence: 1 },
      { type: 'text_delta', text: 'a' },
      { type: 'turn_end', stop_reason: 'end_turn', sequence: 3 },
    ]);
    const unverifiable = events.find(
      (e) => e.type === 'error' && e.code === 'STREAM_UNVERIFIABLE',
    );
    expect(unverifiable, 'a half-sequenced stream was reported as clean').toBeDefined();
  }, 30_000);
});

describe('durability, end to end', () => {
  const collect = async (frames: readonly Record<string, unknown>[]) => {
    const baseUrl = await startGateway(frames, 'req-dur');
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });
    const events = [];
    for await (const event of transport.turn(turnRequest())) events.push(event);
    return events;
  };

  it('drops an event the server marks telemetry', async () => {
    const events = await collect([
      { type: 'turn_start', turn_id: 't1', model: 'm' },
      { type: 'text_delta', text: 'visible' },
      { type: 'text_delta', text: 'noise', durability: 'telemetry' },
      { type: 'turn_end', stop_reason: 'end_turn' },
    ]);
    const texts = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text);
    expect(texts).toEqual(['visible']);
  }, 30_000);

  it('keeps replayable, audit and unclassified events', async () => {
    const events = await collect([
      { type: 'turn_start', turn_id: 't1', model: 'm' },
      { type: 'text_delta', text: 'a', durability: 'replayable' },
      { type: 'text_delta', text: 'b', durability: 'audit' },
      { type: 'text_delta', text: 'c' },
      { type: 'turn_end', stop_reason: 'end_turn' },
    ]);
    const texts = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text);
    expect(texts).toEqual(['a', 'b', 'c']);
  }, 30_000);

  it('does not turn a telemetry-labelled turn_end into an incomplete stream', async () => {
    // The ordering trap: a terminal event marked telemetry would otherwise be
    // dropped BEFORE being counted as terminal, and a finished turn would be
    // reported as INCOMPLETE_STREAM.
    const events = await collect([
      { type: 'turn_start', turn_id: 't1', model: 'm' },
      { type: 'text_delta', text: 'a' },
      { type: 'turn_end', stop_reason: 'end_turn', durability: 'telemetry' },
    ]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  }, 30_000);
});

/**
 * A 405 on an agent route means the gateway is not deployed here.
 *
 * Reported as a top-priority defect: a developer submitted "hello" in the VS Code panel and
 * got `HTTP_405: The method is not allowed for the requested URL`. The method
 * was correct and the path was correct.
 *
 * This API answers 405 for a path it does not serve — a CORS catch-all
 * registers every `/api` path for OPTIONS, so a request fails METHOD matching
 * rather than PATH matching. Measured against production, which discriminates
 * cleanly:
 *
 *   POST /api/auth/password/sign-in   401   registered, auth layer reached
 *   POST /api/zz-definitely-absent    405   invented path
 *   POST /api/dev/agent/turn          405   identical to the invented path
 *   GET  /api/dev/agent/models        405   identical to the invented path
 *
 * So the message was true and useless: nothing the developer changed about
 * their request could help.
 */
describe('405 on an agent route', () => {
  async function statusOnly(status: number, path: string): Promise<string> {
    server = createServer((_request, response) => {
      response.writeHead(status, { 'Content-Type': 'text/html' });
      response.end('<html><title>405 Method Not Allowed</title></html>');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  it('reports the turn endpoint as undeployed, not as a bad method', async () => {
    const baseUrl = await statusOnly(405, '/api/dev/agent/turn');
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });

    await expect(drain(transport.turn(turnRequest()))).rejects.toMatchObject({
      code: 'GATEWAY_NOT_DEPLOYED',
      retryable: false,
    });
  }, 30_000);

  it('says the request was correct, so the developer stops editing it', async () => {
    const baseUrl = await statusOnly(405, '/api/dev/agent/turn');
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });

    const error = await drain(transport.turn(turnRequest())).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/does not serve the Eventium agent gateway/);
    expect((error as Error).message).toMatch(/The request was correct/);
    // The old message pointed at the method, which was never the problem.
    expect((error as Error).message).not.toMatch(/method is not allowed/i);
  }, 30_000);

  it('reports the model list the same way', async () => {
    const baseUrl = await statusOnly(405, '/api/dev/agent/models');
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });
    await expect(transport.listModels()).rejects.toMatchObject({
      code: 'GATEWAY_NOT_DEPLOYED',
    });
  }, 30_000);

  it('is NOT retryable: retrying does not deploy a service', async () => {
    const baseUrl = await statusOnly(405, '/api/dev/agent/turn');
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });
    const error = await drain(transport.turn(turnRequest())).catch((caught: unknown) => caught);
    expect((error as { retryable: boolean }).retryable).toBe(false);
  }, 30_000);

  it('leaves a 405 elsewhere alone', async () => {
    // A 405 on another path may really be a wrong method. Claiming "not
    // deployed" there would trade one misleading message for another.
    const { normaliseGatewayError } = await import('../src/errors.js');
    const error = normaliseGatewayError({ status: 405, payload: undefined });
    expect(error.code).not.toBe('GATEWAY_NOT_DEPLOYED');
  });
});

describe('the idempotency key, which was plumbed and set by nobody', () => {
  /**
   * WHY THIS COSTS MONEY WITHOUT IT.
   *
   * `turn()` retries whenever `delivered` is false. The gateway reserves the
   * billing lease BEFORE calling the provider, so a turn can be CHARGED while
   * delivering ZERO events — provider ran, tokens spent, stream died before
   * the first event arrived. `delivered === false` is therefore strictly
   * weaker than "not charged", and with no key the server cannot tell a
   * replay from a new turn: it reserves a second lease and charges again.
   *
   * The header was already sent `if (request.idempotencyKey)`. No caller set
   * it, so the guard was inert — present in the code and absent on the wire.
   */

  const keyOf = (index: number): string =>
    String((received[index]?.headers as Record<string, string>)['idempotency-key'] ?? '');

  it('sends a key even though the caller supplied none', async () => {
    const baseUrl = await start(() => ({ sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] }));
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });

    await drain(transport.turn(turnRequest()));

    expect(received).toHaveLength(1);
    expect(keyOf(0), 'no key reached the wire').not.toBe('');
  });

  it('reuses ONE key across the retries of a single turn', async () => {
    // THE LOAD-BEARING PROPERTY. A fresh key per attempt would send three
    // different keys for one logical turn, which is exactly as useless as
    // sending none: the server would see three unrelated turns and charge
    // for each one it actually ran.
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return attempts < 3
        ? { status: 503, json: { error: { code: 'PROVIDER_UNAVAILABLE', message: 'down' } } }
        : { sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] };
    });

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      maxRetries: 2,
      sleep: async () => {},
    });

    await drain(transport.turn(turnRequest()));

    expect(attempts).toBe(3);
    expect(received).toHaveLength(3);
    expect(keyOf(0)).not.toBe('');
    expect(keyOf(1), 'retry 1 sent a different key').toBe(keyOf(0));
    expect(keyOf(2), 'retry 2 sent a different key').toBe(keyOf(0));
  });

  it('gives SEPARATE turns separate keys', async () => {
    // The other half, and the reason the key is minted per call rather than
    // per transport: one key shared across turns would make the second turn
    // look like a replay of the first and be refused 409.
    const baseUrl = await start(() => ({ sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] }));
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });

    await drain(transport.turn(turnRequest()));
    const first = keyOf(0);
    await drain(transport.turn(turnRequest()));

    expect(received).toHaveLength(2);
    expect(keyOf(1)).not.toBe('');
    expect(keyOf(1), 'two turns shared one key').not.toBe(first);
  });

  it('uses a caller-supplied key verbatim rather than minting over it', async () => {
    const baseUrl = await start(() => ({ sse: [frame({ type: 'turn_end', stop_reason: 'end_turn' })] }));
    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
    });

    await drain(transport.turn(turnRequest({ idempotencyKey: 'caller-chose-this' })));

    expect(keyOf(0)).toBe('caller-chose-this');
  });
});

describe('a flat refusal that states retryable:false is not retried', () => {
  it('stops after ONE attempt, which is where the reporting gap did harm', async () => {
    // The behavioural half of the flat-dialect fix. A reader reporting
    // `retryable: true` only amplifies if something acts on it, and this
    // loop is what acts: it calls the predicate that reads the field.
    //
    // Measured in production: the webhooks-disabled refusal is a
    // 503 whose `error` is a STRING — the flat dialect — carrying
    // `retryable: false` and a detail saying the condition is not transient.
    // 503 is in the inferred-retryable set and `WEBHOOKS_DISABLED` is in
    // neither code table, so before the fix this was retried against an edge
    // proxy already throwing intermittent 502s.
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return {
        status: 503,
        json: {
          error: 'Webhooks are unavailable.',
          code: 'WEBHOOKS_DISABLED',
          detail: 'This is not transient: the backing tables are not present.',
          retryable: false,
        },
      };
    });

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      maxRetries: 3,
      sleep: async () => {},
    });

    await expectGatewayError(drain(transport.turn(turnRequest())), 'WEBHOOKS_DISABLED');
    expect(attempts, 'the server said not to retry').toBe(1);
  });

  it('still retries a 503 that states nothing, so the fix is not blanket', async () => {
    // The control. Without it, a change that simply stopped retrying 503s
    // would pass the test above.
    let attempts = 0;
    const baseUrl = await start(() => {
      attempts += 1;
      return { status: 503, json: { error: 'down' } };
    });

    const transport = new EventiumGatewayTransport({
      allowInsecureLoopback: true,
      apiKey: 'k',
      baseUrl,
      maxRetries: 2,
      sleep: async () => {},
    });

    await expectGatewayError(drain(transport.turn(turnRequest())), 'REQUEST_REFUSED');
    expect(attempts).toBe(3);
  });
});

describe('the caller allowance from the model list', () => {
  it('reads the block, keeps a null daily limit, and drops malformed fields', async () => {
    const baseUrl = await start(() => ({
      status: 200,
      json: {
        models: [],
        allowance: {
          tokens_used_today: 120,
          tokens_limit_today: null,
          window_resets_at: '2026-12-24T00:00:00+00:00',
          concurrency_limit: 2,
          concurrency_in_flight: 'one',
        },
      },
    }));
    const transport = new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl });
    expect(await transport.allowance()).toEqual({
      tokens_used_today: 120,
      tokens_limit_today: null,
      window_resets_at: '2026-12-24T00:00:00+00:00',
      concurrency_limit: 2,
    });
  });

  it('is null when the block is absent or the read fails, and never throws', async () => {
    const absent = await start(() => ({ status: 200, json: { models: [] } }));
    expect(await new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl: absent }).allowance()).toBeNull();
    const failing = await start(() => ({ status: 503, json: { error: { code: 'X', message: 'down' } } }));
    expect(
      await new EventiumGatewayTransport({ allowInsecureLoopback: true, apiKey: 'k', baseUrl: failing, maxRetries: 0, sleep: async () => {} }).allowance(),
    ).toBeNull();
  });
});
