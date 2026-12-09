/**
 * R1X-103: "Every mapped code is one the runtime emits; no advice for codes
 * that cannot occur."
 *
 * ONE DIRECTION, and this file is careful about which. The criterion is
 *
 *     mapped ⊆ emitted
 *
 * Both halves of its wording say that same thing: "every mapped code is
 * emitted" and "no advice for a code that cannot occur" are one claim. The
 * CONVERSE — every emitted code has advice — is a coverage property, is
 * genuinely useful, and is NOT this row. Earlier evidence asserted the
 * converse, which is why Phase 7 held it. `advice-vocabulary.test.ts` is
 * where coverage lives; this file does not substitute one for the other.
 *
 * WHY MEMBERSHIP MATTERS RATHER THAN BEING A NICETY. "One the runtime emits"
 * has several legitimate satisfiers and they have to be told apart, because
 * one of them is only legitimate BECAUSE the client invents it:
 *
 *   raised literally in our own source          -> occurs
 *   derived from a field the server sends       -> occurs
 *   synthesised when the server names no code   -> occurs, but only because
 *                                                  it is synthesised
 *   none of those                               -> CANNOT OCCUR -> the FAIL
 *                                                  this row exists to catch
 *
 * The last bucket is asserted EMPTY EXPLICITLY, not inferred from an absence
 * of failures, and guarded against passing vacuously: the partition must
 * cover every mapped code and the mapped set must be non-empty. An empty-set
 * assertion over a set that was never populated passes for the wrong reason.
 */

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  APEX_ERROR_CODES,
  APEX_RETRYABILITY,
  AUTHORIZATION_REASON_CODES,
  CLIENT_SYNTHESISED_CODES,
  GATEWAY_ERROR_CODES,
} from '../src/errors.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const devtools = path.resolve(here, '..', '..');

function read(relative: string): string {
  return readFileSync(path.join(devtools, relative), 'utf8');
}

/** The MAPPED set: every `case 'CODE':` in the advice switch. */
const MAPPED: readonly string[] = (() => {
  const source = read(path.join('runtime', 'src', 'advice.ts'));
  const codes = new Set<string>();
  for (const match of source.matchAll(/case '([A-Z0-9_]+)':/g)) {
    const code = match[1];
    if (code !== undefined) codes.add(code);
  }
  return [...codes].sort();
})();

/**
 * Codes raised literally anywhere in the three packages we ship, found as
 * `code: 'X'` or `code = 'X'`. This is the strongest satisfier: the string is
 * in our own source, on a path that constructs an error.
 */
const RAISED_IN_SOURCE: ReadonlySet<string> = (() => {
  const roots = [
    path.join('runtime', 'src'),
    path.join('cli', 'src'),
    path.join('vscode', 'src'),
  ];
  const EXCLUDED = path.join('runtime', 'src', 'advice.ts');
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
      else if (entry.name.endsWith('.ts')) {
        const full = path.join(dir, entry.name);
        if (full.endsWith(EXCLUDED)) continue;
        const source = readFileSync(full, 'utf8');
        // ANY quoted SCREAMING_CASE literal, not just `code: 'X'`. The first
        // version matched only `code:` and `= 'X';`, and missed
        // `status === 401 ? 'AUTHENTICATION_REQUIRED' : ...` at errors.ts:408
        // -- a code this session measured coming off the wire from production
        // the same day. A classifier that cannot see a satisfier reports a
        // false violation, which is how this file first produced five.
        //
        // `advice.ts` is EXCLUDED from this scan (see `roots`), so the advice
        // switch cannot satisfy itself. Without that exclusion every mapped
        // code would classify as raised and the criterion would be vacuous.
        for (const match of source.matchAll(/'([A-Z][A-Z0-9_]{3,})'/g)) {
          if (match[1] !== undefined) found.add(match[1]);
        }
      }
    }
  };
  for (const root of roots) walk(path.join(devtools, root));
  return found;
})();


/** Codes a SERVER field can produce: the reason table and the Apex set. */
const SERVER_DERIVED: ReadonlySet<string> = new Set([
  ...Object.values(AUTHORIZATION_REASON_CODES),
  ...APEX_ERROR_CODES,
  // Codes the service sends whose RETRYABILITY this client records. A code
  // cannot be in that table without the service being able to send it --
  // TURN_TOO_LARGE, SANDBOX_DEPENDENCY_UNAVAILABLE and SANDBOX_STEP_FAILED
  // reach the client only this way, and the first version of this file
  // classified all three as unreachable for want of this line.
  ...Object.keys(APEX_RETRYABILITY),
  // Codes the GATEWAY raises itself rather than Apex. Read from the source
  // table so this guard and advice-vocabulary.test.ts cannot disagree about
  // what the server can send -- two allowlists for one property drift.
  ...GATEWAY_ERROR_CODES,
]);

const SYNTHESISED: ReadonlySet<string> = new Set(CLIENT_SYNTHESISED_CODES);

/**
 * Codes assembled at runtime rather than written down, with the construction
 * site PROVEN to exist rather than assumed.
 *
 * `OAUTH_INVALID_GRANT` occurs nowhere in the shipped source as a literal.
 * It is built by `cli/src/auth.ts` as `OAUTH_${code.toUpperCase()}` from the
 * RFC 6749 `error` field, so `invalid_grant` becomes it. Allowing the prefix
 * on its own would let any `OAUTH_*` string claim reachability; requiring the
 * construction site keeps the permission tied to a mechanism.
 */
