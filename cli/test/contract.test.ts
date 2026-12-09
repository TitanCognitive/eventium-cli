/**
 * Every API path these products call must be in the published contract.
 *
 * ## Why this is a test and not a note
 *
 * The API-key authorization gate refuses an operation that is absent from
 * `/api/openapi.json` with `outside_published_contract`, and that document is
 * a **subset** of the running service: 34 paths against roughly 418 real
 * routes. So a call can be correct, authorised, and working today, and be
 * refused the day the gate stops being audit-only — for no reason visible in
 * the request itself.
 *
 * That is how `logout --revoke` came to call `POST /api/api-keys/{id}/revoke`.
 * It works. It is the spelling the server documents in its own docstring. And
 * it is not in the published contract, while `DELETE /api/api-keys/{id}` — the
 * same handler, two stacked decorators — is. Nothing in the code, the tests or
 * the server's behaviour distinguished them. Only the document does.
 *
 * ## Why the paths are scanned rather than listed
 *
 * A hand-written list of "paths we call" would be a second list, and a second
 * list agrees with itself. The same shape already shipped a defect here: two
 * extension tests both compared the manifest to a list in the test file, so a
 * command missing from both passed cleanly. This scans the actual sources, so
 * adding a call to an unpublished path fails without anyone remembering to
 * update anything.
 *
 * ## What this does NOT cover, said plainly
 *
 * It compares **paths**, not operations. A path present in the contract with a
 * different method would pass here: `/api/api-keys/{key_id}` publishes DELETE
 * but not PUT or PATCH. The method is asserted where it matters, in
 * `revoke.test.ts`. A path-level check is the part that can be derived from a
 * source scan; the method cannot, because a path literal does not carry one.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// `fileURLToPath`, not `new URL(...).pathname`: this repository lives under
// "Eventium Platform", and a URL pathname keeps the space percent-encoded, so
// the hand-rolled version resolved to a directory that does not exist. It
// failed loudly only because one test validates the scanner itself -- without
// that, every assertion here would have passed over an empty file list.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEVTOOLS = path.resolve(HERE, '..', '..');

const SNAPSHOT = path.join(DEVTOOLS, 'contract', 'published', 'openapi-operations.json');
const SOURCES = [
  path.join(DEVTOOLS, 'runtime', 'src'),
  path.join(DEVTOOLS, 'cli', 'src'),
  path.join(DEVTOOLS, 'vscode', 'src'),
];

/**
 * Paths these products call that the contract does not publish, with the
 * reason each is tolerated. Anything NOT listed here and not published fails.
 *
 * This list is the point of the test: it is short, every entry is a known
 * exposure to contract-gate enforcement, and adding to it should feel like a
 * decision rather than a fix.
 */
