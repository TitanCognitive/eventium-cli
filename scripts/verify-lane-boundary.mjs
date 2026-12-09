/**
 * Does the Atlas entitlement boundary sit where the approved candidate says?
 *
 *     EVENTIUM_KEY_CLASS=real EVENTIUM_API_KEY=... \
 *       node devtools/scripts/verify-lane-boundary.mjs
 *
 * ## What this measures, and why three probes rather than two
 *
 * The owner-approved R1 candidate (`b674e6f`, Eventium_API, tag
 * `r1-acceptance-20261126`) exempts exactly two routes from the Atlas
 * entitlement gate:
 *
 *     DEVELOPER_PLATFORM_PATH_PREFIXES = ("/api/dev/agent/",)   app.py:6063
 *
 * swept and pinned by Phase 2's `test_developer_lane_breadth.py` to exactly
 * `{/api/dev/agent/models, /api/dev/agent/turn}`. Everything else, including
 * all 28 `/v1/` session operations, keeps requiring the entitlement BY OWNER
 * DIRECTION. A key's scopes are not an entitlement.
 *
 * So after the deploy there are two lanes returning the SAME STATUS CODE from
 * the SAME route decorator, with OPPOSITE meanings:
 *
 *     403 on /api/dev/agent/  -> a regression, or a bad deploy
 *     403 on /v1/             -> the documented product boundary
 *
 * My first design was Lane A (expect 2xx) plus a nonexistent route (expect
 * 404). Phase 7 pointed out that pair proves the credential is not refused
 * everywhere but does NOT demonstrate the boundary, and they were right. The
 * middle probe is theirs and it is the load-bearing one:
 *
 *   A 2xx ON LANE B WOULD MEAN THE EXEMPTION HAD WIDENED PAST THE GATEWAY.
 *
 * That is the actual security risk in this change, and the pair I proposed
 * could not have detected it. Phase 1 sharpened the same point from the other
 * side: the carve-out is a PREFIX, not an exact path, so it covers routes that
 * do not exist yet, and "it is an allowlist" does not by itself make it safe.
 *
 * ## Why the credential CLASS is mandatory rather than inferred
 *
 * `_is_sandbox_api_key()` early-returns before the gate, so a SANDBOX key
 * reaches all 28 `/v1/` operations a real key cannot. A sandbox key would make
 * Lane B answer 2xx — reading identically to the exemption having widened,
 * which is the one thing this script exists to catch. It would be the loudest
 * possible false alarm, and the inverse false pass is just as available.
 *
 * A client cannot tell the two classes apart: the server keys off the key's
 * NAME (`name.lower().startswith("sandbox key")`), which is not in the
 * credential. So the class is DECLARED, recorded in the evidence, and a
 * sandbox declaration marks Lane B UNMEASURED rather than passed. Evidence
 * that does not name its credential class is not evidence here.
 *
 * ## Why it retries
 *
 * The shared edge proxy is CPU-starved and returns intermittent 502s; TLS
 * handshake time alone varies by seconds. One probe is not a verdict on this
 * infrastructure. Transport failures and 502/503/504 are retried with backoff
 * and the attempt count is reported, so a pass never rests on a single sample.
 *
 * ## Exit codes, kept distinct on purpose
 *
 *     0  the boundary holds
 *     1  the boundary is WRONG (a real finding, named)
 *     2  COULD NOT RUN - nothing was measured, which is not a pass
 *
 * The 2 is not decoration. An earlier script of mine reported INCOMPATIBLE
 * when it had not run at all, which is the exact conflation it existed to
 * prevent elsewhere.
 */

const HOST = process.env.EVENTIUM_API_HOST ?? 'https://api.eventium.ai';
const KEY = process.env.EVENTIUM_API_KEY ?? '';
const KEY_CLASS = (process.env.EVENTIUM_KEY_CLASS ?? '').toLowerCase();

const ATTEMPTS = 4;
const TIMEOUT_MS = 20_000;
const RETRY_STATUS = new Set([502, 503, 504]);

