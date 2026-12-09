/**
 * Cursor ids are compared as integers of arbitrary size, never as doubles.
 *
 * ## The two measured facts
 *
 * **The cursor fails open.** `_after_cursor` (`api/v1.py:3834`) returns events
 * after a *known* id and, on an **unknown** id, returns the whole list with no
 * signal. Pinned by a test at the deployed ref, so it is a deliberate contract.
 * This client is therefore the only de-duplication in the path.
 *
 * **The id grammar exceeds the safe integer range.** Phase 2 measured it as
 * `0|[1-9][0-9]{0,18}` — up to 19 digits — against a `MAX_SAFE_INTEGER` of 16.
 * The vectors below were measured on this runtime before the module was
 * written, which is why they are asserted rather than described.
 */

import { describe, expect, it } from 'vitest';
import { StreamDedup, compareCursorIds, isCursorId } from '../src/cursor.js';

/** Distinct ids that are EQUAL once coerced to a double. */
const UNSAFE_A = '9007199254740993';
const UNSAFE_B = '9007199254740992';
/** The 19-digit ceiling the grammar allows. */
const CEILING = '9999999999999999999';

describe('the precision trap, asserted so the fix cannot regress quietly', () => {
  it('confirms Number() really does collapse two distinct ids', () => {
    // THE PREMISE. If this ever stops being true the module is solving a
    // problem that no longer exists, and this file should say so loudly rather
    // than keep passing.
    expect(UNSAFE_A).not.toBe(UNSAFE_B);
    expect(Number(UNSAFE_A)).toBe(Number(UNSAFE_B));
    expect(String(Number(CEILING))).not.toBe(CEILING);
  });

  it('orders them correctly anyway', () => {
    // The whole point: distinct as text, equal as doubles, ordered correctly
    // here.
    expect(compareCursorIds(UNSAFE_A, UNSAFE_B)).toBe(1);
    expect(compareCursorIds(UNSAFE_B, UNSAFE_A)).toBe(-1);
    expect(compareCursorIds(UNSAFE_A, UNSAFE_A)).toBe(0);
    expect(compareCursorIds('0', CEILING)).toBe(-1);
  });

  it('never coerces an id to number anywhere in the module', () => {
    // Structural, because a single coercion reintroduces the whole defect and
    // no behavioural test over small ids would notice.
    //
    // Scanned with COMMENTS STRIPPED. The first version matched the module own
    // docstring, which quotes the coercion in order to explain the trap -- the
    // third time tonight that recording a bug tripped the guard against it.
    // The fix generalises: a guard on code must read code.
    const code = stripComments(readSource());
    expect(code).toContain('BigInt(');
    expect(code).not.toMatch(/\bNumber\s*\(/);
    expect(code).not.toMatch(/parseInt|parseFloat/);
    // And the stripper must not have eaten everything, or this is vacuous.
    expect(code).toContain('export function compareCursorIds');
  });

  it('accepts exactly the grammar the server accepts', () => {
    for (const good of ['0', '1', '42', UNSAFE_A, CEILING]) {
      expect(isCursorId(good), good).toBe(true);
    }
    // Leading zeros, signs, decimals, 20 digits and whitespace are all
    // ContractError territory on the server, so they must not be offered as a
    // cursor: a REJECTED cursor becomes an UNKNOWN one, and an unknown cursor
    // fails open and replays everything.
    for (const bad of ['', '00', '01', '-1', '1.0', ' 1', '1 ', 'abc', '1'.repeat(20)]) {
      expect(isCursorId(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('absorbing a fail-open replay', () => {
  it('advances on new ids and reports the cursor to resume from', () => {
    const dedup = new StreamDedup();
    expect(dedup.cursor).toBeUndefined();
    expect(dedup.offer('1')).toBe('new');
    expect(dedup.offer('2')).toBe('new');
    expect(dedup.offer('3')).toBe('new');
    expect(dedup.cursor).toBe('3');
  });

  it('drops the whole re-delivered history, which is the actual scenario', () => {
    // An unknown cursor returns everything. Without this the agent loop would
    // process every event twice.
    const dedup = new StreamDedup();
    for (const id of ['1', '2', '3', '4', '5']) expect(dedup.offer(id)).toBe('new');
    for (const id of ['1', '2', '3', '4', '5']) expect(dedup.offer(id)).toBe('duplicate');
    expect(dedup.cursor).toBe('5');
  });

  it('REPORTS an out-of-order id instead of silently dropping it', () => {
    // De-dup by high-water mark is only correct while ids arrive in order.
    // Rather than assume that, an id at/below the mark that was never recorded
    // is handed back. Silent data loss is worse than a visible duplicate, and
    // this is the one case where the two are indistinguishable from here.
    const dedup = new StreamDedup(2); // tiny window, so the mark rolls past
    expect(dedup.offer('10')).toBe('new');
    expect(dedup.offer('11')).toBe('new');
    expect(dedup.offer('12')).toBe('new');
    // '10' has fallen out of the recent window and sits below the mark.
    expect(dedup.offer('10')).toBe('out-of-order');
  });

  it('refuses an id the server would reject, rather than passing it back as a cursor', () => {
    const dedup = new StreamDedup();
    expect(dedup.offer('00')).toBe('unusable');
    expect(dedup.offer(undefined)).toBe('unusable');
    expect(dedup.offer(7)).toBe('unusable'); // a number, not the text form
    // And none of that moved the cursor, which would have produced an id the
    // server never issued.
    expect(dedup.cursor).toBeUndefined();
  });

  it('dedups correctly across the unsafe-integer boundary', () => {
    // The two failures compounding: a dedup built on Number() would call these
    // the same event and drop a real one.
    const dedup = new StreamDedup();
    expect(dedup.offer(UNSAFE_B)).toBe('new');
    expect(dedup.offer(UNSAFE_A)).toBe('new');
    expect(dedup.cursor).toBe(UNSAFE_A);
    expect(dedup.offer(UNSAFE_B)).toBe('duplicate');
  });

  it('keeps memory bounded without losing the mark', () => {
    const dedup = new StreamDedup(4);
    for (let n = 1; n <= 50; n += 1) expect(dedup.offer(String(n))).toBe('new');
    expect(dedup.cursor).toBe('50');
    // Recent ids are still recognised as duplicates.
    expect(dedup.offer('50')).toBe('duplicate');
    expect(dedup.offer('49')).toBe('duplicate');
  });
});

/** Source with block and line comments removed, so a guard on code reads code. */
function stripComments(source: string): string {
  // No escaped newline anywhere: `.` already excludes newlines in JS, and the
  // earlier version wrote a real line break into the regex.
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
}

function readSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('node:fs').readFileSync(
    new URL('../src/cursor.ts', import.meta.url),
    'utf8',
  ) as string;
}