const KNOWN_UNPUBLISHED: Record<string, string> = {
  // EV-GW-1 and the key-scope catalogue were here as recorded strict-mode
  // exposures. `cdfcbf5` published all three on 2026-11-21 (39 operations ->
  // 42), and the guard below failed naming exactly them -- the first time that
  // check has fired, and the reason it exists: an exception list that outlives
  // its reason stops being a record of decisions and becomes somewhere a real
  // violation hides.
  //
  //   GET  /api/dev/agent/models            published
  //   POST /api/dev/agent/turn              published
  //   GET  /api/developer/mcp-test/catalog  published
  //
  // Retired rather than amended. There is nothing left to tolerate.

  '/.well-known/oauth-authorization-server':
    'RFC 8414 metadata, unauthenticated and outside /api; no key is presented',

  // `eventium mcp access` (2026-12-02). The MCP developer-lane grant: GET to
  // report it, POST to grant it, DELETE to revoke it. Same exposure shape as
  // the two collections below, but recorded separately because the decision
  // is different and because TODAY'S OBSTACLE IS A DIFFERENT GATE ENTIRELY.
  //
  // MEASURED, not inferred, against production on 2026-12-02 with a real
  // API key through `eventium mcp access`:
  //
  //   GET /api/developer/sandbox/external-access
  //     -> 403, and the gate that answered was the ATLAS ENTITLEMENT gate,
  //        identified by which advice branch printed ("Atlas memory is a
  //        commercial entitlement and is separate from your API key's
  //        scopes"), not by the status, which all three gates share.
  //
  // So the key authenticated -- `@require_user` has an X-Api-Key branch in
  // `_resolve_request_user`, and the refusal was not a 401 -- and was then
  // stopped BEFORE authorization by `_enforce_paid_key_limits`. Two
  // consequences worth keeping straight:
  //
  //   * the strict-mode exposure recorded here is real but LATENT TWICE OVER
  //     on this account: the entitlement gate refuses first, so flipping
  //     `API_KEY_CONTRACT_STRICT` would change nothing observable here until
  //     the entitlement is granted. It will matter for an entitled account.
  //   * the entitlement and authorization gates run only inside the API-KEY
  //     branch of that resolver. The cookie branch returns before both. So a
  //     browser session reaching this route is not subject to either gate --
  //     read from `app.py`, and NOT measured, because driving an
  //     authenticated browser session is owner-exclusive here.
  //
  // Retirement condition, Phase 2's to satisfy: publishing these three
  // operations in the developer contract retires this entry. If it is still
  // here then, the guard fails naming it, which is the point of the list.
  '/api/developer/sandbox/external-access':
    'called by `eventium mcp access` to report, grant and revoke MCP developer-lane ' +
    'authority; deployed but unpublished, so exposed to API_KEY_CONTRACT_STRICT. On an ' +
    'unentitled account the Atlas entitlement gate refuses first, measured 2026-12-02. ' +
    'Phase 2 to publish; retire this entry then',

  // `eventium workspaces` (2026-11-27). A RECORDED EXPOSURE, not a tolerated
  // one, and the exact consequence is nameable rather than vague.
  //
  // The route is deployed and live -- probed on production, 401 without a
  // credential, against a `POST /api/zz-nonexistent` control answering 405,
  // so the 401 is route registration and not a uniform refusal. It is simply
  // absent from the published developer contract (37 paths in
  // `/api/openapi.json`, 127,743 bytes on 2026-11-27).
  //
  // Describing an operation in the contract IS the authorization grant, so
  // the consequence is specific: an API-key caller reaches this route today
  // ONLY because the UNPUBLISHED branch is audit-only. It begins refusing
  // with `not_in_published_contract` the day `API_KEY_CONTRACT_STRICT` is
  // enabled — the flag is `_security_flag("API_KEY_CONTRACT_STRICT", False)`
  // in `backend/app.py`, read by the branch that emits that reason.
  //
  // CITED BY SYMBOL, NOT BY LINE. This comment previously said
  // `app.py:6374,6549`, and Phase 2 reported those do not resolve in their
  // clone — line numbers in that file identify LINEAGE, so a line citation
  // silently misleads whoever reads it from a different tree. The flag name
  // and the reason string are stable across lineages; the positions are not.
  // That is a latent break
  // with a flag on it, not a hypothetical.
  //
  // Recorded here rather than deferred because remote workspace discovery is
  // an existing R1 requirement, and `workspaceId` was previously settable but
  // not discoverable -- a prerequisite a developer could not satisfy from
  // inside the product. The dependency is Phase 2's: publishing
  // `GET /api/workspaces` in the developer contract retires this entry.
  //
  // If this entry is still here when that happens, the guard below fails
  // naming it, which is the behaviour that keeps this list a record of
  // decisions rather than somewhere a real violation hides.
  '/api/workspaces':
    'called by `eventium workspaces` for discovery; deployed but unpublished, so ' +
    'exposed to API_KEY_CONTRACT_STRICT. Phase 2 to publish; retire this entry then',

  // `eventium projects` (2026-11-27). The same exposure as `/api/workspaces`
  // and the same retirement condition, recorded separately because they are
  // two decisions rather than one.
  //
  // Measured against the 42-operation snapshot: it contains NO operation
  // whose path contains `project` at all. Nor any of the other six
  // table-generated collections -- libraries, assets, channels, agent-teams,
  // workflows, schedules are each 0 published.
  //
  // THE ASYMMETRY WORTH RECORDING, because it is an argument and not just a
  // gap. The contract DOES publish two parameterised workspace sub-paths:
  //
  //     POST /api/workspaces/{workspace_id}/agent-selection
  //     POST /api/workspaces/{workspace_id}/memory-selection
  //
  // Describing an operation in the contract IS the authorization grant, so
  // the published surface authorises a developer to ACT on a workspace id
  // while publishing no operation that lets them OBTAIN one. The same holds
  // for projects, which the agent surface accepts as a scope. Publishing the
  // collections is therefore completing a grant that was already made in
  // part, not extending the surface.
  //
  // (I first counted these two sub-paths as "/api/workspaces: 2 published"
  // with a substring match and briefly believed my own exception entry above
  // had gone stale. The exact-path check says otherwise and the retirement
  // guard was right not to fire. A substring is not a path.)
  '/api/projects':
    'called by `eventium projects` for discovery; deployed but unpublished, so ' +
    'exposed to API_KEY_CONTRACT_STRICT. Phase 2 to publish; retire this entry then',
};

