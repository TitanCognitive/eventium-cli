/**
 * The terminal brand surface, which had no test at all.
 *
 * `brand.ts` makes two claims in prose that nothing checked: that every mark
 * row is the same visible width, and that `--ascii` produces characters every
 * terminal font has. Both are the kind of claim that stays true until someone
 * edits a string literal, and neither failure is visible from a passing
 * build — a mark half a column out still compiles.
 *
 * Written when the mark changed from the Eventium cube to the Apex A, because
 * changing an untested drawing is how a misaligned one ships.
 */

import { describe, expect, it } from 'vitest';

import { GLYPHS, banner, compactMark, glyphs, rule } from '../src/ui/brand.js';
import { visibleLength } from '../src/ui/terminal.js';

/** No colour, so a test measures text rather than escape codes. */
const plain = {
  bold: (text: string) => text,
  faint: (text: string) => text,
  dim: (text: string) => text,
  accent: (text: string) => text,
  warn: (text: string) => text,
  danger: (text: string) => text,
} as unknown as Parameters<typeof banner>[0];

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function markRows(options: { ascii: boolean }): string[] {
  // The mark is the leading run of each banner line, before the two-space
  // gutter that separates it from the text. Taken from the rendered banner
  // rather than from the module's private constants, so this measures what a
  // developer actually sees.
  return banner(plain, { version: '0.1.0', width: 80, ascii: options.ascii })
    .split('\n')
    .map((line) => line.slice(2, 2 + 7));
}

describe('the Apex mark', () => {
  it('draws every row at the same visible width, in both variants', () => {
    for (const ascii of [false, true]) {
      const rows = markRows({ ascii });

      // A denominator. Four rows is the mark; one or zero would make the
      // width comparison below trivially true.
      expect(rows, `ascii=${ascii}`).toHaveLength(4);

      const widths = new Set(rows.map((row) => visibleLength(row)));
      expect(widths, `ascii=${ascii} rows are ragged: ${JSON.stringify(rows)}`).toHaveProperty(
        'size',
        1,
      );
      expect([...widths][0]).toBe(7);
    }
  });

  it('is recognisably an A: legs diverge, and the crossbar sits between them', () => {
    // The geometric claim the comment makes, rather than "it looks right".
    // At the crossbar row the legs are inboard; one row down they have moved
    // outward to the edges. If someone flattens the mark into a box, the
    // divergence disappears and this fails.
    const rows = markRows({ ascii: true });
    expect(rows).toHaveLength(4);
    // Indexed with `??` rather than destructured: `tsc --strict` types a
    // destructured element as possibly undefined, and `npm test` typechecks
    // before vitest runs — so the destructured version passed the suite and
    // failed the build.
    const crossbar = rows[2] ?? '';
    const baseline = rows[3] ?? '';

    expect(crossbar.indexOf('/')).toBe(1);
    expect(crossbar.lastIndexOf('\\')).toBe(5);
    expect(crossbar.slice(2, 5)).toBe('---');

    expect(baseline.indexOf('/')).toBe(0);
    expect(baseline.lastIndexOf('\\')).toBe(6);

    // Strictly outboard of the crossbar row, which is what "diverge" means.
    expect(baseline.indexOf('/')).toBeLessThan(crossbar.indexOf('/'));
    expect(baseline.lastIndexOf('\\')).toBeGreaterThan(crossbar.lastIndexOf('\\'));
  });

  it('carries the Apex wordmark, not the bare platform name', () => {
    const text = banner(plain, { version: '0.1.0', width: 80 });
    expect(text).toContain('EVENTIUM APEX');
    expect(text).toContain('v0.1.0');
  });
});

describe('--ascii really is ASCII', () => {
  it('emits nothing outside printable ASCII anywhere in the banner', () => {
    // THE ACTUAL FAILURE MODE of an ascii flag: not that it is missing, but
    // that one element forgot to switch. A box-drawing character surviving
    // into the ascii path renders as a replacement square on the consoles the
    // flag exists for.
    const text = banner(plain, { version: '0.1.0', width: 80, ascii: true });
    for (const line of text.split('\n')) {
      expect(PRINTABLE_ASCII.test(line), `non-ASCII in: ${JSON.stringify(line)}`).toBe(true);
    }
  });

  it('covers the activity glyphs too, which are a separate set', () => {
    const ascii = glyphs(true);

    // A denominator: an empty glyph set would pass the loop below over
    // nothing, and `GLYPHS.ascii` is an object literal that could lose
    // entries without anything noticing.
    const entries = Object.entries(ascii);
    expect(entries.length).toBeGreaterThanOrEqual(4);

    for (const [name, value] of entries) {
      expect(PRINTABLE_ASCII.test(String(value)), `glyph ${name} is not ASCII`).toBe(true);
    }

    // And the control: the unicode set must NOT be pure ASCII, or this test
    // would pass for a build where the two sets had been made identical and
    // the flag did nothing.
    const unicode = Object.values(GLYPHS.unicode).map(String).join('');
    expect(PRINTABLE_ASCII.test(unicode)).toBe(false);
  });

  it('does not offer an ascii switch it would ignore', () => {
    // `compactMark` draws `/\` in every mode, so its signature no longer
    // takes `ascii`. Asserted because the tempting edit is to accept the
    // option for symmetry and quietly not consult it.
    expect(compactMark(plain, { version: '0.1.0' })).toContain('/\\');
    expect(PRINTABLE_ASCII.test(compactMark(plain, { version: '0.1.0' }))).toBe(true);
  });
});

describe('rule', () => {
  it('fills the width it is given, with and without a label', () => {
    expect(visibleLength(rule(plain, 20))).toBe(20);
    expect(visibleLength(rule(plain, 20, 'activity'))).toBe(20);
  });

  it('truncates a label wider than the rule instead of overflowing', () => {
    // `Math.max(0, …)` in the old implementation showed this had been
    // considered, and it solved a different problem: it stopped `repeat`
    // throwing on a negative count, while the LINE still ran past `width` and
    // wrapped. Asserted at the exact width now, not `>=`, because `>=` is
    // satisfied by the overflow it is meant to catch.
    for (const width of [4, 8, 12, 30]) {
      const wide = rule(plain, width, 'a very long section label indeed');
      expect(visibleLength(wide), `width=${width}`).toBe(width);
      expect(wide.split('\n')).toHaveLength(1);
    }
  });

  it('agrees with itself: a labelled rule is the same width as a bare one', () => {
    // The disagreement that found the bug. Same function, same argument, two
    // answers — `eventium agents` drew two columns shorter than
    // `eventium chat` on the same terminal.
    for (const width of [20, 40, 80]) {
      expect(visibleLength(rule(plain, width, 'tools')), `width=${width}`).toBe(
        visibleLength(rule(plain, width)),
      );
    }
  });
});
