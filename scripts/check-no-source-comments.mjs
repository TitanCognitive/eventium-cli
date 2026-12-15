#!/usr/bin/env node
// Pre-publish gate: no source comment may reach a published bundle.
//
// Comments are written for whoever maintains this code. They quote
// measurements, name where a behaviour was read from, and record why an
// approach was rejected -- useful in the repository, and none of it part of
// the public interface of a downloaded package. A bundler that keeps them
// turns every working note into published text.
//
// So this gate asserts a property with no vocabulary in it:
//
//     a published bundle contains no source comments.
//
// A list of forbidden words is only ever as wide as the imagination of
// whoever last edited it, and has to be widened every time a note takes an
// unanticipated form. "No comment survives the build" stays true however the
// prose changes.
//
// HOW IT DETECTS THEM, and why two simpler designs were measured and dropped.
//
// Counting "/**" followed by whitespace, plus a newline followed by "//",
// misses six real shapes: a single-star /* block, /**no-space, a // trailing
// real code, a // in the first bytes of a file, and -- if the pragma test
// looks at only the first character after "//" -- any //# comment, including
// //#region. A gate enumerating comment SYNTAXES is as wide as whoever
// enumerated the syntaxes, which is the same problem one level down.
//
// Inverting it -- count every "/*" and "//" and subtract measured residuals --
// was measured on a known comment-free bundle and reported 8 findings: five
// "//" inside regex literals such as /\/\//g and of=\/dev\/, three "/*"
// inside glob strings. Those classes grow with the code, so that residual
// list needs the same upkeep as a word list.
//
// So this uses a real parser. TypeScript builds a SourceFile and its
// comment-range helpers read trivia around AST positions, so context comes
// from the parser: a regex literal, a template span and a string are never
// mistaken for a comment, and a /* */ can never be missed. Exactly ONE
// residual remains, matched on the whole "//# sourceMappingURL=" string
// rather than on a character of it -- precise, and it does not grow.
//
// The producer-side fix is `minifyWhitespace` in the package tsup config:
// esbuild removes comments only when minifying, and `legalComments: 'none'`
// does not do it, ordinary comments not being legal comments. This gate
// checks the fix is IN EFFECT in the bytes being published, because a
// configured build and a built artifact are different claims and only the
// second is what a developer downloads.
//
// Fails closed throughout: no parser, no dist/, no JavaScript in dist/, an
// unreadable file, a failed self-test or any finding all BLOCK. The self-test
// runs both directions -- nine shapes that must be detected and ten
// legitimate constructs that must not be -- so an instrument that has stopped
// detecting anything refuses rather than passing vacuously.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const PRAGMA = '//# sourceMappingURL=';
const NL = String.fromCharCode(10);
const PKG_ROOT = process.cwd();

function die(msg) {
  console.error(NL + '[comment-gate] BLOCKED: ' + msg);
  console.error('[comment-gate] A bundle that may carry source comments is not publishable.' + NL);
  process.exit(1);
}

// Resolve the parser from the PUBLISHING PACKAGE, not from this script.
//
// This script lives in the top-level scripts/, which has no node_modules of its
// own, so a bare `import('typescript')` resolves against the script's own
// location and fails -- which the fail-closed path turned into a BLOCK on a
// clean bundle rather than a false pass, but it blocked every publish.
// typescript is a devDependency of each package that runs this gate, so
// resolve it from the package root npm set as cwd.
let ts;
try {
  const req = createRequire(pathToFileURL(join(PKG_ROOT, 'package.json')).href);
  ts = (await import(pathToFileURL(req.resolve('typescript')).href)).default;
} catch (e) {
  die(
    'typescript could not be loaded from ' + PKG_ROOT + ' (' + (e.code || e.message) + '), so ' +
      'comments cannot be located by a parser. Install devDependencies before publishing. ' +
      'An unverifiable bundle is not a clean bundle.',
  );
}

