/**
 * Repository exploration: glob by filename, grep by content.
 *
 * Implemented in-process rather than by shelling out to ripgrep or fd. Those
 * tools are not on this machine's PATH (checked), they are not on a typical
 * developer's either, and a search tool that works only when an optional binary
 * happens to be installed would make the agent's competence a lottery. The
 * traversal is bounded by result count, file size and directory ignore rules,
 * which is what keeps it fast enough without an index.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { Tool, ToolContext, ToolResult } from '../types.js';
import {
  DEFAULT_IGNORED_DIRECTORIES,
  isDeniedPath,
  resolveInWorkspace,
  toPosix,
} from '../workspace/paths.js';

const MAX_RESULTS = 100;
const MAX_FILE_BYTES = 2_000_000;
const MAX_SCANNED_FILES = 20_000;

interface WalkOptions {
  root: string;
  signal: AbortSignal;
  onFile: (relative: string, absolute: string) => Promise<boolean | void>;
}

/** Depth-first walk honouring the ignore list and cancellation. */
async function walk(options: WalkOptions): Promise<void> {
  const stack: { absolute: string; relative: string }[] = [{ absolute: options.root, relative: '' }];
  let scanned = 0;

  while (stack.length > 0) {
    if (options.signal.aborted) return;
    const current = stack.pop()!;
    let dirents;
    try {
      dirents = await fs.readdir(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (options.signal.aborted) return;
      const relative = current.relative === '' ? dirent.name : `${current.relative}/${dirent.name}`;
      const absolute = path.join(current.absolute, dirent.name);

      if (dirent.isDirectory()) {
        if (DEFAULT_IGNORED_DIRECTORIES.includes(dirent.name)) continue;
        stack.push({ absolute, relative });
        continue;
      }
      if (!dirent.isFile()) continue;
      if (isDeniedPath(relative)) continue;

      scanned += 1;
      if (scanned > MAX_SCANNED_FILES) return;

      const stop = await options.onFile(relative, absolute);
      if (stop === true) return;
    }
  }
}

/**
 * Translate a glob to a regular expression over POSIX-style relative paths.
 *
 * `**` crosses separators, `*` and `?` do not, and a brace list `{a,b}`
 * expands. Written out rather than taken from a dependency so the semantics
 * are the ones documented here, and the same matcher is used by the permission
 * rules.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = '';
  let index = 0;

  while (index < pattern.length) {
    const char = pattern[index]!;

    if (char === '{') {
      const close = pattern.indexOf('}', index);
      if (close !== -1) {
        const alternatives = pattern
          .slice(index + 1, close)
          .split(',')
          .map((entry) => escapeLiteral(entry));
        source += `(?:${alternatives.join('|')})`;
        index = close + 1;
        continue;
      }
    }

    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 2;
        if (pattern[index] === '/') {
          // `**/` matches zero or more leading directories.
          source += '(?:[^/]*\\/)*';
          index += 1;
        } else {
          source += '.*';
        }
        continue;
      }
      source += '[^/]*';
      index += 1;
      continue;
    }

    if (char === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }

    source += escapeLiteral(char);
    index += 1;
  }

  return new RegExp(`^${source}$`);
}

function escapeLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const globSearchTool: Tool = {
  name: 'glob_search',
  description:
    'Find files by path pattern, e.g. "src/**/*.ts" or "**/{test,tests}/**". Returns workspace-relative ' +
    'paths, most recently modified first. Build and dependency directories are skipped.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob over workspace-relative paths.' },
      path: { type: 'string', description: 'Subdirectory to search. Defaults to the workspace root.' },
    },
    required: ['pattern'],
  },
  describe(input) {
    return `glob ${String(input.pattern ?? '?')}`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const pattern = String(input.pattern);
    const base = resolveInWorkspace(ctx.workspaceRoot, String(input.path ?? '.'));
    const matcher = globToRegExp(pattern);

    const matches: { relative: string; mtimeMs: number }[] = [];
    await walk({
      root: base.absolute,
      signal: ctx.signal,
      onFile: async (relative, absolute) => {
        const candidate = base.relative === '' ? relative : `${base.relative}/${relative}`;
        if (!matcher.test(candidate) && !matcher.test(relative)) return;
        try {
          const stat = await fs.stat(absolute);
          matches.push({ relative: candidate, mtimeMs: stat.mtimeMs });
        } catch {
          matches.push({ relative: candidate, mtimeMs: 0 });
        }
        return matches.length >= MAX_RESULTS * 4;
      },
    });

    matches.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const shown = matches.slice(0, MAX_RESULTS);

    if (shown.length === 0) {
      return { output: `No files matched ${pattern}.` };
    }
    const note =
      matches.length > shown.length ? `\n[${matches.length} matches, showing ${shown.length}]` : '';
    return {
      output: shown.map((entry) => entry.relative).join('\n') + note,
      detail: { matched: matches.length, shown: shown.length },
    };
  },
};

export const grepSearchTool: Tool = {
  name: 'grep_search',
  description:
    'Search file contents with a JavaScript regular expression. Returns matching lines with their file and ' +
    'line number. Narrow the search with include when you know the file type — it is much faster.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'Subdirectory to search. Defaults to the workspace root.' },
      include: { type: 'string', description: 'Glob limiting which files are searched, e.g. "**/*.py".' },
      case_sensitive: { type: 'boolean', description: 'Defaults to false.' },
      context_lines: { type: 'integer', description: 'Lines of context around each match, 0-5. Defaults to 0.' },
    },
    required: ['pattern'],
  },
  describe(input) {
    return `grep /${String(input.pattern ?? '?')}/`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const patternSource = String(input.pattern);
    const base = resolveInWorkspace(ctx.workspaceRoot, String(input.path ?? '.'));
    const includeMatcher = input.include ? globToRegExp(String(input.include)) : undefined;
    const contextLines = Math.min(5, Math.max(0, Number(input.context_lines ?? 0)));

    let regex: RegExp;
    try {
      regex = new RegExp(patternSource, Boolean(input.case_sensitive) ? '' : 'i');
    } catch (error) {
      return {
        output: `Invalid regular expression: ${(error as Error).message}`,
        isError: true,
      };
    }

    const results: string[] = [];
    let matchCount = 0;
    let filesWithMatches = 0;

    await walk({
      root: base.absolute,
      signal: ctx.signal,
      onFile: async (relative, absolute) => {
        const candidate = base.relative === '' ? relative : `${base.relative}/${relative}`;
        if (includeMatcher && !includeMatcher.test(candidate) && !includeMatcher.test(relative)) return;

        let stat;
        try {
          stat = await fs.stat(absolute);
        } catch {
          return;
        }
        if (stat.size > MAX_FILE_BYTES) return;

        let buffer: Buffer;
        try {
          buffer = await fs.readFile(absolute);
        } catch {
          return;
        }
        if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) return;

        const lines = buffer.toString('utf8').split('\n');
        let fileHasMatch = false;

        for (let index = 0; index < lines.length; index += 1) {
          if (!regex.test(lines[index]!)) continue;
          fileHasMatch = true;
          matchCount += 1;

          if (contextLines === 0) {
            results.push(`${candidate}:${index + 1}: ${lines[index]!.trimEnd()}`);
          } else {
            const from = Math.max(0, index - contextLines);
            const to = Math.min(lines.length - 1, index + contextLines);
            results.push(`${candidate}:${index + 1}:`);
            for (let cursor = from; cursor <= to; cursor += 1) {
              const marker = cursor === index ? '>' : ' ';
              results.push(`  ${marker} ${String(cursor + 1).padStart(5)} ${lines[cursor]!.trimEnd()}`);
            }
          }

          if (results.length >= MAX_RESULTS * (contextLines === 0 ? 1 : contextLines * 2 + 2)) break;
        }

        if (fileHasMatch) filesWithMatches += 1;
        return results.length >= MAX_RESULTS * (contextLines === 0 ? 1 : contextLines * 2 + 2);
      },
    });

    if (matchCount === 0) {
      return { output: `No matches for /${patternSource}/.` };
    }

    return {
      output:
        `${matchCount} match${matchCount === 1 ? '' : 'es'} in ${filesWithMatches} file${
          filesWithMatches === 1 ? '' : 's'
        }:\n` + results.join('\n'),
      detail: { matches: matchCount, files: filesWithMatches },
    };
  },
};

export const searchTools: readonly Tool[] = [globSearchTool, grepSearchTool];

export { toPosix };
