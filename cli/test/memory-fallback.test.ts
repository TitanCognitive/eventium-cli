/**
 * `eventium memory` must reach Atlas on the lane the CLI can actually satisfy.
 *
 * ## Why this file exists
 *
 * Measured 2026-12-11 against production: the OAuth memory
 * token is refused 401 by the MCP host while the developer API key reaches Atlas
 * memory end to end. The memory commands used to pass ONLY the memory token and
 * explicitly refused the API key, so every memory call failed for a key-holding
 * client whose account is registered for MCP — the product lane needs a signed
 * assertion the CLI has no browser session to mint.
 *
 * `withMemoryClient` now tries the memory token first (unchanged where it works)
 * and falls back to the developer API key on a 401/403. These tests pin that the
 * fallback is LOAD-BEARING: the same 401 that a key RECOVERS from is NOT
 * recovered without one, so a mutant that dropped the fallback fails here.
 *
 * The spy replaces `callTool` wholesale, so no network/handshake/credential is
 * involved; the subject is the command's control flow across credentials.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpClient } from '@eventium/agent-runtime';

import { runMemory } from '../src/commands/memory.js';
import type { ParsedArgs } from '../src/args.js';

const PROJECT = '41bfe130-ed5f-4226-80b7-e26e5332a769';

type Stored = { accessToken?: string; apiKey?: string } | null;

/** Context exposing exactly the credential under test and a configured project. */
function contextFor(stored: Stored, written: string[]): Parameters<typeof runMemory>[0] {
  return {
    width: 80,
    interactive: false,
    endpoint: { baseUrl: 'http://127.0.0.1:1', isProduction: true, origin: 'http://127.0.0.1:1' },
    config: { projectId: PROJECT },
    credential: async () => (stored ? { ...stored, scopes: ['memory.read', 'memory.write'] } : null),
    prompter: { confirm: async () => true, ask: async () => '' },
    write: (text: string) => written.push(text),
    glyphs: new Proxy({}, { get: (_t, key) => String(key) }),
    style: new Proxy({}, { get: () => (text: string) => text }),
  } as unknown as Parameters<typeof runMemory>[0];
}

function args(positionals: string[]): ParsedArgs {
  return { command: 'memory', positionals, flags: new Map(), passthrough: [] };
}

function unauthorized(): Error {
  return Object.assign(new Error('Unauthorized. A registered developer credential is required.'), {
    status: 401,
  });
}

describe('eventium memory — credential lane fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('recalls with the API key when there is no browser memory token', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    let calls = 0;
    vi.spyOn(McpClient.prototype, 'callTool').mockImplementation(async () => {
      calls += 1;
      return { text: 'ok', isError: false, raw: {} };
    });
    const written: string[] = [];

    const code = await runMemory(contextFor({ apiKey: 'test-key' }, written), args(['recall', 'q']));

    expect(code).toBe(0);
    expect(calls).toBe(1);
  });

  it('falls back to the API key when the memory token is refused 401', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    let calls = 0;
    vi.spyOn(McpClient.prototype, 'callTool').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw unauthorized(); // the memory token
      return { text: 'ok', isError: false, raw: {} }; // the api key
    });
    const written: string[] = [];

    const code = await runMemory(
      contextFor({ accessToken: 'mem-token', apiKey: 'test-key' }, written),
      args(['recall', 'q']),
    );

    expect(code).toBe(0);
    expect(calls).toBe(2); // tried the token, then the key
  });

  it('does NOT recover from a 401 when only the memory token exists — the key is what recovers it', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    let calls = 0;
    vi.spyOn(McpClient.prototype, 'callTool').mockImplementation(async () => {
      calls += 1;
      throw unauthorized();
    });
    const written: string[] = [];

    // No api key anywhere, so the single attempt's 401 is re-thrown rather than
    // swallowed — this is the control that makes the fallback test above mean
    // something.
    await expect(
      runMemory(contextFor({ accessToken: 'mem-token' }, written), args(['recall', 'q'])),
    ).rejects.toMatchObject({ status: 401 });
    expect(calls).toBe(1);
  });

  it('refuses with a clear code when no credential exists at all', async () => {
    vi.stubEnv('EVENTIUM_API_KEY', '');
    const written: string[] = [];

    await expect(
      runMemory(contextFor(null, written), args(['recall', 'q'])),
    ).rejects.toMatchObject({ code: 'NO_MEMORY_CREDENTIAL' });
  });
});
