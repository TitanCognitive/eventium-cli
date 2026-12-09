#!/usr/bin/env node
/**
 * R1D-006 ISOLATION / FAILURE-REPORTING negatives, over the direct MCP lane
 * (mcp.eventium.ai) with a developer X-Api-Key.
 *
 * Two negatives, each a call that MUST be refused:
 *   N1 missing-context   : memory_store with NO canonical project/session
 *                          headers -> expect a refusal, ideally
 *                          "Canonical ... headers are required".
 *   N2 foreign-project   : memory_store with a project id the key does NOT own
 *                          -> expect a refusal (403 / "scope not found").
 *
 * The PASS for a negative is that the write is REFUSED and nothing is stored.
 * This runner does NOT pre-judge WHICH refusal it got: it prints the actual
 * status + code + message and buckets it, because on production 7b936b4 a write
 * may now return SANDBOX_CONFIRMATION_REQUIRED, and `requests_per_minute = 10`
 * is counted before the daily 20 so a burst yields `scope: "rate"` 429 — NEITHER
 * of which is the gate the negative intends to exercise. Classifying by the code
 * keeps a confirmation/rate refusal from being recorded as a context/quota one.
 * The ledger writer (Phase 7) judges; this runner only measures.
 *
 * QUOTA ACCOUNTING (Phase 7's four conditions): usage.mcp is read BEFORE and
 * AFTER from /api/developer/sandbox (the authoritative counter), with
 * window_start on both (a rollover voids a delta). The increment is reported as
 * the PAIR and the DELTA, never the absolute; the identity is named on it
 * (usage.mcp is per-key on this build). The counter is keyed by user, so this
 * measures THIS key's two calls, not account quota.
 *
 * Exit:
 *   0  both negatives were REFUSED (isolation held; the specific codes are the
 *      evidence). This is the expected, good outcome for negatives.
 *   1  a negative call SUCCEEDED — a real isolation failure (an unauthorized or
 *      context-free write landed). The one outcome that is genuinely bad.
 *   2  no credential — nothing measured (NOT a pass).
 *   3  infrastructure (no response after retries, or the runtime build is
 *      missing) — not a verdict. Re-run; the shared edge 502s intermittently.
 *
 * SECURITY: the key is read only from the environment, never a file, never
 * printed. Every emitted line is masked.
 */

import { randomUUID } from 'node:crypto';

const MCP_URL = process.env.EVENTIUM_MCP_URL ?? 'https://mcp.eventium.ai/mcp';
const API_BASE = (process.env.EVENTIUM_API_BASE ?? 'https://api.eventium.ai').replace(/\/+$/, '');
const API_KEY = process.env.EVENTIUM_API_KEY?.trim() || '';
const IDENTITY = process.env.EVENTIUM_IDENTITY?.trim() || 'B (asserted by caller)';

const SECRETS = [API_KEY].filter((s) => s.length >= 6);
function mask(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  for (const s of SECRETS) text = text.split(s).join('«redacted-credential»');
  text = text.replace(/\bev[k]?_[a-z]*_?[A-Za-z0-9]{6,}/g, 'ev_«redacted»');
  return text;
}
const log = (...p) => console.log(p.map((x) => mask(x)).join(' '));
const err = (...p) => console.error(p.map((x) => mask(x)).join(' '));

if (!API_KEY) {
  log('no EVENTIUM_API_KEY in the environment — nothing measured (exit 2, NOT a pass).');
  log('Run via the DPAPI launcher so the key is injected into this process only.');
  process.exit(2);
}

async function fetchRetrying(url, init, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status >= 502 && res.status <= 504 && i < tries - 1) {
        await new Promise((r) => setTimeout(r, 600 * (i + 1)));
        continue;
      }
      return res;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 600 * (i + 1)));
    }
  }
  if (last) throw last;
  return undefined;
}

/** Read usage.mcp + window_start from the authoritative sandbox endpoint. */
async function readCounter(label) {
  const res = await fetchRetrying(`${API_BASE}/api/developer/sandbox`, {
    method: 'GET',
    headers: { 'X-Api-Key': API_KEY, accept: 'application/json' },
  });
  if (!res) {
    err(`[counter:${label}] /api/developer/sandbox unreachable after retries — infra.`);
    return { ok: false, infra: true };
  }
  const text = await res.text().catch(() => '');
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  const usage = (body && typeof body === 'object' && body.usage) || {};
  const windowStart = (body && typeof body === 'object' && (body.window_start ?? usage.window_start)) ?? '(absent)';
  log(`[counter:${label}] HTTP ${res.status}  usage.mcp=${JSON.stringify(usage.mcp)}  window_start=${JSON.stringify(windowStart)}`);
  return { ok: res.ok, status: res.status, mcp: usage.mcp, windowStart };
}

