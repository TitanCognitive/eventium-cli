/**
 * Filesystem tools: read, write, edit, multi-file patch, list.
 *
 * Every path goes through `resolveInWorkspace`, so confinement and the
 * secret-path denial are enforced in one place rather than per tool. Each
 * mutating tool returns the unified diff of what it did in `detail`, which is
 * what lets the CLI render a reviewable diff and VS Code open a native one
 * without re-reading the file and racing the agent.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { buildPatch, diffFile, renderUnifiedDiff, summarisePatch } from '../diff/unified.js';
import type { FileDiff } from '../diff/unified.js';
import type { Tool, ToolContext, ToolResult } from '../types.js';
import { DEFAULT_IGNORED_DIRECTORIES, isIgnoredPath, resolveInWorkspace } from '../workspace/paths.js';

/** Files larger than this are not read whole; the model gets a slice. */
const MAX_READ_BYTES = 400_000;
const DEFAULT_READ_LIMIT = 2_000;

async function readTextIfExists(absolute: string): Promise<string | null> {
  try {
    return await fs.readFile(absolute, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'ENOENT'
  );
}

function looksBinary(buffer: Buffer): boolean {
  // A NUL in the first 8 KiB is the pragmatic test every editor uses.
  const window = buffer.subarray(0, Math.min(buffer.length, 8192));
  return window.includes(0);
}

export const readFileTool: Tool = {
  name: 'read_file',
  description:
    'Read a UTF-8 text file from the workspace. Returns numbered lines so later edits can cite them. ' +
    'Use offset and limit for a large file rather than reading it whole.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Workspace-relative path to the file.' },
      offset: { type: 'integer', description: '1-based first line to return. Defaults to 1.' },
      limit: { type: 'integer', description: `Maximum lines to return. Defaults to ${DEFAULT_READ_LIMIT}.` },
    },
    required: ['path'],
  },
  describe(input) {
    return `read ${String(input.path ?? '?')}`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInWorkspace(ctx.workspaceRoot, String(input.path));
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(target.absolute);
    } catch (error) {
      if (isNotFound(error)) {
        return { output: `No such file: ${target.relative}`, isError: true };
      }
      throw error;
    }

    if (looksBinary(buffer)) {
      return {
        output: `${target.relative} is a binary file (${buffer.length} bytes); it was not read as text.`,
        isError: true,
      };
    }

    const truncatedBytes = buffer.length > MAX_READ_BYTES;
    const text = buffer.subarray(0, MAX_READ_BYTES).toString('utf8');
    const allLines = text.split('\n');
    const offset = Math.max(1, Number(input.offset ?? 1));
    const limit = Math.max(1, Number(input.limit ?? DEFAULT_READ_LIMIT));
    const slice = allLines.slice(offset - 1, offset - 1 + limit);

    const numbered = slice
      .map((line, index) => `${String(offset + index).padStart(6)}\t${line}`)
      .join('\n');

    const notes: string[] = [];
    if (offset > 1 || slice.length < allLines.length) {
      notes.push(`showing lines ${offset}-${offset + slice.length - 1} of ${allLines.length}`);
    }
    if (truncatedBytes) notes.push(`file truncated at ${MAX_READ_BYTES} bytes`);

    const header = notes.length > 0 ? `[${target.relative}: ${notes.join('; ')}]\n` : '';
    ctx.audit('file.read', { path: target.relative, bytes: buffer.length });

    return {
      output: header + numbered,
      detail: { path: target.relative, totalLines: allLines.length },
    };
  },
};

export const writeFileTool: Tool = {
  name: 'write_file',
  description:
    'Create a file, or replace an existing file entirely. Prefer edit_file for a targeted change: ' +
    'a whole-file rewrite loses unrelated edits and produces an unreviewable diff.',
  risk: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Workspace-relative path to write.' },
      content: { type: 'string', description: 'Full new file contents.' },
    },
    required: ['path', 'content'],
  },
  describe(input) {
    return `write ${String(input.path ?? '?')}`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInWorkspace(ctx.workspaceRoot, String(input.path));
    const content = String(input.content);
    const before = await readTextIfExists(target.absolute);

    await fs.mkdir(path.dirname(target.absolute), { recursive: true });
    await fs.writeFile(target.absolute, content, 'utf8');

    const diff = diffFile(target.relative, before, content);
    ctx.audit('file.write', {
      path: target.relative,
      created: before === null,
      additions: diff.additions,
      deletions: diff.deletions,
    });

    return {
      output:
        `${before === null ? 'Created' : 'Replaced'} ${target.relative} ` +
        `(+${diff.additions} −${diff.deletions}).`,
      detail: { patch: buildPatch([diff]), diffText: renderUnifiedDiff(diff) },
    };
  },
};

