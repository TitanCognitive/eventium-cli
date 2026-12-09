#!/usr/bin/env node
/**
 * Read-only developer-identity probe for identity B, over the REST lane
 * (api.eventium.ai). Captures:
 *   - GET /api/me/capabilities   -> R1D-002 evidence (entitlement, not spend)
 *   - GET /api/me/scopes         -> what the credential authorizes
 *   - GET /api/developer/sandbox -> the AUTHORITATIVE quota counter: usage.mcp
 *                                   (LIVE), usage.rest (INERT), window, window_start
 *
 * Why two endpoints and not one (Phase 2, measured): /api/me/capabilities answers
 * what the credential is ENTITLED to, not what it has SPENT — using it as a counter
 * is a correct reading of the wrong subject. The spend counter lives on
 * /api/developer/sandbox -> usage.mcp. Record window_start too: a window rollover
 * between a before/after pair turns a real increment into an apparent zero. And
 * usage.mcp is per-KEY on the current build (the DEVX_M5 defect), so a delta here
 * measures THIS key's walk, not account quota.
 *
 * Read-only. Never metered (only the two MCP sandbox routes call meter()). The key
 * is read from the environment only, never printed; every line is masked.
 *
 * Exit: 0 = got HTTP responses (the evidence is the bodies; 200 vs 403 is for the
 * ledger writer to judge — a 403 is a finding, not a probe failure); 2 = no
 * credential; 3 = infra (no response after retries).
 */

const API_BASE = (process.env.EVENTIUM_API_BASE ?? 'https://api.eventium.ai').replace(/\/+$/, '');
const API_KEY = process.env.EVENTIUM_API_KEY?.trim() || '';

const SECRETS = [API_KEY].filter((s) => s.length >= 6);
function mask(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  for (const s of SECRETS) text = text.split(s).join('«redacted-credential»');
  text = text.replace(/\bev[k]?_[a-z]*_?[A-Za-z0-9]{6,}/g, 'ev_«redacted»');
  return text;
}
const log = (...p) => console.log(p.map((x) => mask(x)).join(' '));

if (!API_KEY) {
  log('no credential in the environment — nothing probed (exit 2, not a pass).');
  process.exit(2);
}

async function fetchRetrying(url, init, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status >= 502 && res.status <= 504 && i < tries - 1) {
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
        continue;
      }
      return res;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  if (last) throw last;
  return undefined;
}

async function get(path) {
  const url = `${API_BASE}${path}`;
  const res = await fetchRetrying(url, {
    method: 'GET',
    headers: { 'X-Api-Key': API_KEY, accept: 'application/json' },
  });
  if (!res) {
    log(`[GET ${path}] unreachable after retries — infra, not a verdict.`);
    return { ok: false, infra: true };
  }
  const reqId = res.headers.get('x-request-id') ?? res.headers.get('x-eventium-request-id') ?? '(none)';
  const text = await res.text().catch(() => '');
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  log(`[GET ${path}] HTTP ${res.status}  x-request-id=${reqId}`);
  log(`  body: ${mask(body).slice(0, 900)}`);
  return { ok: res.ok, status: res.status, body, reqId };
}

async function main() {
  log(`identity probe against ${API_BASE} (X-Api-Key present, redacted)`);
  log('');

  let anyResponse = false;

  const caps = await get('/api/me/capabilities');
  if (caps.status !== undefined) anyResponse = true;

  const scopes = await get('/api/me/scopes');
  if (scopes.status !== undefined) anyResponse = true;

  const sandbox = await get('/api/developer/sandbox');
  if (sandbox.status !== undefined) anyResponse = true;

  // Extract the authoritative counter explicitly, so the before/after delta is
  // read the same way Phase 2 reads it.
  if (sandbox.ok && sandbox.body && typeof sandbox.body === 'object') {
    const usage = sandbox.body.usage ?? {};
    log('');
    log('COUNTER (authoritative — assert only on usage.mcp):');
    log(`  usage.mcp   = ${JSON.stringify(usage.mcp)}   <- LIVE, the one that moves`);
    log(`  usage.rest  = ${JSON.stringify(usage.rest)}  <- INERT (known defect); do not assert`);
    log(`  window      = ${JSON.stringify(sandbox.body.window ?? usage.window)}`);
    log(`  window_start= ${JSON.stringify(sandbox.body.window_start ?? usage.window_start)}  <- record: a rollover voids a delta`);
    log('  NOTE: usage.mcp is per-KEY on this build (DEVX_M5), so a delta measures THIS walk, not account quota.');
  }

  if (!anyResponse) {
    log('no HTTP response from any endpoint — infra, not a verdict (exit 3).');
    process.exit(3);
  }
  log('');
  log('Probe complete. Bodies above are the evidence; 200 vs 403 is the ledger writer’s to judge.');
  process.exit(0);
}

main().catch((e) => {
  log(`unexpected error (not a verdict): ${mask(String(e))}`);
  process.exit(3);
});
