/**
 * `eventium resume [session-id]` — continue a previous session.
 *
 * With no id, the most recent session in this repository. A short prefix works
 * like a git sha; an ambiguous prefix is refused rather than guessed at,
 * because resuming the wrong session is worse than being asked again.
 */

import { continuityForResume, describeContinuity } from '@eventium/agent-runtime';

import type { ParsedArgs } from '../args.js';
import { loadCheckpoint } from '../agent.js';
import type { Context } from '../context.js';
import { runChat } from './chat.js';

export async function runResume(context: Context, args: ParsedArgs): Promise<number> {
  const checkpoint = await loadCheckpoint(context, args.positionals[0]);

  // What came back, and what did not -- the same report the editor gives on
  // the same event. Wiring one surface and leaving the other silent would
  // mean a developer moving CLI -> editor is told and one moving
  // editor -> CLI is not, for a pair of directions that are meant to behave
  // alike.
  //
  // The part worth saying out loud is that remembered permission answers do
  // NOT come back. Someone who answered "allow, and remember" an hour ago in
  // another surface gets asked again, by design, and with no explanation
  // reads it as a bug.
  //
  // Printed before `runChat` takes over the terminal, so it does not end up
  // scrolled off above a streaming transcript.
  const { style, write } = context;
  const verdict = continuityForResume(checkpoint.meta, 'cli', context.workspaceRoot);
  const sentence = describeContinuity(verdict);
  write(`${verdict.level === 'full' ? style.dim(sentence) : style.warn(sentence)}\n`);

  // The session remembers the model it ran with. Honour it unless the user
  // asked for a different one, so a resumed conversation does not silently
  // change brains halfway through.
  if (!args.flags.has('model')) {
    (context as { model: string }).model = checkpoint.meta.model;
  }

  return runChat(context, args, checkpoint);
}
