/**
 * `eventium regenerate [session-id]` — answer the last request again.
 *
 * The CLI peer of the editor's Regenerate action, and of Eventium Chat's: the
 * same capability on every surface, through the same runtime function
 * (`prepareRegenerate`), so the three cannot drift on what "regenerate" means.
 *
 * It BRANCHES rather than overwriting. The session is forked one request
 * before the end and the last request is asked again in the branch, so the
 * original answer is never lost: a developer who preferred it resumes the
 * parent. Overwriting would make a worse answer destroy a better one, with no
 * way back.
 *
 * The request asked again is the exact text the developer typed, not the
 * 60-character label the sessions list shows.
 */

import { prepareRegenerate, SessionStore } from '@eventium/agent-runtime';

import type { ParsedArgs } from '../args.js';
import { buildRuntime, loadCheckpoint, runInstruction } from '../agent.js';
import type { Context } from '../context.js';

export async function runRegenerate(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const checkpoint = await loadCheckpoint(context, args.positionals[0]);
  const parent = checkpoint.meta.id.slice(0, 8);

  const prepared = await prepareRegenerate(new SessionStore(), context.workspaceRoot, checkpoint);
  if (prepared === null) {
    write(
      `${style.danger(`Session ${parent} has no request to regenerate.`)}\n` +
        `${style.dim('Start one with ‘eventium’ or ‘eventium exec "<task>"’.')}\n`,
    );
    return 2;
  }

  // The session remembers the model it ran with; honour it unless the
  // developer asked for another, exactly as `resume` does. Regenerating with
  // a different model is a legitimate thing to want, and `--model` says so.
  if (!args.flags.has('model')) {
    (context as { model: string }).model = checkpoint.meta.model;
  }

  const branch = prepared.forked.meta.id.slice(0, 8);
  write(
    `${style.dim(`Regenerating request ${prepared.request} of ${parent} in a new branch ${style.bold(branch)}.`)}\n` +
      `${style.dim(`${parent} is unchanged; its answer is kept.`)}\n` +
      (prepared.attachmentBlock ? `${style.dim('The files attached to that request are attached again.')}\n` : '') +
      '\n',
  );

  const runtime = await buildRuntime(context, { surface: 'cli', resume: prepared.forked });
  let exitCode = 0;
  try {
    const result = await runInstruction(context, runtime, prepared.instruction, {
      ...(prepared.attachmentBlock ? { attachmentBlock: prepared.attachmentBlock } : {}),
    });
    exitCode = result.exitCode;
    write('\n');
    context.renderer.summary({
      turns: result.turns,
      usage: result.usage,
      sessionId: result.sessionId,
      elapsedMs: result.elapsedMs,
      reason: result.reason,
    });
  } finally {
    await runtime.close();
  }

  write(
    `\n${style.dim(`Continue the new answer with: eventium resume ${branch}`)}\n` +
      `${style.dim(`Or the original with:        eventium resume ${parent}`)}\n`,
  );
  return exitCode;
}
