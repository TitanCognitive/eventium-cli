/**
 * Atomic writes survive the Windows rename transient, and never share a
 * temporary file. The transient was measured in a clean candidate build
 * (2026-12-24): EPERM renaming a session's meta.json, which failed the run.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writeFileAtomic } from '../src/util/atomic-write.js';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-atomic-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const fail = (code: string) => Object.assign(new Error(code), { code });
const leftovers = async () => (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));

describe('writeFileAtomic', () => {
  it('retries a transient rename failure and then succeeds', async () => {
    const file = path.join(dir, 'meta.json');
    let calls = 0;
    const slept: number[] = [];
    await writeFileAtomic(file, '{"ok":true}', {
      rename: async (from, to) => {
        calls += 1;
        if (calls <= 2) throw fail(calls === 1 ? 'EPERM' : 'EBUSY');
        await fs.rename(from, to);
      },
      sleep: async (ms) => void slept.push(ms),
    });
    expect(await fs.readFile(file, 'utf8')).toBe('{"ok":true}');
    expect(calls).toBe(3);
    expect(slept).toEqual([10, 20]);
    expect(await leftovers()).toEqual([]);
  });

  it('gives up after a bounded number of attempts, throws, and leaves no temporary file', async () => {
    const file = path.join(dir, 'meta.json');
    let calls = 0;
    await expect(
      writeFileAtomic(file, 'x', { rename: async () => void (calls += 1, (() => { throw fail('EPERM'); })()), sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(calls).toBe(8); // one attempt plus seven retries
    expect(await leftovers()).toEqual([]);
  });

  it('does not retry an error that is not transient', async () => {
    let calls = 0;
    await expect(
      writeFileAtomic(path.join(dir, 'f'), 'x', { rename: async () => void (calls += 1, (() => { throw fail('ENOENT'); })()), sleep: async () => {} }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toBe(1);
  });

  it('parallel writes of one file each use their own temporary file', async () => {
    const file = path.join(dir, 'checkpoint.json');
    const writes = Array.from({ length: 25 }, (_, i) => writeFileAtomic(file, `{"n":${i}}`));
    await Promise.all(writes);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).n).toBeGreaterThanOrEqual(0);
    expect(await leftovers()).toEqual([]);
  });
});
