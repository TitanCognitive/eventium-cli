/**
 * `eventium config models` uses the same words as the extension's picker.
 *
 * It printed raw codes: `claude-opus-5  anthropic PROVIDER_NOT_CONFIGURED`.
 * The catalogue below is the production shape measured on 2026-12-23.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runConfig } from '../src/commands/config.js';

let catalogue: Record<string, unknown> = {
  models: [
    { id: 'claude-opus-5', provider: 'anthropic', available: false, unavailable_reason: 'PROVIDER_NOT_CONFIGURED', supports_tools: true },
    { id: 'gemini-2.5-flash-lite', provider: 'gemini', available: true, supports_tools: true, default: true },
    { id: 'gemini-2.5-pro', provider: 'gemini', available: true, supports_tools: true },
  ],
};

let server: http.Server;
let baseUrl = '';
const savedKey = process.env.EVENTIUM_API_KEY;

beforeAll(async () => {
  server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(catalogue));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.EVENTIUM_API_KEY = 'evt_test_not_a_real_key';
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (savedKey === undefined) delete process.env.EVENTIUM_API_KEY;
  else process.env.EVENTIUM_API_KEY = savedKey;
});

async function run(model: string): Promise<string> {
  const written: string[] = [];
  const identity = (text: string) => text;
  const context = {
    model,
    endpoint: { baseUrl, origin: baseUrl },
    credential: async () => undefined,
    write: (text: string) => written.push(text),
    glyphs: { check: 'OK', cross: 'X' },
    style: { bold: identity, dim: identity, ok: identity, warn: identity, danger: identity, faint: identity },
  } as unknown as Parameters<typeof runConfig>[0];
  const code = await runConfig(context, { positionals: ['models'], flags: new Map() } as never);
  expect(code).toBe(0);
  return written.join('');
}

describe('eventium config models', () => {
  it('lists available models first, and the recommended one as active when nothing is pinned', async () => {
    const output = await run('');
    const lines = output.split('\n').filter((line) => /^ {2}(OK|X) /.test(line));
    expect(lines.map((line) => line.slice(0, 5))).toEqual(['  OK ', '  OK ', '  X c']);
    expect(lines[0]).toContain('gemini-2.5-flash-lite (active)');
    expect(lines[0]).toContain('auto (recommended)');
    expect(lines[0]).toContain('Eventium Managed · not yet classified');
    expect(output).toContain('Using auto (recommended)');
    expect(output).toContain('Changing the model never changes project memory (Atlas).');
  });

  it('says why a model is unavailable in words, never as the raw code', async () => {
    const output = await run('');
    expect(output).toContain('claude-opus-5');
    expect(output).toContain('Not available on Eventium Managed yet.');
    expect(output).not.toContain('PROVIDER_NOT_CONFIGURED');
  });

  it('marks a pinned model active and says how to return to auto with a word PowerShell can pass', async () => {
    const output = await run('gemini-2.5-pro');
    expect(output).toContain('gemini-2.5-pro (active)');
    expect(output).not.toContain('gemini-2.5-flash-lite (active)');
    expect(output).toContain('eventium config set model auto');
    expect(output).not.toContain('set model ""');
  });
});

describe('the catalogue extension in the CLI (contract 2026-12-23.2)', () => {
  it('prints the caller allowance only when the service reports it', async () => {
    const saved = catalogue;
    catalogue = {
      ...saved,
      allowance: { tokens_used_today: 2052, tokens_limit_today: 1000000, concurrency_limit: 2, concurrency_in_flight: 1 },
    };
    try {
      const output = await run('');
      expect(output).toContain('2,052 of 1,000,000 tokens used today, including calls in progress');
      expect(output).toContain('1 of 2 model calls in use');
    } finally {
      catalogue = saved;
    }
    expect(await run('')).not.toContain('tokens used today');
  });
});
