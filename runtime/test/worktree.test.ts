/**
 * Worktree isolation, against real git repositories.
 *
 * Mocked git would test the argument strings, which are not the risky part.
 * The risky part is what happens to a developer's working tree, and the only
 * way to assert that is to have one and check it afterwards.
 *
 * The properties worth asserting are all negative — what this must NOT do:
 * not touch the developer's tree, not destroy work that exists nowhere else,
 * not offer to remove worktrees it did not create.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createWorktree,
  defaultWorktreeRoot,
  generateBranchName,
  listWorktrees,
  removeWorktree,
  repositoryRoot,
  worktreeChanges,
} from '../src/workspace/worktree.js';
import { execute } from '../src/util/exec.js';

const created: string[] = [];

async function git(args: readonly string[], cwd: string): Promise<string> {
  const result = await execute('git', args, {
    cwd,
    signal: new AbortController().signal,
    timeoutMs: 60_000,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_PAGER: 'cat' },
  });
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A real repository with one commit. */
async function repository(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-repo-'));
  created.push(root);
  await git(['init', '-q', '--initial-branch=main', '.'], root);
  await git(['config', 'user.email', 'test@example.test'], root);
  await git(['config', 'user.name', 'Test'], root);
  await fs.writeFile(path.join(root, 'app.ts'), 'export const value = 1;\n', 'utf8');
  await git(['add', '.'], root);
  await git(['commit', '-qm', 'initial'], root);
  return root;
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('worktree isolation', () => {
  it('finds the repository root from a nested directory', async () => {
    const root = await repository();
    const nested = path.join(root, 'a', 'b');
    await fs.mkdir(nested, { recursive: true });
    const found = await repositoryRoot(nested);
    // realpath, because macOS and Windows temp paths are symlinked.
    expect(found && (await fs.realpath(found))).toBe(await fs.realpath(root));
  });

  it('returns null outside a repository rather than throwing', async () => {
    const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-plain-'));
    created.push(plain);
    expect(await repositoryRoot(plain)).toBeNull();
  });

  it('refuses to make a worktree outside a repository', async () => {
    const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-plain-'));
    created.push(plain);
    await expect(createWorktree({ cwd: plain })).rejects.toMatchObject({
      code: 'NOT_A_REPOSITORY',
    });
  });

  it('creates an isolated checkout on its own branch', async () => {
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);

    const worktree = await createWorktree({ cwd: root, root: parent });

    expect(worktree.branch).toMatch(/^eventium\//);
    expect(worktree.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    // The repository's content is really there, not an empty directory.
    expect(await fs.readFile(path.join(worktree.path, 'app.ts'), 'utf8')).toContain('value = 1');
  });

  it('LEAVES THE DEVELOPER’S TREE UNTOUCHED', async () => {
    // The property the whole feature exists for. An uncommitted edit and an
    // untracked file must both survive exactly as they were — no checkout, no
    // stash, no index change.
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);

    await fs.writeFile(path.join(root, 'app.ts'), 'export const value = 2; // mine\n', 'utf8');
    await fs.writeFile(path.join(root, 'scratch.txt'), 'do not touch\n', 'utf8');
    const statusBefore = await git(['status', '--porcelain'], root);
    const branchBefore = await git(['rev-parse', '--abbrev-ref', 'HEAD'], root);

    const worktree = await createWorktree({ cwd: root, root: parent });
    // Change things in the worktree, which must not reach back.
    await fs.writeFile(path.join(worktree.path, 'app.ts'), 'export const value = 99;\n', 'utf8');

    expect(await fs.readFile(path.join(root, 'app.ts'), 'utf8')).toBe(
      'export const value = 2; // mine\n',
    );
    expect(await fs.readFile(path.join(root, 'scratch.txt'), 'utf8')).toBe('do not touch\n');
    expect(await git(['status', '--porcelain'], root)).toBe(statusBefore);
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], root)).toBe(branchBefore);
  });

  it('reports what changed in the worktree, committed and not', async () => {
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);
    const worktree = await createWorktree({ cwd: root, root: parent });

    expect(await worktreeChanges(worktree)).toMatchObject({
      files: [],
      commits: 0,
      uncommitted: false,
    });

    await fs.writeFile(path.join(worktree.path, 'app.ts'), 'export const value = 3;\n', 'utf8');
    const dirty = await worktreeChanges(worktree);
    expect(dirty.files).toContain('app.ts');
    expect(dirty.uncommitted).toBe(true);
    expect(dirty.commits).toBe(0);

    await git(['config', 'user.email', 'test@example.test'], worktree.path);
    await git(['config', 'user.name', 'Test'], worktree.path);
    await git(['add', '.'], worktree.path);
    await git(['commit', '-qm', 'agent change'], worktree.path);

    const committed = await worktreeChanges(worktree);
    expect(committed.commits).toBe(1);
    // Committed work is no longer at risk from removal.
    expect(committed.uncommitted).toBe(false);
    expect(committed.files).toContain('app.ts');
  });

  it('REFUSES to remove a worktree holding work that exists nowhere else', async () => {
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);
    const worktree = await createWorktree({ cwd: root, root: parent });
    await fs.writeFile(path.join(worktree.path, 'app.ts'), 'agent work\n', 'utf8');

    await expect(removeWorktree(worktree)).rejects.toMatchObject({
      code: 'WORKTREE_HAS_CHANGES',
    });
    // And it really is still there: a refusal that deleted anyway would be
    // worse than no refusal.
    expect(await fs.readFile(path.join(worktree.path, 'app.ts'), 'utf8')).toBe('agent work\n');
  });

  it('removes a clean worktree, and keeps the branch', async () => {
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);
    const worktree = await createWorktree({ cwd: root, root: parent });

    await removeWorktree(worktree);

    await expect(fs.stat(worktree.path)).rejects.toThrow();
    // The branch survives: deleting it would throw away commits, and a branch
    // costs nothing to keep.
    const branches = await git(['branch', '--list', worktree.branch], root);
    expect(branches).toContain(worktree.branch);
  });

  it('discards only when told to, explicitly', async () => {
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);
    const worktree = await createWorktree({ cwd: root, root: parent });
    await fs.writeFile(path.join(worktree.path, 'app.ts'), 'agent work\n', 'utf8');

    await removeWorktree(worktree, { discardUncommittedWork: true });
    await expect(fs.stat(worktree.path)).rejects.toThrow();
  });

  it('lists only the worktrees it created', async () => {
    // A developer's own worktrees are none of this tool's business, and
    // offering to remove one would be offering to lose their work.
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);

    const mine = await createWorktree({ cwd: root, root: parent });
    const theirs = path.join(parent, 'their-own');
    await git(['worktree', 'add', '-b', 'their-feature', theirs], root);

    const listed = await listWorktrees(root);
    expect(listed.map((w) => w.branch)).toEqual([mine.branch]);
  });

  it('generates unique, valid, obviously-ours branch names', () => {
    const names = new Set(Array.from({ length: 50 }, () => generateBranchName()));
    expect(names.size).toBe(50);
    for (const name of names) {
      expect(name).toMatch(/^eventium\/[0-9-]{19}-[0-9a-f]{8}$/);
      // git refuses these outright; a generated name must never need escaping.
      expect(name).not.toMatch(/[~^: ?*[\]\\]/);
    }
  });

  it('keeps managed worktrees outside the repository', () => {
    // Inside it, every worktree would show up in `git status`, in search
    // results and in the agent's own file listings — the isolation leaking
    // straight back into the thing it was isolating.
    expect(defaultWorktreeRoot()).toContain('.eventium');
    expect(path.isAbsolute(defaultWorktreeRoot())).toBe(true);
  });
});

