/**
 * Run an agent against an isolated git worktree.
 *
 * ## The problem this solves
 *
 * An agent editing the developer's working tree is editing the thing they are
 * also editing. A half-finished change, a stashed experiment and an agent's
 * edits all land in one place, and "what did the agent do?" becomes
 * unanswerable because `git diff` shows everyone's work at once.
 *
 * A worktree gives the agent its own checkout of the same repository, on its
 * own branch. The developer's tree is not touched — not by a checkout, not by
 * a stash, not by an index change. When the agent finishes, its work is a
 * branch to review, merge or delete.
 *
 * ## What this deliberately does NOT do
 *
 * It does not merge, rebase, push, or delete anything the developer made. The
 * only destructive operation is removing a worktree this module created, and
 * that refuses when the worktree has changes that exist nowhere else.
 *
 * Taking a developer's uncommitted work because a tool wanted a clean state is
 * the single worst thing an agent tool can do, so every path here is written
 * to make it impossible rather than unlikely.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { execute } from '../util/exec.js';
import { EventiumRuntimeError } from '../errors.js';

export interface Worktree {
  /** Absolute path to the isolated checkout. */
  path: string;
  /** The branch created for it. */
  branch: string;
  /** The repository it was created from. */
  repositoryRoot: string;
  /** The commit it started from, for an honest diff later. */
  baseCommit: string;
}

export interface CreateWorktreeOptions {
  /** Any path inside the repository. */
  cwd: string;
  /** Branch name. Generated when absent. */
  branch?: string;
  /** Where to put it. Defaults to a managed directory outside the repository. */
  root?: string;
  /** Start from this commit-ish rather than HEAD. */
  from?: string;
  signal?: AbortSignal;
}

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_PAGER: 'cat' };

