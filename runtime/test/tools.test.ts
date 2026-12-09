import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WorkspaceBoundaryError } from '../src/errors.js';
import { applyPatchTool, editFileTool, listDirTool, readFileTool, writeFileTool } from '../src/tools/fs.js';
import { globSearchTool, grepSearchTool } from '../src/tools/search.js';
import { detectProjects } from '../src/tools/tests.js';
import type { ToolContext } from '../src/types.js';

let root: string;
let audits: { event: string; data: Record<string, unknown> }[];
let progress: string[];

function context(): ToolContext {
  return {
    workspaceRoot: root,
    signal: new AbortController().signal,
    sessionId: 'test-session',
    progress: (message) => progress.push(message),
    audit: (event, data) => audits.push({ event, data }),
  };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-tools-'));
  audits = [];
  progress = [];
  await fs.mkdir(path.join(root, 'src', 'nested'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const value = 1;\nexport const other = 2;\n');
  await fs.writeFile(path.join(root, 'src', 'nested', 'deep.ts'), 'const deep = true;\n');
  await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');
  await fs.writeFile(path.join(root, 'README.md'), '# Title\n\nSome value here.\n');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('read_file', () => {
  it('returns numbered lines', async () => {
    const result = await readFileTool.run({ path: 'src/index.ts' }, context());
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain('1\texport const value = 1;');
    expect(result.output).toContain('2\texport const other = 2;');
  });

  it('honours offset and limit and says what it showed', async () => {
    const lines = Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join('\n');
    await fs.writeFile(path.join(root, 'long.txt'), lines);
    const result = await readFileTool.run({ path: 'long.txt', offset: 10, limit: 5 }, context());
    expect(result.output).toContain('showing lines 10-14 of 50');
    expect(result.output).toContain('line 10');
    expect(result.output).not.toContain('line 15');
  });

  it('reports a missing file as a tool error, not an exception', async () => {
    const result = await readFileTool.run({ path: 'nope.ts' }, context());
    expect(result.isError).toBe(true);
    expect(result.output).toContain('No such file');
  });

  it('refuses a binary file rather than returning mojibake', async () => {
    await fs.writeFile(path.join(root, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]));
    const result = await readFileTool.run({ path: 'blob.bin' }, context());
    expect(result.isError).toBe(true);
    expect(result.output).toContain('binary file');
  });

  it('refuses a secret-bearing path', async () => {
    await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n');
    await expect(readFileTool.run({ path: '.env' }, context())).rejects.toThrow(WorkspaceBoundaryError);
  });
});

describe('write_file', () => {
  it('creates a file, its parent directories, and reports the diff', async () => {
    const result = await writeFileTool.run(
      { path: 'src/created/file.ts', content: 'export const created = true;\n' },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain('Created src/created/file.ts');
    expect(await fs.readFile(path.join(root, 'src', 'created', 'file.ts'), 'utf8')).toBe(
      'export const created = true;\n',
    );
    expect(result.detail?.diffText).toContain('+export const created = true;');
    expect(audits.some((entry) => entry.event === 'file.write')).toBe(true);
  });

  it('reports a replacement with its line counts', async () => {
    const result = await writeFileTool.run(
      { path: 'src/index.ts', content: 'export const value = 9;\n' },
      context(),
    );
    expect(result.output).toContain('Replaced src/index.ts');
    expect(result.output).toContain('+1');
  });
});

describe('edit_file', () => {
  it('replaces a unique string', async () => {
    const result = await editFileTool.run(
      { path: 'src/index.ts', old_string: 'value = 1', new_string: 'value = 42' },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8')).toContain('value = 42');
  });

  it('refuses an ambiguous edit instead of changing the wrong line', async () => {
    await fs.writeFile(path.join(root, 'dup.ts'), 'const x = 1;\nconst x = 1;\n');
    const result = await editFileTool.run(
      { path: 'dup.ts', old_string: 'const x = 1;', new_string: 'const x = 2;' },
      context(),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('appears 2 times');
    // and nothing was written
    expect(await fs.readFile(path.join(root, 'dup.ts'), 'utf8')).toBe('const x = 1;\nconst x = 1;\n');
  });

  it('replaces every occurrence when asked', async () => {
    await fs.writeFile(path.join(root, 'dup.ts'), 'const x = 1;\nconst x = 1;\n');
    const result = await editFileTool.run(
      { path: 'dup.ts', old_string: 'const x = 1;', new_string: 'const x = 2;', replace_all: true },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain('2 replacements');
    expect(await fs.readFile(path.join(root, 'dup.ts'), 'utf8')).toBe('const x = 2;\nconst x = 2;\n');
  });

  it('tells the model when old_string is absent', async () => {
    const result = await editFileTool.run(
      { path: 'src/index.ts', old_string: 'not present', new_string: 'x' },
      context(),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('was not found');
  });

  it('rejects an identical replacement', async () => {
    const result = await editFileTool.run(
      { path: 'src/index.ts', old_string: 'same', new_string: 'same' },
      context(),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('identical');
  });
});

describe('apply_patch', () => {
  it('applies several edits as one unit', async () => {
    const result = await applyPatchTool.run(
      {
        edits: [
          { path: 'src/index.ts', old_string: 'value = 1', new_string: 'value = 10' },
          { path: 'src/new.ts', content: 'export const added = true;\n' },
        ],
      },
      context(),
    );
    expect(result.isError).toBeFalsy();
    expect(await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8')).toContain('value = 10');
    expect(await fs.readFile(path.join(root, 'src', 'new.ts'), 'utf8')).toContain('added');
  });

  // The property that matters: a failure in the last edit must not leave the
  // earlier ones applied.
  it('writes nothing when any edit cannot apply', async () => {
    const before = await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8');
    const result = await applyPatchTool.run(
      {
        edits: [
          { path: 'src/index.ts', old_string: 'value = 1', new_string: 'value = 10' },
          { path: 'src/nested/deep.ts', old_string: 'absent string', new_string: 'x' },
        ],
      },
      context(),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('no edits were applied');
    expect(await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8')).toBe(before);
    expect(await fs.readFile(path.join(root, 'src', 'nested', 'deep.ts'), 'utf8')).toBe('const deep = true;\n');
  });

  it('chains two edits to the same file', async () => {
    const result = await applyPatchTool.run(
      {
        edits: [
          { path: 'src/index.ts', old_string: 'value = 1', new_string: 'value = 2' },
          { path: 'src/index.ts', old_string: 'other = 2', new_string: 'other = 3' },
        ],
      },
      context(),
    );
    expect(result.isError).toBeFalsy();
    const text = await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8');
    expect(text).toContain('value = 2');
    expect(text).toContain('other = 3');
  });

  it('deletes a file', async () => {
    const result = await applyPatchTool.run(
      { edits: [{ path: 'src/nested/deep.ts', delete: true }] },
      context(),
    );
    expect(result.isError).toBeFalsy();
    await expect(fs.access(path.join(root, 'src', 'nested', 'deep.ts'))).rejects.toThrow();
  });

  it('refuses to delete a file that is not there', async () => {
    const result = await applyPatchTool.run({ edits: [{ path: 'ghost.ts', delete: true }] }, context());
    expect(result.isError).toBe(true);
  });

  it('refuses an edit with no operation', async () => {
    const result = await applyPatchTool.run({ edits: [{ path: 'src/index.ts' }] }, context());
    expect(result.isError).toBe(true);
    expect(result.output).toContain('needs one of');
  });
});

describe('list_dir', () => {
  it('lists the root and skips dependency directories', async () => {
    const result = await listDirTool.run({ path: '.' }, context());
    expect(result.output).toContain('src/');
    expect(result.output).toContain('README.md');
    expect(result.output).not.toContain('node_modules');
  });

  it('descends to the requested depth', async () => {
    const shallow = await listDirTool.run({ path: 'src', depth: 1 }, context());
    expect(shallow.output).not.toContain('deep.ts');
    const deep = await listDirTool.run({ path: 'src', depth: 2 }, context());
    expect(deep.output).toContain('deep.ts');
  });
});

describe('glob_search', () => {
  it('matches a double-star pattern', async () => {
    const result = await globSearchTool.run({ pattern: 'src/**/*.ts' }, context());
    expect(result.output).toContain('src/index.ts');
    expect(result.output).toContain('src/nested/deep.ts');
  });

  it('matches a brace alternation', async () => {
    const result = await globSearchTool.run({ pattern: '**/*.{md,ts}' }, context());
    expect(result.output).toContain('README.md');
    expect(result.output).toContain('src/index.ts');
  });

  it('does not descend into node_modules', async () => {
    const result = await globSearchTool.run({ pattern: '**/*.js' }, context());
    expect(result.output).not.toContain('node_modules');
  });

  it('says plainly when nothing matched', async () => {
    const result = await globSearchTool.run({ pattern: '**/*.rs' }, context());
    expect(result.output).toContain('No files matched');
  });
});

describe('grep_search', () => {
  it('finds matches with file and line', async () => {
    const result = await grepSearchTool.run({ pattern: 'const value' }, context());
    expect(result.output).toContain('src/index.ts:1');
  });

  it('is case-insensitive by default and case-sensitive on request', async () => {
    const insensitive = await grepSearchTool.run({ pattern: 'SOME VALUE' }, context());
    expect(insensitive.output).toContain('README.md');

    const sensitive = await grepSearchTool.run(
      { pattern: 'SOME VALUE', case_sensitive: true },
      context(),
    );
    expect(sensitive.output).toContain('No matches');
  });

  it('limits the search with include', async () => {
    const result = await grepSearchTool.run({ pattern: 'value', include: '**/*.md' }, context());
    expect(result.output).toContain('README.md');
    expect(result.output).not.toContain('src/index.ts');
  });

  it('returns context lines when asked', async () => {
    const result = await grepSearchTool.run({ pattern: 'other', context_lines: 1 }, context());
    expect(result.output).toContain('>');
    expect(result.output).toContain('export const value = 1;');
  });

  it('reports an invalid regular expression instead of throwing', async () => {
    const result = await grepSearchTool.run({ pattern: '([unclosed' }, context());
    expect(result.isError).toBe(true);
    expect(result.output).toContain('Invalid regular expression');
  });
});

describe('detectProjects', () => {
  it('detects a Node project and its scripts', async () => {
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'x', scripts: { test: 'vitest run', build: 'tsup' } }),
    );
    const projects = await detectProjects(root);
    const node = projects.find((project) => project.id === 'node');
    expect(node).toBeDefined();
    expect(node?.evidence).toBe('package.json');
    expect(node?.testCommand).toBe('npm run test');
    expect(node?.buildCommand).toBe('npm run build');
    expect(node?.lintCommand).toBeUndefined();
  });

  it('picks the runner implied by the lockfile', async () => {
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
    await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), '');
    const projects = await detectProjects(root);
    expect(projects.find((project) => project.id === 'node')?.testCommand).toBe('pnpm run test');
  });

  it('detects several project types in one repository rather than only the first', async () => {
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
    await fs.writeFile(path.join(root, 'pyproject.toml'), '[project]\nname = "x"\n');
    await fs.writeFile(path.join(root, 'go.mod'), 'module x\n');
    const ids = (await detectProjects(root)).map((project) => project.id);
    expect(ids).toContain('node');
    expect(ids).toContain('python');
    expect(ids).toContain('go');
  });

  it('returns nothing for a repository with no manifest', async () => {
    expect(await detectProjects(root)).toEqual([]);
  });
});
