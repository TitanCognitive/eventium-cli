import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SessionStore, countTurns, deriveTitle, truncateToTurn, workspaceKey } from '../src/session/store.js';
import type { AgentMessage, SessionCheckpoint } from '../src/types.js';

let base: string;
let store: SessionStore;
let workspaceA: string;
let workspaceB: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-sessions-'));
  store = new SessionStore({ root: path.join(base, 'sessions') });
  workspaceA = path.join(base, 'repo-a');
  workspaceB = path.join(base, 'repo-b');
  await fs.mkdir(workspaceA, { recursive: true });
  await fs.mkdir(workspaceB, { recursive: true });
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

function checkpointFor(meta: SessionCheckpoint['meta']): SessionCheckpoint {
  return {
    meta,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    plan: [],
    rememberedPermissions: ['write_file:write:src/a.ts'],
  };
}

describe('SessionStore', () => {
  it('creates, saves and reloads a session', async () => {
    const meta = await store.create({
      workspaceRoot: workspaceA,
      model: 'm',
      title: 'Fix add()',
      surface: 'cli',
    });
    await store.saveCheckpoint(checkpointFor({ ...meta, turns: 2 }));

    const loaded = await store.load(workspaceA, meta.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.meta.title).toBe('Fix add()');
    expect(loaded!.meta.turns).toBe(2);
    expect(loaded!.messages).toHaveLength(1);
    expect(loaded!.rememberedPermissions).toEqual(['write_file:write:src/a.ts']);
  });

  it('keeps workspaces separate', async () => {
    await store.create({ workspaceRoot: workspaceA, model: 'm', title: 'A', surface: 'cli' });
    await store.create({ workspaceRoot: workspaceB, model: 'm', title: 'B', surface: 'cli' });

    expect(await store.list(workspaceA)).toHaveLength(1);
    expect((await store.list(workspaceA))[0]!.title).toBe('A');
    expect((await store.list(workspaceB))[0]!.title).toBe('B');
  });

  it('gives different keys to same-named directories in different places', () => {
    expect(workspaceKey('/home/a/api')).not.toBe(workspaceKey('/home/b/api'));
  });

  it('refuses a checkpoint belonging to a different workspace', async () => {
    const meta = await store.create({
      workspaceRoot: workspaceA,
      model: 'm',
      title: 'A',
      surface: 'cli',
    });
    await store.saveCheckpoint(checkpointFor(meta));

    // Copy the session directory under workspace B's key, as happens when a
    // sessions folder is copied between machines.
    const from = store.sessionDirectory(workspaceA, meta.id);
    const to = store.sessionDirectory(workspaceB, meta.id);
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.cp(from, to, { recursive: true });

    // Running it against the wrong tree would be worse than refusing.
    expect(await store.load(workspaceB, meta.id)).toBeNull();
  });

  it('lists most recently updated first', async () => {
    const first = await store.create({ workspaceRoot: workspaceA, model: 'm', title: '1', surface: 'cli' });
    const second = await store.create({ workspaceRoot: workspaceA, model: 'm', title: '2', surface: 'cli' });

    await store.saveCheckpoint(checkpointFor({ ...first, updatedAt: '2026-11-20T10:00:00.000Z' }));
    await store.saveCheckpoint(checkpointFor({ ...second, updatedAt: '2026-11-20T09:00:00.000Z' }));

    const listed = await store.list(workspaceA);
    expect(listed.map((meta) => meta.title)).toEqual(['1', '2']);
    expect((await store.latest(workspaceA))!.title).toBe('1');
  });

  it('resolves an abbreviated id and refuses an ambiguous one', async () => {
    const meta = await store.create({ workspaceRoot: workspaceA, model: 'm', title: 'x', surface: 'cli' });
    expect(await store.resolveId(workspaceA, meta.id.slice(0, 8))).toBe(meta.id);
    expect(await store.resolveId(workspaceA, 'zzzzzzzz')).toBeNull();

    // An empty prefix matches everything, which must not silently pick one.
    await store.create({ workspaceRoot: workspaceA, model: 'm', title: 'y', surface: 'cli' });
    await expect(store.resolveId(workspaceA, '')).rejects.toThrow(/ambiguous/);
  });

  it('survives a partially written session directory', async () => {
    await store.create({ workspaceRoot: workspaceA, model: 'm', title: 'good', surface: 'cli' });
    const broken = path.join(store.sessionDirectory(workspaceA, 'broken-id'));
    await fs.mkdir(broken, { recursive: true });
    await fs.writeFile(path.join(broken, 'meta.json'), '{not json');

    const listed = await store.list(workspaceA);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.title).toBe('good');
  });

  it('returns null rather than throwing for a session that is not there', async () => {
    expect(await store.load(workspaceA, 'missing')).toBeNull();
    expect(await store.list(workspaceA)).toEqual([]);
    expect(await store.latest(workspaceA)).toBeNull();
  });

  it('deletes a session', async () => {
    const meta = await store.create({ workspaceRoot: workspaceA, model: 'm', title: 'x', surface: 'cli' });
    expect(await store.delete(workspaceA, meta.id)).toBe(true);
    expect(await store.load(workspaceA, meta.id)).toBeNull();
  });

  // The point of the temp-then-rename write: a crash must not leave a
  // half-written checkpoint where a good one used to be.
  it('leaves no temporary files behind after a save', async () => {
    const meta = await store.create({ workspaceRoot: workspaceA, model: 'm', title: 'x', surface: 'cli' });
    await store.saveCheckpoint(checkpointFor(meta));
    const entries = await fs.readdir(store.sessionDirectory(workspaceA, meta.id));
    expect(entries.sort()).toEqual(['checkpoint.json', 'meta.json']);
  });
});