/**
 * Paths NAMED in text we show a developer, which nothing calls.
 *
 * A separate map from {@link KNOWN_UNPUBLISHED} on purpose. That one records
 * exposures to enforcement; this one records a limitation of the scanner,
 * which cannot tell a URL in a sentence from a URL in a request. Collapsing
 * them would make "exposure" mean two things and quietly devalue the list
 * that matters.
 *
 * The risk of any exception list is that a real call hides in it, so each
 * entry here carries a checkable constraint rather than a promise: the path
 * may appear ONLY in the files named, and `advice.ts` issues no requests. If
 * someone starts calling one of these from a transport module, the file set
 * changes and the test below fails.
 */
const MENTIONED_NOT_CALLED: Record<string, readonly string[]> = {
  // Named in the advice for a contract refusal, so a developer can read the
  // document that refused them. The advice is a string; nothing fetches it.
  //
  // `runtime/src/advice.ts`, not `cli/src/advice.ts`: the table moved to the
  // runtime when the VS Code extension needed it, and the CLI module is now a
  // re-export. This test caught the move on the first run after it — which is
  // the constraint working as intended, since "the file set changed" is
  // exactly the signal it exists to raise.
  '/api/openapi.json': ['runtime/src/advice.ts', 'cli/src/commands/doctor.ts'],

  // Named by `eventium projects` when a repository binding has FAILED, so a
  // developer is told the operation that recovers it instead of being left
  // with a `failure_code` and no remedy. It is the one public repository
  // route on this gateway (`unified_chat/resources.py:2722`).
  //
  // Mentioned, not called, and the distinction is the point: this CLI does
  // not retry provisioning on anyone's behalf. Retrying requires the `update`
  // action on the project, it has real side effects against the Git provider,
  // and a discovery command silently triggering it would be exactly the
  // "duplicate workspace provisioning during retries" hazard the onboarding
  // requirements forbid. So the path is printed and the developer decides.
  //
  // The checkable constraint: it may appear only in the file below, and that
  // file issues no POST. `projects.ts` does make a request -- `GET
  // /api/projects` through the shared runtime -- so the constraint here is
  // about THIS path, not about the file being request-free. If someone adds a
  // retry call, the method census in the sibling assertion and this file set
  // both change.
  '/api/projects/{project_id}/repository/retry': ['cli/src/commands/projects.ts'],
};

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else if (/\.(ts|tsx|mts|cts)$/.test(entry)) out.push(full);
  }
  return out;
}

/**
 * API paths appearing in the sources, as a literal or inside a template.
 *
 * NOT anchored to the start of a literal, which is the mistake the first
 * version made: every real call is written `` `${baseUrl}/api/...` ``, so a
 * pattern requiring the literal to begin with `/api` found the four paths
 * spelled as bare constants and missed the one built from a base URL — which
 * was `/api/api-keys/{id}`, the very path this file was written about. The
 * scanner found everything except the thing it was for.
 *
 * `${...}` becomes `{}` so a template matches a parameterised contract path.
 * Comments are stripped first, so prose mentioning an endpoint is not read as
 * a call; `//` counts as a comment only when it is not preceded by `:`, which
 * leaves `https://` alone.
 *
 * Deliberately greedy otherwise: a false positive costs a line in the
 * exception list, a false negative is the defect this exists to prevent.
 */