export const editFileTool: Tool = {
  name: 'edit_file',
  description:
    'Replace an exact string in a file. old_string must appear exactly once unless replace_all is true, ' +
    'so an ambiguous edit fails loudly instead of changing the wrong line.',
  risk: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_string: { type: 'string', description: 'Exact text to replace, including indentation.' },
      new_string: { type: 'string', description: 'Replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence. Defaults to false.' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  describe(input) {
    return `edit ${String(input.path ?? '?')}`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInWorkspace(ctx.workspaceRoot, String(input.path));
    const oldString = String(input.old_string);
    const newString = String(input.new_string);
    const replaceAll = Boolean(input.replace_all);

    if (oldString === newString) {
      return { output: 'old_string and new_string are identical; nothing to do.', isError: true };
    }

    const before = await readTextIfExists(target.absolute);
    if (before === null) {
      return { output: `No such file: ${target.relative}`, isError: true };
    }

    const occurrences = countOccurrences(before, oldString);
    if (occurrences === 0) {
      return {
        output:
          `old_string was not found in ${target.relative}. ` +
          'Read the file and copy the exact text, including indentation.',
        isError: true,
      };
    }
    if (occurrences > 1 && !replaceAll) {
      return {
        output:
          `old_string appears ${occurrences} times in ${target.relative}. ` +
          'Include surrounding context to make it unique, or set replace_all.',
        isError: true,
      };
    }

    const after = replaceAll
      ? before.split(oldString).join(newString)
      : before.replace(oldString, newString);

    await fs.writeFile(target.absolute, after, 'utf8');

    const diff = diffFile(target.relative, before, after);
    ctx.audit('file.edit', {
      path: target.relative,
      occurrences: replaceAll ? occurrences : 1,
      additions: diff.additions,
      deletions: diff.deletions,
    });

    return {
      output:
        `Edited ${target.relative}: ${replaceAll ? `${occurrences} replacements` : '1 replacement'} ` +
        `(+${diff.additions} −${diff.deletions}).`,
      detail: { patch: buildPatch([diff]), diffText: renderUnifiedDiff(diff) },
    };
  },
};

interface PatchEdit {
  path: string;
  old_string?: string;
  new_string?: string;
  content?: string;
  delete?: boolean;
}

export const applyPatchTool: Tool = {
  name: 'apply_patch',
  description:
    'Apply several file changes as one reviewable unit. Each edit is a targeted replacement, a whole-file ' +
    'content write, or a deletion. Either every edit applies or none does, so a half-applied refactor ' +
    'cannot be left behind.',
  risk: 'write',
  inputSchema: {
    type: 'object',
    properties: {
      edits: {
        type: 'array',
        description: 'The changes to apply, in order.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            old_string: { type: 'string', description: 'Exact text to replace. Omit when writing content.' },
            new_string: { type: 'string', description: 'Replacement for old_string.' },
            content: { type: 'string', description: 'Whole new file contents.' },
            delete: { type: 'boolean', description: 'Delete the file.' },
          },
          required: ['path'],
        },
      },
    },
    required: ['edits'],
  },
  describe(input) {
    const edits = Array.isArray(input.edits) ? (input.edits as PatchEdit[]) : [];
    const paths = edits.map((edit) => String(edit?.path ?? '?'));
    return `patch ${paths.length} file${paths.length === 1 ? '' : 's'}: ${paths.slice(0, 4).join(', ')}${
      paths.length > 4 ? ', …' : ''
    }`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const edits = (input.edits as PatchEdit[]) ?? [];
    if (edits.length === 0) {
      return { output: 'No edits supplied.', isError: true };
    }

    // Stage everything in memory first. Nothing touches disk until every edit
    // is known to apply — that is what makes the patch atomic.
    const staged = new Map<string, { absolute: string; relative: string; before: string | null; after: string | null }>();

    for (const edit of edits) {
      const target = resolveInWorkspace(ctx.workspaceRoot, String(edit.path));
      const existing = staged.get(target.relative);
      const before = existing ? existing.before : await readTextIfExists(target.absolute);
      const current = existing ? existing.after : before;

      let after: string | null;
      if (edit.delete === true) {
        if (current === null) {
          return { output: `Cannot delete ${target.relative}: it does not exist.`, isError: true };
        }
        after = null;
      } else if (typeof edit.content === 'string') {
        after = edit.content;
      } else if (typeof edit.old_string === 'string') {
        if (current === null) {
          return { output: `Cannot edit ${target.relative}: it does not exist.`, isError: true };
        }
        const occurrences = countOccurrences(current, edit.old_string);
        if (occurrences === 0) {
          return {
            output: `old_string was not found in ${target.relative}; no edits were applied.`,
            isError: true,
          };
        }
        if (occurrences > 1) {
          return {
            output:
              `old_string appears ${occurrences} times in ${target.relative}; ` +
              'make it unique. No edits were applied.',
            isError: true,
          };
        }
        after = current.replace(edit.old_string, String(edit.new_string ?? ''));
      } else {
        return {
          output: `Edit for ${target.relative} needs one of old_string, content or delete.`,
          isError: true,
        };
      }

      staged.set(target.relative, { absolute: target.absolute, relative: target.relative, before, after });
    }

    const diffs: FileDiff[] = [];
    for (const entry of staged.values()) {
      if (entry.after === null) {
        await fs.rm(entry.absolute, { force: true });
      } else {
        await fs.mkdir(path.dirname(entry.absolute), { recursive: true });
        await fs.writeFile(entry.absolute, entry.after, 'utf8');
      }
      diffs.push(diffFile(entry.relative, entry.before, entry.after));
    }

    const patch = buildPatch(diffs);
    ctx.audit('file.patch', {
      files: diffs.map((diff) => diff.path),
      additions: patch.additions,
      deletions: patch.deletions,
    });

    return {
      output: `Applied patch: ${summarisePatch(patch)}.`,
      detail: { patch, diffText: diffs.map((diff) => renderUnifiedDiff(diff)).join('\n') },
    };
  },
};

