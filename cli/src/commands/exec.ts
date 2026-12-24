/**
 * `eventium exec "<task>"` — one task, no session.
 *
 * Built for scripts and CI, which shapes two decisions:
 *
 *  - **Progress goes to stderr, the answer to stdout.** `eventium exec "..." >
 *    out.txt` should contain the answer, not a transcript of tool calls.
 *  - **It is non-interactive even on a TTY.** Anything needing confirmation is
 *    denied, because a script that pauses for a prompt nobody sees is a hung
 *    build. To let it write, say so: `--permission-mode trusted`, or allow
 *    rules in `.eventium/config.json`. The denial is explicit in the output so
 *    a surprised developer knows exactly what to grant.
 */

import { attachmentBlock, readAttachment } from '@eventium/agent-runtime';

import { flagBoolean, flagString, type ParsedArgs } from '../args.js';
import { buildRuntime, runInstruction } from '../agent.js';
import type { Context } from '../context.js';
import {
  createWorktree,
  worktreeChanges,
  type Worktree,
} from '@eventium/agent-runtime';
import { preferAscii } from '../ui/brand.js';
import { Renderer } from '../ui/render.js';
import { runRemoteExec } from './exec-remote.js';

/**
 * `EX_TEMPFAIL`. Published in this CLI's own documentation as "a transient
 * failure worth retrying, so CI can tell them apart", and produced for
 * retryable runtime errors at `main.ts:203`. Pinned against that site by
 * `cli/test/empty-answer.test.ts` so the two cannot silently drift.
 */
const EX_TEMPFAIL = 75;

