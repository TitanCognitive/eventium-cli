/**
 * Persist what a session found, so an undo can outlive the process.
 *
 * ## Why not the checkpoint
 *
 * A checkpoint is rewritten every turn. Putting file contents in one
 * multiplies session storage by turn count for no benefit — a baseline is
 * captured once, at first touch, and never changes afterwards. A twenty-turn
 * session touching ten 50 KB files would write 10 MB to say the same thing
 * twenty times.
 *
 * So: a sidecar directory beside the checkpoint, one file per baseline,
 * written once. Cost is bounded by the number of DISTINCT files the session
 * changed, which is also the only number a developer cares about when they
 * ask what it did.
 *
 * ## Why the CLI needs this and the extension does not
 *
 * The extension is a long-lived process and holds the record in memory. The
 * CLI is one-shot: `eventium exec "..."` exits, and an in-memory record dies
 * with it. Without a sidecar, `eventium undo` could only ever undo something
 * that happened inside a single invocation, which is not what anyone means by
 * undo.
 *
 * ## Content-addressed names, not escaped paths
 *
 * A workspace path can contain anything the filesystem allows, including
 * characters that are legal in one place and not another, and `..`. Escaping
 * it into a filename is a sanitiser, and a sanitiser is a thing to get wrong.
 * The name is a hash; the path lives inside the file, where it is data rather
 * than instruction.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { ChangedFile } from './changes.js';

/** One persisted baseline. The shape on disk, versioned. */
interface BaselineRecord {
  version: 1;
  path: string;
  baseline: string;
  existedBefore: boolean;
  lastSeen: string;
}

/** Where a session's baselines live, beside its checkpoint. */
export function baselineDirectory(sessionDirectory: string): string {
  return path.join(sessionDirectory, 'baselines');
}

function recordName(relativePath: string): string {
  return `${createHash('sha256').update(relativePath, 'utf8').digest('hex').slice(0, 32)}.json`;
}

/**
 * Write a baseline, or update only the `lastSeen` of one already stored.
 *
 * The same first-wins rule as the in-memory record, enforced here too rather
 * than assumed of the caller: a second process appending to the same session
 * must not overwrite what the first one found.
 */
export async function saveBaseline(
  sessionDirectory: string,
  file: ChangedFile,
): Promise<void> {
  const directory = baselineDirectory(sessionDirectory);
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, recordName(file.path));

  let record: BaselineRecord = { version: 1, ...file };
  try {
    const existing = JSON.parse(await fs.readFile(target, 'utf8')) as BaselineRecord;
    // Keep the original baseline; only what the agent last wrote moves.
    record = { ...existing, lastSeen: file.lastSeen };
  } catch {
    // Not stored yet, or unreadable. Either way this is the first record we
    // can stand behind, and overwriting an unreadable one loses nothing.
  }

  // Written through a temporary file: a half-written baseline is worse than
  // an absent one, because an undo would restore a truncated file and report
  // success.
  const temporary = `${target}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(temporary, target);
}

/**
 * Every baseline stored for a session, oldest first.
 *
 * A record that will not parse is SKIPPED rather than throwing: one corrupt
 * sidecar must not make the other nine un-undoable. It is also not silently
 * counted as success anywhere — it simply is not in the list, so nothing
 * claims to have reverted it.
 */
export async function loadBaselines(sessionDirectory: string): Promise<ChangedFile[]> {
  const directory = baselineDirectory(sessionDirectory);

  let names: string[];
  try {
    names = (await fs.readdir(directory)).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }

  const records: { file: ChangedFile; at: number }[] = [];
  for (const name of names) {
    const target = path.join(directory, name);
    try {
      const [raw, stat] = await Promise.all([fs.readFile(target, 'utf8'), fs.stat(target)]);
      const record = JSON.parse(raw) as BaselineRecord;
      if (record.version !== 1 || typeof record.path !== 'string') continue;
      records.push({
        at: stat.birthtimeMs || stat.mtimeMs,
        file: {
          path: record.path,
          baseline: record.baseline,
          existedBefore: record.existedBefore,
          lastSeen: record.lastSeen,
        },
      });
    } catch {
      // Skipped, deliberately. See the note above.
    }
  }

  return records.sort((left, right) => left.at - right.at).map((entry) => entry.file);
}

/** Forget a session's baselines, after they have been applied. */
export async function clearBaselines(sessionDirectory: string): Promise<void> {
  await fs.rm(baselineDirectory(sessionDirectory), { recursive: true, force: true });
}
