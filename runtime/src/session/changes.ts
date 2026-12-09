/**
 * What this session changed, as a whole, rather than one tool call at a time.
 *
 * ## The gap
 *
 * Every edit already opens a native diff and every tool row links its files.
 * What was missing is the question a developer asks at the END of a task:
 * *what did this thing do to my repository?* Scrolling a transcript to collect
 * that is not reviewing it — and a file edited three times appears three
 * times, each diff against the previous edit rather than against where the
 * session started.
 *
 * ## Why the FIRST baseline is the only correct one
 *
 * `reconstructBefore(diff, after)` recovers the content before **that** edit.
 * For a file touched once, that is the session baseline. For a file touched
 * three times, the second and third reconstructions are baselines for the
 * second and third edits — intermediate states the developer never saw and
 * has no interest in.
 *
 * So the first observation wins and later ones are ignored. `record` returns
 * whether it stored anything, which is what lets the caller skip the file read
 * on every subsequent edit: the read is the expensive part and it is only
 * needed once per file.
 *
 * ## Three fields, because reverting needs more than a diff does
 *
 * Showing a diff needs only the baseline. **Undoing** one needs two more
 * facts, and getting either wrong destroys work:
 *
 *  - `existedBefore` — an empty baseline is ambiguous. `reconstructBefore`
 *    returns `''` both for a file the agent CREATED and for one that was
 *    genuinely empty, and reverting those means deleting versus truncating.
 *    `FileDiff.kind` settles it, so it is recorded rather than inferred.
 *  - `lastSeen` — the content as the agent left it. If the file on disk no
 *    longer matches, the DEVELOPER has edited it since, and restoring the
 *    baseline would silently discard their work along with the agent's. A
 *    revert that cannot tell those apart is not a safe operation.
 *
 * `lastSeen` is updated on every edit; the baseline is not. They answer
 * different questions and the asymmetry is the point.
 *
 * ## No `vscode` import
 *
 * Deliberate, like `identity.ts`, `acknowledgement.ts`, `remedy.ts` and
 * `verify.ts`. Anything living in `controller.ts` cannot be unit-tested, and a
 * mutation of a line there passes every test in this package.
 */

export interface ChangedFile {
  /** Workspace-relative path, as the patch reported it. */
  readonly path: string;
  /** Content before this session's FIRST edit of the file. */
  readonly baseline: string;
  /** False when the agent created it, so reverting means deleting. */
  readonly existedBefore: boolean;
  /** Content as the agent last left it, for detecting edits since. */
  readonly lastSeen: string;
}

interface Entry {
  baseline: string;
  existedBefore: boolean;
  lastSeen: string;
}

export class SessionChanges {
  private readonly entries = new Map<string, Entry>();

  /**
   * Record `baseline` for `path`, unless this session already has one.
   *
   * Returns `true` when it stored a new baseline. A caller uses that to avoid
   * reconstructing a baseline it is about to discard.
   */
  record(path: string, baseline: string, existedBefore: boolean, lastSeen: string): boolean {
    const existing = this.entries.get(path);
    if (existing) {
      // The baseline is fixed at first sight; what the agent last wrote is
      // not. Updating only the second is what keeps a session diff a session
      // diff while keeping the revert check current.
      existing.lastSeen = lastSeen;
      return false;
    }
    this.entries.set(path, { baseline, existedBefore, lastSeen });
    return true;
  }

  /** Whether this session has already seen `path`. */
  has(path: string): boolean {
    return this.entries.has(path);
  }

  /** Every file this session has changed, in the order first touched. */
  files(): ChangedFile[] {
    return [...this.entries].map(([path, entry]) => ({ path, ...entry }));
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Forget everything.
   *
   * Called when a session starts or is resumed, NOT when a turn ends: the
   * question "what did this session change" spans turns, and a developer who
   * asks three exchanges later still means all of it.
   */
  clear(): void {
    this.entries.clear();
  }
}

/** What reverting one file would do, decided before anything is written. */
export type RevertAction =
  /** Restore the baseline content. */
  | { kind: 'restore'; path: string; content: string }
  /** The agent created it; reverting removes it. */
  | { kind: 'delete'; path: string }
  /** Already matches its baseline. Nothing to do. */
  | { kind: 'unchanged'; path: string }
  /**
   * Edited since the agent last wrote it.
   *
   * Never reverted without the developer saying so explicitly, because the
   * baseline predates their edit as well as the agent's.
   */
  | { kind: 'conflict'; path: string; content: string; existedBefore: boolean };

/**
 * Decide what reverting would do, given what is on disk now.
 *
 * Pure, and separate from doing it, so the decision can be shown to someone
 * before anything is written. A revert that asks "are you sure?" without
 * saying what it will touch is a dialog people learn to click through.
 *
 * `current` is `null` when the file no longer exists.
 */
export function planRevert(file: ChangedFile, current: string | null): RevertAction {
  if (current === null) {
    // Gone already. Recreating it from a baseline would resurrect a file
    // someone deleted on purpose, which is a stranger outcome than doing
    // nothing.
    return { kind: 'unchanged', path: file.path };
  }

  if (current !== file.lastSeen) {
    return {
      kind: 'conflict',
      path: file.path,
      content: file.baseline,
      existedBefore: file.existedBefore,
    };
  }

  if (!file.existedBefore) return { kind: 'delete', path: file.path };
  if (current === file.baseline) return { kind: 'unchanged', path: file.path };
  return { kind: 'restore', path: file.path, content: file.baseline };
}

/**
 * The file operations a revert performs, so the loop can be driven in a test.
 *
 * Narrow on purpose. A wider interface would invite the test to supply a
 * whole filesystem and start proving things about `vscode.workspace.fs`,
 * which is not this code's to prove.
 */
export interface RevertFileOps {
  write(relativePath: string, content: string): Promise<void>;
  remove(relativePath: string): Promise<void>;
}

export interface RevertOutcome {
  /** How many actions were carried out. */
  undone: number;
  /** `path: reason`, one per action that failed. */
  failures: string[];
}

/**
 * Carry out a revert plan.
 *
 * One failure does not abandon the rest: a file that cannot be written
 * because something holds it open should not strand the other nine in a
 * half-undone state with no report. Failures are collected and returned, and
 * a caller that showed only `undone` would be reporting a partial success as
 * a complete one.
 *
 * `unchanged` and `conflict` actions are not passed here — the caller filters
 * them, because a conflict needs a human and an unchanged file needs nothing.
 * Passing one would be a caller bug, so this treats anything else as a no-op
 * rather than inventing a meaning for it.
 */
export async function applyRevert(
  actions: readonly RevertAction[],
  ops: RevertFileOps,
): Promise<RevertOutcome> {
  let undone = 0;
  const failures: string[] = [];

  for (const action of actions) {
    if (action.kind !== 'restore' && action.kind !== 'delete') continue;
    try {
      if (action.kind === 'delete') await ops.remove(action.path);
      else await ops.write(action.path, action.content);
      undone += 1;
    } catch (error) {
      failures.push(`${action.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { undone, failures };
}