function calledPaths(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const pattern = /\/(?:api|\.well-known)\/[A-Za-z0-9/_.\-${}()]*/g;

  for (const dir of SOURCES) {
    for (const file of filesUnder(dir)) {
      const text = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');

      for (const match of text.matchAll(pattern)) {
        const raw = match[0];
        // A path built by concatenation ends mid-segment.
        if (raw.endsWith('/')) continue;
        const normalised = raw.replace(/\$\{[^}]*\}/g, '{}');
        // A `${` with no closing brace inside the match is a truncated
        // template, not a path.
        if (normalised.includes('$')) continue;
        const where = path.relative(DEVTOOLS, file).replace(/\\/g, '/');
        found.set(normalised, [...(found.get(normalised) ?? []), where]);
      }
    }
  }
  return found;
}

function publishedPaths(): Set<string> {
  const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as {
    operations: string[];
  };
  return new Set(
    snapshot.operations.map((operation) =>
      operation.split(' ').slice(1).join(' ').replace(/\{[^}]+\}/g, '{}'),
    ),
  );
}

describe('published developer contract', () => {
  it('has a snapshot that is plainly not empty', () => {
    // An absent or empty baseline would make every call look unpublished, or
    // nothing look unpublished, depending on which way the comparison runs.
    // Either way the test would stop measuring anything.
    const published = publishedPaths();
    expect(published.size).toBeGreaterThan(20);
    expect(published.has('/api/health')).toBe(true);
  });

  it('finds the calls it is meant to be checking', () => {
    // The scanner is the instrument. If it returns nothing, every assertion
    // below passes vacuously -- `all()` over an empty set is true. So it is
    // validated against paths that are known to be there.
    const called = calledPaths();
    expect(called.size).toBeGreaterThan(3);
    expect([...called.keys()]).toContain('/api/dev/agent/turn');
    expect([...called.keys()]).toContain('/api/health');
  });

  it('calls no unpublished path that is not a recorded exception', () => {
    const published = publishedPaths();
    const called = calledPaths();

    const violations = [...called.entries()]
      .filter(
        ([p]) => !published.has(p) && !(p in KNOWN_UNPUBLISHED) && !(p in MENTIONED_NOT_CALLED),
      )
      .map(([p, files]) => `${p} (${files.join(', ')})`);

    // THE REASON TRAVELS WITH THE FAILURE, not just in the comment above it.
    //
    // Phase 2 hit the sharper version of this today: their guard fired at
    // exactly the right moment and its message named only the cross-language
    // cost, so the rule that actually gated the decision sat in another file
    // they had to find, and didn't. A record that fires is worth little if
    // what it says is weaker than why it fired.
    //
    // This assertion was bare. A developer who tripped it saw a vitest diff
    // and nothing else, with every reason in a comment they were not reading.
    expect(
      violations,
      'This CLI calls a path the published developer contract does not describe.\n' +
        '*** PUBLISHING AN OPERATION PRE-AUTHORIZES IT FOR EVERY API KEY. ***\n' +
        'Tensed deliberately, per Phase 2 (2026-11-29): all three enforcement\n' +
        'flags default false, so TODAY publication grants nothing and\n' +
        'non-publication protects nothing. The gate is audit-only. What changes\n' +
        'is what happens WHEN a flag flips -- an undescribed route begins\n' +
        'refusing with `not_in_published_contract` under\n' +
        '`API_KEY_CONTRACT_STRICT`. So this is a latent break with a flag on it,\n' +
        'not a lint failure and not a live vulnerability.\n' +
        'Either get the path published (Phase 2), or record it in KNOWN_UNPUBLISHED\n' +
        'with its consequence named. Adding an entry should feel like a decision.',
    ).toEqual([]);
  });

  it('keeps every mentioned-only path confined to the files that may mention it', () => {
    // The checkable half of that exception list. A path tolerated because it
    // appears in prose must not start appearing in a transport module.
    const called = calledPaths();
    const escaped: string[] = [];

    for (const [p, allowed] of Object.entries(MENTIONED_NOT_CALLED)) {
      const seenIn = new Set(called.get(p) ?? []);
      for (const file of seenIn) {
        if (!allowed.includes(file)) escaped.push(`${p} now appears in ${file}`);
      }
    }

    expect(
      escaped,
      'A path tolerated only because it appears in PROSE has started appearing\n' +
        'in a module that makes requests. The exception recorded documentation,\n' +
        'not a call, so it no longer covers what the code does.\n' +
        'Move it to KNOWN_UNPUBLISHED with its authorization consequence named,\n' +
        'or stop calling it.',
    ).toEqual([]);
  });

  it('does not retry repository provisioning on the developer’s behalf', () => {
    // The checkable half of the `/repository/retry` exception. Its entry
    // above tolerates the path because it is printed as advice, and that
    // reasoning only holds while this command issues no write. Asserted
    // rather than left in a comment, because a constraint nothing enforces is
    // how an exception list stops being a record of decisions.
    //
    // Retrying has real side effects against the Git provider and needs the
    // `update` action on the project. A discovery command triggering it
    // silently is the duplicate-provisioning hazard, so the developer decides.
    const source = readFileSync(
      path.join(DEVTOOLS, 'cli', 'src', 'commands', 'projects.ts'),
      'utf8',
    );
    expect(source).toContain('/repository/retry'); // the mention is really there
    expect(source).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
  });

  it('records no mentioned-only path that nothing mentions', () => {
    const called = calledPaths();
    const unused = Object.keys(MENTIONED_NOT_CALLED).filter((p) => !called.has(p));
    expect(
      unused,
      'A MENTIONED_NOT_CALLED entry exists for a path that no longer appears\n' +
        'anywhere. Same hazard as a stale KNOWN_UNPUBLISHED entry, one step milder:\n' +
        'it pre-authorises a future mention, so the list stops describing the code.\n' +
        'Delete it.',
    ).toEqual([]);
  });

  it('records no exception that is now published', () => {
    // The other direction, so the exception list cannot quietly outlive its
    // reason. Once EV-GW-1 is published, these entries must go -- otherwise
    // the list becomes a place where a real violation can hide.
    const published = publishedPaths();
    const stale = Object.keys(KNOWN_UNPUBLISHED).filter((p) => published.has(p));
    expect(
      stale,
      'These paths are now PUBLISHED, so their KNOWN_UNPUBLISHED entries are\n' +
        'obsolete and must be retired rather than amended.\n' +
        'This is the good news case: publication PRE-AUTHORIZES the path, so the\n' +
        'exposure each entry recorded -- refusal once `API_KEY_CONTRACT_STRICT`\n' +
        'is enabled -- is gone. Delete the entries.\n' +
        'Why this guard exists: an exception list that outlives its reason stops\n' +
        'being a record of decisions and becomes somewhere a real violation hides.',
    ).toEqual([]);
  });

  it('records no exception for a path nothing calls', () => {
    const called = calledPaths();
    const unused = Object.keys(KNOWN_UNPUBLISHED).filter((p) => !called.has(p));
    expect(
      unused,
      'A KNOWN_UNPUBLISHED entry exists for a path nothing calls any more.\n' +
        'Harmless today and dangerous later: a stale entry pre-authorises a\n' +
        'future call to that path, so the next person to add one inherits an\n' +
        'exception nobody decided to grant them. Delete it.',
    ).toEqual([]);
  });

  it('calls the published spelling of key revocation', () => {
    // The specific defect this file was written for. `/revoke` is a real,
    // working route and not in the contract.
    const called = calledPaths();
    expect([...called.keys()].filter((p) => p.includes('/revoke'))).toEqual([]);
    expect([...called.keys()]).toContain('/api/api-keys/{}');
  });
});
