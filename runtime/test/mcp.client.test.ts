/**
 * MCP Streamable HTTP client conformance.
 *
 * **What this does and does not establish.** It exercises the protocol — the
 * initialize handshake, session handling, both response encodings, JSON-RPC
 * framing, `tools/list` and `tools/call` — against a server fixture written
 * from the transport's documented behaviour rather than from this client. It
 * establishes nothing whatsoever about Atlas: the hosted server's seven memory
 * tools, its authorization, and its actual responses remain **unmeasured**,
 * because reaching them needs an interactive sign-in that a test cannot perform.
 *
 * So the honest summary is: the protocol implementation is tested; the Atlas
 * surface is not. The Atlas half counts as never exercised
 * and nothing here should move it.
 *
 * The self-referential hazard is real and is the reason the fixture is built
 * around cases a *conforming server is allowed to produce* rather than around
 * what this client happens to emit — a server that answers JSON where the
 * client expected SSE, one that rotates the session id, one that does not
 * implement the initialized notification. If the fixture only did what the
 * client assumed, their agreement would prove nothing.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { EventiumRuntimeError } from '../src/errors.js';
import { McpClient, PROTOCOL_VERSION, wrapMcpTool } from '../src/mcp/client.js';
import type { ToolContext } from '../src/types.js';

interface Received {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

let server: Server | undefined;
let received: Received[] = [];

type Responder = (request: Received, index: number) => {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  /** Answer as an SSE stream instead of JSON. Both are permitted. */
  sse?: unknown[];
  /** Send no body at all, as a server may for a notification. */
  empty?: boolean;
};

