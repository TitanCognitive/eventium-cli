/**
 * The `eventium memory` commands must call the MCP tools with the argument
 * names the deployed broker actually requires.
 *
 * ## Why this file exists
 *
 * `eventium memory remember` shipped sending `memory_store { content: <text> }`.
 * The broker's tool is `memory_store(text: str[min_length=1], payload=None,
 * index_phrasings=None)` (atlas_mcp/server.py), so every write was refused at
 * the server with "text Field required" and nothing was ever stored through the
 * CLI product path. `memory list` sent `{ limit }` where the server parameter is
 * `count`, so `--limit` was silently ignored.
 *
 * Neither bug was caught by anything. `contract.test.ts` guards the HTTP PATHS a
 * product calls against the published OpenAPI; it says nothing about the
 * ARGUMENTS of an MCP `tools/call`, which is a different contract entirely. The
 * command was registered and even "reachable" (recall, which correctly sends
 * `query`, made memory look alive), so presence checks passed while the write
 * was dead. This asserts CONSUMPTION — the exact tool-call payload — because
 * that is the part that was wrong and that no other test observes.
 *
 * The spy replaces `callTool` wholesale, so no network, handshake or credential
 * is involved: the subject under test is the argument object the command hands
 * the client, and nothing else.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpClient } from '@eventium/agent-runtime';

import { runMemory } from '../src/commands/memory.js';
import type { ParsedArgs } from '../src/args.js';

type Call = { name: string; args: Record<string, unknown> };

/** Capture every `tools/call` the command makes, answering each benignly. */
function spyCalls(): Call[] {
  const calls: Call[] = [];
  vi.spyOn(McpClient.prototype, 'callTool').mockImplementation(
    async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      // A non-empty, non-error body so `recall`/`recent` take their success
      // branch and `remember` reports "Stored." A test asserting the REQUEST
      // must not depend on the shape of a real response.
      return { text: 'ok', isError: false, raw: {} };
    },
  );
  return calls;
}

/** The Context fields the memory commands touch, and nothing invented. */
function contextFor(written: string[]): Parameters<typeof runMemory>[0] {
  return {
    width: 80,
    // Non-interactive, so `remember` skips its confirm prompt and writes
    // directly -- the path a scripted acceptance runner takes.
    interactive: false,
    endpoint: { baseUrl: 'http://127.0.0.1:1', isProduction: true, origin: 'http://127.0.0.1:1' },
    config: { projectId: '41bfe130-ed5f-4226-80b7-e26e5332a769' },
    // A token with no stated expiry: `tokenExpired` treats that as not-expired,
    // so `memoryClient` proceeds to build the client rather than refusing.
    credential: async () => ({ accessToken: 'test-token', scopes: ['memory.read', 'memory.write'] }),
    prompter: { confirm: async () => true, ask: async () => '' },
    write: (text: string) => written.push(text),
    // Identity for every glyph/style member, so a wrong branch cannot hide
    // behind an escape code and a missing member cannot crash the test.
    glyphs: new Proxy({}, { get: (_t, key) => String(key) }),
    style: new Proxy({}, { get: () => (text: string) => text }),
  } as unknown as Parameters<typeof runMemory>[0];
}

function args(positionals: string[], flags: [string, string | true][] = []): ParsedArgs {
  return { command: 'memory', positionals, flags: new Map(flags), passthrough: [] };
}

describe('eventium memory — MCP tool-call argument contract', () => {
  afterEach(() => vi.restoreAllMocks());

  it('remember sends the server-required `text`, never `content`', async () => {
    const calls = spyCalls();
    const written: string[] = [];

    const code = await runMemory(contextFor(written), args(['remember', 'p3', 'contract', 'sentinel']));

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('memory_store');
    // The whole point: the field is `text`, carrying the verbatim sentence.
    expect(calls[0]!.args).toHaveProperty('text', 'p3 contract sentinel');
    // The regression: `content` is NOT a parameter of `memory_store` and its
    // presence means the write is refused before Atlas is reached.
    expect(calls[0]!.args).not.toHaveProperty('content');
  });

  it('list/recent sends the server-required `count`, never `limit`', async () => {
    const calls = spyCalls();
    const written: string[] = [];

    const code = await runMemory(contextFor(written), args(['list'], [['limit', '30']]));

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('memory_recent');
    expect(calls[0]!.args).toHaveProperty('count', 30);
    expect(calls[0]!.args).not.toHaveProperty('limit');
  });

  it('clamps count to the server ceiling of 50', async () => {
    const calls = spyCalls();
    const written: string[] = [];

    await runMemory(contextFor(written), args(['recent'], [['limit', '999']]));

    expect(calls[0]!.args).toHaveProperty('count', 50);
  });

  it('recall sends `query`, which was already correct and must stay so', async () => {
    const calls = spyCalls();
    const written: string[] = [];

    const code = await runMemory(contextFor(written), args(['recall', 'deployment', 'process']));

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('memory_recall');
    expect(calls[0]!.args).toHaveProperty('query', 'deployment process');
  });
});
