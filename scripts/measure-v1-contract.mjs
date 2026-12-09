/**
 * Measures the actual /v1 execution contract, the moment a credential exists.
 *
 * Built BEFORE the credential arrives and rehearsed against a stub, for the
 * same reason the R1X-061 burst was: a script first typed at the moment it
 * matters is a script whose bugs are paid for in real requests. That rehearsal
 * found two bugs in the burst harness that would have inverted its result.
 *
 * It answers the questions that three separate relayed claims failed to, each
 * of which was retracted: what the /v1 streams actually emit, whether Apex
 * honours Last-Event-ID, and whether a turn survives a client disconnect.
 * Nothing here infers from route existence; every row is a reading.
 *
 * ## Credential handling
 *
 * Read from EVENTIUM_ACCEPTANCE_KEY -- a distinct name from EVENTIUM_API_KEY so
 * the acceptance identity cannot be confused with the existing developer key,
 * and so this script cannot accidentally run on the wrong credential class.
 * That matters because `_is_sandbox_api_key` returns early and bypasses the
 * Atlas gate, so a pass on a sandbox key is a mocked success in the shape of a
 * live one.
 *
 * The key is NEVER printed, not even partially. Only its presence and length.
 * Response headers are captured through an ALLOWLIST rather than dumped: a
 * response can echo things that should not reach a file on disk, and "read it
 * all and redact later" is how a credential ends up in evidence.
 *
 * ## Usage
 *
 *   EVENTIUM_ACCEPTANCE_KEY=... node scripts/measure-v1-contract.mjs [baseUrl]
 *
 * Writes one JSON object per probe to stdout, and a summary table to stderr.
 */

const BASE = process.argv[2] ?? 'https://api.eventium.ai';
const KEY = (process.env.EVENTIUM_ACCEPTANCE_KEY ?? '').trim();

/** Headers worth recording. Everything else is ignored, not redacted. */
const HEADER_ALLOWLIST = [
  'content-type',
  'last-event-id',
  'x-request-id',
  'x-trace-id',
  'cache-control',
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-eventium-disconnect-policy',
];

/** Per-probe ceiling. Nothing may hang: a hang is how a measurement window dies. */
const PROBE_MS = 20_000;
/**
 * A streaming probe stops when the byte budget is met OR the stream goes quiet
 * for this long. REHEARSAL FOUND THIS: against a stub holding the connection
 * open, the byte-budget-only loop waited the full ceiling, aborted, and recorded
 * NO body -- losing exactly the format reading the probe exists to take. A live
 * /v1 stream holds open by design, so that was the normal case, not an edge one.
 */
const STREAM_QUIET_MS = 2_500;
/** Bytes of body kept as format evidence. Enough to tell SSE from NDJSON. */
const SNIFF_BYTES = 400;

const results = [];

function note(...parts) {
  process.stderr.write(`${parts.join(' ')}\n`);
}

function pickHeaders(response) {
  const out = {};
  for (const name of HEADER_ALLOWLIST) {
    const value = response.headers.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

/**
 * Classifies a body prefix by what it IS, not by what a header claims.
 *
 * The header and the body can disagree -- that is the whole reason the /v1
 * content-type is being measured rather than read -- so the verdict comes from
 * the bytes.
 */
function sniffFormat(prefix) {
  if (prefix === '') return 'empty';
  if (/^(event|data|id|retry):/m.test(prefix)) return 'sse';
  const firstLine = prefix.split('\n')[0]?.trim() ?? '';
  if (firstLine.startsWith('{') || firstLine.startsWith('[')) {
    // NDJSON and a single JSON document look alike at the first line; a second
    // parseable line on its own is what separates them.
    const lines = prefix.split('\n').filter((line) => line.trim() !== '');
    if (lines.length > 1) {
      try {
        JSON.parse(lines[1]);
        return 'ndjson';
      } catch {
        return 'json-or-ndjson-undecided';
      }
    }
    return 'json-or-ndjson-undecided';
  }
  return 'unknown';
}

async function probe(label, path, init = {}, { stream = false, cursor } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_MS);
  const started = Date.now();
  const chunks = [];
  let total = 0;
  const row = { label, path, method: init.method ?? 'GET' };

  try {
    const headers = {
      'X-Api-Key': KEY,
      Accept: stream ? 'text/event-stream, application/x-ndjson, */*' : 'application/json',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cursor === undefined ? {} : { 'Last-Event-ID': cursor }),
      ...(init.headers ?? {}),
    };
    const response = await fetch(`${BASE}${path}`, { ...init, headers, signal: controller.signal });
    row.status = response.status;
    row.headers = pickHeaders(response);

    if (response.body === null) {
      row.body_prefix = '';
      row.format = 'empty';
    } else {
      // Bounded read. A streaming endpoint will not end on its own, so stop at
      // the sniff budget rather than waiting for a close that may never come --
      // measured earlier: an unbounded read on a held-open stream is silence.
      const reader = response.body.getReader();
      let quiet = false;
      while (total < SNIFF_BYTES && !quiet) {
        // Race each read against the quiet window, so a stream that sends a
        // little and then idles still yields its prefix.
        let idle;
        const quietly = new Promise((resolve) => {
          idle = setTimeout(() => resolve({ quiet: true }), STREAM_QUIET_MS);
        });
        const next = await Promise.race([reader.read(), quietly]);
        clearTimeout(idle);
        if (next.quiet === true) { quiet = true; break; }
        if (next.done === true) break;
        chunks.push(next.value);
        total += next.value.byteLength;
      }
      await reader.cancel().catch(() => {});
      row.went_quiet = quiet;
      row.ended_on_its_own = !quiet && total < SNIFF_BYTES;
    }
  } catch (error) {
    row.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    row.timed_out = row.error.includes('Abort');
  } finally {
    clearTimeout(timer);
    row.elapsed_ms = Date.now() - started;
    // WHATEVER WAS READ SURVIVES, including on abort. The rehearsal lost a
    // held-open stream body entirely to the probe ceiling, discarding the one
    // reading that probe exists to take. A live /v1 stream holds open by
    // design, so that was the normal case rather than an edge one.
    if (chunks.length > 0) {
      const merged = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        merged.set(chunk, at);
        at += chunk.byteLength;
      }
      row.body_prefix = new TextDecoder().decode(merged).slice(0, SNIFF_BYTES);
      row.bytes_read = total;
      row.format = sniffFormat(row.body_prefix);
    }
  }

  results.push(row);
  process.stdout.write(`${JSON.stringify(row)}\n`);
  note(
    `  ${String(row.status ?? row.error ?? '?').padEnd(28)} ${row.format ?? ''}`.padEnd(46) +
      `${row.elapsed_ms}ms  ${row.method} ${row.path}`,
  );
  return row;
}