export async function runExec(context: Context, args: ParsedArgs): Promise<number> {
  // `--remote` runs the task ON Apex rather than the local runtime over a worktree. Branched here
  // (not a separate command) so `eventium exec` is one verb with a local and a remote mode.
  if (flagBoolean(args, 'remote') === true) {
    return runRemoteExec(context, args);
  }

  const instruction = args.positionals.join(' ').trim();

  if (instruction === '') {
    context.write(
      `${context.style.danger('A task is required.')} ` +
        `${context.style.dim('eventium exec "fix the failing test in src/parser.ts"')}\n`,
    );
    return 2;
  }

  const quiet = flagBoolean(args, 'quiet', 'q') === true;
  const asJson = flagBoolean(args, 'json') === true;
  const isolate = flagBoolean(args, 'worktree') === true;

  // A file attached to the task. Read from the shell's directory, BEFORE an
  // isolated worktree moves the workspace, and refused up front: a task run
  // without the file it was given would answer a different question.
  let attachmentBlockText: string | undefined;
  const attachPath = flagString(args, 'attach');
  if (attachPath !== undefined) {
    const read = await readAttachment(attachPath, process.cwd());
    if (!read.ok) {
      process.stderr.write(`${context.style.danger('Not attached:')} ${read.message}\n`);
      return 2;
    }
    attachmentBlockText = attachmentBlock([read.attachment]) ?? undefined;
  }

  // Created BEFORE the runtime, because the runtime's workspace root has to
  // be the worktree: tools resolve paths against it, so pointing it at the
  // developer's tree after the fact would isolate nothing.
  let worktree: Worktree | undefined;
  if (isolate) {
    try {
      worktree = await createWorktree({ cwd: context.workspaceRoot });
    } catch (error) {
      process.stderr.write(
        `${context.style.danger('Could not create an isolated worktree')} ` +
          `${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    (context as { workspaceRoot: string }).workspaceRoot = worktree.path;
    if (!quiet && !asJson) {
      process.stderr.write(
        context.style.dim(
          `Working in an isolated checkout on ${worktree.branch}.\n` +
            `Your tree is untouched.\n\n`,
        ),
      );
    }
  }

  // Activity to stderr so stdout carries only the result.
  const progress = new Renderer({
    style: context.style,
    glyphs: context.glyphs,
    width: context.width,
    write: (text) => process.stderr.write(text),
    showDiffs: context.config.showDiffs ?? false,
    quiet,
    markdown: process.stderr.isTTY === true,
    ascii: context.config.ascii ?? preferAscii(),
  });
  const original = context.renderer;
  (context as { renderer: Renderer }).renderer = progress;

  const runtime = await buildRuntime(context, { surface: 'cli', nonInteractive: true });

  if (!quiet && !asJson) {
    process.stderr.write(
      context.style.dim(
        `Non-interactive: actions needing confirmation will be denied. ` +
          `Permission mode: ${context.permissionMode}.\n\n`,
      ),
    );
  }

  try {
    const result = await runInstruction(context, runtime, instruction, {
      quiet,
      ...(attachmentBlockText ? { attachmentBlock: attachmentBlockText } : {}),
    });

    // A turn that completed and produced NO answer is not a success for a command
    // whose documented contract is "the answer to stdout, so the answer can be
    // piped". Measured in production 2026-11-28: one of five turns returned 200
    // with an empty completion, and this function wrote nothing to stdout,
    // nothing to stderr under --quiet, and returned 0. A caller doing
    // `ANSWER=$(eventium exec ...)` got an empty string and carried on, unable
    // to tell "the model said nothing" from "something broke".
    const answered = result.finalMessage.trim() !== '';
    const exitCode = result.exitCode === 0 && !answered ? EX_TEMPFAIL : result.exitCode;

    if (asJson) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: exitCode === 0,
            session_id: result.sessionId,
            turns: result.turns,
            usage: result.usage,
            reason: result.reason,
            answer: result.finalMessage,
            // The class behind exit 77, 80 or 81, so a caller reading JSON
            // need not decode the exit status.
            ...(result.refusal ? { refusal: result.refusal } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else if (answered) {
      process.stdout.write(`${result.finalMessage.trim()}\n`);
    }

    // Unconditional, including under --quiet. With --quiet suppressing the
    // summary below, this is the ONLY signal the caller gets, and silence is
    // precisely what made the production occurrence unreadable.
    if (!answered && result.exitCode === 0) {
      // Exit 75 stays (scripts tell it apart from a failure), but the advice
      // no longer promises a retry will work. Measured 2026-12-23: with an
      // EMPTY project memory, a question that depends on it returned no text
      // three times in three, so "retryable" was wrong on the first-run path.
      process.stderr.write(
        `${context.style.danger('No answer')} the turn completed but returned no text, ` +
          `so nothing was written to stdout (exit ${EX_TEMPFAIL}). This can be transient, so one retry may help. ` +
          'If it repeats, the request is the likely cause: a question about what the project knows ' +
          'gets no answer while project memory holds nothing on it (`eventium memory` shows what it holds).\n',
      );
    }

    if (worktree) await reportWorktree(context, worktree, quiet || asJson);

    if (!quiet && !asJson) {
      process.stderr.write('\n');
      progress.summary({
        turns: result.turns,
        usage: result.usage,
        sessionId: result.sessionId,
        elapsedMs: result.elapsedMs,
        reason: result.reason,
      });
    }

    return exitCode;
  } finally {
    (context as { renderer: Renderer }).renderer = original;
    await runtime.close();
  }
}

/**
 * Say what the isolated run produced, and where it is.
 *
 * A worktree nobody mentions is a branch nobody finds. The branch name is the
 * only handle on the work once the command exits, so it is printed even in
 * quiet mode — quiet suppresses progress, not the location of the output.
 */
async function reportWorktree(
  context: Context,
  worktree: Worktree,
  terse: boolean,
): Promise<void> {
  const changes = await worktreeChanges(worktree);

  if (changes.files.length === 0 && changes.commits === 0) {
    process.stderr.write(
      context.style.dim(`Nothing changed. Remove it with: git worktree remove ${worktree.path}\n`),
    );
    return;
  }

  if (terse) {
    process.stderr.write(`${worktree.branch}\n`);
    return;
  }

  process.stderr.write(
    `\n${context.style.bold(worktree.branch)} ` +
      `${context.style.dim(`${changes.files.length} file(s) changed`)}\n`,
  );
  // The uncommitted case is called out because it is the one where the work
  // is lost if the worktree is removed.
  if (changes.uncommitted) {
    process.stderr.write(
      context.style.dim('  Changes are uncommitted; removing the worktree would discard them.\n'),
    );
  }
  process.stderr.write(context.style.dim(`  Review:  git -C ${worktree.path} diff\n`));
  process.stderr.write(context.style.dim(`  Keep:    git merge ${worktree.branch}\n`));
}