/**
 * Gaps found by mutation testing, closed.
 *
 * Three mutations passed. One was inert — deleting the branch before removing
 * the worktree fails anyway, because git refuses to delete a branch a worktree
 * has checked out. The other two were real: every creation test passed an
 * explicit `root`, so the default never ran, and every test used a freshly
 * generated branch name, so a collision never happened.
 */
describe('worktree paths and collisions', () => {
  it('puts a worktree OUTSIDE the repository when no root is given', async () => {
    // Exercises the default, which every other test bypassed by passing
    // `root`. Inside the repository, each worktree would appear in
    // `git status`, in search results and in the agent's own file listings.
    const root = await repository();
    const worktree = await createWorktree({ cwd: root });
    created.push(worktree.path);

    const real = await fs.realpath(root);
    const inside = path.relative(real, await fs.realpath(worktree.path));
    expect(inside.startsWith('..') || path.isAbsolute(inside)).toBe(true);

    await removeWorktree(worktree);
  });

  it('refuses an existing branch instead of resetting it', async () => {
    // `git worktree add -B` would RESET the branch, discarding whatever was on
    // it. `-b` fails, which is the behaviour worth having: a collision stops
    // rather than quietly overwriting somebody's work.
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);

    await git(['branch', 'eventium/already-here'], root);
    const marker = await git(['rev-parse', 'eventium/already-here'], root);

    await expect(
      createWorktree({ cwd: root, root: parent, branch: 'eventium/already-here' }),
    ).rejects.toMatchObject({ code: 'WORKTREE_CREATE_FAILED' });

    // And the existing branch is exactly where it was.
    expect(await git(['rev-parse', 'eventium/already-here'], root)).toBe(marker);
  });

  it('keeps the branch after removal, so commits survive', async () => {
    // The branch is the only thing holding an agent's commits once its
    // worktree is gone.
    const root = await repository();
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-wt-out-'));
    created.push(parent);
    const worktree = await createWorktree({ cwd: root, root: parent });

    await git(['config', 'user.email', 'test@example.test'], worktree.path);
    await git(['config', 'user.name', 'Test'], worktree.path);
    await fs.writeFile(path.join(worktree.path, 'app.ts'), 'agent work\n', 'utf8');
    await git(['add', '.'], worktree.path);
    await git(['commit', '-qm', 'agent commit'], worktree.path);
    const commit = await git(['rev-parse', 'HEAD'], worktree.path);

    await removeWorktree(worktree);

    // The commit is still reachable through the branch.
    expect(await git(['rev-parse', worktree.branch], root)).toBe(commit);
  });
});
