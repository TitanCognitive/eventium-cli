/**
 * `fetchCollection` reads `body.items`, and that is a per-ROUTE fact.
 *
 * ## The bug this exists to prevent, which has already shipped four times
 *
 * The envelope key is not a server-wide convention:
 *
 *   /api/workspaces, /api/projects + 5 RESOURCE_SPECS siblings  ->  items
 *   /api/api-keys                                               ->  keys
 *   /api/skills                                                 ->  skills
 *
 * All four official Eventium SDKs shipped the same defect on `/api/api-keys`:
 * they resolved a page against a hand-kept list of collection keys that omitted
 * `keys`, so `api_keys.list()` returned an **empty collection from a successful,
 * non-empty response** — indistinguishable from an account with no keys. 826
 * tests passed across Python, TypeScript and Java, because every api-keys
 * fixture asserted `{"items": [...]}`, a shape that endpoint never returns.
 * **The code and the fixtures were wrong in the same direction, so they
 * agreed.**
 *
 * A fixture written from the same belief as the code cannot falsify it. So this
 * file does not test parsing against a fixture — it constrains WHICH ROUTES may
 * reach the `items` parser at all.
 *
 * ## Status of `items` for the current two routes
 *
 * **Source-corroborated, not measured.** The server's handlers were read
 * (the workspace listing, and the generic collection view that registers
 * `/api/projects` and five siblings). It has NOT been seen on the wire: the
 * Atlas entitlement gate refuses this credential — measured live
 * 2026-11-28T00:16:42Z, `"Refused. Atlas access required"` — before any body is
 * returned. The two kinds of evidence are kept separate deliberately: the
 * refusal was measured, the shape was read from source. Neither alone is a live body.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const SRC = new URL('../src/', import.meta.url);

function read(file: string): string {
  return readFileSync(new URL(file, SRC), 'utf8');
}

/** Routes whose handler is known to return `{ ..., items: [...] }`. */
const ITEMS_ROUTES = ['/api/workspaces', '/api/projects'];

/**
 * Routes whose envelope key is known NOT to be `items`. Passing one of these to
 * `fetchCollection` yields an empty collection from a successful response.
 */
const NOT_ITEMS_ROUTES: Record<string, string> = {
  '/api/api-keys': 'keys',
  '/api/skills': 'skills',
};

/** Every string literal path handed to `fetchCollection`, across the runtime. */
function fetchCollectionPaths(): string[] {
  const files = ['projects.ts', 'workspaces.ts', 'collections.ts', 'index.ts'];
  const found: string[] = [];
  for (const file of files) {
    const source = read(file);
    for (const match of source.matchAll(/fetchCollection<[^>]*>\([^)]*?'([^']+)'/g)) {
      found.push(match[1]!);
    }
  }
  return found;
}

describe('only items-shaped routes reach the items parser', () => {
  it('finds the call sites at all, so the assertions are not vacuous', () => {
    // THE VACUITY GUARD. If the scan returns nothing — a refactor, a renamed
    // helper, a path built from a variable — every assertion below passes while
    // checking nothing, which is the failure mode this whole file is about.
    const paths = fetchCollectionPaths();
    expect(paths.length).toBeGreaterThanOrEqual(2);
    expect(paths).toContain('/api/workspaces');
    expect(paths).toContain('/api/projects');
  });

  it('passes NO route whose envelope key is known not to be items', () => {
    // THE CRITERION. Named rather than counted, so a failure says which route
    // and which key it actually uses.
    const paths = fetchCollectionPaths();
    const offending = paths
      .filter((path) => path in NOT_ITEMS_ROUTES)
      .map((path) => `${path} returns "${NOT_ITEMS_ROUTES[path]}", not "items"`);
    expect(offending).toEqual([]);
  });

  it('passes only routes on the known-items list', () => {
    // A new collection is not forbidden — it just cannot be added by assuming
    // the shape of its neighbours. Adding it here is the step that forces
    // someone to go and read the handler.
    const unknown = fetchCollectionPaths().filter((path) => !ITEMS_ROUTES.includes(path));
    expect(unknown).toEqual([]);
  });

  it('still parses `items` and nothing else, so this file stays relevant', () => {
    // If the parser were generalised to try several keys, the constraint above
    // would no longer be the thing protecting callers, and this file would be
    // guarding a rule that had moved. That is a stale guard, so fail loudly.
    const source = read('collections.ts');
    expect(source).toContain('const body = (await response.json()) as { items?: T[] };');
    expect(source).toContain('Array.isArray(body.items) ? body.items : []');
  });

  it('records that `items` is source-corroborated rather than measured', () => {
    // The distinction is load-bearing: a live 200 from either route has never
    // been observed, because the Atlas entitlement gate refuses first. Anyone
    // citing this as verified-on-the-wire would be overstating it.
    const source = read('collections.ts');
    expect(source).toContain('NOT measured on the wire');
    expect(source).toMatch(/api-keys\s+->\s+keys|\/api\/api-keys\s+->\s+keys/);
  });
});
