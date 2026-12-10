#!/usr/bin/env node
// Pre-publish gate: no source comment may reach a published bundle.
//
// Comments are written for the people maintaining this code. They quote
// measurements, name the places a behaviour was read from, and record why an
// approach was rejected -- all of which is useful in the repository and none of
// which is part of the public interface of a downloaded package. A bundler that
// keeps them turns every development note into published text.
//
// This gate asserts a structural property rather than scanning for particular
// words:
//
//     a published bundle contains no source comments.
//
// The distinction matters. A list of forbidden terms is only ever as wide as
// the imagination of whoever last edited it, and it has to be widened again
// every time someone writes a note in a form nobody anticipated. "No comment
// survives the build" needs no vocabulary, so it stays true however next
// month's note is phrased.
//
// The producer-side fix is `minifyWhitespace` in the package tsup config, which
// is the only esbuild option that removes comments -- esbuild strips them only
// when minifying, and `legalComments: 'none'` does not do it, because ordinary
// comments are not legal comments. This gate checks that the fix is in effect
// in the bytes actually being published: a configured build and a built
// artifact are two different claims, and only the second one is what a
// developer downloads.
//
// Two residuals are legitimate and must not fail the gate, both found by
// looking at a real bundle rather than by guessing:
//   - "/**" inside a string literal, from a glob such as "src/**/*.ts";
//   - the trailing "//# sourceMappingURL=" pragma that esbuild emits.
// So the test is "/**" followed by whitespace, which is how a JSDoc block
// actually opens, and a newline followed by "//" that is not that pragma.
//
// Fails closed: an unreadable file, a missing dist/, or any finding blocks the
// publish. It runs a self-test first, including a positive control -- a fixture
// that does carry a comment must be detected, or the instrument is not
// measuring anything and the gate refuses rather than passing vacuously.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const NL = String.fromCharCode(10);
const PKG_ROOT = process.cwd();

function die(msg) {
  console.error(NL + '[comment-gate] BLOCKED: ' + msg);
  console.error('[comment-gate] A bundle that may carry source comments is not publishable.' + NL);
  process.exit(1);
}

// Real JSDoc openers: "/**" followed by whitespace.
function countJsdocOpeners(text) {
  let n = 0;
  let i = text.indexOf('/**');
  while (i >= 0) {
    const next = text.charAt(i + 3);
    if (next === NL || next === ' ' || next === '\t' || next === String.fromCharCode(13)) n += 1;
    i = text.indexOf('/**', i + 1);
  }
  return n;
}

// Line comments: a newline followed by "//", excluding the sourcemap pragma.
function countLineComments(text) {
  let n = 0;
  const needle = NL + '//';
  let i = text.indexOf(needle);
  while (i >= 0) {
    if (text.charAt(i + 3) !== '#') n += 1;
    i = text.indexOf(needle, i + 1);
  }
  return n;
}

// --- self-test, with a positive control. A gate that cannot fail cannot pass. ---
const DIRTY = 'const a=1;' + NL + '/** A note. */' + NL + '//' + ' a line note' + NL;
const CLEAN = 'const a=1;var g="src/**/*.ts";' + NL + '//# sourceMappingURL=x.map' + NL;
if (countJsdocOpeners(DIRTY) !== 1 || countLineComments(DIRTY) !== 1) {
  die('self-test FAILED: the instrument did not detect a comment in a fixture that has one. ' +
      'Detected jsdoc=' + countJsdocOpeners(DIRTY) + ' line=' + countLineComments(DIRTY) + ', expected 1 and 1.');
}
if (countJsdocOpeners(CLEAN) !== 0 || countLineComments(CLEAN) !== 0) {
  die('self-test FAILED: the instrument flagged a fixture whose only "/**" is a glob and whose ' +
      'only "//" is the sourcemap pragma. It would block every clean publish.');
}

let pkgName = 'unknown';
try {
  pkgName = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).name || 'unknown';
} catch {
  die('no readable package.json in ' + PKG_ROOT + ' -- run this from the package being published');
}

const distDir = join(PKG_ROOT, 'dist');
if (!existsSync(distDir)) {
  die('no dist/ in ' + PKG_ROOT + ' -- nothing to verify, so nothing may be published');
}

const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p);
    else if (entry.endsWith('.js') || entry.endsWith('.cjs') || entry.endsWith('.mjs')) files.push(p);
  }
}
walk(distDir);

if (files.length === 0) {
  die('dist/ contains no JavaScript -- the gate had no subject, which is not a pass');
}

let findings = 0;
for (const f of files) {
  let text;
  try {
    text = readFileSync(f, 'utf8');
  } catch (e) {
    die('could not read ' + f + ': ' + e.message);
  }
  const j = countJsdocOpeners(text);
  const l = countLineComments(text);
  console.error('[comment-gate] ' + f.slice(PKG_ROOT.length + 1) + ': jsdoc-openers=' + j + ' line-comments=' + l);
  findings += j + l;
}

if (findings > 0) {
  die(pkgName + ' would publish ' + findings + ' source comment(s) inside its bundle. ' +
      'Set minifyWhitespace in the package tsup config -- it is the only esbuild option that ' +
      'removes comments -- then rebuild and re-run.');
}

console.error('[comment-gate] PASS: ' + pkgName + ' publishes ' + files.length +
              ' bundle file(s), none carrying a source comment.');
