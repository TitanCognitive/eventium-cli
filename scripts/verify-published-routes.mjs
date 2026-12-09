#!/usr/bin/env node
/**
 * Every route the DevTools clients call must be PUBLISHED in the developer
 * contract, cited by URL.
 *
 * WHY THIS EXISTS. Describing an operation in the developer contract IS the
 * authorization grant: `api_key_operation_decision()` returns `allow` for a
 * published operation and `unpublished` otherwise. That gate is audit-only
 * today. The day it starts enforcing, any route we call that is absent from
 * the published document returns a refusal for a request with nothing wrong
 * with it -- no test of ours would surface it, because the request is
 * correct and only its absence from a document is not.
 *
 * NAME THE FLAG, because there are TWO and they guard DIFFERENT decisions
 * with different reason strings. Read from `backend/app.py` on 2026-11-27
 * rather than taken from a peer's message:
 *
 *   decision     refusal reason              gated by                    default
 *   DENY         outside_published_contract  API_KEY_CONTRACT_ENFORCED   False
 *   UNPUBLISHED  not_in_published_contract   API_KEY_CONTRACT_STRICT     False
 *
 * NO LINE NUMBERS, deliberately. This table used to carry
 * `app.py:6361,6524` and `app.py:6374,6549`; Phase 2 reported on 2026-11-29
 * that those positions do not resolve in their clone. Line numbers in that
 * file identify LINEAGE, so citing them points a reader on another tree at
 * unrelated code while looking authoritative. Both flags are read via
 * `_security_flag(<NAME>, False)` and each reason string is unique, so the
 * NAME and the REASON are findable by search in any lineage. Prefer those.
 *
 * A route we call that is simply undescribed takes the UNPUBLISHED branch,
 * so `API_KEY_CONTRACT_STRICT` is the flag whose flip this script guards
 * against. Both default False, which is why everything passes today.
 * Writing "the contract gate" would leave the next reader free to cite the
 * wrong one, and a refusal attributed to the wrong gate measures nothing.
 *
 * WHY IT CITES A URL AND NOT "THE SERVED DOCUMENT". This host serves TWO
 * OpenAPI documents and they disagree on exactly the axis an auth path would
 * consult (measured 2026-11-27):
 *
 *   /api/openapi.json              127,743 B  "Eventium API"          37 paths  ApiKeyAuth alone
 *   /apidocs/gateway_openapi.json  102,308 B  "Eventium API Gateway"  41 paths  6 schemes, incl.
 *                                                                              an undeprecated BearerAuth
 *
 * The developer paths are a proper subset (37 of 41, nothing published and
 * missing from the gateway document). The trap is the naming: the served
 * file sharing a NAME with the repo's raw input is the one that AGREES with
 * that input, and it advertises Bearer as live on a host where Bearer has
 * sunset. So "measure the served document rather than the repo" is the right
 * instinct on the wrong axis. Only the document named below is the contract,
 * and this script prints which one it read.
 *
 * THREE OUTCOMES, NOT TWO. "Unpublished" and "could not be determined" are
 * different answers and the exit codes keep them apart, because the shared
 * edge proxy in front of this platform returns intermittent 502s and a
 * fetch failure must never read as a clean bill.
 *
 *   0  every called route is published
 *   1  at least one called route is NOT published   <- the finding
 *   2  the instrument could not run                 <- says nothing either way
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTRACT_URL = 'https://api.eventium.ai/api/openapi.json';
const ATTEMPTS = 4;

const here = path.dirname(fileURLToPath(import.meta.url));
const devtools = path.resolve(here, '..');

/**
 * Routes named in the shipped source of the three packages.
 *
 * The pattern does NOT anchor at the start of a string literal. The first
 * version did, and it silently dropped `/api/api-keys/{key_id}` and
 * `/api/developer/mcp-test/catalog` -- both built as `${baseUrl}/api/...`,
 * both routes I had read minutes earlier. It returned six plausible routes
 * rather than an implausible zero, which is why the positive control below
 * is not optional.
 */
