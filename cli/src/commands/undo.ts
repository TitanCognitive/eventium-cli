/**
 * `eventium undo` — put back what the last session changed.
 *
 * ## Why this is a command and not a tool
 *
 * The same reason as in the extension: a model able to undo its own work is
 * a model able to erase a developer's. An agent that decides an edit was
 * wrong would take anything made alongside it. Undo belongs to the person,
 * and the person has to type it.
 *
 * ## Why it needs a sidecar at all
 *
 * The CLI is one-shot. `eventium exec "..."` exits, and a record held in
 * memory exits with it — so undo that only spans a single invocation is not
 * undo. Baselines are written to `baselines/` beside the session checkpoint
 * as the run goes, once per file.
 *
 * ## What it refuses to do
 *
 * A file the developer has edited since the agent wrote it is **not**
 * reverted. The baseline predates their edit as well as the agent's, so
 * restoring it discards both — under a command called `undo`, which anyone
 * would read as "undo the agent". Those are named and skipped, and
 * `--force` is deliberately not offered: the remedy is to look at the diff,
 * which `--dry-run` prints.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  SessionStore,
  applyRevert,
  clearBaselines,
  loadBaselines,
  planRevert,
  type RevertAction,
} from '@eventium/agent-runtime';

import { flagBoolean, flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';

export async function runUndo(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const store = new SessionStore();

  const explicit = flagString(args, 'session');
  const sessions = await store.list(context.workspaceRoot, 1);
  const sessionId = explicit ?? sessions[0]?.id;

  if (!sessionId) {
    write(`${style.dim('No session in this workspace to undo.')}\n`);
    return 0;
  }

  const directory = store.sessionDirectory(context.workspaceRoot, sessionId);
  const files = await loadBaselines(directory);

  if (files.length === 0) {
    // Distinct from "nothing changed": a session may have changed files and
    // have no baselines, if it predates this feature or the records could
    // not be written. Saying "nothing to undo" there would be a claim about
    // the workspace made from the absence of a record.
    write(
      `${style.dim(`Session ${sessionId.slice(0, 8)} has no undo record.`)}\n` +
        `${style.dim('Either it changed nothing, or it ran before undo records existed.')}\n`,
    );
    return 0;
  }

  const actions: RevertAction[] = [];
  for (const file of files) {
    let current: string | null = null;
    try {
      current = await fs.readFile(path.join(context.workspaceRoot, file.path), 'utf8');
    } catch {
      current = null;
    }
    actions.push(planRevert(file, current));
  }

  const restore = actions.filter((action) => action.kind === 'restore');
  const remove = actions.filter((action) => action.kind === 'delete');
  const conflicts = actions.filter((action) => action.kind === 'conflict');

  for (const action of restore) write(`  ${style.ok('restore')} ${action.path}\n`);
  for (const action of remove) write(`  ${style.danger('delete ')} ${action.path}\n`);
  for (const action of conflicts) {
    write(
      `  ${style.warn('skip   ')} ${action.path} ` +
        `${style.dim('— changed since the agent wrote it')}\n`,
    );
  }

  if (restore.length + remove.length === 0) {
    write(
      `\n${style.dim(
        conflicts.length > 0
          ? 'Nothing to undo that would not also discard your own edits.'
          : 'Nothing to undo: every file already matches how the session found it.',
      )}\n`,
    );
    return 0;
  }

  if (flagBoolean(args, 'dry-run') === true) {
    write(`\n${style.dim('Dry run. Nothing was changed.')}\n`);
    return 0;
  }

  // Non-interactive by default would be wrong here: this deletes files. A
  // script that wants it unattended says `--yes`, which is an explicit act
  // rather than the absence of a terminal.
  if (flagBoolean(args, 'yes') !== true) {
    const confirmed = await context.prompter.confirm(
      `Undo ${restore.length + remove.length} file change${
        restore.length + remove.length === 1 ? '' : 's'
      }?`,
    );
    if (!confirmed) {
      write(`${style.dim('Left alone.')}\n`);
      return 0;
    }
  }

  const outcome = await applyRevert([...restore, ...remove], {
    write: async (relativePath, content) => {
      await fs.writeFile(path.join(context.workspaceRoot, relativePath), content, 'utf8');
    },
    remove: async (relativePath) => {
      await fs.rm(path.join(context.workspaceRoot, relativePath));
    },
  });

  // Cleared only when nothing is left to undo. Keeping the record while
  // conflicts remain is what lets someone resolve them and run this again;
  // clearing it would make the skipped files permanently un-undoable.
  if (conflicts.length === 0 && outcome.failures.length === 0) {
    await clearBaselines(directory);
  }

  write(
    `\n${style.ok(`Undid ${outcome.undone} file${outcome.undone === 1 ? '' : 's'}.`)}\n`,
  );
  for (const failure of outcome.failures) write(`  ${style.danger('failed ')} ${failure}\n`);
  if (conflicts.length > 0) {
    write(
      `${style.dim(
        `${conflicts.length} left alone. Look at them, then run undo again.`,
      )}\n`,
    );
  }

  return outcome.failures.length > 0 ? 1 : 0;
}
