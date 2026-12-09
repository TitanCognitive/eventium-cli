/**
 * `eventium review` — read the current changes and comment on them.
 *
 * Read-only by construction, not by instruction. The runtime is built with a
 * permission rule set that denies every write and exec tool outright, so a
 * review cannot edit or commit even if the model decides it should. "I told it
 * not to" is not a control.
 */

import { flagString, type ParsedArgs } from '../args.js';
import { buildRuntime, runInstruction } from '../agent.js';
import type { Context } from '../context.js';
import { rule } from '../ui/brand.js';

const READ_ONLY_RULES = [
  { tool: 'write_file', effect: 'deny' as const, reason: 'review is read-only' },
  { tool: 'edit_file', effect: 'deny' as const, reason: 'review is read-only' },
  { tool: 'apply_patch', effect: 'deny' as const, reason: 'review is read-only' },
  { tool: 'git_commit', effect: 'deny' as const, reason: 'review is read-only' },
  { tool: 'shell', effect: 'deny' as const, reason: 'review is read-only' },
  { tool: 'run_tests', effect: 'deny' as const, reason: 'review is read-only' },
];

export async function runReview(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const base = flagString(args, 'base');

  // Deny rules beat everything in the permission engine, including a user's
  // own allow rules, so prepending these cannot be overridden by config.
  const reviewContext: Context = {
    ...context,
    config: {
      ...context.config,
      permissionRules: [...READ_ONLY_RULES, ...(context.config.permissionRules ?? [])],
    },
  };

  const runtime = await buildRuntime(reviewContext, { surface: 'cli' });

  const scope = base ? `against ${base}` : 'in the working tree';
  write(`\n${style.bold('Reviewing changes')} ${style.dim(scope)}\n`);
  write(`${style.dim('Read-only: writes, commits and shell commands are blocked for this run.')}\n`);
  write(`${rule(style, context.width)}\n\n`);

  const instruction = [
    `Review the current code changes ${scope}.`,
    base
      ? `Use git_diff with base "${base}" to see them.`
      : 'Use git_status first, then git_diff, to see them.',
    '',
    'Report, in this order:',
    '1. Anything that looks like a correctness bug, with the file and line, and what input would',
    '   trigger it. Say plainly if you find none.',
    '2. Anything that breaks a convention the surrounding code follows.',
    '3. Missing test coverage for the behaviour that changed.',
    '',
    'Read the files around a change before judging it; a diff alone often misleads. Do not suggest',
    'edits you have not verified against the actual file contents. If the diff is empty, say so',
    'rather than inventing something to review.',
  ].join('\n');

  try {
    const result = await runInstruction(reviewContext, runtime, instruction);
    write('\n');
    context.renderer.summary({
      turns: result.turns,
      usage: result.usage,
      sessionId: result.sessionId,
      elapsedMs: result.elapsedMs,
      reason: result.reason,
    });
    write('\n');
    return result.exitCode;
  } finally {
    await runtime.close();
  }
}