// THE ABSENT-ROUTE CONTROL'S EXPECTED STATUS DEPENDS ON THE PREFIX.
// Under `/v1/` an unregistered path answers 404. Under `/api/` it answers
// **405**, which Phase 7 measured directly on a nonexistent `/api/guest/`
// sibling and wrote into R1X-073's criterion. So the registered/unregistered
// discriminator is 401-vs-405 under `/api/` and 401-vs-404 under `/v1/`.
// The control below is a `/v1/` path, so 404 is its correct expected value --
// and a future control moved to the `/api/` prefix that still expects 404
// would read as a broken control while working perfectly.
//
/** Lane A is the exempted gateway; Lane B is everything the gate still holds. */
const PROBES = [
  {
    id: 'lane-a',
    lane: 'A (exempt)',
    prefix: '/api/dev/agent/',
    method: 'GET',
    path: '/api/dev/agent/models',
    expect: 'a 2xx',
    // GET rather than POST /turn, for two reasons. Phase 7 established that a
    // GET probe of the gateway distinguishes registration from execution; and
    // a boundary measurement should not create production state.
    ok: (s) => s >= 200 && s < 300,
  },
  {
    id: 'lane-b',
    lane: 'B (gated)',
    prefix: '/v1/',
    method: 'POST',
    path: '/v1/sessions',
    expect: 'a 403',
    ok: (s) => s === 403,
    body: { client_request_id: 'lane-boundary-probe', workflow_mode: 'chat' },
  },
  {
    id: 'control',
    lane: 'B (absent)',
    prefix: '/v1/',
    method: 'GET',
    path: '/v1/nonexistent-control-9931',
    expect: 'a 404',
    // Without this, "this operation refuses me" and "this credential refuses
    // everywhere" are the same observation.
    ok: (s) => s === 404,
  },
];

function fail(message, extra = []) {
  console.error(`COULD NOT RUN: ${message}`);
  for (const line of extra) console.error(`  ${line}`);
  console.error('  Nothing was measured. This is NOT a pass.');
  process.exit(2);
}

if (!KEY) {
  fail('EVENTIUM_API_KEY is not set.', [
    'Lane B cannot be distinguished from an unauthenticated refusal without it.',
  ]);
}
if (KEY_CLASS !== 'real' && KEY_CLASS !== 'sandbox') {
  fail('EVENTIUM_KEY_CLASS must be set to `real` or `sandbox`.', [
    'RETRACTED 2026-11-27: an earlier version of this text said no key on',
    'production could be sandbox and told you to declare `real`. That rested',
    'on SANDBOX_USER_ID being a 20-char non-UUID, which was a REDACTION',
    'MARKER read as the value. The real value is a 36-char UUID, so',
    '_is_sandbox_api_key() CAN return True. Declare the conservative class',
    'unless a session with host access has told you this key is not sandbox.',
    'A sandbox key early-returns before the Atlas gate and reaches all 28',
    '/v1/ operations a real key cannot, so it would make Lane B answer 2xx --',
    'indistinguishable from the exemption having widened. The client cannot',
    'tell the classes apart (the server keys off the key NAME), so the class is',
    'declared and recorded. Evidence that does not name its class is not evidence.',
  ]);
}

