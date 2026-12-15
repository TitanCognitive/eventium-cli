#!/usr/bin/env node
// Source-level gate: the tracked files of this repository carry no internal
// project vocabulary.
//
// `check-no-source-comments.mjs` checks the BUILT bundle and asserts that no
// comment survives the build. This script checks the SOURCE, which is itself
// published here, so the comments are the artifact. It scans every text file
// `git ls-files` returns against a small table of named rules and prints
//
//     file:line: rule — matched text
//
// for each hit. Exit 1 on any hit, 0 on none.
//
//     node scripts/check-public-source.mjs              scan the whole tree
//     node scripts/check-public-source.mjs cli/src      scan only these path prefixes
//     node scripts/check-public-source.mjs --self-test  the firing control
//
// Every pattern below is assembled from fragments, so this file does not
// contain the strings it searches for and needs no exemption for itself.
//
// A word list is only as wide as whoever last edited it. This one covers the
// shapes that have actually appeared; it is a floor, and it does not replace
// reading a change before publishing it.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Join fragments into a pattern source. Keeps the literal out of this file. */
const j = (...parts) => parts.join('');
const rx = (source, flags = 'g') => new RegExp(source, flags);

const HEX = '[0-9a-f]{7,40}';
/** A hex run that mixes digits and letters; `1234567` and `feedface` are not identifiers. */
const mixedHex = (text) => {
  const run = rx(j('(?<![0-9a-f])', HEX, '(?![0-9a-f])')).exec(text);
  return run !== null && /[0-9]/.test(run[0]) && /[a-f]/.test(run[0]);
};

/**
 * The rules. `sample` is a line that MUST trip the rule; the self-test feeds
 * every sample back through the scanner. `accept`, when present, narrows a
 * match after the pattern has fired.
 */