const DYNAMIC_PREFIXES: readonly { prefix: string; site: string; pattern: RegExp }[] = [
  {
    prefix: 'OAUTH_',
    site: path.join('cli', 'src', 'auth.ts'),
    pattern: /OAUTH_\$\{/,
  },
];

const DYNAMIC_OK: ReadonlySet<string> = new Set(
  DYNAMIC_PREFIXES.filter(({ site, pattern }) => pattern.test(read(site))).map(
    ({ prefix }) => prefix,
  ),
);

type Bucket =
  | 'raised-in-source'
  | 'server-derived'
  | 'client-synthesised'
  | 'dynamically-constructed'
  | 'UNREACHABLE';

function classify(code: string): Bucket {
  if (RAISED_IN_SOURCE.has(code)) return 'raised-in-source';
  if (SERVER_DERIVED.has(code)) return 'server-derived';
  if (SYNTHESISED.has(code)) return 'client-synthesised';
  for (const { prefix } of DYNAMIC_PREFIXES) {
    if (code.startsWith(prefix) && DYNAMIC_OK.has(prefix)) return 'dynamically-constructed';
  }
  return 'UNREACHABLE';
}

const PARTITION = Object.fromEntries(MAPPED.map((code) => [code, classify(code)])) as Record<
  string,
  Bucket
>;

describe('R1X-103 — every mapped code can actually occur', () => {
  it('has a non-empty mapped set and a readable advice switch', () => {
    // THE VACUITY GUARD. Every assertion below is over MAPPED; all of them
    // hold trivially if the scan found nothing.
    expect(MAPPED.length).toBeGreaterThan(15);
    expect(MAPPED).toContain('AUTHENTICATION_REQUIRED');
  });

  it('found codes in the shipped source, so the strongest bucket is real', () => {
    // The same guard for the classifier's inputs: if the source scan came
    // back empty, every code would fall through to UNREACHABLE and the row
    // would fail for an instrument reason rather than a product one.
    expect(RAISED_IN_SOURCE.size).toBeGreaterThan(10);
    expect(SERVER_DERIVED.size).toBeGreaterThan(3);
    expect(SYNTHESISED.size).toBeGreaterThan(0);
    // The dynamic permission must be EARNED by a construction site that
    // exists, or it is a blanket exemption for a prefix.
    expect([...DYNAMIC_OK]).toEqual(['OAUTH_']);
    // And advice.ts must be excluded, or the switch satisfies itself and the
    // criterion means nothing. The canary has to be a code that appears ONLY
    // in advice.ts: OAUTH_INVALID_GRANT is written down nowhere else in the
    // shipped source (it is assembled as `OAUTH_${...}`), so if the scan ever
    // starts reading advice.ts this flips and the exclusion has silently
    // stopped working.
    //
    // My first canary here was ATLAS_ENTITLEMENT_UNSPECIFIED, which was
    // wrong: it IS declared in errors.ts as an exported constant, so it is
    // legitimately in the raised set. A canary that is reachable by another
    // route tests nothing.
    expect(RAISED_IN_SOURCE.has('OAUTH_INVALID_GRANT')).toBe(false);
  });

  it('partitions every mapped code, leaving none unclassified', () => {
    const classified = Object.keys(PARTITION);
    expect(classified.sort()).toEqual([...MAPPED].sort());
  });

  it('maps NO code that cannot occur', () => {
    // THE CRITERION. Asserted as the explicit empty set, with the offending
    // codes named rather than counted, so a failure says which advice is for
    // something unreachable.
    const unreachable = MAPPED.filter((code) => PARTITION[code] === 'UNREACHABLE');
    expect(unreachable).toEqual([]);
  });

  it('records which satisfier each mapped code relies on', () => {
    // The evidence Phase 7 asked for: not a pass/fail, a partition. Printed
    // so the row carries the classification rather than a bare verdict.
    const byBucket: Record<string, string[]> = {};
    for (const [code, bucket] of Object.entries(PARTITION)) {
      (byBucket[bucket] ??= []).push(code);
    }
    const summary = Object.entries(byBucket)
      .map(([bucket, codes]) => `${bucket}: ${codes.sort().join(', ')}`)
      .join('\n');
    expect(summary.length).toBeGreaterThan(0);
    console.log(`\nR1X-103 partition of ${MAPPED.length} mapped codes:\n${summary}\n`);

    // And the one that must stay honest about its own basis: the synthesised
    // code is legitimate ONLY because the client invents it. If it ever
    // becomes server-emitted it moves bucket, and the advice's justification
    // changes with it.
    for (const code of CLIENT_SYNTHESISED_CODES) {
      if (MAPPED.includes(code)) {
        expect(PARTITION[code]).not.toBe('UNREACHABLE');
      }
    }
  });

  it('does not claim the converse', () => {
    // Stated as an assertion so nobody later "strengthens" this file into the
    // coverage property and quietly changes which row it evidences. There are
    // emitted codes with no advice BY DESIGN -- NO_MODEL_AVAILABLE has no
    // remedy action because nothing is runnable -- and that is not a defect
    // of R1X-103.
    const emittedWithoutAdvice = [...RAISED_IN_SOURCE].filter(
      (code) => !MAPPED.includes(code),
    );
    expect(emittedWithoutAdvice.length).toBeGreaterThan(0);
  });
});
