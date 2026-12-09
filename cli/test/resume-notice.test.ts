/**
 * `eventium resume` tells the developer what the session brought back.
 *
 * The verdict function and its wording are covered in the runtime's own
 * suite. What is covered HERE is the wiring — that `runResume` actually calls
 * them and actually writes the result — which is the part that can rot
 * without any other test noticing, because every piece it depends on would
 * still pass on its own.
 *
 * `runChat` is stubbed. Letting it run would start an agent, and the subject
 * of this test is one line that executes before it.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { SessionStore } from '@eventium/agent-runtime';

vi.mock('../src/commands/chat.js', () => ({
  runChat: vi.fn(async () => 0),
}));

// After the mock, so the module under test picks the stub up.
const { runResume } = await import('../src/commands/resume.js');
const { loadCheckpoint } = await import('../src/agent.js');

let sessionRoot: string;
let workspace: string;

beforeAll(() => {
  sessionRoot = mkdtempSync(path.join(os.tmpdir(), 'ev-resume-'));
  workspace = mkdtempSync(path.join(os.tmpdir(), 'ev-resume-ws-'));
  // The store defaults to `$EVENTIUM_HOME/sessions`, so this keeps the test
  // out of the developer's real session directory. Set before anything
  // constructs a store.
  process.env.EVENTIUM_HOME = sessionRoot;
});

afterAll(() => {
  delete process.env.EVENTIUM_HOME;
  for (const directory of [sessionRoot, workspace]) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A Context with the fields `runResume` touches, and nothing invented. */
function contextFor(written: string[]) {
  return {
    workspaceRoot: workspace,
    model: 'claude-opus-5',
    write: (text: string) => written.push(text),
    style: {
      // Identity functions: this test is about WHAT is said, not how it is
      // coloured. Returning the input unchanged also means a wrong branch
      // cannot hide behind an escape code.
      dim: (text: string) => text,
      warn: (text: string) => `WARN:${text}`,
    },
  } as unknown as Parameters<typeof runResume>[0];
}

async function seed(surface: 'cli' | 'vscode', root: string) {
  const store = new SessionStore();
  const meta = await store.create({
    workspaceRoot: root,
    model: 'claude-opus-5',
    title: 'Continued session',
    surface,
  });
  await store.saveCheckpoint({
    meta,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'go on' }] }],
    plan: [],
    rememberedPermissions: ['write:src/**'],
  });
  return meta;
}

describe('eventium resume reports its continuity verdict', () => {
  it('says what did NOT come back, on the same workspace', async () => {
    const meta = await seed('vscode', workspace);
    const written: string[] = [];

    const code = await runResume(contextFor(written), {
      positionals: [meta.id],
      flags: new Map(),
    } as unknown as Parameters<typeof runResume>[1]);

    expect(code).toBe(0);
    const output = written.join('');

    // The full case: same machine, same tree, so the session continues whole
    // — except the one thing withheld on purpose, which must be said.
    expect(output).toMatch(/Continuing this session/);
    expect(output).toMatch(/re-asked/);

    // And NOT dressed as a warning, because nothing is wrong.
    expect(output).not.toMatch(/^WARN:/);
  });

  it('cannot reach a session from another tree at all, so the warn branch is unreachable TODAY', async () => {
    // AN HONEST NEGATIVE, and a correction to how I first wrote this test.
    //
    // The first version was called "warns, rather than reassures, when the
    // annex is not there". It never exercised the warn branch — it set a
    // cross-tree session up, asserted some facts about the setup, and
    // stopped. It would have passed whatever `runResume` printed, while
    // reading in the test list as coverage of the warning.
    //
    // Writing it properly showed WHY it could not work: `loadCheckpoint`
    // resolves and loads through `workspaceKey(context.workspaceRoot)`, and
    // `continuityForResume` compares `workspaceKey(meta.workspaceRoot)`
    // against the same root. A session that is loadable therefore always
    // compares equal, so **both resume paths structurally return `full`** and
    // the `warn` branch in each is dead code right now.
    //
    // The branch stays. It is cheap, it is correct, and it becomes live the
    // moment a session arrives from `/v1/` rather than from this machine's
    // store — which is directions 3-6. What must not happen is a test
    // claiming it is exercised. So this asserts the confinement that makes it
    // unreachable, which is a real property worth guarding: it is the reason
    // `eventium resume` in one repository cannot open another's session.
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'ev-resume-other-'));
    try {
      const meta = await seed('vscode', elsewhere);
      const store = new SessionStore();

      // The premise: the session really exists and really is loadable — from
      // its own tree. Without this the refusal below could be a session that
      // was never written.
      expect(await store.load(elsewhere, meta.id)).not.toBeNull();

      // And it is unreachable from this one, by id, which is the only way a
      // caller could try.
      expect(await store.load(workspace, meta.id)).toBeNull();
      await expect(loadCheckpoint(contextFor([]), meta.id)).rejects.toThrow(/No session/);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