async function git(
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  // `signal` is required by ExecOptions, so an absent one becomes a signal
  // that never aborts rather than being omitted.
  const result = await execute('git', args, {
    cwd,
    timeoutMs: 120_000,
    env: GIT_ENV,
    signal: signal ?? new AbortController().signal,
  });
  return { ok: result.code === 0, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

/** The repository root containing `cwd`, or null when there is none. */
export async function repositoryRoot(cwd: string, signal?: AbortSignal): Promise<string | null> {
  const result = await git(['rev-parse', '--show-toplevel'], cwd, signal);
  return result.ok && result.stdout !== '' ? path.resolve(result.stdout) : null;
}

/**
 * Where managed worktrees live.
 *
 * Outside the repository on purpose. Inside it, every worktree would appear in
 * `git status` as an untracked directory, in search results, and in the
 * agent's own file listings — so the isolation would leak straight back into
 * the thing it was isolating.
 */
export function defaultWorktreeRoot(): string {
  return path.join(os.homedir(), '.eventium', 'worktrees');
}

/** A branch name that is valid, unique, and obviously ours. */
export function generateBranchName(now = new Date(), id = randomUUID()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace('T', '-').slice(0, 19);
  return `eventium/${stamp}-${id.slice(0, 8)}`;
}

/**
 * Create an isolated worktree from the repository containing `cwd`.
 *
 * `git worktree add -b` creates the branch and the checkout in one operation
 * and fails if the branch exists, which is the behaviour worth having: a
 * collision stops rather than silently reusing somebody's branch.
 */
export async function createWorktree(options: CreateWorktreeOptions): Promise<Worktree> {
  const root = await repositoryRoot(options.cwd, options.signal);
  if (root === null) {
    throw new EventiumRuntimeError(
      'Not a git repository, so there is nothing to make a worktree from.',
      { code: 'NOT_A_REPOSITORY', retryable: false },
    );
  }

  // Resolved BEFORE the worktree exists, so the recorded base is the commit
  // the agent actually started from even if the developer commits meanwhile.
  const head = await git(['rev-parse', options.from ?? 'HEAD'], root, options.signal);
  if (!head.ok) {
    throw new EventiumRuntimeError(
      options.from === undefined
        ? 'This repository has no commits yet, so there is no base to branch from.'
        : `Cannot resolve ${options.from}.`,
      { code: 'NO_BASE_COMMIT', retryable: false },
    );
  }

  const branch = options.branch ?? generateBranchName();
  const parent = options.root ?? defaultWorktreeRoot();
  await fs.mkdir(parent, { recursive: true });
  const target = path.join(parent, branch.replace(/[\\/]/g, '-'));

  const created = await git(
    ['worktree', 'add', '-b', branch, target, head.stdout],
    root,
    options.signal,
  );
  if (!created.ok) {
    throw new EventiumRuntimeError(`Could not create the worktree: ${created.stderr}`, {
      code: 'WORKTREE_CREATE_FAILED',
      retryable: false,
      details: { branch, target },
    });
  }

  return { path: target, branch, repositoryRoot: root, baseCommit: head.stdout };
}

export interface WorktreeChanges {
  /** Files changed relative to the base commit, committed or not. */
  files: string[];
  /** Commits made in the worktree since it was created. */
  commits: number;
  /** Changes that are not committed anywhere. */
  uncommitted: boolean;
}

/**
 * What happened in a worktree.
 *
 * Both halves matter and they answer different questions: `commits` is work
 * that survives removal, `uncommitted` is work that does not.
 */
export async function worktreeChanges(
  worktree: Worktree,
  signal?: AbortSignal,
): Promise<WorktreeChanges> {
  const [status, diff, log] = await Promise.all([
    git(['status', '--porcelain'], worktree.path, signal),
    git(['diff', '--name-only', worktree.baseCommit], worktree.path, signal),
    git(['rev-list', '--count', `${worktree.baseCommit}..HEAD`], worktree.path, signal),
  ]);

  const changed = new Set<string>();
  for (const line of diff.stdout.split('\n')) {
    if (line.trim() !== '') changed.add(line.trim());
  }
  for (const line of status.stdout.split('\n')) {
    // Porcelain v1: two status columns, a space, then the path.
    const file = line.slice(3).trim();
    if (file !== '') changed.add(file);
  }

  return {
    files: [...changed].sort(),
    commits: Number.parseInt(log.stdout, 10) || 0,
    uncommitted: status.stdout.trim() !== '',
  };
}

export interface RemoveWorktreeOptions {
  /**
   * Remove even when the worktree holds work that exists nowhere else.
   *
   * Never defaulted. The whole point of the guard is that losing an agent's
   * output is indistinguishable from the agent having done nothing.
   */
  discardUncommittedWork?: boolean;
  signal?: AbortSignal;
}

/**
 * Remove a worktree this module created.
 *
 * Refuses by default when it holds uncommitted changes. The branch is left
 * alone either way: deleting it would throw away commits, and a branch costs
 * nothing to keep.
 */
export async function removeWorktree(
  worktree: Worktree,
  options: RemoveWorktreeOptions = {},
): Promise<void> {
  if (options.discardUncommittedWork !== true) {
    const changes = await worktreeChanges(worktree, options.signal);
    if (changes.uncommitted) {
      throw new EventiumRuntimeError(
        `The worktree has uncommitted changes in ${changes.files.length} file(s). ` +
          'Removing it would destroy work that exists nowhere else.',
        {
          code: 'WORKTREE_HAS_CHANGES',
          retryable: false,
          details: { branch: worktree.branch, files: changes.files },
        },
      );
    }
  }

  const removed = await git(
    ['worktree', 'remove', '--force', worktree.path],
    worktree.repositoryRoot,
    options.signal,
  );
  if (!removed.ok) {
    throw new EventiumRuntimeError(`Could not remove the worktree: ${removed.stderr}`, {
      code: 'WORKTREE_REMOVE_FAILED',
      retryable: false,
    });
  }
}

/** Managed worktrees that still exist, for listing and cleanup. */
export async function listWorktrees(cwd: string, signal?: AbortSignal): Promise<Worktree[]> {
  const root = await repositoryRoot(cwd, signal);
  if (root === null) return [];

  const listed = await git(['worktree', 'list', '--porcelain'], root, signal);
  if (!listed.ok) return [];

  const found: Worktree[] = [];
  let current: { path?: string; branch?: string; head?: string } = {};
  const flush = () => {
    // Only ours. A developer's own worktrees are none of this tool's business,
    // and offering to remove one would be offering to lose their work.
    if (current.path && current.branch?.startsWith('eventium/')) {
      found.push({
        path: current.path,
        branch: current.branch,
        repositoryRoot: root,
        baseCommit: current.head ?? '',
      });
    }
    current = {};
  };

  for (const line of listed.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      flush();
      current.path = line.slice('worktree '.length).trim();
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  flush();
  return found;
}
