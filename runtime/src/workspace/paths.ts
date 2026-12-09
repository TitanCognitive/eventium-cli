/**
 * Workspace path confinement.
 *
 * Every filesystem tool resolves through here. The rules:
 *
 *  - a path is resolved against the workspace root, never against the process
 *    cwd, which the agent must not be able to move;
 *  - the resolved path must stay inside the root, checked on the *real* path so
 *    a symlink cannot point out of the workspace;
 *  - a set of secret-bearing patterns is denied outright, because `CLAUDE.md`
 *    forbids reading `.env`, `.env.*` and `secrets/**` and a convention is not
 *    an enforcement.
 *
 * The symlink check is the part that is easy to get wrong: resolving the
 * *parent* is not enough, because the final component can itself be a link.
 * We resolve the longest existing ancestor and re-attach the rest, which works
 * for a file that does not exist yet (a `write_file` to a new path) without
 * letting an existing link escape.
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';

import { WorkspaceBoundaryError } from '../errors.js';

/**
 * Files denied to every tool regardless of permission mode.
 *
 * These are matched on the workspace-relative POSIX path. The list is a floor,
 * not a policy knob: raising it is a code change and a review, which is the
 * point.
 */
export const DENIED_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env$/i,
  /(^|\/)\.env\.[^/]*$/i,
  /(^|\/)secrets(\/|$)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.pem$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.git\/config$/i,
];

/** Directories never walked by search or listing tools. */
export const DEFAULT_IGNORED_DIRECTORIES: readonly string[] = [
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'target',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'coverage',
  '.gradle',
  '.idea',
  '.tox',
  'vendor',
];

export interface ResolvedPath {
  /** Absolute path on disk. */
  absolute: string;
  /** POSIX-style path relative to the workspace root, for display and matching. */
  relative: string;
}

/** Normalise a workspace root: absolute, real, no trailing separator. */
export function normaliseRoot(root: string): string {
  const absolute = path.resolve(root);
  try {
    return path.resolve(realpathSync.native(absolute));
  } catch {
    // The root may not exist yet in a test; fall back to the lexical form
    // rather than failing, since containment is still checked below.
    return absolute;
  }
}

/**
 * Resolve `candidate` inside `root`, or throw {@link WorkspaceBoundaryError}.
 *
 * `candidate` may be workspace-relative or absolute. An absolute path is
 * accepted only when it already lies inside the root — that keeps copy-pasted
 * absolute paths usable without opening an escape.
 */
export function resolveInWorkspace(root: string, candidate: string): ResolvedPath {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    throw new WorkspaceBoundaryError('A path is required.');
  }
  if (candidate.includes('\0')) {
    throw new WorkspaceBoundaryError('A path may not contain a NUL byte.');
  }

  const normalisedRoot = normaliseRoot(root);
  const absolute = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(normalisedRoot, candidate);

  assertInside(normalisedRoot, absolute, candidate);

  // Re-check after following links on the longest existing ancestor, so an
  // existing symlink in the chain cannot land us outside the root.
  const real = realpathOfLongestExistingAncestor(absolute);
  assertInside(normalisedRoot, real, candidate);

  const relative = toPosix(path.relative(normalisedRoot, absolute));
  assertNotDenied(relative);

  return { absolute, relative };
}

function assertInside(root: string, target: string, original: string): void {
  if (target === root) return;
  const relative = path.relative(root, target);
  if (relative === '' ) return;
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new WorkspaceBoundaryError(
      `Path escapes the workspace: ${original}. The agent may only touch files under the workspace root.`,
    );
  }
}

function assertNotDenied(relative: string): void {
  for (const pattern of DENIED_PATH_PATTERNS) {
    if (pattern.test(relative)) {
      throw new WorkspaceBoundaryError(
        `Refusing to touch ${relative}: it matches a protected secret-bearing path.`,
      );
    }
  }
}

/**
 * Resolve links on the longest prefix of `absolute` that exists, then re-attach
 * the non-existent tail. Lets a write to a brand-new file be checked without
 * pretending the file is already there.
 */
function realpathOfLongestExistingAncestor(absolute: string): string {
  const parts: string[] = [];
  let current = absolute;

  for (let depth = 0; depth < 256; depth += 1) {
    try {
      const real = realpathSync.native(current);
      return parts.length === 0 ? real : path.join(real, ...parts.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      parts.push(path.basename(current));
      current = parent;
    }
  }
  return absolute;
}

export function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

/** Whether a workspace-relative path lies in an ignored directory. */
export function isIgnoredPath(
  relative: string,
  ignored: readonly string[] = DEFAULT_IGNORED_DIRECTORIES,
): boolean {
  const segments = relative.split('/');
  return segments.some((segment) => ignored.includes(segment));
}

/** Whether a workspace-relative path is denied outright. */
export function isDeniedPath(relative: string): boolean {
  return DENIED_PATH_PATTERNS.some((pattern) => pattern.test(relative));
}
