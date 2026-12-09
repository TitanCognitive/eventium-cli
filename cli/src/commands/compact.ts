/**
 * `eventium compact` — fold the early conversation into a summary.
 *
 * The CLI equivalent of the panel's Compact control. Both call the same
 * `AgentLoop.compact()`, so the rules are the same wherever it runs: recent
 * turns survive verbatim, tool calls stay with their results, and a failed
 * summary leaves the history untouched.
 *
 * It REPORTS WHAT HAPPENED either way. A compaction that declines — the
 * conversation is short, there is no safe fold point, the summary call
 * failed — is a real answer. A command that prints nothing when it does
 * nothing teaches people to run it twice.
 */

import { loadCheckpoint } from '../agent.js';
import type { ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { buildRuntime } from '../agent.js';
import { flagBoolean, flagString } from '../args.js';

export async function runCompact(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const dryRun = flagBoolean(args, 'dry-run');
  const sessionId = flagString(args, 'session') ?? args.positionals[0];

  const checkpoint = await loadCheckpoint(context, sessionId);
  const before = checkpoint.messages.length;

  if (dryRun) {
    // Says what WOULD happen without spending a model call on a summary.
    // The thresholds are the loop's, restated here rather than re-derived:
    // a second copy of the arithmetic would drift from the one that runs.
    write(
      `${style.bold(checkpoint.meta.title || 'This session')}\n` +
        `  ${before} messages. Compacting folds all but the last six into a summary,\n` +
        `  moving the fold point back if a tool call would be separated from its result.\n`,
    );
    if (checkpoint.meta.compactedAt) {
      write(
        style.dim(
          `  Already compacted once at ${checkpoint.meta.compactedAt} ` +
            `(${checkpoint.meta.compactedTurns ?? 0} messages folded so far).\n`,
        ),
      );
    }
    write(style.dim('  Nothing was changed. Run without --dry-run to compact.\n'));
    return 0;
  }

  const runtime = await buildRuntime(context, { surface: 'cli', resume: checkpoint });
  try {
    write(style.dim('Summarising the earlier turns…\n'));
    const result = await runtime.loop.compact();

    if (!result.compacted) {
      write(
        `${style.dim('Nothing to compact:')} ${result.reason ?? 'the conversation was left unchanged'}.\n`,
      );
      // Exit 0: declining is a correct outcome, not a failure. A non-zero
      // code here would break a script that compacts opportunistically.
      return 0;
    }

    write(
      `${style.ok(context.glyphs.check)} Folded ${result.foldedMessages ?? 0} earlier messages ` +
        `into a summary (${result.before} → ${result.after} messages).\n`,
    );
    write(style.dim('  The recent turns are unchanged, and the session is checkpointed.\n'));
    return 0;
  } finally {
    await runtime.close();
  }
}