const RULES = [
  {
    name: 'team-label',
    pattern: rx(j('\\bPha', 'se[ -]?[0-9N]\\b|\\bpha', 'se-?[0-9]\\b')),
    sample: j('// Pha', 'se 7 measured the route.'),
  },
  {
    name: 'project-principal',
    pattern: rx(
      j(
        '\\b[Tt]he own', 'er\\b(?! of\\b)',
        '|\\b[Oo]wn', 'er[- ](?:reported|directive|direction|approved|exclusive|gated|authori[sz]ed|',
        'action|condition|item|decision|statuses|facing|requirement|mandate)\\b',
      ),
    ),
    sample: j('// The own', 'er reported that the command hung.'),
  },
  {
    name: 'record-id',
    pattern: rx(
      j(
        '\\bA', 'D-[0-9]+\\b|\\bS(?!256\\b)[0-9]{2,3}\\b|PROGRAM', '-STATE|SDK', '-DEFECT|MCP', '-P[0-9]',
        '|\\bO', 'B-[0-9]|\\bB', 'I-[0-9]|\\b[Rr]1[XxDd]', '-?[0-9]+',
      ),
    ),
    sample: j('// see A', 'D-123 for the history'),
  },
  {
    name: 'release-label',
    pattern: rx(j('(?<![A-Za-z0-9])R', '[1-6]\\b(?![-.][0-9])')),
    sample: j('// an R', '1 deliverable'),
  },
  {
    name: 'operator-path',
    pattern: rx(j('\\.cod', 'ex\\b(?!/config\\.toml)')),
    sample: j('// read .cod', 'ex/operator/notes.md first'),
  },
  {
    name: 'migration-ref',
    pattern: rx(j('DEV', 'X_|\\b[Mm]igra', 'tion [0-9]{2,3}\\b')),
    sample: j('// added by migra', 'tion 118'),
  },
  {
    name: 'branch-name',
    pattern: rx(j('\\b(?:fe', 'at|fi', 'x|rele', 'ase|hot', 'fix)/[a-z0-9][a-z0-9._-]*[0-9]{4,}')),
    sample: j('// on fe', 'at/example-sandbox-20261108'),
  },
  {
    name: 'commit-hash',
    // A hex identifier quoted in backticks, parenthesised, or introduced by a
    // word that says it is a revision.
    pattern: rx(
      j(
        '`(?:src-)?', HEX, '[`:]',
        '|\\((?:src-)?', HEX, '[),]',
        '|\\b(?:commit|pin|deployed|candidate|predates|since|before|until|at|of|pre-)\\s+`?', HEX, '\\b',
        "|'s\\s+`?", HEX, '\\b',
      ),
    ),
    accept: mixedHex,
    sample: j('// fixed in commit 1a2', 'b3c4d'),
  },
  {
    name: 'internal-repo',
    pattern: rx(j('\\bEvent', 'ium_[A-Z][A-Za-z_]*|\\bdev', 'tools/')),
    sample: j('// lives in Event', 'ium_API'),
  },
  {
    name: 'test-identity',
    pattern: rx(j('\\bQ', 'A (?:key|identity|identities|account)s?\\b')),
    sample: j('// run with the Q', 'A key'),
  },
  {
    name: 'server-source',
    pattern: rx(
      j(
        'unified', '_chat|atlas', '_mcp',
        '|[A-Za-z0-9_/.-]*[A-Za-z0-9_]\\.p', 'y\\b(?::[0-9]+(?:-[0-9]+)?)?',
        '|\\bde', 'f [a-z_]+\\b',
        '|`_[a-z]+_[a-z_]+(?:\\(\\))?`',
      ),
    ),
    sample: j('// see handlers.p', 'y:123'),
  },
  {
    name: 'control-weakness',
    pattern: rx(
      j(
        '(?:not|never|n.t)\\s+(?:yet\\s+)?(?:verif|enforc|validat)\\w*[^.\\n]{0,60}PK', 'CE',
        '|PK', 'CE[^.\\n]{0,80}(?:not\\s+(?:yet\\s+)?(?:verified|enforced|validated)|decorative|unverified|optional on the server)',
      ),
      'gi',
    ),
    sample: j('// the server does not verify the PK', 'CE verifier'),
  },
  {
    name: 'infrastructure',
    pattern: rx(j('git\\.event', 'ium\\.ai|Cool', 'ify|Met', 'is\\b|Titan', 'VX|D2', '0[A-Za-z]\\b|ap', 'i-next|ape', 'x-next')),
    sample: j('// deployed through Cool', 'ify'),
  },
  {
    // Any host under the product domain other than the three public ones. A
    // list of known internal names misses the next one; this is the class.
    name: 'unlisted-host',
    pattern: rx(j('[a-z0-9][a-z0-9.-]*', '\\.event', 'ium\\.ai'), 'gi'),
    accept: (text) => !['api', 'developer', 'mcp', 'www', 'apex'].includes(text.toLowerCase().split('.event')[0]),
    sample: j('see https://staging.event', 'ium.ai/x'),
  },
  {
    // By SHAPE, not by value: a token, a cloud key id, a private key block. A hit is
    // reported by position only -- the matched text is never printed.
    name: 'credential',
    secret: true,
    pattern: rx(
      j(
        'ey', 'J[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}',
        '|AK', 'IA[0-9A-Z]{16}',
        '|-----BEG', 'IN [A-Z ]*PRIVATE KEY',
        '|gh', '[pousr]_[A-Za-z0-9]{20,}',
        '|\\bs', 'k-[A-Za-z0-9_-]{20,}',
        '|ev', '_(?:live|test)_[A-Za-z0-9]{12,}',
      ),
    ),
    sample: j('token = "AK', 'IAABCDEFGHIJKLMNOP"'),
  },
];

/**
 * Genuine public identifiers a rule would otherwise catch. Keep this SHORT:
 * an entry here is a hole in the gate, so each one states why it is safe.
 * An entry exempts one rule on lines containing `text`, optionally in one file.
 */
const ALLOW = [
  // The Codex CLI's own configuration directory, probed by `eventium memory init`.
  { rule: 'operator-path', text: j("homeDir, '.cod", "ex'") },
  // The placeholder revision used to document the `version+revision` build-id format.
  { rule: 'commit-hash', text: 'abc1234' },
  // File name of the external scanner the packed-artifact disclosure gate loads; a tool, not server source.
  { rule: 'server-source', text: j('artifact_disclosure_scan.p', 'y') },
  // Deliberately fake credentials: the cases these tests feed to the redactor and the
  // secret-path guard to prove values of each shape never leave the process.
  { rule: 'credential', file: 'runtime/test/audit.test.ts' },
  { rule: 'credential', file: 'runtime/test/security.test.ts' },
  { rule: 'credential', file: 'runtime/test/atlas-ingest.test.ts' },
  { rule: 'credential', file: 'runtime/test/trace-carries-no-credential.test.ts' },
  // Assertion values: each must match a document that lives outside this repository, so the
  // test cannot be reworded on its own. Both tests need that document present to run at all.
  { rule: 'team-label', text: j('toMatch(/Owned by Pha', 'se 2/)'), file: 'cli/test/docs.test.ts' },
  { rule: 'team-label', text: j("authored_by).toContain('Pha", "se 2')"), file: 'runtime/test/v1-contract-fixtures.test.ts' },
];