async function start(responder: Responder): Promise<string> {
  received = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry: Received = {
        method: request.method ?? '',
        headers: request.headers as Record<string, string | string[] | undefined>,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      received.push(entry);

      const result = responder(entry, received.length - 1);
      const headers = { ...(result.headers ?? {}) };

      if (result.empty) {
        response.writeHead(result.status ?? 202, headers);
        response.end();
        return;
      }

      if (result.sse) {
        response.writeHead(result.status ?? 200, {
          'Content-Type': 'text/event-stream',
          ...headers,
        });
        for (const frame of result.sse) {
          response.write(`data: ${JSON.stringify(frame)}\n\n`);
        }
        response.end();
        return;
      }

      const payload = JSON.stringify(result.json ?? {});
      response.writeHead(result.status ?? 200, {
        'Content-Type': 'application/json',
        ...headers,
      });
      response.end(payload);
    });
  });

  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/mcp`;
}

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

const okInitialize = {
  jsonrpc: '2.0',
  id: 1,
  result: {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: 'test-mcp', version: '9.9.9' },
  },
};

const isHandshake = (request: Received): boolean =>
  request.body.method === 'initialize' || request.body.method === 'notifications/initialized';

/**
 * A STATEFUL server: anything but the handshake, sent without the session it
 * assigned, is refused 400 -- which is what the streamable-HTTP transport does
 * for a missing session id. Written from that documented behaviour, not from
 * what this client sends.
 */
function stateful(session: string, answer: Responder): Responder {
  return (request, index) => {
    if (request.body.method === 'initialize') {
      return { json: okInitialize, headers: { 'Mcp-Session-Id': session } };
    }
    if (request.body.method === 'notifications/initialized') return { empty: true, status: 202 };
    if (!('mcp-session-id' in request.headers)) {
      return { status: 400, json: { jsonrpc: '2.0', error: { code: -32600, message: 'Bad Request: Missing session ID' } } };
    }
    return answer(request, index);
  };
}

function context(signal = new AbortController().signal): ToolContext {
  return {
    workspaceRoot: process.cwd(),
    signal,
    sessionId: 'mcp-test',
    progress: () => undefined,
    audit: () => undefined,
  };
}

describe('the canonical scope headers (developer lane)', () => {
  const PID = '11111111-1111-4111-8111-111111111111';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  it('sends project, session and request ids (all UUIDs) when a projectId is given', async () => {
    const url = await start(() => ({ json: okInitialize, headers: { 'Mcp-Session-Id': 's' } }));
    const client = new McpClient({ url, token: 'tok', projectId: PID });
    await client.initialize();

    const h = received[0]!.headers;
    expect(h['x-eventium-project-id']).toBe(PID);
    expect(String(h['x-eventium-session-id'])).toMatch(UUID);
    expect(String(h['x-eventium-request-id'])).toMatch(UUID);
  });

  it('reuses one session id across calls but sends a fresh request id each time', async () => {
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { json: okInitialize, headers: { 'Mcp-Session-Id': 's' } }
        : { json: { jsonrpc: '2.0', id: request.body.id, result: { tools: [] } } },
    );
    const client = new McpClient({ url, token: 'tok', projectId: PID });
    await client.listTools();
    await client.listTools();

    const sessions = new Set(received.map((r) => String(r.headers['x-eventium-session-id'])));
    const requests = received.map((r) => String(r.headers['x-eventium-request-id']));
    expect(received.length).toBeGreaterThan(1);
    // The session id's value scopes nothing, so it is stable per client.
    expect(sessions.size).toBe(1);
    // The request id is per-request by default.
    expect(new Set(requests).size).toBe(requests.length);
  });

  it('honours an explicit sessionId and requestId', async () => {
    const sid = '22222222-2222-4222-8222-222222222222';
    const rid = '33333333-3333-4333-8333-333333333333';
    const url = await start(() => ({ json: okInitialize }));
    const client = new McpClient({ url, token: 'tok', projectId: PID, sessionId: sid, requestId: rid });
    await client.initialize();
    const h = received[0]!.headers;
    expect(h['x-eventium-session-id']).toBe(sid);
    expect(h['x-eventium-request-id']).toBe(rid);
  });

  it('omits all three on a discovery-only client with no projectId', async () => {
    const url = await start(() => ({ json: okInitialize }));
    const client = new McpClient({ url, token: 'tok' });
    await client.initialize();
    const h = received[0]!.headers;
    expect(h['x-eventium-project-id']).toBeUndefined();
    expect(h['x-eventium-session-id']).toBeUndefined();
    expect(h['x-eventium-request-id']).toBeUndefined();
  });

  it('rejects a non-UUID project or session id at construction', () => {
    expect(
      () => new McpClient({ url: 'https://x/mcp', token: 't', projectId: 'not-a-uuid' }),
    ).toThrow(EventiumRuntimeError);
    expect(
      () => new McpClient({ url: 'https://x/mcp', token: 't', projectId: PID, sessionId: 'nope' }),
    ).toThrow(EventiumRuntimeError);
  });
});

describe('the handshake', () => {
  it('sends a conforming initialize and reads serverInfo', async () => {
    const url = await start(() => ({
      json: okInitialize,
      headers: { 'Mcp-Session-Id': 'session-abc' },
    }));

    const client = new McpClient({ url, token: 'tok' });
    await client.initialize();

    const init = received[0]!;
    expect(init.method).toBe('POST');
    expect(init.body.jsonrpc).toBe('2.0');
    expect(init.body.method).toBe('initialize');
    expect((init.body.params as Record<string, unknown>).protocolVersion).toBe(PROTOCOL_VERSION);
    expect((init.body.params as Record<string, unknown>).clientInfo).toMatchObject({
      name: 'eventium-cli',
    });

    // Both encodings are permitted, so the client must advertise both.
    expect(String(init.headers.accept)).toContain('application/json');
    expect(String(init.headers.accept)).toContain('text/event-stream');
    expect(init.headers.authorization).toBe('Bearer tok');

    expect(client.serverInfo).toMatchObject({ name: 'test-mcp', version: '9.9.9' });
  });

  it('echoes the session id the server assigned on every later request', async () => {
    const url = await start(
      stateful('session-abc', (request) => ({
        json: { jsonrpc: '2.0', id: request.body.id, result: { tools: [] } },
      })),
    );

    const client = new McpClient({ url, token: 'tok' });
    await client.listTools();
    await client.listTools();

    // Dropping the session makes every later call look like a new
    // unauthenticated client.
    const later = received.slice(received.findIndex((r) => r.body.method === 'initialize') + 1);
    expect(later.length).toBeGreaterThan(1);
    for (const entry of later) {
      expect(entry.headers['mcp-session-id'], entry.body.method as string).toBe('session-abc');
    }
  });

  it('follows a session id the server rotates mid-conversation', async () => {
    let rotated = false;
    const url = await start(
      stateful('first', (request) => {
        // A server may issue a new session at any point.
        if (!rotated) {
          rotated = true;
          return {
            json: { jsonrpc: '2.0', id: request.body.id, result: { tools: [] } },
            headers: { 'Mcp-Session-Id': 'second' },
          };
        }
        return { json: { jsonrpc: '2.0', id: request.body.id, result: { tools: [] } } };
      }),
    );

    const client = new McpClient({ url, token: 'tok' });
    await client.listTools();
    await client.listTools();

    expect(received.at(-1)!.headers['mcp-session-id']).toBe('second');
  });

  it('initializes once however many calls follow, on a server that needs it', async () => {
    const url = await start(
      stateful('s', (request) => ({ json: { jsonrpc: '2.0', id: request.body.id, result: { tools: [] } } })),
    );

    const client = new McpClient({ url, token: 'tok' });
    await client.listTools();
    await client.listTools();
    await client.listTools();

    expect(received.filter((entry) => entry.body.method === 'initialize')).toHaveLength(1);
    // One refused attempt, one handshake (two requests), then three listings.
    expect(received.map((entry) => entry.body.method)).toEqual([
      'tools/list',
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/list',
      'tools/list',
    ]);
  });

  it('survives a server that does not implement the initialized notification', async () => {
    // Optional in the protocol. A 404 for it must not poison the session.
    const url = await start((request) => {
      if (request.body.method === 'initialize') return { json: okInitialize };
      if (request.body.method === 'notifications/initialized') {
        return { status: 404, json: { error: 'unknown method' } };
      }
      return { json: { jsonrpc: '2.0', id: request.body.id, result: { tools: [{ name: 'x' }] } } };
    });

    const client = new McpClient({ url, token: 'tok' });
    const tools = await client.listTools();
    expect(tools).toHaveLength(1);
  });

  it('accepts a 202 with no body for the notification', async () => {
    const url = await start((request) => {
      if (request.body.method === 'initialize') return { json: okInitialize };
      if (request.body.method === 'notifications/initialized') return { empty: true, status: 202 };
      return { json: { jsonrpc: '2.0', id: request.body.id, result: { tools: [] } } };
    });

    const client = new McpClient({ url, token: 'tok' });
    await expect(client.listTools()).resolves.toEqual([]);
  });
});

describe('both response encodings', () => {
  it('reads a result delivered as JSON', async () => {
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { json: okInitialize }
        : {
            json: {
              jsonrpc: '2.0',
              id: request.body.id,
              result: { tools: [{ name: 'memory_recall', description: 'Recall.' }] },
            },
          },
    );

    const client = new McpClient({ url, token: 'tok' });
    expect(await client.listTools()).toEqual([{ name: 'memory_recall', description: 'Recall.' }]);
  });

  it('reads the same result delivered as SSE', async () => {
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { sse: [okInitialize] }
        : {
            sse: [
              {
                jsonrpc: '2.0',
                id: request.body.id,
                result: { tools: [{ name: 'memory_recall', description: 'Recall.' }] },
              },
            ],
          },
    );

    const client = new McpClient({ url, token: 'tok' });
    expect(await client.listTools()).toEqual([{ name: 'memory_recall', description: 'Recall.' }]);
  });

  it('skips notifications in a stream and takes the response', async () => {
    // A server may interleave progress notifications, which carry no id.
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { json: okInitialize }
        : {
            sse: [
              { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
              { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } },
              { jsonrpc: '2.0', id: request.body.id, result: { tools: [{ name: 'late' }] } },
            ],
          },
    );

    const client = new McpClient({ url, token: 'tok' });
    expect(await client.listTools()).toEqual([{ name: 'late' }]);
  });
});

describe('tools/call', () => {
  it('sends name and arguments, and joins the text content', async () => {
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { json: okInitialize }
        : {
            json: {
              jsonrpc: '2.0',
              id: request.body.id,
              result: {
                content: [
                  { type: 'text', text: 'first' },
                  { type: 'image', data: 'ignored' },
                  { type: 'text', text: 'second' },
                ],
              },
            },
          },
    );

    const client = new McpClient({ url, token: 'tok' });
    const result = await client.callTool('memory_recall', { query: 'deployment' });

    const call = received.at(-1)!;
    expect(call.body.method).toBe('tools/call');
    expect(call.body.params).toEqual({
      name: 'memory_recall',
      arguments: { query: 'deployment' },
    });

    expect(result.text).toBe('first\nsecond');
    expect(result.isError).toBe(false);
  });

  it('reports a tool-level failure without throwing', async () => {
    // `isError` on the result is the tool failing, not the protocol.
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { json: okInitialize }
        : {
            json: {
              jsonrpc: '2.0',
              id: request.body.id,
              result: { isError: true, content: [{ type: 'text', text: 'no such memory' }] },
            },
          },
    );

    const client = new McpClient({ url, token: 'tok' });
    const result = await client.callTool('memory_recall', {});
    expect(result.isError).toBe(true);
    expect(result.text).toBe('no such memory');
  });

  it('raises a JSON-RPC error as an error, keeping its data', async () => {
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { json: okInitialize }
        : {
            json: {
              jsonrpc: '2.0',
              id: request.body.id,
              error: { code: -32602, message: 'Invalid params', data: { field: 'query' } },
            },
          },
    );

    const client = new McpClient({ url, token: 'tok' });
    await expect(client.callTool('memory_recall', {})).rejects.toThrow(/Invalid params/);

    try {
      await client.callTool('memory_recall', {});
    } catch (error) {
      expect((error as EventiumRuntimeError).code).toBe('MCP_-32602');
      expect((error as EventiumRuntimeError).details).toEqual({ field: 'query' });
    }
  });
});

describe('transport failures', () => {
  it('reads an HTTP refusal through the shared error normaliser', async () => {
    const url = await start(() => ({
      status: 403,
      headers: { 'X-Request-Id': 'req-mcp' },
      json: { error: 'not authorized for this tool', reason: 'capability_not_in_key_scopes' },
    }));

    const client = new McpClient({ url, token: 'tok' });
    try {
      await client.listTools();
      expect.unreachable('should have refused');
    } catch (error) {
      // Same dialect handling as the gateway: the reason is the useful part.
      expect((error as EventiumRuntimeError).code).toBe('KEY_SCOPE_INSUFFICIENT');
      expect((error as EventiumRuntimeError).requestId).toBe('req-mcp');
    }
  });

  it('does not retry a 401 into a lockout', async () => {
    const url = await start(() => ({ status: 401, json: { error: 'missing credential' } }));
    const client = new McpClient({ url, token: 'tok' });
    await expect(client.initialize()).rejects.toThrow();
    expect(received).toHaveLength(1);
  });
});

describe('tools wrapped for the agent', () => {
  it('runs through the permission engine as a network action', async () => {
    const url = await start((request) =>
      request.body.method === 'initialize'
        ? { json: okInitialize }
        : {
            json: {
              jsonrpc: '2.0',
              id: request.body.id,
              result: { content: [{ type: 'text', text: 'recalled' }] },
            },
          },
    );

    const tool = wrapMcpTool(new McpClient({ url, token: 'tok' }), {
      name: 'memory_recall',
      description: 'Recall a memory.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    });

    // Network, not read: a remote call leaves the machine, and even a memory
    // read discloses what the developer is asking about.
    expect(tool.risk).toBe('network');

    const result = await tool.run({ query: 'x' }, context());
    expect(result.output).toBe('recalled');
    expect(result.isError).toBeFalsy();
  });

  it('turns a transport failure into a tool result rather than a thrown run', async () => {
    const url = await start(() => ({ status: 500, json: { error: 'boom' } }));
    const tool = wrapMcpTool(new McpClient({ url, token: 'tok' }), { name: 'memory_store' });

    const result = await tool.run({ content: 'x' }, context());
    expect(result.isError).toBe(true);
    expect(result.output).toContain('memory_store failed');
  });
});

/**
 * A stateless server, which is a supported deployment of the real one.
 *
 * The MCP server passes `stateless_http` and `json_response`
 * straight through to FastMCP's `streamable_http_app`, read from
 * `MCP_STATELESS_HTTP` and `MCP_JSON_RESPONSE`. Both default to false, so the
 * deployed server today assigns session ids and answers SSE — which is what
 * the tests above exercise.
 *
 * With `MCP_STATELESS_HTTP=1` no session id is ever assigned. The client
 * already handles that, because it only sends the header when it has a value,
 * but nothing asserted it: every existing test gives the server a session id
 * to hand out. So a supported configuration of the server this client is built
 * for had no coverage at all, and "it works by construction" is the claim a
 * test exists to replace.
 *
 * Found by reading the server's configuration rather than by a failure, and
 * the surprise was how narrow the gap was — not a missing capability, just an
 * untested one.
 */
describe('a server that assigns no session', () => {
  it('never sends the session header, and still completes a call', async () => {
    const url = await start((request) => {
      // Deliberately no Mcp-Session-Id on any response.
      if (request.body.method === 'initialize') return { json: okInitialize };
      if (request.body.method === 'notifications/initialized') return { empty: true };
      return {
        json: {
          jsonrpc: '2.0',
          id: request.body.id,
          result: { content: [{ type: 'text', text: 'stateless ok' }] },
        },
      };
    });

    const client = new McpClient({ url, token: 'evt_mcp_test' });
    const result = await client.callTool('atlas_recall', { query: 'x' });

    expect(result.text).toBe('stateless ok');
    // ONE request. No handshake: against a stateless server it buys nothing,
    // and each of its two requests is counted against the caller's allowance.
    expect(received.map((entry) => entry.body.method)).toEqual(['tools/call']);
    // The assertion that matters: the header must be ABSENT, not empty. A
    // client sending `Mcp-Session-Id: ` would be making a claim about a
    // session it does not have, and a conforming server may reject it.
    for (const entry of received) {
      expect('mcp-session-id' in entry.headers, entry.body.method as string).toBe(false);
    }
  });

  it('works stateless with JSON responses too, which is the serverless shape', async () => {
    // MCP_STATELESS_HTTP=1 with MCP_JSON_RESPONSE=1 is the combination a
    // serverless deployment would use: no session to keep and no stream to
    // hold open. Tested together because the two flags are independent in the
    // server's config and nothing guarantees they are set together.
    const url = await start((request) => {
      if (request.body.method === 'initialize') return { json: okInitialize };
      if (request.body.method === 'notifications/initialized') return { empty: true };
      return {
        json: {
          jsonrpc: '2.0',
          id: request.body.id,
          result: { tools: [{ name: 'atlas_recall', description: 'r', inputSchema: { type: 'object' } }] },
        },
      };
    });

    const client = new McpClient({ url, token: 'evt_mcp_test' });
    const tools = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual(['atlas_recall']);
    expect(received.some((entry) => 'mcp-session-id' in entry.headers)).toBe(false);
  });
});

describe('no handshake unless the server asks for one', () => {
  /*
   * Measured on production 2026-12-16 with the published CLI 0.3.5 against the
   * stateless hosted MCP: one `eventium memory` command moved the usage counter
   * by 3 and wrote three rows (200, 202, 200) -- initialize, the notification
   * and the tool call. The first two are waste there, and each is a counted
   * request. These tests pin the request COUNT, not a status the server sends.
   */
  const tool = (request: Received) => ({
    json: { jsonrpc: '2.0', id: request.body.id, result: { content: [{ type: 'text', text: 'ok' }] } },
  });

  it('three tool calls on a stateless server are three requests', async () => {
    const url = await start((request) => (isHandshake(request) ? { json: okInitialize } : tool(request)));
    const client = new McpClient({ url, token: 'tok' });
    await client.callTool('t', {});
    await client.callTool('t', {});
    await client.callTool('t', {});
    expect(received.map((entry) => entry.body.method)).toEqual(['tools/call', 'tools/call', 'tools/call']);
  });

  it('handshakes once when refused 400, retries once, and carries the session after', async () => {
    const url = await start(stateful('held', tool));
    const client = new McpClient({ url, token: 'tok' });
    const first = await client.callTool('t', {});
    await client.callTool('t', {});
    expect(first.text).toBe('ok');
    expect(received.map((entry) => entry.body.method)).toEqual([
      'tools/call',
      'initialize',
      'notifications/initialized',
      'tools/call',
      'tools/call',
    ]);
    expect(received.at(-1)!.headers['mcp-session-id']).toBe('held');
  });

  it('forgets a handshake that returned no session id', async () => {
    // Refuses the very first request once (as a stateless server restarting
    // might), issues no session on the handshake, then answers normally.
    let refused = false;
    const url = await start((request) => {
      if (request.body.method === 'initialize') return { json: okInitialize };
      if (request.body.method === 'notifications/initialized') return { empty: true };
      if (!refused) {
        refused = true;
        return { status: 404, json: { error: 'not found' } };
      }
      return tool(request);
    });
    const client = new McpClient({ url, token: 'tok' });
    await client.callTool('t', {});
    await client.callTool('t', {});
    await client.callTool('t', {});
    // The later calls are handshake-free again: no session was issued, so
    // there is nothing the handshake established to keep.
    expect(received.map((entry) => entry.body.method)).toEqual([
      'tools/call',
      'initialize',
      'notifications/initialized',
      'tools/call',
      'tools/call',
      'tools/call',
    ]);
  });

  it('a request the server really rejects is raised after ONE handshake and ONE retry', async () => {
    const url = await start((request) => {
      if (request.body.method === 'initialize') return { json: okInitialize };
      if (request.body.method === 'notifications/initialized') return { empty: true };
      return { status: 400, json: { error: { code: 'VALIDATION_FAILED', message: 'bad argument' } } };
    });
    const client = new McpClient({ url, token: 'tok' });
    await expect(client.callTool('t', {})).rejects.toBeInstanceOf(EventiumRuntimeError);
    // Bounded: it does not loop, and it does not handshake a second time.
    expect(received.map((entry) => entry.body.method)).toEqual([
      'tools/call',
      'initialize',
      'notifications/initialized',
      'tools/call',
    ]);
  });

  it('a 401, a 403 or a 429 is never answered with a handshake', async () => {
    for (const status of [401, 403, 429]) {
      const url = await start(() => ({ status, json: { error: 'refused' } }));
      const client = new McpClient({ url, token: 'tok' });
      await expect(client.callTool('t', {})).rejects.toBeInstanceOf(EventiumRuntimeError);
      expect(received.map((entry) => entry.body.method), String(status)).toEqual(['tools/call']);
      server!.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('an explicit initialize() still performs the handshake and reads serverInfo', async () => {
    const url = await start((request) => (isHandshake(request) ? { json: okInitialize } : tool(request)));
    const client = new McpClient({ url, token: 'tok' });
    await client.initialize();
    expect(client.serverInfo?.name).toBe('test-mcp');
    expect(received.map((entry) => entry.body.method)).toEqual(['initialize', 'notifications/initialized']);
  });
});
