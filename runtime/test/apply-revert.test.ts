/**
 * The half of revert that destroys things, driven over real files.
 *
 * `planRevert` is pure and fully tested. The loop that ACTS on a plan was
 * not, and it is the part that deletes files — so it is driven here against a
 * real temporary directory rather than a mock, because "the file is gone" and
 * "a spy was called" are different claims and only one of them is the one
 * that matters.
 *
 * ## What this does NOT cover, said plainly
 *
 * Production binds these operations to `vscode.workspace.fs`, whose delete
 * uses the trash and is therefore recoverable. These tests bind them to
 * `node:fs`, so what is verified is the LOOP — which action maps to which
 * operation, that one failure does not abandon the rest, and that failures
 * are reported rather than silently counted as successes.
 *
 * Saying which half is covered matters. A test over a different
 * implementation than the one that runs is the fixture-from-code trap wearing
 * a new hat, and this repo has already shipped that twice this week.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyRevert, type RevertAction, type RevertFileOps } from '../src/session/changes.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-revert-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** Real file operations, so an assertion can look at the disk. */
function realOps(): RevertFileOps {
  return {
    write: async (relativePath, content) => {
      await fs.writeFile(path.join(root, relativePath), content, 'utf8');
    },
    remove: async (relativePath) => {
      await fs.rm(path.join(root, relativePath));
    },
  };
}

const exists = async (relativePath: string): Promise<boolean> =>
  fs
    .access(path.join(root, relativePath))
    .then(() => true)
    .catch(() => false);

describe('carrying out a revert', () => {
  it('restores content to what the session found', async () => {
    await fs.writeFile(path.join(root, 'math.ts'), 'AGENT WROTE THIS', 'utf8');

    const outcome = await applyRevert(
      [{ kind: 'restore', path: 'math.ts', content: 'ORIGINAL' }],
      realOps(),
    );

    expect(outcome).toEqual({ undone: 1, failures: [] });
    // The file really changed, which is the claim.
    expect(await fs.readFile(path.join(root, 'math.ts'), 'utf8')).toBe('ORIGINAL');
  });

  it('deletes a file the agent created', async () => {
    await fs.writeFile(path.join(root, 'new.ts'), 'created by the agent', 'utf8');

    const outcome = await applyRevert([{ kind: 'delete', path: 'new.ts' }], realOps());

    expect(outcome.undone).toBe(1);
    expect(await exists('new.ts')).toBe(false);
  });

  it('ignores actions that are not instructions to change anything', async () => {
    // `unchanged` and `conflict` are filtered by the caller. Passing one is a
    // caller bug, so this is a no-op rather than an invented meaning — and
    // the conflict case especially must never write, because its content is
    // a baseline that predates the developer's own edit.
    await fs.writeFile(path.join(root, 'theirs.ts'), 'DEVELOPER EDITED THIS', 'utf8');

    const outcome = await applyRevert(
      [
        { kind: 'unchanged', path: 'theirs.ts' },
        { kind: 'conflict', path: 'theirs.ts', content: 'ORIGINAL', existedBefore: true },
      ],
      realOps(),
    );

    expect(outcome).toEqual({ undone: 0, failures: [] });
    expect(await fs.readFile(path.join(root, 'theirs.ts'), 'utf8')).toBe('DEVELOPER EDITED THIS');
  });

  it('keeps going after a failure, and reports it', async () => {
    // A file something else holds open should not strand the other nine in a
    // half-undone state with no report.
    await fs.writeFile(path.join(root, 'ok.ts'), 'AGENT', 'utf8');

    const actions: RevertAction[] = [
      { kind: 'delete', path: 'does-not-exist.ts' },
      { kind: 'restore', path: 'ok.ts', content: 'ORIGINAL' },
    ];
    const outcome = await applyRevert(actions, realOps());

    expect(outcome.undone).toBe(1);
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]).toContain('does-not-exist.ts');
    // The one that could be undone WAS undone — the failure did not abort it.
    expect(await fs.readFile(path.join(root, 'ok.ts'), 'utf8')).toBe('ORIGINAL');
  });

  it('counts only what it actually did', async () => {
    // The number a caller reports to the developer. Counting attempts rather
    // than successes would turn a partial revert into a claimed complete one,
    // and the developer would stop looking.
    const outcome = await applyRevert(
      [
        { kind: 'delete', path: 'missing-a.ts' },
        { kind: 'delete', path: 'missing-b.ts' },
      ],
      realOps(),
    );

    expect(outcome.undone).toBe(0);
    expect(outcome.failures).toHaveLength(2);
  });

  it('restores an empty file rather than deleting it', async () => {
    // The truncate case. A file that existed and was empty reverts to empty,
    // and an implementation treating falsy content as "nothing to write"
    // would leave the agent's text in place while reporting success.
    await fs.writeFile(path.join(root, 'empty.ts'), 'AGENT ADDED THIS', 'utf8');

    const outcome = await applyRevert(
      [{ kind: 'restore', path: 'empty.ts', content: '' }],
      realOps(),
    );

    expect(outcome.undone).toBe(1);
    expect(await exists('empty.ts')).toBe(true);
    expect(await fs.readFile(path.join(root, 'empty.ts'), 'utf8')).toBe('');
  });
});
