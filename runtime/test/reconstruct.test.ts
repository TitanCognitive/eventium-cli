/**
 * Rebuilding the "before" side of a diff.
 *
 * This is the piece of the extension most likely to be subtly wrong, and
 * getting it wrong is worse than showing no diff at all: a diff against the
 * wrong baseline looks correct. So the property is tested the only way that
 * actually proves it — generate a real diff from a known before/after pair
 * with the runtime's own differ, throw the "before" away, rebuild it, and
 * check it came back identical.
 */

import { describe, expect, it } from 'vitest';

import { diffFile } from '../src/diff/unified.js';

import { reconstructBefore } from '../src/diff/reconstruct.js';

/** Round-trip: diff(before, after) then rebuild `before` from the diff. */
function roundTrip(before: string, after: string): string {
  return reconstructBefore(diffFile('x.ts', before, after), after);
}

describe('reconstructBefore', () => {
  it('rebuilds a single-line change', () => {
    const before = 'a\nb\nc\n';
    expect(roundTrip(before, 'a\nB\nc\n')).toBe(before);
  });

  it('rebuilds an insertion', () => {
    expect(roundTrip('a\nc\n', 'a\nb\nc\n')).toBe('a\nc\n');
  });

  it('rebuilds a deletion', () => {
    expect(roundTrip('a\nb\nc\n', 'a\nc\n')).toBe('a\nb\nc\n');
  });

  it('rebuilds changes far apart, which land in separate hunks', () => {
    const before = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n');
    const after = before.replace('line 3', 'CHANGED 3').replace('line 33', 'CHANGED 33');

    const diff = diffFile('big.ts', before, after);
    expect(diff.hunks.length).toBe(2); // the case this test exists for

    expect(reconstructBefore(diff, after)).toBe(before);
  });

  it('rebuilds adjacent changes that merge into one hunk', () => {
    const before = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n');
    const after = before.replace('line 5', 'X').replace('line 6', 'Y');
    expect(reconstructBefore(diffFile('n.ts', before, after), after)).toBe(before);
  });

  it('rebuilds a change at the very start', () => {
    const before = 'first\nsecond\nthird';
    const after = 'FIRST\nsecond\nthird';
    expect(roundTrip(before, after)).toBe(before);
  });

  it('rebuilds a change at the very end', () => {
    const before = 'first\nsecond\nthird';
    const after = 'first\nsecond\nTHIRD';
    expect(roundTrip(before, after)).toBe(before);
  });

  it('rebuilds a pure append', () => {
    expect(roundTrip('a\nb', 'a\nb\nc\nd')).toBe('a\nb');
  });

  it('rebuilds a pure prepend', () => {
    expect(roundTrip('c\nd', 'a\nb\nc\nd')).toBe('c\nd');
  });

  it('treats an added file as having had no previous contents', () => {
    const diff = diffFile('new.ts', null, 'brand new\ncontents\n');
    expect(reconstructBefore(diff, 'brand new\ncontents\n')).toBe('');
  });

  it('rebuilds every line of a deleted file', () => {
    const diff = diffFile('old.ts', 'gone\naway\n', null);
    // The "after" side of a deletion is empty, so every line comes from the
    // hunks. See the documented limitation below for the trailing newline.
    expect(reconstructBefore(diff, '')).toBe('gone\naway');
  });

  it('does not invent a trailing newline for a file that had none', () => {
    // `''.split('\n')` is `['']`. Copying that phantom line in would add a
    // newline the original never had, which is the regression this guards.
    const before = 'no trailing newline';
    expect(reconstructBefore(diffFile('x.ts', before, null), '')).toBe(before);
    expect(roundTrip('a\nb', 'a\nB')).toBe('a\nb');
  });

  // Asserting the limitation rather than the aspiration. A line diff cannot
  // record whether a file ended with a newline -- `splitLines` drops the
  // trailing empty element, so 'a\nb' and 'a\nb\n' make identical hunks. Where
  // the "after" side survives, the newline is carried through from it and the
  // round trip is exact; for a deleted file there is nothing to carry it from.
  // Pinning the real behaviour means a future change that silently starts
  // guessing shows up here.
  it('cannot recover a deleted file’s trailing newline, and does not pretend to', () => {
    const withNewline = diffFile('a.ts', 'x\ny\n', null);
    const withoutNewline = diffFile('b.ts', 'x\ny', null);

    // Identical hunks: the information is simply not in the diff.
    expect(withNewline.hunks).toEqual(withoutNewline.hunks);
    expect(reconstructBefore(withNewline, '')).toBe('x\ny');
    expect(reconstructBefore(withoutNewline, '')).toBe('x\ny');
  });

  it('returns the file unchanged when nothing changed', () => {
    const text = 'a\nb\nc\n';
    const diff = diffFile('same.ts', text, text);
    expect(diff.hunks).toHaveLength(0);
    expect(reconstructBefore(diff, text)).toBe(text);
  });

  it('survives a replacement of every line', () => {
    const before = 'one\ntwo\nthree';
    const after = 'uno\ndos\ntres';
    expect(roundTrip(before, after)).toBe(before);
  });

  it('round-trips a realistic multi-edit refactor', () => {
    const before = [
      'export function add(a: number, b: number): number {',
      '  return a - b;',
      '}',
      '',
      'export function mul(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export const VERSION = 1;',
    ].join('\n');

    const after = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export function mul(a: number, b: number): number {',
      '  return a * b;',
      '}',
      '',
      'export const VERSION = 2;',
    ].join('\n');

    expect(roundTrip(before, after)).toBe(before);
  });
});
