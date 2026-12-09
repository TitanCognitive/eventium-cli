/**
 * §14 direction 1 and 2: CLI -> VS Code and VS Code -> CLI.
 *
 * These are the two of the six directions that can be verified today, and
 * they had never been exercised. The mechanism was already in place — both
 * surfaces construct `new SessionStore()` with no root, so both read
 * `~/.eventium/sessions`, keyed by workspace — but "the code looks like it
 * shares a store" is not a demonstration that a session written by one is
 * resumable by the other.
 *
 * The four directions involving Apex Web are not here and must not be
 * inferred from these passing: they need `/v1/` (behind blocker #0, measured
 * 2026-11-25: every operation 403s for a real API key) and an authenticated
 * browser session (owner-exclusive). An absent test is recorded as absent in
 * `devtools/docs/CROSS-SURFACE-ACCEPTANCE.md` rather than left to look like
 * coverage.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SessionStore } from '../src/session/store.js';
import { continuity, describeContinuity, toPortable } from '../src/session/portable.js';
import type { AgentMessage } from '../src/types.js';

let root: string;
let workspace: string;
let otherWorkspace: string;

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'ev-cross-'));
  workspace = mkdtempSync(path.join(os.tmpdir(), 'ev-ws-'));
  otherWorkspace = mkdtempSync(path.join(os.tmpdir(), 'ev-ws2-'));
});

afterAll(() => {
  for (const directory of [root, workspace, otherWorkspace]) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function message(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }] } as AgentMessage;
}

describe('CLI -> VS Code, and back', () => {
  it('hands a session written by one surface to the other, same workspace', async () => {
    // One store object per surface, deliberately: the surfaces are separate
    // processes, and a single shared instance could pass on in-memory state
    // that never reached disk. The only thing crossing here is the files.
    const cliStore = new SessionStore({ root });
    const vscodeStore = new SessionStore({ root });

    const meta = await cliStore.create({
      workspaceRoot: workspace,
      model: 'claude-opus-5',
      title: 'Tighten the entitlement gate',
      surface: 'cli',
    });
    await cliStore.saveCheckpoint({
      meta: { ...meta, turns: 2 },
      messages: [message('why does /v1 403?'), message('because of hop five')],
      plan: [],
      rememberedPermissions: ['write:src/**'],
    });

    // The VS Code side, reading as `listSessions()` and `resume()` do.
    const listed = await vscodeStore.list(workspace, 25);
    expect(listed.map((entry) => entry.id)).toContain(meta.id);

    const resumed = await vscodeStore.load(workspace, meta.id);
    expect(resumed).not.toBeNull();
    expect(resumed!.messages).toHaveLength(2);
    expect(resumed!.meta.title).toBe('Tighten the entitlement gate');

    // The origin surface survives the crossing. Without it the resuming
    // surface cannot compute a continuity verdict at all — it would not know
    // where the session came from.
    expect(resumed!.meta.surface).toBe('cli');

    // And the reverse direction, which is the same store and therefore the
    // same answer — asserted rather than assumed, because "symmetric" is a
    // claim about behaviour and this is the one place it is cheap to check.
    const fromVscode = await vscodeStore.create({
      workspaceRoot: workspace,
      model: 'claude-opus-5',
      title: 'Started in the editor',
      surface: 'vscode',
    });
    const backInCli = await cliStore.list(workspace, 25);
    expect(backInCli.map((entry) => entry.id)).toContain(fromVscode.id);
  });

  it('does not offer a session from a different workspace', async () => {
    const store = new SessionStore({ root });
    const mine = await store.create({
      workspaceRoot: workspace,
      model: 'claude-opus-5',
      title: 'Only for this tree',
      surface: 'cli',
    });

    const elsewhere = await store.list(otherWorkspace, 25);
    expect(elsewhere.map((entry) => entry.id)).not.toContain(mine.id);

    // The denominator. An empty `elsewhere` would satisfy the assertion above
    // for the wrong reason — a store that listed nothing anywhere would pass
    // it — so the same call must be shown to return this session for the
    // workspace it does belong to.
    const here = await store.list(workspace, 25);
    expect(here.map((entry) => entry.id)).toContain(mine.id);
  });

  it('lists a session with no turns yet, and reports it unresumable rather than crashing', async () => {
    // FOUND BY THIS TEST, by getting it wrong: `create()` writes `meta.json`
    // only, and `load()` reads `checkpoint.json`. So a session that exists
    // but has not completed a turn is LISTED and NOT LOADABLE.
    //
    // That is the real cross-surface edge: start a task in the CLI, switch to
    // the editor before the first turn finishes, and the editor offers a
    // session it cannot open. Worth a test precisely because it is the window
    // a human is most likely to be in when they switch surfaces.
    //
    // Checked all three resume paths rather than assuming: the VS Code
    // controller emits a `warn` notice naming the session, `cli/agent.ts`
    // throws `NO_CHECKPOINT`, and `cli/commands/sessions.ts` exits 1 with a
    // message. All three are graceful and all three say the true thing, so
    // this is behaviour to keep rather than a defect to fix.
    const store = new SessionStore({ root });
    const fresh = await store.create({
      workspaceRoot: workspace,
      model: 'claude-opus-5',
      title: 'Created, not yet checkpointed',
      surface: 'cli',
    });

    expect((await store.list(workspace, 25)).map((entry) => entry.id)).toContain(fresh.id);
    expect(await store.load(workspace, fresh.id)).toBeNull();
  });

  it('reports a full continuation only when the workspace was actually compared', async () => {
    const store = new SessionStore({ root });
    const meta = await store.create({
      workspaceRoot: workspace,
      model: 'claude-opus-5',
      title: 'Verdict integration',
      surface: 'cli',
    });
    // Checkpointed, because a created-only session does not load -- see the
    // test above. Reading the origin surface back from DISK is the point
    // here: it is what lets a resuming surface compute a verdict at all.
    await store.saveCheckpoint({
      meta,
      messages: [message('start')],
      plan: [],
      rememberedPermissions: [],
    });
    const loaded = await store.load(workspace, meta.id);
    expect(loaded?.meta.surface).toBe('cli');

    // The real integration: the resuming surface has the origin from disk and
    // its own workspace in hand, so it can answer honestly.
    const sameTree = continuity(loaded!.meta.surface as 'cli', 'vscode', { sameWorkspace: true });
    expect(sameTree.level).toBe('full');

    // And the case that matters more, because it is what a resuming surface
    // gets by default if nobody wires the comparison up: no comparison means
    // no full claim.
    const notCompared = continuity(loaded!.meta.surface as 'cli', 'vscode', {});
    expect(notCompared.level).toBe('conversation-only');
  });

  it('never carries a remembered permission across, even in the full case', async () => {
    // The security property, at the level that matters: the checkpoint on
    // disk DOES hold remembered answers, and the portable core must not.
    const store = new SessionStore({ root });
    const meta = await store.create({
      workspaceRoot: workspace,
      model: 'claude-opus-5',
      title: 'Trust does not travel',
      surface: 'cli',
    });
    await store.saveCheckpoint({
      meta,
      messages: [message('edit the gate')],
      plan: [],
      rememberedPermissions: ['write:src/**', 'run:npm test'],
    });

    const loaded = await store.load(workspace, meta.id);
    // The premise: they really are on disk, so the absence below is a
    // measurement and not an empty object.
    expect(loaded!.rememberedPermissions).toHaveLength(2);

    const portable = toPortable(loaded!.meta, loaded!.messages, loaded!.plan);
    expect(JSON.stringify(portable)).not.toContain('write:src/**');
    expect(Object.keys(portable)).not.toContain('rememberedPermissions');

    // And the user is told, rather than it happening silently.
    expect(describeContinuity(continuity('cli', 'vscode', { sameWorkspace: true }))).toMatch(
      /re-asked/,
    );
  });
});
