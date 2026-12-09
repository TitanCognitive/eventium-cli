/**
 * EV-GW-1 client conformance, driven by the shared fixtures.
 *
 * This file and `backend/tests/test_dev_agent_contract.py` execute the same
 * artifact: `devtools/contract/ev-gw-1/fixtures.json`. The Python test feeds a
 * fixture's `request` and `provider_script` to the real handler and asserts
 * the SSE it emits equals `expected_events`; this test serves those same
 * `expected_events` and asserts the transport yields `client_events`.
 *
 * The reason for the shared artifact rather than two test suites: Phase 2
 * found a defect where a page and a request store were built from the same
 * written contract and still diverged on an enum, because each side pinned
 * itself against the *document* and nothing compared caller to parser. Two
 * halves agreeing with a document is not the same as agreeing with each
 * other. A change to either half that the other does not follow fails here.
 *
 * What this still does not prove: that `/api/dev/agent/turn` exists in
 * production. The handler is implemented on this branch and not deployed.
 * `eventium doctor` probes the real endpoint rather than inferring it from
 * these tests passing.
 */

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { EventiumGatewayTransport } from '../src/transport/gateway.js';
import type { TransportEvent, TurnRequest } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.resolve(here, '..', '..', 'contract', 'ev-gw-1', 'fixtures.json');

interface Exchange {
  name: string;
  description?: string;
  client_only?: boolean;
  request?: Record<string, unknown>;
  provider_script?: unknown[];
  expected_events: Record<string, unknown>[];
  client_events: Record<string, unknown>[];
}

interface Fixtures {
  version: string;
  exchanges: Exchange[];
  rejections: {
    name: string;
    request_overrides: Record<string, unknown>;
    status: number;
    code: string;
  }[];
}

const fixtures = JSON.parse(readFileSync(FIXTURES_PATH, 'utf8')) as Fixtures;

let server: Server | undefined;

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

async function serve(
  frames: readonly Record<string, unknown>[],
  options: { status?: number; body?: unknown; requestId?: string } = {},
): Promise<string> {
  server = createServer((_request, response) => {
    if (options.status !== undefined && options.status >= 400) {
      const payload = JSON.stringify(options.body ?? {});
      response.writeHead(options.status, {
        'Content-Type': 'application/json',
        ...(options.requestId ? { 'X-Request-Id': options.requestId } : {}),
      });
      response.end(payload);
      return;
    }

    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      ...(options.requestId ? { 'X-Request-Id': options.requestId } : {}),
    });
    for (const frame of frames) {
      response.write(`data: ${JSON.stringify(frame)}\n\n`);
    }
    response.end();
  });

  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server!.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

function turnRequestFrom(exchange: Exchange): TurnRequest {
  const source = (exchange.request ?? {}) as Record<string, unknown>;
  return {
    model: String(source.model ?? 'claude-opus-5'),
    messages: (source.messages as TurnRequest['messages']) ?? [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ],
    tools: (source.tools as TurnRequest['tools']) ?? [],
    client: (source.client as TurnRequest['client']) ?? {
      name: 'eventium-cli',
      version: '0.1.0',
      surface: 'test',
    },
    ...(source.system === undefined ? {} : { system: String(source.system) }),
    ...(source.max_output_tokens === undefined
      ? {}
      : { max_output_tokens: Number(source.max_output_tokens) }),
  };
}

/** Drop fields the client deliberately does not carry, so the comparison is about shape. */
function normalise(event: TransportEvent | Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...(event as Record<string, unknown>) };
  delete copy.turn_id;
  for (const [key, value] of Object.entries(copy)) {
    if (value === undefined) delete copy[key];
  }
  return copy;
}

describe('shared fixtures', () => {
  it('are present and non-trivial', () => {
    // Without this, an empty fixture file would make every parametrised test
    // below vanish and the suite would pass by running nothing.
    expect(fixtures.version).toBe('ev-gw-1/1');
    expect(fixtures.exchanges.length).toBeGreaterThanOrEqual(8);
    expect(fixtures.rejections.length).toBeGreaterThanOrEqual(5);
  });

  it('describe every exchange, so a failure names what broke', () => {
    for (const exchange of fixtures.exchanges) {
      expect(exchange.name, 'every exchange needs a name').toBeTruthy();
      expect(Array.isArray(exchange.expected_events)).toBe(true);
      expect(Array.isArray(exchange.client_events)).toBe(true);
    }
  });
});

describe.each(fixtures.exchanges.map((exchange) => [exchange.name, exchange] as const))(
  'exchange %s',
  (_name, exchange) => {
    it('yields the fixture client events', async () => {
      const baseUrl = await serve(exchange.expected_events);
      const transport = new EventiumGatewayTransport({
        apiKey: 'ev_test_fixture',
        baseUrl,
        allowInsecureLoopback: true,
        maxRetries: 0,
        sleep: async () => {},
      });

      const produced: TransportEvent[] = [];
      for await (const event of transport.turn(turnRequestFrom(exchange))) {
        produced.push(event);
      }

      expect(produced.map(normalise)).toEqual(exchange.client_events.map(normalise));
    });
  },
);

describe('terminal events', () => {
  // The fixtures encode this, and the client enforces it: a stream that simply
  // stops is not a finished turn.
  it('every fixture stream ends with turn_end or error', () => {
    for (const exchange of fixtures.exchanges) {
      const last = exchange.expected_events.at(-1);
      expect(last?.type, exchange.name).toMatch(/^(turn_end|error)$/);
    }
  });
});

describe('rejections', () => {
  it.each(fixtures.rejections.map((rejection) => [rejection.name, rejection] as const))(
    '%s surfaces the documented code and does not retry',
    async (_name, rejection) => {
      const requestId = `req-${rejection.name}`;
      const baseUrl = await serve([], {
        status: rejection.status,
        requestId,
        body: {
          error: {
            schema_version: 'eventium.error.v1',
            code: rejection.code,
            message: `refused: ${rejection.name}`,
            retryable: false,
            request_id: requestId,
          },
        },
      });

      const slept: number[] = [];
      const transport = new EventiumGatewayTransport({
        apiKey: 'ev_test_fixture',
        baseUrl,
        allowInsecureLoopback: true,
        maxRetries: 3,
        sleep: async (ms) => {
          slept.push(ms);
        },
      });

      let caught: unknown;
      try {
        for await (const _event of transport.turn(turnRequestFrom(fixtures.exchanges[0]!))) {
          // drain
        }
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeDefined();
      const error = caught as { code: string; retryable: boolean; requestId?: string };
      expect(error.code).toBe(rejection.code);
      expect(error.retryable).toBe(false);
      // The gateway's own id, which is what correlates this failure with its logs.
      expect(error.requestId).toBe(requestId);
      // A contract rejection is the caller's mistake; retrying would hide it.
      expect(slept).toHaveLength(0);
    },
  );
});