function findComments(text) {
  const sf = ts.createSourceFile('a.js', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const seen = new Map();
  const add = (ranges) => {
    for (const r of ranges || []) {
      const body = text.slice(r.pos, r.end);
      if (body.startsWith(PRAGMA)) continue;
      if (!seen.has(r.pos)) seen.set(r.pos, { pos: r.pos, body });
    }
  };
  const walk = (node) => {
    add(ts.getLeadingCommentRanges(text, node.pos));
    add(ts.getTrailingCommentRanges(text, node.end));
    node.forEachChild(walk);
  };
  walk(sf);
  add(ts.getLeadingCommentRanges(text, 0));
  add(ts.getTrailingCommentRanges(text, text.length));
  return [...seen.values()].sort((a, b) => a.pos - b.pos);
}

// --- self-test, both directions. A gate that cannot fail cannot pass. ---
const PAY = 'an internal note';
const ARMS = [
  ['DETECT', 'single-star block', 'const a=1;/* ' + PAY + ' */'],
  ['DETECT', 'jsdoc no space', 'const a=1;/**' + PAY + '*/'],
  ['DETECT', 'line after code', 'const a=1; // ' + PAY],
  ['DETECT', 'line at file head', '// ' + PAY + NL + 'const a=1;'],
  ['DETECT', 'region marker', 'const a=1;' + NL + '//#region ' + PAY],
  ['DETECT', 'hash not pragma', 'const a=1;' + NL + '//# ' + PAY],
  ['DETECT', 'real jsdoc', 'const a=1;' + NL + '/** ' + PAY + ' */'],
  ['DETECT', 'real line comment', 'const a=1;' + NL + '// ' + PAY],
  ['DETECT', 'comment at file end', 'const a=1;' + NL + '/* ' + PAY + ' */' + NL],
  ['CLEAN', 'glob string', 'var g="src/**/*.ts";'],
  ['CLEAN', 'glob braces', 'var g="**/{test,tests}/**";'],
  ['CLEAN', 'sourcemap pragma', 'const a=1;' + NL + PRAGMA + 'main.js.map'],
  ['CLEAN', 'scheme-relative url', 'var u="https://example.test/x";'],
  ['CLEAN', 'regex escaped slash', 'var r=/\\//g;'],
  ['CLEAN', 'regex scheme test', 'var s=/^[a-z]+:\\/\\//i;'],
  ['CLEAN', 'regex device path', 'var p=/\\bof=\\/dev\\//;'],
  ['CLEAN', 'string holding slashes', 'if (t.startsWith("//")) return null;'],
  ['CLEAN', 'template with url', 'var u=`http://127.0.0.1:${p}/callback`;'],
  ['CLEAN', 'division chain', 'var q=a/b/c;'],
];
const failed = [];
for (const [want, name, src] of ARMS) {
  const n = findComments(src).length;
  const ok = want === 'DETECT' ? n >= 1 : n === 0;
  if (!ok) failed.push(want + ' ' + name + ' (found ' + n + ')');
}
if (failed.length) {
  die('self-test FAILED on ' + failed.length + ' of ' + ARMS.length + ' arms: ' + failed.join('; '));
}
console.error('[comment-gate] self-test: ' + ARMS.length + ' arms pass (9 must-detect, 10 must-not).');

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
(function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(js|cjs|mjs)$/.test(entry)) files.push(p);
  }
})(distDir);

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
  const found = findComments(text);
  console.error('[comment-gate] ' + f.slice(PKG_ROOT.length + 1) + ': comments=' + found.length);
  for (const c of found.slice(0, 8)) {
    console.error('    @' + c.pos + ' ' + JSON.stringify(c.body.slice(0, 90)));
  }
  findings += found.length;
}

if (findings > 0) {
  die(
    pkgName + ' would publish ' + findings + ' source comment(s) inside its bundle. ' +
      'Set minifyWhitespace in the package tsup config -- it is the only esbuild option that ' +
      'removes comments -- then rebuild and re-run.',
  );
}

console.error(
  '[comment-gate] PASS: ' + pkgName + ' publishes ' + files.length +
    ' bundle file(s), none carrying a source comment.',
);
