/**
 * Renaming and deleting a conversation.
 *
 * Both surfaces call these, so a defect here is a defect in two products.
 * The property worth testing is the one that is easy to half-implement:
 * a rename that updates `meta.json` and not the checkpoint looks correct
 * until the session is resumed, at which point the old title comes back and
 * the rename appears to have silently failed.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SessionStore } from '../src/session/store.js';
import type { AgentMessage } from '../src/types.js';

let root: string;
let workspace: string;
let store: SessionStore;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-mgmt-'));
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-mgmt-ws-'));
  store = new SessionStore({ root });
});

afterEach(async () => {
  for (const directory of [root, workspace]) {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

async function seed(title = 'derived from the first line'): Promise<string> {
  const meta = await store.create({
    workspaceRoot: workspace,
    model: 'claude-opus-5',
    title,
    surface: 'cli',
  });
  await store.saveCheckpoint({
    meta,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] as AgentMessage[],
    plan: [],
    rememberedPermissions: [],
  });
  return meta.id;
}

describe('rename', () => {
  it('changes the title the list shows', async () => {
    const id = await seed();
    expect(await store.rename(workspace, id, 'Parser bug, narrowed')).toBe(true);

    const listed = await store.list(workspace, 10);
    expect(listed.find((entry) => entry.id === id)?.title).toBe('Parser bug, narrowed');
  });

  it('ALSO updates the checkpoint, or the title reverts on resume', async () => {
    // The half-implementation this guards. `meta.json` drives the list and
    // the checkpoint drives a resumed session, so writing only the first
    // makes a rename that looks applied until someone resumes — at which
    // point the old title returns and the rename appears to have silently
    // failed.
    const id = await seed();
    await store.rename(workspace, id, 'Renamed before resuming');

    const resumed = await store.load(workspace, id);
    expect(resumed?.meta.title).toBe('Renamed before resuming');
  });

  it('refuses a blank title rather than erasing the one there', async () => {
    const id = await seed('Something useful');
    for (const blank of ['', '   ', '\n\t']) {
      expect(await store.rename(workspace, id, blank)).toBe(false);
    }
    expect((await store.list(workspace, 10))[0]?.title).toBe('Something useful');
  });

  it('reports false for a session that does not exist', async () => {
    // Not a throw, and not a silent true: the caller has to be able to tell
    // the developer that nothing was renamed.
    expect(await store.rename(workspace, 'nonexistent-id', 'x')).toBe(false);
  });

  it('renames a session that has no checkpoint yet', async () => {
    // A created-but-unanswered session is `meta.json` only. Renaming it is
    // correct rather than a partial failure — and this is the case the
    // checkpoint-writing branch must not break.
    const meta = await store.create({
      workspaceRoot: workspace,
      model: 'claude-opus-5',
      title: 'no turns yet',
      surface: 'cli',
    });
    expect(await store.rename(workspace, meta.id, 'Still nameable')).toBe(true);
    expect((await store.list(workspace, 10))[0]?.title).toBe('Still nameable');
  });
});

describe('delete, and what it takes with it', () => {
  it('removes the session from the list', async () => {
    const id = await seed();
    // The denominator: it was there to begin with.
    expect((await store.list(workspace, 10)).map((entry) => entry.id)).toContain(id);

    expect(await store.delete(workspace, id)).toBe(true);
    expect((await store.list(workspace, 10)).map((entry) => entry.id)).not.toContain(id);
  });

  it('reports whether undo baselines would be destroyed', async () => {
    const id = await seed();
    // No baselines yet: nothing has been edited.
    expect(await store.hasUndoBaselines(workspace, id)).toBe(false);

    // A session that has recorded a baseline. Written at the path the
    // baselines module builds, not a guessed name.
    await fs.mkdir(path.join(store.sessionDirectory(workspace, id), 'baselines'), {
      recursive: true,
    });
    expect(await store.hasUndoBaselines(workspace, id)).toBe(true);
  });

  it('answers false for a session that does not exist, rather than throwing', async () => {
    expect(await store.hasUndoBaselines(workspace, 'nonexistent-id')).toBe(false);
  });
});
