#!/usr/bin/env node
// Source-level gate: the tracked files of a repository carry no internal
// project vocabulary.
//
// `check-no-source-comments.mjs` checks the BUILT bundle and asserts that no
// comment survives the build. This script checks the SOURCE, which is itself
// published, so the comments are the artifact. It scans every text file
// `git ls-files` returns against a table of named rules and prints
//
//     file:line: rule — matched text
//
// for each hit. Exit 1 on any hit, 0 on none, 2 when it cannot run.
//
//     node scripts/check-public-source.mjs                  scan this repository
//     node scripts/check-public-source.mjs cli/src          scan only these path prefixes
//     node scripts/check-public-source.mjs --root <dir>     scan another checkout with this table
//     node scripts/check-public-source.mjs --self-test      the firing control
//
// THE RULE TABLE IS NOT IN THIS FILE. It lives in ci/public-source/rules.mjs,
// which is never published: a list of the words that must not be published
// is itself a list of those words. An earlier version kept the table here,
// split into fragments so that this file did not trip its own scan. The
// fragments rejoined for any reader, and the gate could not see that, because
// the only file it cannot judge is its own table. Where the table is absent,
// as in a published copy of this file, the check refuses to run rather than
// pass on an empty table.
//
// Every file is also scanned a second time NORMALISED: quoted fragments of all
// three kinds rejoined, across line breaks, and backslashes dropped, so
// vocabulary split across string literals or escaped as a regex source is
// caught wherever it appears. (A first version rejoined only ' and " on one
// line; an independent rescan showed escaped, backtick and two-line splits
// passing that.) The table file is the one file skipped, by name.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TABLE_PATH = join('ci', 'public-source', 'rules.mjs');
const TABLE_FILE = join(HERE_ROOT, TABLE_PATH);

/** Machine-generated; their base64 digests are not prose and trip short patterns by chance. */
const SKIP_FILES = /(^|\/)package-lock\.json$/;
/** The table itself: the one file this gate cannot judge, and never published. */
const TABLE_NAME = TABLE_PATH.replace(/\\/g, '/');

/**
 * A join between two quoted fragments, for any of the three quote kinds,
 * across line breaks: `'ab', 'cd'`, `"ab" + "cd"`, `` `ab` + `cd` `` and the
 * same split over two lines all collapse to one literal. Sticky, so it is
 * tried at one position at a time while normalising.
 */