export const listDirTool: Tool = {
  name: 'list_dir',
  description:
    'List a directory. Build and dependency directories are skipped. Use glob_search when you know the ' +
    'shape of the filename and grep_search when you know the contents.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Workspace-relative directory. Defaults to the workspace root.' },
      depth: { type: 'integer', description: 'How many levels to descend. Defaults to 1, maximum 4.' },
    },
  },
  describe(input) {
    return `list ${String(input.path ?? '.')}`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const requested = String(input.path ?? '.');
    const target = resolveInWorkspace(ctx.workspaceRoot, requested === '' ? '.' : requested);
    const depth = Math.min(4, Math.max(1, Number(input.depth ?? 1)));

    const lines: string[] = [];
    let entries = 0;
    const MAX_ENTRIES = 400;

    async function walk(absolute: string, relative: string, level: number): Promise<void> {
      if (level > depth || entries >= MAX_ENTRIES) return;
      let dirents;
      try {
        dirents = await fs.readdir(absolute, { withFileTypes: true });
      } catch (error) {
        if (isNotFound(error)) return;
        throw error;
      }
      dirents.sort((left, right) => {
        if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
        return left.name.localeCompare(right.name);
      });

      for (const dirent of dirents) {
        if (entries >= MAX_ENTRIES) return;
        if (DEFAULT_IGNORED_DIRECTORIES.includes(dirent.name)) continue;
        const childRelative = relative === '' ? dirent.name : `${relative}/${dirent.name}`;
        const indent = '  '.repeat(level - 1);
        if (dirent.isDirectory()) {
          lines.push(`${indent}${dirent.name}/`);
          entries += 1;
          await walk(path.join(absolute, dirent.name), childRelative, level + 1);
        } else {
          lines.push(`${indent}${dirent.name}`);
          entries += 1;
        }
      }
    }

    await walk(target.absolute, target.relative, 1);

    if (lines.length === 0) {
      return { output: `${target.relative || '.'} is empty or does not exist.` };
    }
    const truncated = entries >= MAX_ENTRIES ? `\n[truncated at ${MAX_ENTRIES} entries]` : '';
    return {
      output: `${target.relative || '.'}/\n${lines.join('\n')}${truncated}`,
      detail: { path: target.relative, entries },
    };
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

export const fileTools: readonly Tool[] = [
  readFileTool,
  writeFileTool,
  editFileTool,
  applyPatchTool,
  listDirTool,
];

export { isIgnoredPath };
