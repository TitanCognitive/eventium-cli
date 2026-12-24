/**
 * The line naming the account's selected scope does not claim Atlas memory
 * when memory is off.
 *
 * Measured 2026-12-24 with `EVENTIUM_MEMORY=off`: the CLI printed "Atlas
 * memory: using your account's selected project …" directly above "project
 * memory is turned off for this workspace". The scope still applies, because
 * it scopes the turn, so only the wording changes.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { applyAccountScopeDefault } from '../src/account-scope-default.js';

const PROJECT = '1c9b4982-58e0-43c3-835f-cb874c50da78';

function contextFor(config: Record<string, unknown>) {
  return {
    endpoint: { baseUrl: 'http://127.0.0.1:1' },
    config,
    credential: async () => ({ apiKey: 'test-key' }),
    style: new Proxy({}, { get: () => (text: string) => text }),
  } as unknown as Parameters<typeof applyAccountScopeDefault>[0];
}

function said(): string[] {
  const lines: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

describe('the account-scope line', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const capabilities = () =>
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ scope: { project_id: PROJECT } }), { status: 200 }),
    );

  it('with memory off, it names the scope and does not claim Atlas memory', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    capabilities();
    const lines = said();
    const context = contextFor({ memory: 'off' });
    await applyAccountScopeDefault(context);
    expect(lines.join('')).toContain(`Scope: using your account's selected project ${PROJECT}`);
    expect(lines.join('')).not.toContain('Atlas memory');
    // The scope itself still applies.
    expect((context as { config: { projectId?: string } }).config.projectId).toBe(PROJECT);
  });

  it('CONTROL: with memory on (the default), it says Atlas memory, as before', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    capabilities();
    const lines = said();
    await applyAccountScopeDefault(contextFor({}));
    expect(lines.join('')).toContain(`Atlas memory: using your account's selected project ${PROJECT}`);
  });
});
