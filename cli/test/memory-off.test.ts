/**
 * `memory off` turns project memory off for the agent, not only for
 * `eventium memory status`.
 *
 * Found 2026-12-24 by reading `buildRuntime`: it loaded the memory tools
 * whenever a credential existed and never read `config.memory`, while
 * `eventium memory status` reported "Disabled for this workspace (memory = off
 * in config)". So with memory off the agent still recalled before every turn,
 * could store, and wrote the end-of-run record. The 0.3.15 release notes tell
 * people that turning project memory off stops that record.
 *
 * Drives the real `buildRuntime` with the runtime's `memoryTools` and
 * `createRuntime` replaced by recorders, so the subject is what the CLI asks
 * the runtime for.
 */

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  memoryTools: 0,
  created: [] as { memoryAvailable?: boolean }[],
}));

vi.mock('@eventium/agent-runtime', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    memoryTools: async () => {
      calls.memoryTools += 1;
      return {
        tools: [{ name: 'memory_recall', description: 'recall', inputSchema: { type: 'object' }, run: async () => '' }],
        client: null,
        unavailableReason: undefined,
      };
    },
    createRuntime: async (options: { memoryAvailable?: boolean }) => {
      calls.created.push({ memoryAvailable: options.memoryAvailable });
      return { loop: {}, close: async () => {} };
    },
  };
});

import { buildRuntime } from '../src/agent.js';

const workspace = await mkdtemp(path.join(tmpdir(), 'eventium-memory-off-'));

function contextFor(config: Record<string, unknown>): Parameters<typeof buildRuntime>[0] {
  return {
    workspaceRoot: workspace,
    model: 'test-model',
    permissionMode: 'standard',
    width: 80,
    interactive: false,
    endpoint: { baseUrl: 'http://127.0.0.1:1', origin: 'http://127.0.0.1:1', isProduction: false },
    config,
    credential: async () => ({ apiKey: 'test-key' }),
    prompter: {},
    write: () => {},
    style: new Proxy({}, { get: () => (text: string) => text }),
  } as unknown as Parameters<typeof buildRuntime>[0];
}

/** A transport the build never calls: the model is named, and no turn runs. */
const transport = { listModels: async () => [], async *stream() {} } as unknown as NonNullable<
  Parameters<typeof buildRuntime>[1]['transport']
>;

beforeEach(() => {
  calls.memoryTools = 0;
  calls.created = [];
  vi.stubEnv('EVENTIUM_API_KEY', '');
  // The host names a loopback MCP, so memory CAN load when it is on.
  vi.stubGlobal('fetch', async () =>
    new Response(JSON.stringify({ mcp_url: 'http://127.0.0.1:9/mcp' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('memory off is honoured by the agent', () => {
  it('🔴 with memory = off, no memory tools are loaded and memory is not requested', async () => {
    await buildRuntime(contextFor({ memory: 'off', projectId: '1c9b4982-58e0-43c3-835f-cb874c50da78' }), {
      surface: 'cli',
      transport,
    });
    expect(calls.memoryTools).toBe(0);
    expect(calls.created).toEqual([{ memoryAvailable: false }]);
  });

  it('CONTROL: with memory on (the default), the same build loads memory and requests it', async () => {
    await buildRuntime(contextFor({ projectId: '1c9b4982-58e0-43c3-835f-cb874c50da78' }), {
      surface: 'cli',
      transport,
    });
    expect(calls.memoryTools).toBe(1);
    expect(calls.created).toEqual([{ memoryAvailable: true }]);
  });

  it('memory on but the tools could not load is REQUESTED, so the turn reports "unavailable", not "turned off"', async () => {
    // No credential the memory lane can use: memory cannot load, but the
    // developer did not turn it off, so the intent stays on.
    const context = contextFor({ projectId: '1c9b4982-58e0-43c3-835f-cb874c50da78' });
    (context as { credential: () => Promise<unknown> }).credential = async () => null;
    await buildRuntime(context, { surface: 'cli', transport });
    expect(calls.memoryTools).toBe(0);
    expect(calls.created).toEqual([{ memoryAvailable: true }]);
  });
});
