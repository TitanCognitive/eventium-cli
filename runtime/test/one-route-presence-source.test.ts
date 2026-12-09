/**
 * Exactly one place decides that a route is not served here.
 *
 * ## 🔴 Why this guard is shaped differently from the lifetime one
 *
 * `one-lifetime-source.test.ts` catches a judgement that was **duplicated**:
 * the VS Code extension grew its own `tokenExpired` beside the runtime's, so
 * the fingerprint to hunt was *a second copy doing the arithmetic*.
 *
 * This defect was the opposite and a copy-hunting guard is blind to it. The
 * three broken sites were not second copies of `404 || 405` — they tested
 * **404 alone**. The judgement had been silently **narrowed**, and a guard that
 * asks "is anyone else deciding this?" sees nothing wrong with a site that
 * decides *less*. Over-inclusion is visible as a duplicate; under-inclusion is
 * visible only as an absence, and nothing is shaped like an absence.
 *
 * So this guard does not look for copies. It looks for **any comparison
 * against 404 at all** outside the owner, and requires each one to be
 * allowlisted with a stated reason. A narrowed test then has to be argued for
 * in writing rather than merely written.
 *
 * ## What it cannot do
 *
 * It is a syntactic fingerprint. A site could compare against a constant named
 * `NOT_FOUND`, or switch on the status, and slip past. It catches the shape the
 * drift actually took three times, which is the honest claim for it.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const DEVTOOLS = path.resolve(process.cwd(), '..');
const OWNER = path.join('runtime', 'src', 'route-presence.ts');

/** A comparison against 404 -- not `writeHead(404)`, which SENDS one. */
const COMPARES_TO_404 = /[=!]==?\s*404|404\s*[=!]==?/;

/**
 * A comparison against 405.
 *
 * Guarded as well as 404 because the 405 reading is the one that is
 * FAMILY-DEPENDENT, and therefore the one a second copy gets wrong. Under
 * `/api` a CORS catch-all answers 405 for an absent route; on `/v1` a 405 means
 * the route is registered and refused the method. A module re-deriving that
 * from a bare status has a 50% chance of inverting the answer.
 */
const COMPARES_TO_405 = /[=!]==?\s*405|405\s*[=!]==?/;

/**
 * Sites that may read 404 alone, and why each is a different question.
 *
 * The reason is the point of the entry. "Resource not found on a registered
 * route" and "this deployment does not serve the route" have different
 * remedies, and a 405 belongs to neither of them here.
 */
const MAY_READ_404_ALONE: Record<string, string> = {
  [path.join('cli', 'src', 'commands', 'logout.ts')]:
    'A 404 from DELETE /api/api-keys/{key_id} means that credential is ALREADY GONE -- ' +
    'a registered route answering about a missing object, which is the end state the ' +
    'user asked for. A 405 there would mean the deployment does not serve the method ' +
    'at all, which is a failure and a different message. Folding them together would ' +
    'report an unserved method as a successful revocation.',
};

/**
 * Sites that may read 405 themselves, and why each is sound.
 *
 * The bar is higher than for 404: the reader must be narrower than the family
 * rule, not merely aware of it.
 */
const MAY_READ_405: Record<string, string> = {
  [path.join('runtime', 'src', 'transport', 'gateway.ts')]:
    'Narrower than the family rule and therefore STRONGER than asking for it. It reads ' +
    '405 as "not deployed" only for TURN_PATH and MODELS_PATH by identity, and says in ' +
    'writing that "a 405 elsewhere may really be a wrong method". That path-level limit ' +
    'is the right instrument here: Phase 2 measured on 2026-12-02 that under /api a 405 ' +
    'distinguishes NOTHING on its own -- GET /api/dev/sandbox-key and a nonexistent POST ' +
    'sibling return byte-identical 405 bodies, and what established that route existed ' +
    'was its 403. So the family rule is the floor, and a caller that knows exactly which ' +
    'two routes it is talking about may do better than the floor.',
};

function sourcesUnder(...segments: string[]): { file: string; code: string }[] {
  const root = path.join(DEVTOOLS, ...segments);
  const out: { file: string; code: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry === 'node_modules' || entry === 'dist') continue;
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts')) continue;
      out.push({
        file: path.relative(DEVTOOLS, full),
        // Comments stripped: the fixed sites all DOCUMENT the old `=== 404` in
        // prose, and a guard that trips on its own changelog measures writing
        // rather than code. Same lesson as `one-lifetime-source.test.ts`.
        code: readFileSync(full, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/(^|[^:])\/\/.*$/gm, '$1'),
      });
    }
  };
  walk(root);
  return out;
}

