/**
 * Write a file atomically: to a temporary file beside it, then rename over it.
 *
 * Two hazards, both measured or latent on Windows:
 *
 * - The RENAME can fail transiently with EPERM, EACCES or EBUSY while another
 *   process briefly holds the target -- an antivirus scan, the search indexer,
 *   a backup agent. It surfaced as a failed session checkpoint in a clean
 *   candidate build (2026-12-24: `EPERM: operation not permitted, rename
 *   ...meta.json.<pid>.<ms>.tmp -> meta.json`), which fails the run that was
 *   saving. The same transient is why widely used Node file libraries retry
 *   renames on Windows. Retried here, briefly and boundedly.
 * - The temporary NAME was `<file>.<pid>.<ms>.tmp` (or a fixed `.tmp`), so two
 *   writes of one file in the same millisecond shared a temporary file. It now
 *   carries a random part.
 *
 * Anything else, and a transient that outlasts the retries, is thrown, and the
 * temporary file is removed rather than left behind.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';

const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** About 1.5 s in total, then the error is the caller's. */
const DELAYS_MS = [10, 20, 40, 80, 160, 320, 640];

export interface AtomicWriteOptions {
  readonly mode?: number;
  /** Injected in tests. */
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function writeFileAtomic(file: string, content: string, options: AtomicWriteOptions = {}): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const rename = options.rename ?? ((from, to) => fs.rename(from, to));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  await fs.writeFile(temporary, content, { encoding: 'utf8', mode: options.mode ?? 0o600 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== undefined && TRANSIENT.has(code) && attempt < DELAYS_MS.length) {
        await sleep(DELAYS_MS[attempt]!);
        continue;
      }
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}