function firstId(row) {
  // An SSE `id:` or an NDJSON field, whichever the stream actually used. Read
  // from the body rather than assumed from the format.
  const sse = /^id:\s*(\S+)/m.exec(row.body_prefix ?? '');
  if (sse) return sse[1];
  for (const line of (row.body_prefix ?? '').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line);
      for (const key of ['id', 'event_id', 'seq', 'sequence', 'cursor']) {
        if (parsed?.[key] !== undefined) return String(parsed[key]);
      }
    } catch {
      /* not a JSON line */
    }
  }
  return undefined;
}

async function main() {
  if (KEY === '') {
    note('REFUSED: EVENTIUM_ACCEPTANCE_KEY is not set.');
    note('This script will not fall back to EVENTIUM_API_KEY: the credential CLASS is');
    note('part of the evidence, and a sandbox key bypasses the Atlas gate entirely.');
    process.exit(2);
  }
  note(`credential: present (length ${KEY.length}) — never printed`);
  note(`base: ${BASE}`);
  note('');

  note('--- 1. discover -------------------------------------------------');
  await probe('projects', '/v1/projects');

  note('--- 2. approvals: is a list needed, or are they events? ---------');
  await probe('approvals-list', '/v1/approvals');

  note('--- 3. create a session ----------------------------------------');
  const session = await probe('session-create', '/v1/sessions', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  let sessionId;
  try {
    const parsed = JSON.parse(session.body_prefix ?? '{}');
    sessionId = parsed.id ?? parsed.session_id ?? parsed.session?.id;
  } catch {
    /* recorded as unparseable below */
  }
  note(`    session id: ${sessionId ?? 'NOT FOUND in the response prefix'}`);

  if (sessionId !== undefined) {
    note('--- 4. session state -------------------------------------------');
    await probe('session-get', `/v1/sessions/${sessionId}`);

    note('--- 5. the durable stream, and what it ACTUALLY emits ----------');
    const events = await probe('session-events', `/v1/sessions/${sessionId}/events`, {}, {
      stream: true,
    });

    note('--- 6. cursor: does Last-Event-ID change what comes back? ------');
    const cursor = firstId(events);
    if (cursor === undefined) {
      note('    no id found in the stream prefix; cursor handling UNMEASURED');
    } else {
      note(`    replaying from cursor ${cursor}`);
      const replay = await probe(
        'session-events-cursor',
        `/v1/sessions/${sessionId}/events`,
        {},
        { stream: true, cursor },
      );
      note(
        `    echoed Last-Event-ID: ${replay.headers?.['last-event-id'] ?? 'ABSENT'} | ` +
          `prefix differs from arm 5: ${String(replay.body_prefix !== events.body_prefix)}`,
      );
    }
  }

  note('');
  note('--- 7. disconnect survival -------------------------------------');
  note('    NOT attempted automatically: it needs a turn to be running, which');
  note('    costs budget and needs the chat payload shape from arm 3. Run it');
  note('    deliberately once the session shape is known, so a failure is a');
  note('    reading rather than a guess about the request body.');

  note('');
  note('=== summary ====================================================');
  for (const row of results) {
    note(
      `  ${String(row.status ?? 'ERR').padEnd(5)} ${(row.format ?? '-').padEnd(26)} ` +
        `${row.method} ${row.path}`,
    );
  }
  const unauthorized = results.filter((row) => row.status === 401 || row.status === 403);
  if (unauthorized.length === results.length && results.length > 0) {
    note('');
    note('EVERY probe was refused. That is a credential/entitlement reading, not a');
    note('contract reading — do not record any shape from this run.');
  }
}

await main();