describe('only one module decides that a route is not served', () => {
  const all = [
    ...sourcesUnder('runtime', 'src'),
    ...sourcesUnder('cli', 'src'),
    ...sourcesUnder('vscode', 'src'),
  ];

  it('reads a real source tree, so an empty scan cannot pass silently', () => {
    expect(all.length).toBeGreaterThan(60);
  });

  it('🔴 the POSITIVE CONTROL: the owning module is itself detected', () => {
    // Every assertion below is "nothing unexpected matches", and nothing
    // matches an instrument that detects nothing.
    const owner = all.find(({ file }) => file === OWNER);
    expect(owner, `the owning module was not scanned at all: ${OWNER}`).toBeDefined();
    expect(COMPARES_TO_404.test(owner!.code)).toBe(true);
    expect(COMPARES_TO_405.test(owner!.code)).toBe(true);
  });

  it('🔴 no other module tests a status against 404 unless it says why', () => {
    const offenders = all
      .filter(({ file }) => file !== OWNER)
      .filter(({ file }) => MAY_READ_404_ALONE[file] === undefined)
      .filter(({ code }) => COMPARES_TO_404.test(code))
      .map(({ file }) => file)
      .sort();

    expect(
      offenders,
      'A module is deciding for itself whether a route is served.\n' +
        'On this API an absent `/api` route answers 405, NOT 404, because a CORS\n' +
        'catch-all makes every such path match a rule and a GET then fails method\n' +
        'matching. So a `=== 404` branch is DEAD against production: it never fires,\n' +
        'and absence is reported as whatever the 405 looks like -- which reads as the\n' +
        'route having answered. That happened in three places at once.\n' +
        'Ask `routeNotServed` from the runtime. If this really is a resource-level\n' +
        '404 on a registered route, add the file to MAY_READ_404_ALONE with the\n' +
        'reason -- the reason is the guard, not the entry.',
    ).toEqual([]);
  });

  it('🔴 no other module reads 405 for itself, which is the FAMILY-DEPENDENT one', () => {
    const offenders = all
      .filter(({ file }) => file !== OWNER)
      .filter(({ file }) => MAY_READ_405[file] === undefined)
      .filter(({ code }) => COMPARES_TO_405.test(code))
      .map(({ file }) => file)
      .sort();

    expect(
      offenders,
      'A module is reading a 405 for itself, and 405 is the status whose meaning\n' +
        'FLIPS between route families: absence under `/api` (CORS catch-all makes every\n' +
        'path match a rule, so a GET fails METHOD matching), registered-with-the-wrong-\n' +
        'method on `/v1`. Re-deriving that from a bare status inverts the answer half\n' +
        'the time, and the wrong half tells a developer a working route is undeployed.\n' +
        'Ask `routeNotServed(status, path)` or `methodNotAllowed(status, path)`. If this\n' +
        'reader is NARROWER than the family rule -- it knows the exact routes, not just\n' +
        'the prefix -- add it to MAY_READ_405 with that argument written out.',
    ).toEqual([]);
  });

  it('every allowlist entry still exists, so the list cannot rot into fiction', () => {
    // An allowlist naming a deleted or renamed file silently grants an
    // exemption to nothing while looking like deliberate coverage. Checked for
    // BOTH lists, and in both directions: the file must exist, and it must
    // still do the thing it was exempted for.
    for (const [list, pattern, label] of [
      [MAY_READ_404_ALONE, COMPARES_TO_404, '404'],
      [MAY_READ_405, COMPARES_TO_405, '405'],
    ] as const) {
      for (const file of Object.keys(list)) {
        const found = all.find((entry) => entry.file === file);
        expect(found, `allowlisted file is gone: ${file}`).toBeDefined();
        expect(
          pattern.test(found!.code),
          `${file} no longer compares to ${label}, so its exemption is stale and should be removed`,
        ).toBe(true);
        expect(list[file]!.length, `${file} is exempted with no stated reason`).toBeGreaterThan(80);
      }
    }
  });

  it('both surfaces actually consume the shared classifier', () => {
    // The other half, and the one the rule above cannot express: a surface
    // that drops the check ENTIRELY satisfies "nobody else decides this" while
    // silently losing the ability to report absence at all.
    for (const surface of ['cli', 'vscode']) {
      const consumes = sourcesUnder(surface, 'src').some(({ code }) =>
        /routeNotServed/.test(code),
      );
      expect(consumes, `${surface} no longer asks whether a route is served`).toBe(true);
    }
  });
});
