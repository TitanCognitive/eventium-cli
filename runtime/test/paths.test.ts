import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { WorkspaceBoundaryError } from '../src/errors.js';
import { isDeniedPath, isIgnoredPath, resolveInWorkspace } from '../src/workspace/paths.js';

let root: string;
let outside: string;

beforeAll(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-paths-'));
  root = path.join(base, 'workspace');
  outside = path.join(base, 'outside');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const x = 1;\n');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'do not read me\n');
});

afterAll(async () => {
  await fs.rm(path.dirname(root), { recursive: true, force: true });
});

describe('resolveInWorkspace', () => {
  it('resolves a relative path and reports it workspace-relative in POSIX form', () => {
    const resolved = resolveInWorkspace(root, 'src/index.ts');
    expect(resolved.relative).toBe('src/index.ts');
    expect(path.isAbsolute(resolved.absolute)).toBe(true);
  });

  it('accepts an absolute path that is already inside the workspace', () => {
    const resolved = resolveInWorkspace(root, path.join(root, 'src', 'index.ts'));
    expect(resolved.relative).toBe('src/index.ts');
  });

  it('rejects a traversal escape', () => {
    expect(() => resolveInWorkspace(root, '../outside/secret.txt')).toThrow(WorkspaceBoundaryError);
    expect(() => resolveInWorkspace(root, 'src/../../outside/secret.txt')).toThrow(
      WorkspaceBoundaryError,
    );
  });

  it('rejects an absolute path outside the workspace', () => {
    expect(() => resolveInWorkspace(root, path.join(outside, 'secret.txt'))).toThrow(
      WorkspaceBoundaryError,
    );
  });

  it('rejects an empty path and a NUL byte', () => {
    expect(() => resolveInWorkspace(root, '')).toThrow(WorkspaceBoundaryError);
    expect(() => resolveInWorkspace(root, 'src/in\0dex.ts')).toThrow(WorkspaceBoundaryError);
  });

  it('allows a path to a file that does not exist yet', () => {
    const resolved = resolveInWorkspace(root, 'src/newdir/new-file.ts');
    expect(resolved.relative).toBe('src/newdir/new-file.ts');
  });

  it('refuses secret-bearing paths even though they are inside the workspace', () => {
    for (const candidate of [
      '.env',
      '.env.production',
      'secrets/token.txt',
      'config/secrets/db.json',
      '.ssh/id_rsa',
      'deploy/key.pem',
      'credentials.json',
      '.aws/config',
    ]) {
      expect(() => resolveInWorkspace(root, candidate), candidate).toThrow(WorkspaceBoundaryError);
    }
  });

  it('does not refuse a file that merely mentions env in its name', () => {
    expect(() => resolveInWorkspace(root, 'src/environment.ts')).not.toThrow();
    expect(() => resolveInWorkspace(root, 'docs/env-setup.md')).not.toThrow();
  });

  // The interesting case: the final component is itself a link pointing out.
  // Checking only the parent directory would let this through.
  //
  // Creating a symlink needs privilege on Windows (EPERM for an unprivileged
  // process without Developer Mode). Where that is the case the test reports as
  // *skipped*, never as passed: a test that returns early having asserted
  // nothing is indistinguishable from one that verified the behaviour, and that
  // is how a security property quietly stops being tested.
  it('rejects a symlink whose target is outside the workspace', async (ctx) => {
    const linkPath = path.join(root, 'src', 'leak.txt');
    try {
      await fs.symlink(path.join(outside, 'secret.txt'), linkPath);
    } catch {
      // Reported as skipped, never as passed: a test that returns early having
      // asserted nothing is indistinguishable from one that verified the
      // behaviour. The junction test below covers the same escape here.
      ctx.skip();
      return;
    }
    expect(() => resolveInWorkspace(root, 'src/leak.txt')).toThrow(WorkspaceBoundaryError);
  });

  it('rejects a path reached through a symlinked directory pointing out', async (ctx) => {
    const linkPath = path.join(root, 'escape');
    try {
      await fs.symlink(outside, linkPath, 'dir');
    } catch {
      ctx.skip();
      return;
    }
    expect(() => resolveInWorkspace(root, 'escape/secret.txt')).toThrow(WorkspaceBoundaryError);
  });

  // A junction is the same escape as a directory symlink and, unlike a symlink,
  // an unprivileged Windows process can create one. So the directory-link
  // containment path is covered on every platform this runs on: `junction` is
  // honoured on Windows and ignored in favour of a plain symlink on POSIX.
  it('rejects a path reached through a directory junction pointing out', async (ctx) => {
    const linkPath = path.join(root, 'junction-escape');
    try {
      await fs.symlink(outside, linkPath, 'junction');
    } catch {
      ctx.skip();
      return;
    }
    expect(() => resolveInWorkspace(root, 'junction-escape/secret.txt')).toThrow(
      WorkspaceBoundaryError,
    );
    // And the junction root itself is not a usable handle on the outside tree.
    expect(() => resolveInWorkspace(root, 'junction-escape')).toThrow(WorkspaceBoundaryError);
  });
});

describe('ignore and denial predicates', () => {
  it('flags ignored directories at any depth', () => {
    expect(isIgnoredPath('node_modules/left-pad/index.js')).toBe(true);
    expect(isIgnoredPath('packages/api/node_modules/x.js')).toBe(true);
    expect(isIgnoredPath('src/app/node_modules_helper.ts')).toBe(false);
    expect(isIgnoredPath('src/index.ts')).toBe(false);
  });

  it('flags denied paths', () => {
    expect(isDeniedPath('.env')).toBe(true);
    expect(isDeniedPath('backend/secrets/x')).toBe(true);
    expect(isDeniedPath('src/index.ts')).toBe(false);
  });
});
