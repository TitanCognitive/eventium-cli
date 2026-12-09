/**
 * Unified diff generation and multi-file patch modelling.
 *
 * Self-contained on purpose: the runtime ships into a CLI and a VS Code
 * extension, and a diff library is not worth a native dependency or a supply
 * chain in a tool that reviews code changes.
 *
 * The algorithm is a Myers-style LCS over lines with a size guard. Above the
 * guard we fall back to a whole-file replacement hunk, which is honest — a
 * 200k-line diff is not reviewable anyway — rather than hanging.
 */

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface FileDiff {
  path: string;
  /** `add` when the file did not exist, `delete` when it will not. */
  kind: 'add' | 'modify' | 'delete';
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  /** True when the fallback whole-file hunk was used. */
  truncated: boolean;
}

export interface MultiFilePatch {
  files: FileDiff[];
  additions: number;
  deletions: number;
}

const MAX_DIFF_CELLS = 4_000_000;

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  // A trailing newline produces a final empty element that is not a line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Build a unified diff for one file. `contextLines` defaults to 3, like git. */
export function diffFile(
  path: string,
  before: string | null,
  after: string | null,
  contextLines = 3,
): FileDiff {
  const kind: FileDiff['kind'] = before === null ? 'add' : after === null ? 'delete' : 'modify';
  const oldLines = splitLines(before ?? '');
  const newLines = splitLines(after ?? '');

  if (oldLines.length * newLines.length > MAX_DIFF_CELLS) {
    const hunk: DiffHunk = {
      oldStart: oldLines.length === 0 ? 0 : 1,
      oldLines: oldLines.length,
      newStart: newLines.length === 0 ? 0 : 1,
      newLines: newLines.length,
      lines: [
        ...oldLines.map((line) => `-${line}`),
        ...newLines.map((line) => `+${line}`),
      ],
    };
    return {
      path,
      kind,
      hunks: [hunk],
      additions: newLines.length,
      deletions: oldLines.length,
      truncated: true,
    };
  }

  const ops = diffLines(oldLines, newLines);
  const hunks = groupIntoHunks(ops, contextLines);

  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.kind === 'add') additions += 1;
    else if (op.kind === 'remove') deletions += 1;
  }

  return { path, kind, hunks, additions, deletions, truncated: false };
}

export function renderUnifiedDiff(diff: FileDiff): string {
  const oldLabel = diff.kind === 'add' ? '/dev/null' : `a/${diff.path}`;
  const newLabel = diff.kind === 'delete' ? '/dev/null' : `b/${diff.path}`;
  const out: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const hunk of diff.hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    out.push(...hunk.lines);
  }
  return out.join('\n');
}

export function renderPatch(patch: MultiFilePatch): string {
  return patch.files.map((file) => renderUnifiedDiff(file)).join('\n');
}

export function summarisePatch(patch: MultiFilePatch): string {
  if (patch.files.length === 0) return 'no changes';
  const parts = patch.files.map(
    (file) => `${file.path} (+${file.additions} −${file.deletions})`,
  );
  return `${patch.files.length} file${patch.files.length === 1 ? '' : 's'}: ${parts.join(', ')}`;
}

export function buildPatch(files: FileDiff[]): MultiFilePatch {
  return {
    files,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}

// ---------------------------------------------------------------------------
// LCS diff
// ---------------------------------------------------------------------------

type DiffOp =
  | { kind: 'equal'; oldIndex: number; newIndex: number; line: string }
  | { kind: 'remove'; oldIndex: number; line: string }
  | { kind: 'add'; newIndex: number; line: string };

function diffLines(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  // Trim the common prefix and suffix first: in a real edit this reduces the
  // LCS table to the changed region, which is what makes this fast enough.
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);

  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index += 1) {
    ops.push({ kind: 'equal', oldIndex: index, newIndex: index, line: oldLines[index]! });
  }

  ops.push(...lcsOps(oldMiddle, newMiddle, prefix));

  for (let index = 0; index < suffix; index += 1) {
    const oldIndex = oldLines.length - suffix + index;
    const newIndex = newLines.length - suffix + index;
    ops.push({ kind: 'equal', oldIndex, newIndex, line: oldLines[oldIndex]! });
  }

  return ops;
}

function lcsOps(oldLines: readonly string[], newLines: readonly string[], offset: number): DiffOp[] {
  const rows = oldLines.length;
  const columns = newLines.length;

  if (rows === 0 && columns === 0) return [];
  if (rows === 0) {
    return newLines.map((line, index) => ({
      kind: 'add' as const,
      newIndex: offset + index,
      line,
    }));
  }
  if (columns === 0) {
    return oldLines.map((line, index) => ({
      kind: 'remove' as const,
      oldIndex: offset + index,
      line,
    }));
  }

  // table[i][j] = LCS length of oldLines[i:] and newLines[j:]
  const table: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    const row = table[i]!;
    const next = table[i + 1]!;
    for (let j = columns - 1; j >= 0; j -= 1) {
      row[j] = oldLines[i] === newLines[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: 'equal', oldIndex: offset + i, newIndex: offset + j, line: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      ops.push({ kind: 'remove', oldIndex: offset + i, line: oldLines[i]! });
      i += 1;
    } else {
      ops.push({ kind: 'add', newIndex: offset + j, line: newLines[j]! });
      j += 1;
    }
  }
  while (i < rows) {
    ops.push({ kind: 'remove', oldIndex: offset + i, line: oldLines[i]! });
    i += 1;
  }
  while (j < columns) {
    ops.push({ kind: 'add', newIndex: offset + j, line: newLines[j]! });
    j += 1;
  }
  return ops;
}

function groupIntoHunks(ops: readonly DiffOp[], contextLines: number): DiffHunk[] {
  const changedIndices: number[] = [];
  ops.forEach((op, index) => {
    if (op.kind !== 'equal') changedIndices.push(index);
  });
  if (changedIndices.length === 0) return [];

  // Merge change clusters that are within 2*context of each other.
  const ranges: { start: number; end: number }[] = [];
  for (const index of changedIndices) {
    const start = Math.max(0, index - contextLines);
    const end = Math.min(ops.length - 1, index + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  return ranges.map((range) => {
    const slice = ops.slice(range.start, range.end + 1);
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;
    const lines: string[] = [];

    for (const op of slice) {
      switch (op.kind) {
        case 'equal':
          if (oldStart === 0) oldStart = op.oldIndex + 1;
          if (newStart === 0) newStart = op.newIndex + 1;
          oldCount += 1;
          newCount += 1;
          lines.push(` ${op.line}`);
          break;
        case 'remove':
          if (oldStart === 0) oldStart = op.oldIndex + 1;
          oldCount += 1;
          lines.push(`-${op.line}`);
          break;
        case 'add':
          if (newStart === 0) newStart = op.newIndex + 1;
          newCount += 1;
          lines.push(`+${op.line}`);
          break;
      }
    }

    return {
      oldStart: oldCount === 0 ? 0 : oldStart,
      oldLines: oldCount,
      newStart: newCount === 0 ? 0 : newStart,
      newLines: newCount,
      lines,
    };
  });
}