function calledRoutes() {
  const found = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        const source = readFileSync(full, 'utf8');
        for (const match of source.matchAll(/\/api\/[A-Za-z0-9/_${}.-]+/g)) {
          const route = match[0]
            .replace(/\$\{[^}]*\}/g, '{id}')
            .replace(/[.,)`'"\s]+$/, '');
          found.add(route);
        }
      }
    }
  };
  for (const pkg of ['runtime', 'cli', 'vscode']) walk(path.join(devtools, pkg, 'src'));
  return found;
}

/**
 * Routes that are NOT product calls and must not be scored.
 *
 * Each is here for a stated reason rather than to make the run green. A
 * deliberate 404 control and a documentation URL are not operations; the
 * `/revoke` spelling appears only inside the comment explaining why we do
 * NOT use it, and scoring it would turn that explanation into a failure.
 */
const NOT_A_PRODUCT_CALL = new Map([
  ['/api/zz-nonexistent', 'a deliberate 404 control for route-existence probing'],
  ['/api/openapi.json', 'the contract document itself, not an operation'],
  ['/api/api-keys/{id}/revoke', 'named only in the comment explaining why DELETE is used instead'],
  ['/api/', 'a prefix, not a route'],
  ['/api/dev/agent/', 'the gateway lane prefix, not a route'],
]);

/** Prefix-shaped leftovers and obvious non-routes. */
function isScorable(route) {
  if (NOT_A_PRODUCT_CALL.has(route)) return false;
  if (route.endsWith('/')) return false;
  if (route.includes('encodeURIComponent')) return false; // a template fragment
  if (route.endsWith('}') && !route.includes('/{')) return false;
  return true;
}

async function fetchContract() {
  let last = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const controller = new AbortController();
      // NOT `AbortSignal.timeout`: it leaves a live handle, and node exited
      // with a libuv assertion and status 127 -- overwriting the real exit
      // code with one this script never defines. An instrument whose exit
      // code can be replaced by its own cleanup cannot be scored on it.
      const timer = setTimeout(() => controller.abort(), 25_000);
      let response;
      try {
        response = await fetch(CONTRACT_URL, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (response.ok) return { document: await response.json(), attempts: attempt };
      last = `HTTP ${response.status}`;
      // A 4xx is the service's answer. A 5xx on this edge is usually not.
      if (response.status >= 400 && response.status < 500) break;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
  return { document: null, attempts: ATTEMPTS, reason: last };
}

/**
 * An OpenAPI path template's parameter NAME is arbitrary and a client's URL
 * never carries it, so `/api/api-keys/{id}` and `/api/api-keys/{key_id}` are
 * the SAME operation. Comparing the two sides by string equality reported
 * the DELETE route as unpublished on the first run -- a false positive
 * manufactured entirely by my own normalisation of
 * `${encodeURIComponent(credentialId)}` into `{id}`. Erase the names on both
 * sides before comparing.
 */
function shape(route) {
  return route.replace(/\{[^}]*\}/g, '{}');
}

async function main() {
  /**
 * WHAT THIS SCRIPT MEASURES, scoped so it is not read as more.
 *
 * It enumerates what our CLIENTS CALL, read from their own source, and checks
 * those against the published contract. A client's calls are written down
 * literally, so source is a sound instrument for that.
 *
 * It says NOTHING about what the platform SERVES. Phase 2 established why
 * that distinction is load-bearing: the resource collections are generated
 * from a table (`RESOURCE_SPECS`), so seven of them have no literal path at
 * any route site and are invisible to every source scan at once. For what is
 * served, probe the host.
 */

/**
 * The (METHOD, path) pairs our clients issue, each tied to the call site that
 * proves it.
 *
 * WHY DECLARED RATHER THAN SCANNED. A path literal in source carries no
 * method, so the method cannot be derived the way the path can. Declaring the
 * pairs makes the claim checkable in BOTH directions: `pattern` must still be
 * found in `file`, so a declaration cannot outlive the call site it describes
 * — the same discipline as `KNOWN_UNPUBLISHED` and `TEMPLATE_CODE_SITES`,
 * both of which have now fired on a stale entry.
 *
 * WHY THE METHOD HALF IS WORTH CHECKING AT ALL, which was theoretical this
 * morning and is not any more. `/api/api-keys/{key_id}` publishes DELETE
 * ONLY, while the service registers PUT, PATCH, DELETE and a POST revoke on
 * it. A path-level audit clears all four because the PATH is published — and
 * the PUT was serving `key_hash`, the stored authentication verifier, which
 * Phase 2 fixed on 2026-11-27. Nobody had reviewed it, partly because a
 * path-level check reported nothing to review.
 *
 * Our client calls DELETE there, which is the published method; the point is
 * that this script could not previously have told the difference.
 */
const METHOD_CALLS = [
  { method: 'GET', path: '/api/dev/agent/models', file: 'runtime/src/transport/gateway.ts', pattern: /MODELS_PATH, \{ method: 'GET' \}/ },
  { method: 'POST', path: '/api/dev/agent/turn', file: 'runtime/src/transport/gateway.ts', pattern: /method: 'POST'/ },
  { method: 'DELETE', path: '/api/api-keys/{key_id}', file: 'cli/src/commands/logout.ts', pattern: /method: 'DELETE'/ },
  { method: 'GET', path: '/api/workspaces', file: 'cli/src/commands/workspaces.ts', pattern: /\/api\/workspaces/ },
];

/**
 * Recorded exposures, read from the ONE place they are already recorded.
 *
 * `cli/test/contract.test.ts` holds `KNOWN_UNPUBLISHED`: paths a client calls
 * that the contract does not describe, each with a written reason and a
 * retirement condition. Parsing that list rather than keeping a second copy
 * here is deliberate — two lists of the same decisions drift, and the drift
 * shows up as one instrument contradicting the other with no way to tell
 * which is stale.
 *
 * The extraction is checked below: if it finds nothing, this script refuses
 * rather than silently treating every exposure as a violation.
 */
function recordedExposures() {
  const source = readFileSync(
    path.join(devtools, 'cli', 'test', 'contract.test.ts'),
    'utf8',
  );
  const start = source.indexOf('const KNOWN_UNPUBLISHED');
  if (start < 0) return null;
  const end = source.indexOf('\n};', start);
  if (end < 0) return null;
  const block = source.slice(start, end);
  const found = new Set();
  // Keys only: a quoted path at the start of a line, before its colon.
  for (const match of block.matchAll(/^\s*'(\/[^']+)':/gm)) found.add(match[1]);
  return found;
}

const routes = calledRoutes();

// THE POSITIVE CONTROL. Two known-present routes, one of them the exact
// route the first version of this extraction could not see. If the scan
// cannot find these, it cannot be trusted to find an absence either, and the
// honest outcome is "could not run" rather than "nothing unpublished".
  const CONTROL = ['/api/dev/agent/models', '/api/developer/mcp-test/catalog'];
  const missingControl = CONTROL.filter((route) => !routes.has(route));
  if (missingControl.length > 0) {
  console.error('INSTRUMENT UNUSABLE — the source scan missed known-present routes:');
  for (const route of missingControl) console.error(`  ${route}`);
  console.error('\nA scan that cannot see a route it was pointed at cannot establish an absence.');
  return 2;
  }

  const scorable = [...routes].filter(isScorable).sort();

  const { document, attempts, reason } = await fetchContract();
  if (document === null) {
  console.error(`INSTRUMENT UNUSABLE — could not read ${CONTRACT_URL}`);
  console.error(`  ${attempts} attempts, last: ${reason}`);
  console.error('\nThis says NOTHING about whether the routes are published.');
  return 2;
  }

  const publishedRaw = Object.keys(document.paths ?? {});
  const published = new Set(publishedRaw);
  const publishedShapes = new Set(publishedRaw.map(shape));
  console.log(`contract : ${CONTRACT_URL}`);
  console.log(`           "${document.info?.title}", ${published.size} paths, read on attempt ${attempts}`);
  console.log(
  `schemes  : ${Object.keys(document.components?.securitySchemes ?? {}).sort().join(', ')}`,
  );
  console.log(`           top-level security: ${JSON.stringify(document.security)}`);
  console.log(`scanned  : ${scorable.length} routes called by runtime/cli/vscode\n`);

// A contract with no paths would pass every membership test below. Refuse it.
  if (published.size === 0) {
  console.error('INSTRUMENT UNUSABLE — the document has no paths; every check would pass vacuously.');
  return 2;
  }

  const exposures = recordedExposures();
  if (exposures === null || exposures.size === 0) {
    console.error('INSTRUMENT UNUSABLE — could not read KNOWN_UNPUBLISHED from');
    console.error('  cli/test/contract.test.ts');
    console.error('\nWithout it every recorded exposure would score as a new violation, which');
    console.error('would be a confident wrong answer rather than a missing one.');
    return 2;
  }
  console.log(`exposures: ${exposures.size} recorded in cli/test/contract.test.ts\n`);

  const unpublished = [];
  for (const route of scorable) {
    const ok = published.has(route) || publishedShapes.has(shape(route));
    const recorded = exposures.has(route);
    const label = ok ? 'published  ' : recorded ? 'exposure   ' : 'UNPUBLISHED';
    console.log(`  ${label}  ${route}${!ok && recorded ? '  (recorded, with a retirement condition)' : ''}`);
    if (!ok && !recorded) unpublished.push(route);
  }

  // A recorded exposure that the contract now publishes is a STALE record,
  // and a stale record is where a real violation hides. Same two-direction
  // rule the test file applies to its own list.
  const retired = [...exposures].filter(
    (route) => published.has(route) || publishedShapes.has(shape(route)),
  );
  if (retired.length > 0) {
    console.error('\nFAIL — recorded exposure(s) the contract now publishes; retire them:');
    for (const route of retired) console.error(`  ${route}`);
    return 1;
  }

  console.log('\nexcluded from scoring, with reasons:');
  for (const [route, why] of NOT_A_PRODUCT_CALL) console.log(`  ${route} — ${why}`);

  // ---- the METHOD half ----------------------------------------------------
  console.log('\nmethods, for the call sites that declare one:');
  const methodProblems = [];
  const verifiedPaths = new Set();
  for (const call of METHOD_CALLS) {
    let source = '';
    try {
      source = readFileSync(path.join(devtools, call.file), 'utf8');
    } catch (error) {
      // The REASON, not a guess at it. The first version called `read()`,
      // which this script does not define, and the broad catch reported a
      // ReferenceError as "declared call site is unreadable" -- four times,
      // confidently, about four files that were all perfectly readable. A
      // catch that substitutes a domain explanation for the actual error is
      // the same defect as a client telling a developer the service was
      // silent.
      methodProblems.push(
        `${call.method} ${call.path} — could not read ${call.file}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    // DIRECTION ONE: the declaration must still describe real source. A
    // declaration that outlives its call site is how a list stops being a
    // record and becomes a place a real violation hides.
    if (!call.pattern.test(source)) {
      methodProblems.push(
        `${call.method} ${call.path} — declared at ${call.file}, but its call site no longer matches ${call.pattern}`,
      );
      continue;
    }
    verifiedPaths.add(call.path);

    // DIRECTION TWO: the contract must publish that METHOD, not merely the path.
    const entry = document.paths?.[call.path] ?? document.paths?.[call.path.replace(/\{[^}]*\}/g, '{}')];
    const operations = entry
      ? Object.keys(entry).filter((key) =>
          ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(key),
        )
      : [];
    if (operations.length === 0) {
      // The path itself is unpublished; already scored above, so not counted twice.
      console.log(`  ${call.method.padEnd(6)} ${call.path}  (path unpublished — scored above)`);
      continue;
    }
    const ok = operations.includes(call.method.toLowerCase());
    console.log(
      `  ${ok ? 'ok    ' : 'WRONG '} ${call.method.padEnd(6)} ${call.path}  published: ${operations.join(',')}`,
    );
    if (!ok) {
      methodProblems.push(
        `${call.method} ${call.path} — contract publishes only ${operations.join(',')}`,
      );
    }
  }

  // And say plainly which called paths have NO method declared, rather than
  // letting silence read as coverage.
  const undeclared = scorable.filter((route) => !verifiedPaths.has(route));
  if (undeclared.length > 0) {
    console.log('\nmethod NOT verified for these called paths (no declared call site):');
    for (const route of undeclared) console.log(`  ${route}`);
    console.log('  These are GET-by-default fetches; the path is checked, the method is not.');
  }

  if (methodProblems.length > 0) {
    console.error(`\nFAIL — ${methodProblems.length} method problem(s):`);
    for (const problem of methodProblems) console.error(`  ${problem}`);
    console.error('\nA path-level check clears an unpublished METHOD on a published path. That is');
    console.error('not hypothetical: /api/api-keys/{key_id} publishes DELETE only while the');
    console.error('service registers PUT, PATCH, DELETE and POST revoke there, and the PUT was');
    console.error('serving the stored authentication verifier until it was fixed on 2026-11-27.');
    return 1;
  }

  if (unpublished.length > 0) {
  console.error(`\nFAIL — ${unpublished.length} called route(s) absent from the developer contract.`);
  console.error('Describing an operation in the contract IS the authorization grant, so each of');
  console.error('these is refused the day the contract gate stops being audit-only.');
  return 1;
  }

  // The summary must not say "all published" when some are exposures. A PASS
  // here means "no UNRECORDED violation", which is a weaker and truer claim,
  // and the exposure count has to appear in it or the line reads as a clean
  // bill the measurement does not support.
  const exposed = scorable.filter((route) => exposures.has(route));
  const publishedCount = scorable.length - exposed.length;
  console.log(
    `\nPASS — no unrecorded violations. ${publishedCount} of ${scorable.length} called routes ` +
      `published in the document named above; ${exposed.length} recorded exposure(s)` +
      (exposed.length > 0 ? `: ${exposed.join(', ')}` : '') +
      '.',
  );
  if (exposed.length > 0) {
    console.log(
      '  An exposure is reachable today only because the UNPUBLISHED branch is audit-only.',
    );
  }
  return 0;
}

// `process.exitCode` + a natural end, NOT `process.exit()`. Calling
// `process.exit(1)` here ended the process while a handle was still closing:
// node raised a libuv assertion and returned 127, a code this script never
// defines, on the FAIL path ONLY. The verdict printed correctly and the
// number said "crashed" -- so a CI step scoring the exit code would have
// read a real finding as an infrastructure problem. The PASS path exited 0
// and looked fine, which is why one arm of a mutation test would have
// missed it.
process.exitCode = await main();
