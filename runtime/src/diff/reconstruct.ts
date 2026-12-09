/**
 * Rebuilding the pre-change text of a file from its diff.
 *
 * Kept free of any `vscode` import so it can be tested without an extension
 * host -- this is the piece most likely to be subtly wrong, and a function
 * that can only be exercised by launching an editor is a function that stops
 * being exercised.
 *
 * The runtime hands the extension a patch rather than the original file, so
 * the previous contents are reconstructed from the hunks instead of re-read
 * from disk. Re-reading would race the agent's next edit and produce a diff
 * against the wrong baseline, which is worse than no diff: it looks correct.
 *
 * **Known limitation.** A line-based diff cannot record whether a file ended
 * with a newline — `splitLines` drops the trailing empty element, so `a\nb`
 * and `a\nb\n` produce identical hunks. Where the "after" side still exists
 * the trailing newline is carried through from it and the round trip is exact.
 * Where it does not — a deleted file, whose every line comes from the hunks —
 * the reconstructed text has no trailing newline even if the original did.
 * That is a one-character difference in the left-hand pane of a diff for a
 * file that no longer exists, and it is recorded here rather than papered over
 * with a guess, because guessing would make the common case wrong to flatter
 * the rare one.
 */

import type { FileDiff } from './unified.js';

/**
 * Reconstruct the "before" text from a diff.
 *
 * The runtime sends the patch rather than the original file, so the previous
 * contents are rebuilt from the hunks instead of re-read from disk -- re-reading
 * would race the agent's next edit and show a diff against the wrong baseline.
 */
export function reconstructBefore(diff: FileDiff, after: string): string {
  if (diff.kind === 'add') return '';
  if (diff.hunks.length === 0) return after;

  // `''.split('\n')` is `['']`, not `[]`. Left alone, that phantom empty line
  // is copied into the result, so a file whose original had no trailing
  // newline gets one — most visibly when the patch deleted the file, where
  // `after` is empty and every line comes from the hunks. A diff that differs
  // from the real file by a trailing newline looks correct and is not.
  const afterLines = after === '' ? [] : after.split('\n');
  const result: string[] = [];
  let cursor = 0;

  for (const hunk of diff.hunks) {
    const start = Math.max(0, hunk.newStart - 1);
    while (cursor < start && cursor < afterLines.length) {
      result.push(afterLines[cursor]!);
      cursor += 1;
    }
    for (const line of hunk.lines) {
      if (line.startsWith('-')) {
        result.push(line.slice(1));
      } else if (line.startsWith(' ')) {
        result.push(line.slice(1));
        cursor += 1;
      } else if (line.startsWith('+')) {
        cursor += 1;
      }
    }
  }

  while (cursor < afterLines.length) {
    result.push(afterLines[cursor]!);
    cursor += 1;
  }

  return result.join('\n');
}
