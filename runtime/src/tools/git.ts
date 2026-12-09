/**
 * Git tools: status, diff, log, branch, commit, show.
 *
 * Separate from `shell` for three reasons. Reads (`status`, `diff`, `log`) are
 * `risk: 'read'`, so they do not need a permission prompt and the agent can
 * orient itself cheaply. Arguments are passed as argv, never through a shell,
 * so a branch name cannot inject a second command. And `commit` is the one
 * write here, kept narrow: it stages explicit paths, refuses to commit when the
 * message is empty, and never pushes — publishing is a human decision.
 */

import type { Tool, ToolContext, ToolResult } from '../types.js';
import { execute } from '../util/exec.js';
import { resolveInWorkspace } from '../workspace/paths.js';

async function git(
  args: readonly string[],
  ctx: ToolContext,
  timeoutMs = 60_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  const result = await execute('git', args, {
    cwd: ctx.workspaceRoot,
    signal: ctx.signal,
    timeoutMs,
    // Never let git open an editor or a credential prompt: either would hang
    // until the timeout and look like a broken repository.
    env: { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_PAGER: 'cat' },
  });
  return {
    ok: result.code === 0,
    stdout: result.stdout,
    stderr: result.stderr,
    code: result.code,
    timedOut: result.timedOut,
  };
}

function notARepository(stderr: string): boolean {
  return /not a git repository/i.test(stderr);
}

function gitFailure(label: string, outcome: { stderr: string; code: number | null; timedOut: boolean }): ToolResult {
  if (outcome.timedOut) {
    return {
      output: `${label} did not complete within the timeout. This is not evidence the repository is broken.`,
      isError: true,
    };
  }
  if (notARepository(outcome.stderr)) {
    return { output: 'This workspace is not a git repository.', isError: true };
  }
  return {
    output: `${label} failed (exit ${outcome.code}): ${outcome.stderr.trim() || '(no stderr)'}`,
    isError: true,
  };
}

export const gitStatusTool: Tool = {
  name: 'git_status',
  description:
    'Show the current branch, upstream tracking state and the working-tree changes. Start here before ' +
    'making changes, so you know what was already modified and do not attribute it to your own edits.',
  risk: 'read',
  inputSchema: { type: 'object', properties: {} },
  describe() {
    return 'git status';
  },
  async run(_input, ctx): Promise<ToolResult> {
    const status = await git(['status', '--porcelain=v1', '--branch'], ctx);
    if (!status.ok) return gitFailure('git status', status);

    const lines = status.stdout.split('\n').filter((line) => line.trim() !== '');
    const branchLines = lines.filter((line) => line.startsWith('##'));
    const changes = lines.filter((line) => !line.startsWith('##'));

    const parts: string[] = [];
    parts.push(branchLines.join('\n') || '## (no branch information)');
    if (changes.length === 0) {
      parts.push('Working tree clean.');
    } else {
      parts.push(`${changes.length} change${changes.length === 1 ? '' : 's'}:`);
      parts.push(changes.slice(0, 200).join('\n'));
      if (changes.length > 200) parts.push(`[${changes.length - 200} more]`);
    }

    return {
      output: parts.join('\n'),
      detail: { changeCount: changes.length, branch: branchLines[0] ?? null },
    };
  },
};

export const gitDiffTool: Tool = {
  name: 'git_diff',
  description:
    'Show a unified diff of the working tree. Use staged to see what is staged, and paths to narrow it. ' +
    'This is how you review your own changes before proposing a commit.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      staged: { type: 'boolean', description: 'Diff the index against HEAD instead of the working tree.' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Limit the diff to these paths.' },
      base: { type: 'string', description: 'Diff against this commit or branch instead of the index.' },
      stat_only: { type: 'boolean', description: 'Return only the summary of changed files.' },
    },
  },
  describe(input) {
    return input.staged ? 'git diff --staged' : 'git diff';
  },
  async run(input, ctx): Promise<ToolResult> {
    const args = ['diff', '--no-color'];
    if (Boolean(input.staged)) args.push('--staged');
    if (Boolean(input.stat_only)) args.push('--stat');
    if (typeof input.base === 'string' && input.base.trim() !== '') args.push(input.base.trim());

    const paths = Array.isArray(input.paths) ? (input.paths as unknown[]) : [];
    if (paths.length > 0) {
      args.push('--');
      for (const entry of paths) {
        args.push(resolveInWorkspace(ctx.workspaceRoot, String(entry)).relative);
      }
    }

    const outcome = await git(args, ctx);
    if (!outcome.ok) return gitFailure('git diff', outcome);

    if (outcome.stdout.trim() === '') {
      return { output: Boolean(input.staged) ? 'Nothing staged.' : 'No changes in the working tree.' };
    }
    return { output: outcome.stdout.trimEnd(), detail: { bytes: outcome.stdout.length } };
  },
};

