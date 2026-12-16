/**
 * A credential issued for one API host must never be sent to another host's
 * MCP.
 *
 * The shared resolver fell back to the PRODUCTION MCP whenever the configured
 * host's public configuration did not answer, so a developer pointed at a
 * non-production host sent that host's credential to production. The CLI's
 * agent did the same unconditionally: it passed no MCP address to the
 * runtime, whose default is production.
 */

import { createServer, type Server } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveMcpUrl } from '../src/commands/mcp.js';
import type { Context } from '../src/context.js';

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function host(config: { status: number; body: unknown }): Promise<string> {
  server = createServer((_request, response) => {
    response.writeHead(config.status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(config.body));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

async function silentHost(): Promise<string> {
  const origin = await host({ status: 200, body: {} });
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  return origin; // nothing listens there any more
}

function contextFor(baseUrl: string, isProduction: boolean): Context {
  return { endpoint: { baseUrl, origin: new URL(baseUrl).origin, isProduction } } as unknown as Context;
}

/** Every URL fetched while `run` executes. */
async function urlsFetchedBy(run: () => Promise<unknown>): Promise<string[]> {
  const sent: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push(String(typeof input === 'string' || input instanceof URL ? input : input.url));
    return real(input, init);
  }) as typeof fetch;
  try {
    await run().catch(() => undefined);
  } finally {
    globalThis.fetch = real;
  }
  return sent;
}

describe('the MCP address for a host', () => {
  it('is refused, not assumed, when a non-production host does not answer', async () => {
    const origin = await silentHost();
    await expect(resolveMcpUrl(contextFor(origin, false))).rejects.toMatchObject({ code: 'MCP_URL_UNKNOWN' });
    await expect(resolveMcpUrl(contextFor(origin, false))).rejects.toThrow(origin);
  });

  it('sends nothing to the production MCP for that host', async () => {
    const origin = await silentHost();
    const sent = await urlsFetchedBy(() => resolveMcpUrl(contextFor(origin, false)));
    expect(sent).toEqual([`${origin}/api/public-config`]);
    expect(sent.some((url) => url.includes('mcp.eventium.ai'))).toBe(false);
  });

  it('is refused when a non-production host answers without naming one', async () => {
    const origin = await host({ status: 200, body: { other: 'field' } });
    await expect(resolveMcpUrl(contextFor(origin, false))).rejects.toMatchObject({ code: 'MCP_URL_UNKNOWN' });
  });

  it("is the production MCP for the production host when its configuration is silent", async () => {
    const origin = await silentHost();
    await expect(resolveMcpUrl(contextFor(origin, true))).resolves.toBe('https://mcp.eventium.ai/mcp');
  });

  it('is whatever the host names, production or not', async () => {
    const origin = await host({ status: 200, body: { mcp_url: 'https://mcp.staging.example/mcp' } });
    await expect(resolveMcpUrl(contextFor(origin, false))).resolves.toBe('https://mcp.staging.example/mcp');
  });
});

describe('every CLI use of the runtime memory tools names its MCP', () => {
  it("passes `url`, so the runtime's production default is never used", () => {
    const src = path.resolve(__dirname, '..', 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) files.push(full);
      }
    };
    walk(src);
    const calls: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/memoryTools\(\{([\s\S]*?)\}\)/g)) {
        calls.push(`${path.basename(file)}: ${/\burl\s*:/.test(match[1] ?? '') ? 'url' : 'NO URL'}`);
      }
    }
    expect(calls.length).toBeGreaterThan(0); // the control: the search finds the call
    expect(calls.filter((call) => call.endsWith('NO URL'))).toEqual([]);
  });
});