/** One probe, retried over transport failures and edge 5xx. Never logs the key. */
async function probe(p) {
  const url = `${HOST}${p.path}`;
  const init = {
    method: p.method,
    headers: {
      // X-Api-Key, not Bearer: Bearer compatibility has expired on this host.
      'X-Api-Key': KEY,
      ...(p.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(p.body ? { body: JSON.stringify(p.body) } : {}),
  };

  const transportErrors = [];
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    let response;
    // An explicit controller with a CLEARED timer, not `AbortSignal.timeout`.
    //
    // Measured, by exercising this script against a stub before ever using it
    // to measure: `AbortSignal.timeout(20_000)` leaves a pending timer after a
    // fast reply, and `process.exit()` with that handle still closing trips a
    // libuv assertion on Windows —
    //
    //   Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c
    //
    // The script printed a CORRECT verdict and then exited 127, which is
    // outside the 0/1/2 contract documented above. Anything reading the exit
    // code — CI, another session, me — would have seen neither a pass, a
    // finding, nor a could-not-run.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      response = await fetch(url, { ...init, signal: abort.signal });
    } catch (error) {
      clearTimeout(timer);
      transportErrors.push(`attempt ${attempt}: ${error?.message ?? error}`);
      if (attempt === ATTEMPTS) {
        return { ...p, status: null, attempts: attempt, transportErrors };
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }
    clearTimeout(timer);

    const text = await response.text().catch(() => '');
    if (RETRY_STATUS.has(response.status) && attempt < ATTEMPTS) {
      transportErrors.push(`attempt ${attempt}: ${response.status} from the edge`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { ...p, status: response.status, attempts: attempt, transportErrors, body: parsed, raw: text };
  }
  return { ...p, status: null, attempts: ATTEMPTS, transportErrors };
}

/**
 * Which gate refused, by name. Phase 7 asserts on this rather than on the
 * body's field set, deliberately: pinning a shape is how a later DX
 * improvement reads as a regression.
 */
function namedGate(result) {
  const b = result.body;
  if (!b || typeof b !== 'object') return null;
  if (typeof b.reason === 'string' && b.reason) return b.reason;
  if (typeof b.error === 'string' && b.error) return b.error;
  return null;
}

const results = [];
for (const p of PROBES) {
  // Sequential, not parallel: three concurrent probes at a CPU-starved edge
  // is a way to manufacture the 502s this script retries over.
  results.push(await probe(p));
}

console.log(`host         : ${HOST}`);
console.log(`key          : present, class=${KEY_CLASS} (never logged)`);
console.log(`candidate    : b674e6f expected; verify the RUNNING revision separately`);
console.log('');
console.log('lane        prefix            method path                          status  gate');
console.log('----------- ----------------- ------ ----------------------------- ------- ----------------');
for (const r of results) {
  const status = r.status === null ? 'NO REPLY' : String(r.status);
  // Phase 7's correction, 2026-11-27: a status without the gate that produced
  // it carries a meaning the reader supplies. Printing `200  -` next to
  // `403  atlas_entitlement_absent` reads as "no gate on lane A", and that is
  // wrong -- the route still demands a credential and answers 401 without one
  // (their R1X-073 is a PASSED row asserting exactly that). What is exempt is
  // the ATLAS ENTITLEMENT, not authentication.
  const gate =
    namedGate(r) ??
    (r.id === 'lane-a' && r.status !== null && r.status >= 200 && r.status < 300
      ? 'authenticated; entitlement n/a here'
      : '-');
  console.log(
    `${r.lane.padEnd(11)} ${r.prefix.padEnd(17)} ${r.method.padEnd(6)} ${r.path.padEnd(29)} ${status.padEnd(7)} ${gate}`,
  );
}
console.log('');
for (const r of results) {
  if (r.attempts > 1 || r.transportErrors.length) {
    console.log(`${r.id}: settled on attempt ${r.attempts}`);
    for (const line of r.transportErrors) console.log(`    ${line}`);
  }
}

const byId = Object.fromEntries(results.map((r) => [r.id, r]));
const unreachable = results.filter((r) => r.status === null);
if (unreachable.length) {
  fail(`${unreachable.length} of ${results.length} probes got no reply after ${ATTEMPTS} attempts.`, [
    'A CPU-starved edge and a missing deploy look alike from here.',
    ...unreachable.map((r) => `${r.id} (${r.path}): ${r.transportErrors.at(-1) ?? 'no detail'}`),
  ]);
}

// A 503 carrying an Atlas reason is a DEPENDENCY failure, not a denial. The
// candidate separates these on purpose; conflating them makes a database
// outage look like a policy decision, and then someone "fixes" the entitlement.
const dependency = results.filter((r) => r.status === 503);
if (dependency.length) {
  fail('a 503 answered at least one probe, so authorization was never reached.', [
    ...dependency.map((r) => `${r.id}: 503 gate=${namedGate(r) ?? '-'}`),
    'Dependency failure is not an authorization verdict in either direction.',
  ]);
}

const findings = [];

if (!byId['lane-a'].ok(byId['lane-a'].status)) {
  findings.push(
    `LANE A IS REFUSED. ${byId['lane-a'].method} ${byId['lane-a'].path} returned ` +
      `${byId['lane-a'].status} (gate=${namedGate(byId['lane-a']) ?? '-'}), expected ${byId['lane-a'].expect}. ` +
      'On this prefix that is a REGRESSION or a bad deploy, not the known boundary. ' +
      'Check the RUNNING revision is b674e6f before concluding the fix is wrong.',
  );
}

if (byId['lane-b'].status >= 200 && byId['lane-b'].status < 300) {
  findings.push(
    `THE EXEMPTION HAS WIDENED PAST THE GATEWAY. ${byId['lane-b'].path} returned ` +
      `${byId['lane-b'].status}; /v1/ must still be gated. This is the security risk in ` +
      'the carve-out, and it is worse than a regression. ' +
      (KEY_CLASS === 'sandbox'
        ? 'BUT the declared class is `sandbox`, which produces exactly this result legitimately -- re-run with a real key before reporting it.'
        : 'The declared class is `real`, so a sandbox early-return does not explain it.'),
  );
} else if (!byId['lane-b'].ok(byId['lane-b'].status)) {
  findings.push(
    `LANE B ANSWERED ${byId['lane-b'].status}, expected ${byId['lane-b'].expect} ` +
      `(gate=${namedGate(byId['lane-b']) ?? '-'}). A different refusal is still a refusal: ` +
      'read which gate named itself rather than the status alone.',
  );
}

if (!byId['control'].ok(byId['control'].status)) {
  findings.push(
    `THE CONTROL IS NOT A 404 (${byId['control'].status}). Without an honest 404 on an ` +
      'absent route, "this operation refuses me" and "this credential refuses everywhere" ' +
      'are the same observation, and the Lane B result above means nothing.',
  );
}

console.log('');

// ONE if/else CHAIN WITH `process.exitCode`, AND NO `process.exit()` HERE.
//
// Measured by exercising this script against a stub before using it to
// measure anything — Phase 7's rule that a first use and a first measurement
// must not be the same event.
//
// Every verdict path that called `process.exit(n)` after a fetch exited 127:
// a libuv assertion at teardown with a socket still closing, on Windows. The
// script printed the CORRECT verdict and then returned a code outside its own
// documented 0/1/2 contract, so a caller reading the status — CI, Phase 7,
// me — would have seen neither a pass, a finding, nor a could-not-run.
//
// Clearing the abort timer was not enough; the handle is the connection. The
// paths that drained naturally were always right, so the fix is to let every
// path drain: set the code and fall off the end.
if (findings.length) {
  console.error('BOUNDARY IS NOT WHERE THE APPROVED CANDIDATE SAYS:\n');
  for (const f of findings) console.error(`  - ${f}\n`);
  process.exitCode = 1;
} else if (KEY_CLASS === 'sandbox') {
  console.log('LANE A OK; LANE B UNMEASURED.');
  console.log('  A sandbox key early-returns before the Atlas gate, so its Lane B result');
  console.log('  cannot distinguish "the boundary holds" from "the exemption widened".');
  console.log('  Lane A is a real measurement. The boundary is NOT verified. Not a pass.');
  process.exitCode = 2;
} else {
  reportSuccess();
}

function reportSuccess() {
  console.log('OK: the boundary is where the approved candidate says it is.');
console.log(`  Lane A  ${byId['lane-a'].path} -> ${byId['lane-a'].status}  (exempt, gateway reachable)`);
console.log(`  Lane B  ${byId['lane-b'].path} -> ${byId['lane-b'].status}  (gated, gate=${namedGate(byId['lane-b']) ?? '-'})`);
console.log(`  Control ${byId['control'].path} -> ${byId['control'].status}  (absent, not a blanket refusal)`);
console.log('');
console.log('This is a Phase 3 MEASUREMENT with its prefixes recorded, not a');
console.log('certification result. Disposition belongs to Phase 7, and no row of');
console.log('theirs is scoreable until the QA identity can sign in.');
}