export const gitLogTool: Tool = {
  name: 'git_log',
  description:
    'Show recent commits, newest first. Use it to learn the project conventions — commit message style, ' +
    'who touches which area — before writing a commit of your own.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'integer', description: 'How many commits. Defaults to 15, maximum 100.' },
      path: { type: 'string', description: 'Only commits touching this path.' },
    },
  },
  describe(input) {
    return `git log -${Number(input.limit ?? 15)}`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const limit = Math.min(100, Math.max(1, Number(input.limit ?? 15)));
    const args = ['log', `-${limit}`, '--no-color', '--date=short', '--pretty=format:%h %ad %an %s'];
    if (typeof input.path === 'string' && input.path.trim() !== '') {
      args.push('--', resolveInWorkspace(ctx.workspaceRoot, input.path).relative);
    }

    const outcome = await git(args, ctx);
    if (!outcome.ok) return gitFailure('git log', outcome);
    if (outcome.stdout.trim() === '') return { output: 'No commits.' };
    return { output: outcome.stdout.trimEnd() };
  },
};

export const gitBranchTool: Tool = {
  name: 'git_branch',
  description: 'List local branches, marking the current one.',
  risk: 'read',
  inputSchema: { type: 'object', properties: {} },
  describe() {
    return 'git branch';
  },
  async run(_input, ctx): Promise<ToolResult> {
    const outcome = await git(['branch', '--no-color', '--format=%(if)%(HEAD)%(then)* %(else)  %(end)%(refname:short)'], ctx);
    if (!outcome.ok) return gitFailure('git branch', outcome);
    return { output: outcome.stdout.trimEnd() || '(no branches)' };
  },
};

export const gitCommitTool: Tool = {
  name: 'git_commit',
  description:
    'Stage the given paths and create a commit. Nothing is pushed — publishing a branch is a human ' +
    'decision. Match the repository’s existing commit message style; read git_log first if unsure.',
  risk: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      message: { type: 'string', description: 'Commit message. The first line is the subject.' },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths to stage. Required — staging everything sweeps up unrelated work.',
      },
    },
    required: ['message', 'paths'],
  },
  describe(input) {
    const paths = Array.isArray(input.paths) ? (input.paths as unknown[]) : [];
    const subject = String(input.message ?? '').split('\n')[0] ?? '';
    return `git commit ${paths.length} path${paths.length === 1 ? '' : 's'}: "${subject.slice(0, 60)}"`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const message = String(input.message ?? '').trim();
    if (message === '') {
      return { output: 'A commit message is required.', isError: true };
    }

    const rawPaths = Array.isArray(input.paths) ? (input.paths as unknown[]) : [];
    if (rawPaths.length === 0) {
      return {
        output: 'Supply the paths to stage. Committing everything would sweep up unrelated changes.',
        isError: true,
      };
    }
    const paths = rawPaths.map((entry) => resolveInWorkspace(ctx.workspaceRoot, String(entry)).relative);

    const staged = await git(['add', '--', ...paths], ctx);
    if (!staged.ok) return gitFailure('git add', staged);

    const diffCheck = await git(['diff', '--staged', '--quiet'], ctx);
    if (diffCheck.code === 0) {
      return { output: 'Nothing to commit: the staged paths are unchanged.', isError: true };
    }

    const commit = await git(['commit', '-m', message], ctx);
    if (!commit.ok) return gitFailure('git commit', commit);

    const head = await git(['rev-parse', '--short', 'HEAD'], ctx);
    const sha = head.ok ? head.stdout.trim() : '(unknown)';

    ctx.audit('git.commit', { sha, paths, subject: message.split('\n')[0] });
    return {
      output: `Committed ${sha}: ${message.split('\n')[0]}\n${commit.stdout.trimEnd()}`,
      detail: { sha, paths },
    };
  },
};

export const gitTools: readonly Tool[] = [
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  gitBranchTool,
  gitCommitTool,
];
