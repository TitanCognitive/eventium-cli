/**
 * `eventium memory` uses the account's selected project when none is
 * configured, exactly as the agent does.
 *
 * Measured 2026-12-24 with one credential and an empty configuration:
 * `eventium exec` said "Atlas memory: using your account's selected project
 * 1c9b4982…" and recalled, while `eventium memory recall` and `memory list`
 * refused with NO_PROJECT_ID. Two commands of one CLI disagreed about which
 * project memory is.
 *
 * `callTool` is spied so no MCP traffic happens; `fetch` answers only the
 * capabilities document, so the subject is which project the memory client is
 * built for.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpClient } from '@eventium/agent-runtime';

import { runMemory } from '../src/commands/memory.js';
import type { ParsedArgs } from '../src/args.js';

const ACCOUNT_PROJECT = '1c9b4982-58e0-43c3-835f-cb874c50da78';
const CONFIGURED_PROJECT = '41bfe130-ed5f-4226-80b7-e26e5332a769';

function contextFor(config: Record<string, unknown>): Parameters<typeof runMemory>[0] {
  return {
    width: 80,
    interactive: false,
    endpoint: { baseUrl: 'http://127.0.0.1:1', isProduction: true, origin: 'http://127.0.0.1:1' },
    config,
    credential: async () => ({ apiKey: 'test-key', scopes: ['memory.read'] }),
    prompter: { confirm: async () => true, ask: async () => '' },
    write: () => {},
    glyphs: new Proxy({}, { get: (_t, key) => String(key) }),
    style: new Proxy({}, { get: () => (text: string) => text }),
  } as unknown as Parameters<typeof runMemory>[0];
}

const args = (positionals: string[]): ParsedArgs => ({
  command: 'memory',
  positionals,
  flags: new Map(),
  passthrough: [],
});

/** Answers `/api/me/capabilities` with `scope`; records every URL asked for. */
function capabilities(scope: Record<string, unknown> | null): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL) => {
    asked.push(String(url));
    if (scope === null) return new Response('{}', { status: 503 });
    return new Response(JSON.stringify({ scope }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return asked;
}

/** The project each memory call was made for. */
function projectsUsed(): string[] {
  const used: string[] = [];
  vi.spyOn(McpClient.prototype, 'callTool').mockImplementation(async function (this: McpClient) {
    used.push((this as unknown as { projectId?: string }).projectId ?? '');
    return { text: 'ok', isError: false, raw: {} };
  });
  return used;
}

describe('eventium memory and the account\'s selected project', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('🔴 with nothing configured, recall uses the account\'s selected project', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    const asked = capabilities({ project_id: ACCOUNT_PROJECT, workspace_id: 'abac41f4-36ee-4159-afb7-faeb065d2c92' });
    const used = projectsUsed();

    const code = await runMemory(contextFor({}), args(['recall', 'codename']));

    expect(code).toBe(0);
    expect(asked.some((url) => url.endsWith('/api/me/capabilities'))).toBe(true);
    expect(used).toEqual([ACCOUNT_PROJECT]);
  });

  it('list does the same', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    capabilities({ project_id: ACCOUNT_PROJECT });
    const used = projectsUsed();

    const code = await runMemory(contextFor({}), args(['list']));

    expect(code).toBe(0);
    expect(used.length).toBeGreaterThan(0);
    expect(new Set(used)).toEqual(new Set([ACCOUNT_PROJECT]));
  });

  it('CONTROL: a configured project wins, and the capabilities document is not even read', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    const asked = capabilities({ project_id: ACCOUNT_PROJECT });
    const used = projectsUsed();

    const code = await runMemory(contextFor({ projectId: CONFIGURED_PROJECT }), args(['recall', 'codename']));

    expect(code).toBe(0);
    // Other requests happen (the MCP URL comes from /api/public-config); the
    // claim is only that the account's scope is never consulted.
    expect(asked.filter((url) => url.endsWith('/api/me/capabilities'))).toEqual([]);
    expect(used).toEqual([CONFIGURED_PROJECT]);
  });

  it('an account whose selected scope is a workspace with no project still gets the clear refusal', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    capabilities({ workspace_id: 'abac41f4-36ee-4159-afb7-faeb065d2c92' });
    projectsUsed();

    await expect(runMemory(contextFor({}), args(['recall', 'codename']))).rejects.toMatchObject({
      code: 'NO_PROJECT_ID',
    });
  });

  it('a capabilities document that cannot be read leaves the refusal as it was', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    capabilities(null);
    projectsUsed();

    await expect(runMemory(contextFor({}), args(['recall', 'codename']))).rejects.toMatchObject({
      code: 'NO_PROJECT_ID',
    });
  });
});
