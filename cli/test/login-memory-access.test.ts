/**
 * After a browser sign-in, `login` checks once whether the account can reach
 * hosted memory, and says plainly when it cannot.
 *
 * Measured on production 2026-12-16: an account without the Atlas entitlement
 * and hosted-MCP access signed in successfully, was told "Memory access
 * granted", and every memory call then refused the token. The remedy -- one
 * signed-in action in the developer console -- appeared only in a refusal body.
 *
 * Driven against a real local HTTP server, so these tests see the request the
 * CLI actually sends.
 */

import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { reportMemoryAccess } from '../src/commands/login.js';
import type { Context } from '../src/context.js';
import { Style } from '../src/ui/terminal.js';
import { glyphs } from '../src/ui/brand.js';

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  rpc: string | undefined;
}

let server: Server | undefined;

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function start(mcp: { status: number; body: unknown }): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  let origin = '';
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const path = request.url ?? '';
      if (path === '/api/public-config') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ mcp_url: `${origin}/mcp` }));
        return;
      }
      let rpc: string | undefined;
      try {
        rpc = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { method?: string }).method;
      } catch {
        rpc = undefined;
      }
      seen.push({ method: request.method ?? '', path, authorization: request.headers.authorization, rpc });
      const body =
        mcp.status === 200 ? { jsonrpc: '2.0', id: 1, result: mcp.body } : mcp.body;
      response.writeHead(mcp.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${address.port}`;
  return { origin, seen };
}

function contextFor(baseUrl: string): { context: Context; output: () => string } {
  let text = '';
  const context = {
    endpoint: { baseUrl, origin: new URL(baseUrl).origin },
    style: new Style({ enabled: false, trueColour: false }),
    glyphs: glyphs(true),
    width: 80,
    interactive: false,
    write: (chunk: string) => {
      text += chunk;
    },
  } as unknown as Context;
  return { context, output: () => text };
}

describe('the memory access check after a browser sign-in', () => {
  it('sends one tools/list with the new token as Bearer, and nothing else', async () => {
    const { origin, seen } = await start({ status: 200, body: { tools: [{ name: 'memory_recall' }, { name: 'memory_store' }] } });
    const { context, output } = contextFor(origin);

    await reportMemoryAccess(context, 'evt_mcp_testtoken');

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/mcp', authorization: 'Bearer evt_mcp_testtoken', rpc: 'tools/list' });
    expect(output()).toMatch(/Hosted memory: this account can reach it \(2 tools offered\)/);
    expect(output()).not.toMatch(/cannot use hosted memory/);
  });

  it('says plainly that the account lacks access, and how to enable it, on a 401', async () => {
    const { origin } = await start({
      status: 401,
      body: { error: 'Unauthorized', detail: 'A valid narrow product assertion or registered developer credential is required.' },
    });
    const { context, output } = contextFor(origin);

    await reportMemoryAccess(context, 'evt_mcp_testtoken');

    const text = output();
    expect(text).toMatch(/Signed in, but this account cannot use hosted memory yet/);
    expect(text).toMatch(/Atlas access and hosted MCP\s+access/);
    expect(text).toMatch(/External access/);
    expect(text).toMatch(/\/docs\/keys\//);
    expect(text).toMatch(/cannot enable it for itself/);
    expect(text).not.toMatch(/can reach it/);
    // Not the old success line, which this check exists to qualify.
    expect(text).not.toMatch(/Memory access granted/);
  });

  it('treats a 403 the same way', async () => {
    const { origin } = await start({ status: 403, body: { error: 'Forbidden' } });
    const { context, output } = contextFor(origin);
    await reportMemoryAccess(context, 'evt_mcp_testtoken');
    expect(output()).toMatch(/cannot use hosted memory yet/);
  });

  it('says it could not check, rather than guessing, when the host does not answer', async () => {
    const { origin } = await start({ status: 200, body: { tools: [] } });
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    const { context, output } = contextFor(origin);

    await reportMemoryAccess(context, 'evt_mcp_testtoken');

    expect(output()).toMatch(/Could not check hosted memory access/);
    expect(output()).toMatch(/eventium doctor/);
    expect(output()).not.toMatch(/cannot use hosted memory yet|can reach it/);
  });

  it('never sends the token to the production MCP for a host that did not name one', async () => {
    // The shared resolver falls back to production when the configured host is
    // silent; this check must not. Count every request leaving the process.
    const { origin } = await start({ status: 200, body: { tools: [] } });
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    const sent: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent.push(String(typeof input === 'string' || input instanceof URL ? input : input.url));
      return real(input, init);
    }) as typeof fetch;
    try {
      await reportMemoryAccess(contextFor(origin).context, 'evt_mcp_testtoken');
    } finally {
      globalThis.fetch = real;
    }
    expect(sent.some((url) => url.includes('mcp.eventium.ai'))).toBe(false);
    expect(sent).toEqual([`${origin}/api/public-config`]);
  });
});
