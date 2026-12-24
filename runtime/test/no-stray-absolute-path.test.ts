/**
 * GUARD: no stray absolute filesystem-path literal in a test file.
 *
 * A test that reads a fixture through a HARDCODED absolute path -- a Windows
 * drive path like c:/Users/... or a sibling-checkout path -- ENOENTs on every
 * host but the one the path names, CI included, and is invisible to the author,
 * who runs on exactly that host. Two such literals (v1-contract-fixtures.test.ts
 * and project-sessions-fetch.test.ts) were the host-independent half of a
 * node-suites red; both now resolve the fixture RELATIVE to the test file via
 * fileURLToPath(import.meta.url). This guard keeps the class from returning.
 *
 * Detector: a Windows DRIVE-LETTER path -- a single letter at a word boundary,
 * a colon, then a slash or backslash (C:\ or C:/). The \b is load-bearing: it
 * excludes URL schemes (https://, http://), whose letter-before-colon is never
 * at a word boundary, so they do not false-positive.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const DEVTOOLS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SELF = path.resolve(fileURLToPath(import.meta.url));
const DRIVE_LETTER = /\b[A-Za-z]:[\\/]/;

/**
 * Files where a drive-letter literal is the SUBJECT, not a mistake: tests whose
 * purpose is Windows path handling. Exempt by file, each with its reason -- an
 * exemption that lives in a regex is invisible; one that lives in a named list
 * has to be argued for. Keep it short.
 */
const ALLOWLIST = new Map<string, string>([
  ['runtime/test/portable.test.ts', 'asserts a Windows workspaceRoot is stripped from a portable session core'],
  ['cli/test/config-render.test.ts', 'renders a config whose workspaceRoot is a Windows path'],
  ['runtime/test/security.test.ts', 'checks resolveInWorkspace rejects an absolute Windows path escape'],
  ['runtime/test/exec-unc-cwd.test.ts', 'classifies drive vs UNC cwd for the shell relocation guard; the drive path is a non-filesystem test input'],
  ['runtime/test/attachments.test.ts', 'parses the shapes Windows terminals paste when a file is dropped; the drive paths are non-filesystem test inputs'],
]);

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
      out.push(...testFiles(full));
    } else if (ent.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file: string) => path.relative(DEVTOOLS, file).split(path.sep).join('/');

describe('no stray absolute-path literal in a test file', () => {
  it('detector fires on a drive path and NOT on a URL (positive + negative control)', () => {
    // Positive: the two shapes the bug took.
    expect(DRIVE_LETTER.test('readFileSync("c:/Users/x/f.json")')).toBe(true);
    expect(DRIVE_LETTER.test("workspaceRoot: 'C:\\\\Users\\\\dev'")).toBe(true);
    // Negative: URLs and relative resolution must not trip it.
    expect(DRIVE_LETTER.test("fetch('https://api.eventium.ai/x')")).toBe(false);
    expect(DRIVE_LETTER.test("baseUrl: 'http://127.0.0.1:9'")).toBe(false);
    expect(DRIVE_LETTER.test("path.resolve(here, '..', 'fixtures.json')")).toBe(false);
  });

  it('no non-allowlisted test file hardcodes a drive-letter path', () => {
    const offenders: string[] = [];
    for (const file of testFiles(DEVTOOLS)) {
      if (path.resolve(file) === SELF) continue;
      if (ALLOWLIST.has(rel(file))) continue;
      readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (DRIVE_LETTER.test(line)) offenders.push(`${rel(file)}:${i + 1}  ${line.trim().slice(0, 100)}`);
      });
    }
    expect(
      offenders,
      `resolve fixtures RELATIVE to the test file (fileURLToPath(import.meta.url)); do not hardcode an absolute path:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('every allowlist entry still exists and still contains a drive path (no stale exemptions)', () => {
    for (const [entry, reason] of ALLOWLIST) {
      const content = readFileSync(path.join(DEVTOOLS, entry), 'utf8');
      expect(
        DRIVE_LETTER.test(content),
        `allowlist entry ${entry} (${reason}) no longer contains a drive path -- remove the exemption`,
      ).toBe(true);
    }
  });
});