describe('deriveTitle', () => {
  it('uses the first line and collapses whitespace', () => {
    expect(deriveTitle('  Fix   the   parser \n and then tests')).toBe('Fix the parser');
  });

  it('truncates a long instruction', () => {
    const title = deriveTitle('x'.repeat(200));
    expect(title.length).toBeLessThanOrEqual(72);
    expect(title.endsWith('…')).toBe(true);
  });

  it('handles an empty instruction', () => {
    expect(deriveTitle('   ')).toBe('Untitled session');
  });
});

/**
 * Forking a session, adopted from Apex's `CheckpointManifest`.
 *
 * Apex's checkpoint contract carries `parent_checkpoint_id`; this runtime's
 * checkpoints were a flat list, so a session could be resumed but never
 * branched. The capability that buys a developer is "go back three turns and
 * try a different approach" without losing what came after.
 *
 * The properties worth asserting are not that a fork exists, but that it is
 * SAFE: the parent is untouched, the conversation is cut at a turn boundary
 * rather than mid-exchange, and consent given on the abandoned branch does not
 * carry across.
 */
describe('session forking', () => {
  function user(text: string): AgentMessage {
    return { role: 'user', content: [{ type: 'text', text }] };
  }
  function assistant(text: string): AgentMessage {
    return { role: 'assistant', content: [{ type: 'text', text }] };
  }
  function toolCall(id: string): AgentMessage {
    return { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read_file', input: {} }] };
  }
  function toolResult(id: string): AgentMessage {
    return {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'ok' }] }],
    };
  }

  async function seeded(root: string) {
    const store = new SessionStore({ root });
    const workspaceRoot = root;
    const meta = await store.create({
      workspaceRoot,
      model: 'claude-opus-5',
      title: 'original',
      surface: 'test',
    });
    const messages: AgentMessage[] = [
      user('one'),
      toolCall('tu_1'),
      toolResult('tu_1'),
      assistant('did one'),
      user('two'),
      assistant('did two'),
      user('three'),
      assistant('did three'),
    ];
    await store.saveCheckpoint({
      meta: { ...meta, turns: 3 },
      messages,
      plan: [{ id: 'p1', title: 'finish three', status: 'active' }],
      rememberedPermissions: ['shell:npm test'],
    });
    return { store, workspaceRoot, id: meta.id, messages };
  }

  it('counts a turn as an instruction, not a tool exchange', () => {
    // Three instructions, with a tool exchange inside the first. A tool result
    // arrives as a `user` message and must not inflate the count, or "go back
    // two turns" would land somewhere a developer did not mean.
    expect(
      countTurns([user('one'), toolCall('t'), toolResult('t'), assistant('a'), user('two')]),
    ).toBe(2);
  });

  it('cuts at a turn boundary, never mid-exchange', () => {
    const messages = [user('one'), toolCall('t'), toolResult('t'), assistant('a'), user('two')];
    const kept = truncateToTurn(messages, 1);
    expect(kept).toHaveLength(4);
    // The dangling-tool_use case: a cut between tool_use and tool_result
    // produces a conversation most providers reject outright, so the fork
    // would be created successfully and fail on its first request.
    const ids = kept.filter((m) => m.content.some((b) => b.type === 'tool_use'));
    for (const message of ids) {
      const id = message.content.find((b) => b.type === 'tool_use')!.id;
      expect(
        kept.some((m) => m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === id)),
        `tool_use ${id} has no result in the fork`,
      ).toBe(true);
    }
  });

  it('creates a fork that records its lineage', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-fork-'));
    const { store, workspaceRoot, id } = await seeded(root);

    const forked = await store.fork(workspaceRoot, id, 2);
    expect(forked).not.toBeNull();
    expect(forked!.meta.forkedFrom).toBe(id);
    expect(forked!.meta.forkedAtTurn).toBe(2);
    expect(forked!.meta.id).not.toBe(id);
    expect(countTurns(forked!.messages)).toBe(2);
  });

  it('leaves the parent byte-identical', async () => {
    // The property that makes forking safe to offer: a developer who forks and
    // regrets it has lost nothing.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-fork-'));
    const { store, workspaceRoot, id } = await seeded(root);
    const before = await store.load(workspaceRoot, id);

    await store.fork(workspaceRoot, id, 1);

    const after = await store.load(workspaceRoot, id);
    expect(after).toEqual(before);
  });

  it('does not inherit the plan or remembered permissions', async () => {
    // A remembered permission is consent given in a conversation that no
    // longer exists past the fork point. Inheriting it would let the fork act
    // on an answer from a branch the developer abandoned.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-fork-'));
    const { store, workspaceRoot, id } = await seeded(root);

    const forked = await store.fork(workspaceRoot, id, 1);
    expect(forked!.rememberedPermissions).toEqual([]);
    expect(forked!.plan).toEqual([]);
  });

  it('is loadable as a session in its own right', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-fork-'));
    const { store, workspaceRoot, id } = await seeded(root);
    const forked = await store.fork(workspaceRoot, id, 2);

    const reloaded = await store.load(workspaceRoot, forked!.meta.id);
    expect(reloaded!.meta.forkedFrom).toBe(id);
    const listed = await store.list(workspaceRoot);
    expect(listed.map((s) => s.id)).toContain(forked!.meta.id);
  });

  it('returns null for a session that does not exist', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-fork-'));
    const store = new SessionStore({ root });
    expect(await store.fork(root, 'no-such-session', 1)).toBeNull();
  });

  it('refuses a nonsensical turn index', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-fork-'));
    const { store, workspaceRoot, id } = await seeded(root);
    await expect(store.fork(workspaceRoot, id, -1)).rejects.toThrow(RangeError);
    await expect(store.fork(workspaceRoot, id, 1.5)).rejects.toThrow(RangeError);
  });

  it('a session with no lineage carries no lineage keys IN MEMORY', async () => {
    // Asserted on create()'s return value, NOT on a checkpoint loaded from
    // disk. A round-trip through JSON.stringify drops undefined properties, so
    // the on-disk form is identical either way and a disk-based assertion
    // cannot tell `{}` from `{forkedFrom: undefined}`. The first version of
    // this test did exactly that and passed against a mutation that wrote the
    // keys as undefined -- serialisation was doing the work the test claimed
    // to be checking.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-fork-'));
    const store = new SessionStore({ root });
    const meta = await store.create({
      workspaceRoot: root,
      model: 'claude-opus-5',
      title: 'plain',
      surface: 'test',
    });
    expect('forkedFrom' in meta).toBe(false);
    expect('forkedAtTurn' in meta).toBe(false);

    // And a fork does carry them, so the check above is not passing because
    // the fields never appear at all.
    await store.saveCheckpoint({ meta, messages: [user('one')], plan: [], rememberedPermissions: [] });
    const forked = await store.fork(root, meta.id, 1);
    expect('forkedFrom' in forked!.meta).toBe(true);
  });
});
