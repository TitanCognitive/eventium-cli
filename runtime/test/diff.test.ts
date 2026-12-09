import { describe, expect, it } from 'vitest';

import { buildPatch, diffFile, renderUnifiedDiff, splitLines, summarisePatch } from '../src/diff/unified.js';

describe('splitLines', () => {
  it('does not invent a trailing empty line', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('a\nb')).toEqual(['a', 'b']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('\n')).toEqual(['']);
  });
});

describe('diffFile', () => {
  it('reports an addition', () => {
    const diff = diffFile('new.ts', null, 'const a = 1;\nconst b = 2;\n');
    expect(diff.kind).toBe('add');
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(0);
    expect(renderUnifiedDiff(diff)).toContain('--- /dev/null');
    expect(renderUnifiedDiff(diff)).toContain('+++ b/new.ts');
  });

  it('reports a deletion', () => {
    const diff = diffFile('gone.ts', 'const a = 1;\n', null);
    expect(diff.kind).toBe('delete');
    expect(diff.deletions).toBe(1);
    expect(renderUnifiedDiff(diff)).toContain('+++ /dev/null');
  });

  it('counts a single-line change as one addition and one deletion', () => {
    const diff = diffFile('x.ts', 'a\nb\nc\n', 'a\nB\nc\n');
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
    expect(diff.hunks).toHaveLength(1);
    const text = renderUnifiedDiff(diff);
    expect(text).toContain('-b');
    expect(text).toContain('+B');
    expect(text).toContain(' a');
    expect(text).toContain(' c');
  });

  it('produces no hunks when nothing changed', () => {
    const diff = diffFile('x.ts', 'a\nb\n', 'a\nb\n');
    expect(diff.hunks).toHaveLength(0);
    expect(diff.additions).toBe(0);
    expect(diff.deletions).toBe(0);
  });

  it('emits hunk headers whose line counts match the hunk body', () => {
    const before = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n');
    const after = before.replace('line 5', 'LINE FIVE').replace('line 30', 'LINE THIRTY');
    const diff = diffFile('big.ts', before, after);

    // Two changes 25 lines apart must not merge into one hunk at 3 lines of
    // context — that is what makes a diff readable.
    expect(diff.hunks).toHaveLength(2);

    for (const hunk of diff.hunks) {
      const removed = hunk.lines.filter((line) => line.startsWith('-')).length;
      const added = hunk.lines.filter((line) => line.startsWith('+')).length;
      const context = hunk.lines.filter((line) => line.startsWith(' ')).length;
      expect(hunk.oldLines).toBe(removed + context);
      expect(hunk.newLines).toBe(added + context);
    }
  });

  it('merges nearby changes into one hunk', () => {
    const before = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n');
    const after = before.replace('line 5', 'X').replace('line 7', 'Y');
    const diff = diffFile('near.ts', before, after);
    expect(diff.hunks).toHaveLength(1);
  });

  it('handles a pure insertion in the middle', () => {
    const diff = diffFile('x.ts', 'a\nc\n', 'a\nb\nc\n');
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(0);
    expect(renderUnifiedDiff(diff)).toContain('+b');
  });

  it('falls back to a whole-file hunk rather than hanging on a huge diff', () => {
    // 2500 x 2500 lines is 6.25M cells, past the guard.
    const before = Array.from({ length: 2500 }, (_, index) => `a${index}`).join('\n');
    const after = Array.from({ length: 2500 }, (_, index) => `b${index}`).join('\n');
    const diff = diffFile('huge.ts', before, after);
    expect(diff.truncated).toBe(true);
    expect(diff.additions).toBe(2500);
    expect(diff.deletions).toBe(2500);
  });
});

describe('patch summaries', () => {
  it('summarises a multi-file patch', () => {
    const patch = buildPatch([
      diffFile('a.ts', 'x\n', 'y\n'),
      diffFile('b.ts', null, 'new\n'),
    ]);
    expect(patch.additions).toBe(2);
    expect(patch.deletions).toBe(1);
    expect(summarisePatch(patch)).toContain('2 files');
    expect(summarisePatch(patch)).toContain('a.ts');
    expect(summarisePatch(patch)).toContain('b.ts');
  });

  it('says so when there is nothing to show', () => {
    expect(summarisePatch(buildPatch([]))).toBe('no changes');
  });
});