/** Machine-generated; their base64 digests are not prose and trip short patterns by chance. */
const SKIP_FILES = /(^|\/)package-lock\.json$/;

function allowed(rule, line, file) {
  return ALLOW.some(
    (entry) =>
      entry.rule === rule &&
      (entry.text === undefined ? entry.file !== undefined : line.includes(entry.text)) &&
      (entry.file === undefined || entry.file === file),
  );
}

/** Scan one file's text. Returns `{ file, line, rule, text }` for every hit. */
export function scanText(text, file) {
  const hits = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const rule of RULES) {
      rule.pattern.lastIndex = 0;
      let match;
      while ((match = rule.pattern.exec(line)) !== null) {
        if (match[0] === '') {
          rule.pattern.lastIndex += 1;
          continue;
        }
        if (rule.accept && !rule.accept(match[0])) continue;
        if (allowed(rule.name, line, file)) continue;
        hits.push({ file, line: index + 1, rule: rule.name, text: rule.secret ? `<${match[0].length} characters, not shown>` : match[0] });
      }
    }
  }
  return hits;
}

function isText(buffer) {
  return !buffer.subarray(0, 8192).includes(0);
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'public-source-gate-'));
  const file = join(dir, 'sample.txt');
  try {
    writeFileSync(file, RULES.map((rule) => rule.sample).join('\n') + '\n', 'utf8');
    const hits = scanText(readFileSync(file, 'utf8'), 'sample.txt');
    const fired = new Set(hits.map((hit) => hit.rule));
    let silent = 0;
    for (const rule of RULES) {
      const ok = fired.has(rule.name);
      if (!ok) silent += 1;
      console.log(`[public-source] self-test ${ok ? 'FIRED ' : 'SILENT'} ${rule.name}`);
    }
    // The other direction: a line of ordinary public prose must stay clean.
    const clean = scanText(
      'Writes ~/.codex/config.toml; the challenge method is S256; build id 0.1.0+abc1234.\n',
      'clean.txt',
    );
    if (clean.length > 0) {
      console.log(`[public-source] self-test FAILED: clean control tripped ${clean.map((hit) => hit.rule).join(', ')}`);
      return 1;
    }
    if (silent > 0) {
      console.log(`[public-source] self-test FAILED: ${silent} of ${RULES.length} rules did not fire`);
      return 1;
    }
    console.log(`[public-source] self-test PASS: ${RULES.length} of ${RULES.length} rules fired, clean control clean`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function scanTree(prefixes) {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((name) => name !== '');
  if (listed.length === 0) {
    console.log('[public-source] BLOCKED: git listed no files, so there was nothing to scan');
    return 1;
  }
  const wanted = listed.filter(
    (name) =>
      !SKIP_FILES.test(name) &&
      (prefixes.length === 0 || prefixes.some((prefix) => name === prefix || name.startsWith(prefix))),
  );
  let scanned = 0;
  let total = 0;
  for (const name of wanted) {
    let buffer;
    try {
      buffer = readFileSync(join(ROOT, name));
    } catch {
      continue; // listed but deleted in the working tree
    }
    if (!isText(buffer)) continue;
    scanned += 1;
    for (const hit of scanText(buffer.toString('utf8'), name)) {
      total += 1;
      console.log(`${hit.file}:${hit.line}: ${hit.rule} — ${hit.text}`);
    }
  }
  if (scanned === 0) {
    console.log('[public-source] BLOCKED: no text file matched, so the scan had no subject');
    return 1;
  }
  console.log(
    total === 0
      ? `[public-source] PASS: ${scanned} files scanned, 0 hits`
      : `[public-source] FAIL: ${total} hit(s) in ${scanned} files scanned`,
  );
  return total === 0 ? 0 : 1;
}

const argv = process.argv.slice(2);
process.exitCode = argv.includes('--self-test')
  ? selfTest()
  : scanTree(argv.filter((arg) => !arg.startsWith('--')).map((arg) => arg.replace(/\\/g, '/')));
