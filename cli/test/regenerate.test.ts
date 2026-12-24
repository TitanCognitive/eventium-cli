/**
 * `eventium regenerate` asks the last request again in a branch.
 *
 * The branching itself is measured through the real loop in the runtime's
 * own suite (`session-regenerate.test.ts`). What is covered HERE is the
 * command's wiring, the part that can rot with every piece below still
 * green: that it runs the agent on the BRANCH (not the parent), with the
 * EXACT request (not the 60-character label), that the parent on disk is
 * untouched, and that a session with nothing to regenerate is refused before
 * any agent is built.
 *
 * `buildRuntime` and `runInstruction` are stubbed: letting them run would
 * start an agent against a gateway, and the subject is what they are handed.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionStore, sessionRequests, type SessionCheckpoint } from '@eventium/agent-runtime';

const calls: { resume?: SessionCheckpoint; instruction?: string; closed: boolean } = { closed: false };

vi.mock('../src/agent.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agent.js')>();
  return {
    ...actual,
    buildRuntime: vi.fn(async (_context: unknown, options: { resume?: SessionCheckpoint }) => {
      calls.resume = options.resume;
      return { close: async () => void (calls.closed = true), loop: {} };
    }),
    runInstruction: vi.fn(async (_context: unknown, _runtime: unknown, instruction: string) => {
      calls.instruction = instruction;
      return {
        exitCode: 0,
        sessionId: calls.resume?.meta.id ?? '',
        turns: 1,
        usage: { input_tokens: 0, output_tokens: 0 },
        finalMessage: '',
        reason: 'complete',
        elapsedMs: 1,
      };
    }),
  };
});

// After the mock, so the module under test picks the stubs up.
const { runRegenerate } = await import('../src/commands/regenerate.js');
const agent = await import('../src/agent.js');

let home: string;
let workspace: string;

const LONG =
  'refactor the parser so that links are matched on the escaped text, and keep every existing test green while doing it';

beforeAll(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'ev-regen-home-'));
  workspace = mkdtempSync(path.join(os.tmpdir(), 'ev-regen-ws-'));
  // The store defaults to `$EVENTIUM_HOME/sessions`: keep the test out of the
  // developer's real session directory. Set before anything builds a store.
  process.env.EVENTIUM_HOME = home;
});

afterAll(() => {
  delete process.env.EVENTIUM_HOME;
  for (const directory of [home, workspace]) rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  calls.resume = undefined;
  calls.instruction = undefined;
  calls.closed = false;
  vi.mocked(agent.buildRuntime).mockClear();
});

function contextFor(written: string[], model = 'configured-model') {
  const identity = (text: string) => text;
  return {
    workspaceRoot: workspace,
    model,
    write: (text: string) => written.push(text),
    style: { dim: identity, bold: identity, danger: identity },
    renderer: { summary: vi.fn() },
  } as unknown as Parameters<typeof runRegenerate>[0];
}

function argsFor(positionals: string[], flags: [string, string | boolean][] = []) {
  return { positionals, flags: new Map(flags) } as unknown as Parameters<typeof runRegenerate>[1];
}

async function seed(messages: SessionCheckpoint['messages']) {
  const store = new SessionStore();
  const meta = await store.create({ workspaceRoot: workspace, model: 'session-model', title: 'Regenerate test', surface: 'cli' });
  await store.saveCheckpoint({ meta, messages, plan: [], rememberedPermissions: [] });
  return { store, meta };
}

const TWO_REQUESTS: SessionCheckpoint['messages'] = [
  { role: 'user', content: [{ type: 'text', text: 'first request' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'answer one' }] },
  { role: 'user', content: [{ type: 'text', text: LONG }] },
  { role: 'assistant', content: [{ type: 'text', text: 'answer two' }] },
];

describe('eventium regenerate', () => {
  it('runs the exact last request on a branch, and leaves the parent untouched', async () => {
    const { store, meta } = await seed(TWO_REQUESTS);
    const before = JSON.stringify((await store.load(workspace, meta.id))!.messages);
    const written: string[] = [];

    const code = await runRegenerate(contextFor(written), argsFor([meta.id]));

    expect(code).toBe(0);
    expect(calls.instruction).toBe(LONG);
    expect(calls.resume).toBeDefined();
    expect(calls.resume!.meta.id).not.toBe(meta.id);
    expect(calls.resume!.meta.forkedFrom).toBe(meta.id);
    expect(sessionRequests(calls.resume!.messages).length).toBe(1);
    expect(JSON.stringify(calls.resume!.messages)).not.toContain('answer two');
    expect(calls.closed).toBe(true);

    expect(JSON.stringify((await store.load(workspace, meta.id))!.messages)).toBe(before);
    const said = written.join('');
    expect(said).toContain(`${meta.id.slice(0, 8)} is unchanged`);
    expect(said).toContain(`eventium resume ${calls.resume!.meta.id.slice(0, 8)}`);
    expect(said).toContain(`eventium resume ${meta.id.slice(0, 8)}`);
  });

  it('uses the session\u2019s model unless --model is given', async () => {
    const { meta } = await seed(TWO_REQUESTS);
    const kept = contextFor([]);
    await runRegenerate(kept, argsFor([meta.id]));
    expect((kept as unknown as { model: string }).model).toBe('session-model');

    const chosen = contextFor([], 'chosen-model');
    await runRegenerate(chosen, argsFor([meta.id], [['model', 'chosen-model']]));
    expect((chosen as unknown as { model: string }).model).toBe('chosen-model');
  });

  it('refuses a session with no request, before building any agent', async () => {
    const { meta } = await seed([]);
    const written: string[] = [];
    const code = await runRegenerate(contextFor(written), argsFor([meta.id]));
    expect(code).toBe(2);
    expect(agent.buildRuntime).not.toHaveBeenCalled();
    expect(written.join('')).toContain('has no request to regenerate');
  });
});