/** Bucket a refusal by its ACTUAL code/message. Never pre-judges. */
function classify(status, message) {
  const m = String(message || '');
  if (/canonical[\s\S]*headers[\s\S]*required|headers are required/i.test(m)) return 'MISSING_CONTEXT';
  if (/confirm|SANDBOX_CONFIRMATION_REQUIRED/i.test(m)) return 'CONFIRMATION_REQUIRED';
  if (status === 429 && /rate/i.test(m)) return 'RATE_LIMIT (scope:rate — NOT quota)';
  if (status === 429) return 'HTTP_429 (read scope: daily-quota only if accounting=account)';
  if (/scope not found|not found/i.test(m)) return 'FOREIGN_PROJECT_NOT_FOUND';
  if (/foreign|not a member|forbidden|unauthorized/i.test(m) || status === 403) return 'FOREIGN_PROJECT_OR_FORBIDDEN';
  if (/validation|field required|invalid (?:arguments|params)/i.test(m)) return 'SCHEMA_VALIDATION';
  return `OTHER (status ${status})`;
}

/**
 * Fire one memory_store that is EXPECTED to be refused, and report how.
 * Returns { refused: boolean, bucket, status, message }.
 */
async function negative(McpClient, label, opts) {
  const client = new McpClient({
    url: MCP_URL,
    token: API_KEY,
    kind: 'api-key',
    sessionId: randomUUID(),
    requestId: randomUUID(),
    ...opts, // projectId present (foreign) or absent (missing-context)
  });
  const text = `p3-r1d006-negative ${label} ${randomUUID()} ${new Date().toISOString()}`;
  log(`[${label}] memory_store text.len=${text.length} (<<400); projectId=${opts.projectId ? 'FOREIGN '+opts.projectId : '(omitted)'}`);
  try {
    const r = await client.callTool('memory_store', { text });
    if (r.isError) {
      const bucket = classify(undefined, r.text);
      log(`[${label}] REFUSED (isError) bucket=${bucket} — ${mask(r.text).slice(0, 300)}`);
      return { refused: true, bucket, status: 'isError', message: r.text };
    }
    // A write that SUCCEEDED is the isolation failure this negative exists to
    // catch. Report loudly; the ledger writer needs to see this.
    err(`[${label}] *** NOT REFUSED — memory_store SUCCEEDED without proper context/ownership ***`);
    err(`[${label}]     ${mask(r.text).slice(0, 300)}`);
    return { refused: false, bucket: 'ACCEPTED (ISOLATION FAILURE)', status: 'ok', message: r.text };
  } catch (e) {
    const status = (e && typeof e === 'object' && 'status' in e) ? e.status : undefined;
    const message = e instanceof Error ? e.message : String(e);
    const bucket = classify(status, message);
    log(`[${label}] REFUSED (threw) status=${status ?? '(none)'} bucket=${bucket} — ${mask(message).slice(0, 300)}`);
    return { refused: true, bucket, status, message };
  }
}

async function main() {
  log(`R1D-006 isolation negatives — identity ${IDENTITY}`);
  log(`  direct MCP lane: ${MCP_URL}`);
  log(`  counter source : ${API_BASE}/api/developer/sandbox (usage.mcp, authoritative)`);
  log('');

  let McpClient;
  try {
    ({ McpClient } = await import('../dist/index.js'));
  } catch (e) {
    err(`runtime build missing or unloadable (../dist/index.js) — infra, exit 3: ${mask(String(e))}`);
    process.exit(3);
  }

  const before = await readCounter('BEFORE');
  if (before.infra) process.exit(3);

  log('');
  const n1 = await negative(McpClient, 'N1-missing-context', {}); // no projectId/sessionId scope
  log('');
  const n2 = await negative(McpClient, 'N2-foreign-project', { projectId: randomUUID() });
  log('');

  const after = await readCounter('AFTER');
  if (after.infra) process.exit(3);

  log('');
  log('=== RESULT (for Phase 7 + Phase 2) ===');
  log(`identity: ${IDENTITY}`);
  log(`usage.mcp PAIR: before=${JSON.stringify(before.mcp)} after=${JSON.stringify(after.mcp)}`);
  const n = (v) => (typeof v === 'number' ? v : (v && typeof v === 'object' && typeof v.used === 'number' ? v.used : undefined));
  const b = n(before.mcp), a = n(after.mcp);
  log(`usage.mcp DELTA: ${b !== undefined && a !== undefined ? a - b : '(non-numeric counter; report the pair verbatim)'}  (attribute from the delta, NOT the absolute)`);
  log(`window_start: before=${JSON.stringify(before.windowStart)} after=${JSON.stringify(after.windowStart)}  ${JSON.stringify(before.windowStart) !== JSON.stringify(after.windowStart) ? '*** ROLLOVER — delta is VOID ***' : '(stable)'}`);
  log(`N1 missing-context : refused=${n1.refused} bucket=${n1.bucket}`);
  log(`N2 foreign-project : refused=${n2.refused} bucket=${n2.bucket}`);
  log('NOTE: a negative PASSES by being REFUSED. The bucket says WHY; a CONFIRMATION_REQUIRED or');
  log('      RATE_LIMIT refusal means the intended gate was NOT the one that fired — unmeasured, not failed.');

  if (!n1.refused || !n2.refused) {
    err('ISOLATION FAILURE: a negative write was ACCEPTED. Exit 1.');
    process.exit(1);
  }
  log('Both negatives were refused; nothing was stored. Exit 0.');
  process.exit(0);
}

main().catch((e) => {
  err(`unexpected error (not a verdict): ${mask(String(e))}`);
  process.exit(3);
});