const FRAGMENT_JOIN = /(['"`])\s*(?:,|\+)\s*\1/y;

/**
 * The text with every quoted-fragment join removed and every backslash
 * dropped, plus, for each character kept, the 1-based line it came from.
 * Backslashes go because a split regex source (`'x\\.ex', 'ample'`) carries
 * escapes that would otherwise stand between the rejoined halves and the
 * rule. A plain per-line join misses both that and a split over two lines.
 */
function normalise(text) {
  const out = [];
  const lineOf = [];
  let line = 1;
  for (let i = 0; i < text.length; ) {
    FRAGMENT_JOIN.lastIndex = i;
    const join = FRAGMENT_JOIN.exec(text);
    if (join !== null) {
      for (const ch of join[0]) if (ch === '\n') line += 1;
      i += join[0].length;
      continue;
    }
    const ch = text[i];
    if (ch !== '\\') {
      out.push(ch);
      lineOf.push(line);
    }
    if (ch === '\n') line += 1;
    i += 1;
  }
  return { text: out.join(''), lineOf };
}

async function loadTable() {
  if (!existsSync(TABLE_FILE)) return null;
  return import(pathToFileURL(TABLE_FILE).href);
}

function allowed(table, rule, line, file) {
  return table.ALLOW.some(
    (entry) =>
      entry.rule === rule &&
      (entry.text === undefined ? entry.file !== undefined : line.includes(entry.text)) &&
      (entry.file === undefined || entry.file === file),
  );
}

function matchLine(table, line, file) {
  const hits = [];
  for (const rule of table.RULES) {
    rule.pattern.lastIndex = 0;
    let match;
    while ((match = rule.pattern.exec(line)) !== null) {
      if (match[0] === '') {
        rule.pattern.lastIndex += 1;
        continue;
      }
      if (rule.accept && !rule.accept(match[0])) continue;
      if (allowed(table, rule.name, line, file)) continue;
      hits.push({ rule: rule.name, text: rule.secret ? `<${match[0].length} characters, not shown>` : match[0] });
    }
  }
  return hits;
}

/** Scan one file's text. Returns `{ file, line, rule, text }` for every hit. */
export function scanText(table, text, file) {
  const hits = [];
  const lines = text.split('\n');
  const seen = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    for (const hit of matchLine(table, lines[index], file)) {
      hits.push({ file, line: index + 1, ...hit });
      seen.add(`${index + 1}:${hit.rule}`);
    }
  }
  // The second pass, over the normalised text. Only what the first pass did
  // not already report, located at the line the rejoined match starts on.
  const normal = normalise(text);
  if (normal.text !== text) {
    const normalLines = normal.text.split('\n');
    let offset = 0;
    for (const normalLine of normalLines) {
      const startLine = normal.lineOf[offset] ?? lines.length;
      for (const hit of matchLine(table, normalLine, file)) {
        const at = normalLine.indexOf(hit.text.startsWith('<') ? '' : hit.text);
        const line = normal.lineOf[offset + Math.max(0, at)] ?? startLine;
        // Allow-list entries are judged against the ORIGINAL line.
        if (allowed(table, hit.rule, lines[line - 1] ?? '', file)) continue;
        if (seen.has(`${line}:${hit.rule}`)) continue;
        seen.add(`${line}:${hit.rule}`);
        hits.push({ file, line, rule: `${hit.rule} (rejoined)`, text: hit.text });
      }
      offset += normalLine.length + 1;
    }
  }
  return hits;
}

function isText(buffer) {
  return !buffer.subarray(0, 8192).includes(0);
}

function selfTest(table) {
  const dir = mkdtempSync(join(tmpdir(), 'public-source-gate-'));
  const file = join(dir, 'sample.txt');
  try {
    writeFileSync(file, table.RULES.map((rule) => rule.sample).join('\n') + '\n', 'utf8');
    const hits = scanText(table, readFileSync(file, 'utf8'), 'sample.txt');
    const fired = new Set(hits.map((hit) => hit.rule));
    let silent = 0;
    for (const rule of table.RULES) {
      const ok = fired.has(rule.name);
      if (!ok) silent += 1;
      console.log(`[public-source] self-test ${ok ? 'FIRED ' : 'SILENT'} ${rule.name}`);
    }
    // The rejoin pass: every sample, split in two in each of five ways a
    // literal gets split in source, must still fire. Each form is its own
    // file so one form cannot mask another.
    const half = (sample) => [sample.slice(0, Math.floor(sample.length / 2)), sample.slice(Math.floor(sample.length / 2))];
    const escape = (part) => part.replace(/[./-]/g, (ch) => `\\\\${ch}`);
    const FORMS = {
      'single-quoted, one line': ([a, b]) => `x = j('${a}', '${b}');`,
      'double-quoted with +': ([a, b]) => `x = "${a}" + "${b}";`,
      backtick: ([a, b]) => `x = \`${a}\` + \`${b}\`;`,
      'over two lines': ([a, b]) => `x = j(\n  '${a}',\n  '${b}',\n);`,
      'backslash-escaped': ([a, b]) => `x = j('${escape(a)}', '${escape(b)}');`,
    };
    const rejoinSilent = [];
    for (const [form, render] of Object.entries(FORMS)) {
      const text = table.RULES.map((rule) => render(half(rule.sample))).join('\n') + '\n';
      const fired = new Set(scanText(table, text, 'split.txt').map((hit) => hit.rule.replace(/ \(rejoined\)$/, '')));
      for (const rule of table.RULES) if (!fired.has(rule.name)) rejoinSilent.push(`${rule.name} [${form}]`);
    }
    // The other direction: a line of ordinary public prose must stay clean.
    const clean = scanText(table, table.CLEAN_CONTROL, 'clean.txt');
    if (clean.length > 0) {
      console.log(`[public-source] self-test FAILED: clean control tripped ${clean.map((hit) => hit.rule).join(', ')}`);
      return 1;
    }
    if (silent > 0) {
      console.log(`[public-source] self-test FAILED: ${silent} of ${table.RULES.length} rules did not fire`);
      return 1;
    }
    if (rejoinSilent.length > 0) {
      console.log(`[public-source] self-test FAILED: the rejoin pass missed ${rejoinSilent.join(', ')}`);
      return 1;
    }
    console.log(
      `[public-source] self-test PASS: ${table.RULES.length} of ${table.RULES.length} rules fired, ` +
        `each also when split ${Object.keys(FORMS).length} ways, clean control clean`,
    );
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function scanTree(table, root, prefixes) {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((name) => name !== '');
  if (listed.length === 0) {
    console.log('[public-source] BLOCKED: git listed no files, so there was nothing to scan');
    return 2;
  }
  const wanted = listed.filter(
    (name) =>
      !SKIP_FILES.test(name) &&
      (prefixes.length === 0 || prefixes.some((prefix) => name === prefix || name.startsWith(prefix))),
  );
  let scanned = 0;
  let total = 0;
  for (const name of wanted) {
    if (name === TABLE_NAME) {
      console.log(`[public-source] skipped ${name}: the rule table itself (never published)`);
      continue;
    }
    let buffer;
    try {
      buffer = readFileSync(join(root, name));
    } catch {
      continue; // listed but deleted in the working tree
    }
    if (!isText(buffer)) continue;
    scanned += 1;
    for (const hit of scanText(table, buffer.toString('utf8'), name)) {
      total += 1;
      console.log(`${hit.file}:${hit.line}: ${hit.rule} — ${hit.text}`);
    }
  }
  if (scanned === 0) {
    console.log('[public-source] BLOCKED: no text file matched, so the scan had no subject');
    return 2;
  }
  console.log(
    total === 0
      ? `[public-source] PASS: ${scanned} files scanned, 0 hits`
      : `[public-source] FAIL: ${total} hit(s) in ${scanned} files scanned`,
  );
  return total === 0 ? 0 : 1;
}

const argv = process.argv.slice(2);
const table = await loadTable();
if (table === null) {
  console.log(
    `[public-source] BLOCKED: the rule table (${TABLE_NAME}) is not in this copy. It is kept in ` +
      'the repository the packages are published from and is never published, so this check runs ' +
      'there, before publication. Nothing was scanned.',
  );
  process.exitCode = 2;
} else if (argv.includes('--self-test')) {
  process.exitCode = selfTest(table);
} else {
  const rootIndex = argv.indexOf('--root');
  const root = rootIndex >= 0 && argv[rootIndex + 1] ? resolve(argv[rootIndex + 1]) : HERE_ROOT;
  const prefixes = argv
    .filter((arg, index) => !arg.startsWith('--') && !(rootIndex >= 0 && index === rootIndex + 1))
    .map((arg) => arg.replace(/\\/g, '/'));
  process.exitCode = scanTree(table, root, prefixes);
}
