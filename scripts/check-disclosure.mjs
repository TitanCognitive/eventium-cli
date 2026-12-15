#!/usr/bin/env node
// Shared pre-publish disclosure gate for the npm packages
// (@eventium/cli, @eventium/agent-runtime). Each package invokes it from its own
// prepublishOnly as `node ../scripts/check-disclosure.mjs`; npm sets the cwd to
// the publishing package, which is how one script serves both.
//
// It reproduces exactly what npm would publish for the current package (the
// dry-run file list, copied into an isolated tree -- no `tar`, whose Windows/GNU
// variants mishandle C:\ paths), scans it with artifact_disclosure_scan.py
// (--subject=artifact), and FAILS CLOSED: a missing scanner, a missing python, a
// failed self-test, or any finding all block the publish. An artifact that
// cannot be verified is not a clean artifact; if only one
// safety property is wired, it should be that one.
//
// The scanner is a vendored, byte-exact copy of the canonical tool, kept in
// a `ci/` directory -- OUTSIDE the npm `files` list and OUTSIDE the public export
// ({runtime,cli,scripts}) -- because the scanner's own body carries the
// detection vocabulary and must never reach a public artifact.

import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)); // scripts/
const PKG_ROOT = process.cwd(); // the publishing package (npm sets cwd)
// --vsix: scan what the VS Code .vsix would contain (vsce ls) instead of the
// npm tarball (npm pack). The vscode extension is not an npm publishable.
const VSIX = process.argv.includes('--vsix');
const SCANNER_DIR = resolve(HERE, '..', 'ci', 'disclosure'); // ci/disclosure
const SCANNER = join(SCANNER_DIR, 'artifact_disclosure_scan.py');
const PROVENANCE = join(SCANNER_DIR, 'PROVENANCE.json');

function die(msg) {
  console.error(`\n[disclosure-gate] BLOCKED: ${msg}`);
  console.error('[disclosure-gate] An unverifiable artifact is not a clean artifact. Publish refused.\n');
  process.exit(1);
}

// Identify the package; fail closed if cwd is not a package root.
let pkgName;
try {
  pkgName = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).name || 'unknown';
} catch {
  die(`no readable package.json in ${PKG_ROOT} -- run this from the package being published`);
}

if (!existsSync(SCANNER)) {
  die(`scanner not found at ${SCANNER} -- a publish must not proceed without the disclosure gate`);
}

// Print the vendored scanner's provenance -- and ENFORCE it against the file
// that is about to run.
//
// This block used to print `p.source_sha256` straight out of PROVENANCE.json
// and never hash the scanner. That is a transcription, not a measurement, and
// the two came apart: PROVENANCE recorded one hash while the scanner on disk
// had another, so every run printed an attestation for a version it was not
// executing. The stale scanner then passed an artifact the recorded one
// catches. A provenance line nothing checks is decorative, and worse than
// absent, because it reads as verification.
//
// So: hash the bytes we are about to execute, print THAT, and fail closed on
// disagreement. A publish is not allowed to proceed on an instrument whose
// identity cannot be established.
const scannerSha = createHash('sha256').update(readFileSync(SCANNER)).digest('hex');
if (existsSync(PROVENANCE)) {
  let recorded = null;
  try {
    const p = JSON.parse(readFileSync(PROVENANCE, 'utf8'));
    recorded = p.source_sha256 || null;
    console.error(
      `[disclosure-gate] ${pkgName}: scanner ${p.tool} measured_sha256=${scannerSha} ` +
        `vendored_at=${p.vendored_at} (owner: ${p.owner})`,
    );
  } catch {
    die('PROVENANCE.json is present but could not be parsed -- the scanner identity is unverifiable');
  }
  if (!recorded) {
    die('PROVENANCE.json records no source_sha256 -- the scanner identity is unverifiable');
  }
  if (recorded !== scannerSha) {
    die(
      `scanner DRIFT: PROVENANCE.json records ${recorded} but the file that would run hashes ` +
        `${scannerSha}. Re-pull the canonical scanner, or correct PROVENANCE if this copy is ` +
        'intended. A gate cannot vouch for an instrument it cannot identify.',
    );
  }
} else {
  die('no PROVENANCE.json beside the scanner -- the scanner identity is unverifiable');
}

// Resolve a python interpreter; fail closed if none is available.
let python = null;
for (const cand of ['python3', 'python']) {
  const r = spawnSync(cand, ['--version'], { stdio: 'ignore' });
  if (!r.error && r.status === 0) {
    python = cand;
    break;
  }
}
if (!python) {
  die('no python interpreter (python3/python) available to run the disclosure scanner');
}

const work = mkdtempSync(join(tmpdir(), 'ev-disclosure-'));
try {
  // Reproduce exactly the files the publisher would ship for THIS package, in an
  // isolated tree, then scan those bytes. For an npm package that is `npm pack
  // --dry-run`; for the VS Code extension it is `vsce ls` (respects
  // .vscodeignore). Both give a file list without producing the artifact, so no
  // archive tool is involved (tar's Windows/GNU variant mishandles C:\ paths).
  // execSync runs through a shell, which resolves `npm`/`npx` (and their .cmd
  // shims on Windows, where execFile refuses to spawn a .cmd directly).
  let files;
  if (VSIX) {
    try {
      const out = execSync('npx --yes @vscode/vsce@3.2.1 ls', {
        cwd: PKG_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // vsce ls prints one relative path per line; keep only lines that name a
      // real file, which drops any header or warning noise.
      files = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && existsSync(join(PKG_ROOT, l)));
    } catch (e) {
      die(`vsce ls failed (is the extension built?): ${e.message}`);
    }
  } else {
    try {
      const dry = execSync('npm pack --dry-run --json', {
        cwd: PKG_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      files = JSON.parse(dry)[0].files.map((f) => f.path);
    } catch (e) {
      die(`npm pack --dry-run failed (is dist/ built?): ${e.message}`);
    }
  }
  if (!files || files.length === 0) {
    die('the packager reported no files to publish');
  }

  const pkgDir = join(work, 'package');
  let copied = 0;
  for (const rel of files) {
    const dstF = join(pkgDir, rel);
    try {
      mkdirSync(dirname(dstF), { recursive: true });
      copyFileSync(join(PKG_ROOT, rel), dstF);
      copied += 1;
    } catch (e) {
      die(`could not stage ${rel} for scanning: ${e.message}`);
    }
  }
  // Defense in depth against a vacuous pass: a scan of an EMPTY tree must never
  // read as clean. The scanner now enforces files_scanned > 0
  // itself, but the gate refuses to rely on that -- an empty stage is a fault,
  // not a clean artifact.
  if (copied === 0) {
    die('no files were staged for scanning -- refusing to pass an empty artifact');
  }

  // Scan. The scanner runs its own fail-closed self-test first.
  const scan = spawnSync(python, [SCANNER, '--subject=artifact', pkgDir], { encoding: 'utf8' });
  if (scan.stdout) process.stderr.write(scan.stdout);
  if (scan.stderr) process.stderr.write(scan.stderr);
  if (scan.error) {
    die(`the scanner failed to execute: ${scan.error.message}`);
  }
  if (scan.status !== 0) {
    die(
      `scanner exited ${scan.status} -- a disclosure was found in the packed artifact, ` +
        'OR the instrument failed its own self-test. Read the scan output above.',
    );
  }
  console.error(`[disclosure-gate] PASS: ${pkgName} carries no detected internal disclosure.`);
} finally {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}
