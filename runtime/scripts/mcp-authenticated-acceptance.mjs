#!/usr/bin/env node
/**
 * Authenticated MCP / Atlas developer-lane acceptance runner.
 *
 * WHAT THIS IS FOR
 * ----------------
 * Phase 2 verified (2026-12-02) that production MCP is live at
 * `https://mcp.eventium.ai` (port 443) with its discovery chain intact and
 * PKCE `plain` removed. Everything UNAUTHENTICATED is measurable today and is
 * covered by the vitest suites. The AUTHENTICATED half — real MCP
 * `initialize`, tool discovery, outcome ingestion and retrieval through the
 * actual product path — is credential-blocked: no developer credential that
 * reaches an authenticated MCP call has been provisioned to any session, and
 * none will be sought from `.env` or `secrets/`.
 *
 * So this runner is built to the right target and waits for the credential
 * rather than the reverse. The moment an owner installs one, it produces the
 * real end-to-end evidence that turns the R1D OWNER_BLOCKED rows.
 *
 * THE INVARIANT THAT MATTERS (and the specific failure this program keeps
 * catching): without a credential this runner SKIPS LOUDLY and exits NON-ZERO.
 * It never exits 0 on an unrun check. Exit 0 means a real authenticated walk
 * completed and was verified; nothing else does.
 *
 *   exit 0  PASS     — authenticated walk completed AND recall returned the
 *                      record we stored. Real acceptance evidence.
 *   exit 1  FAIL     — a credential WAS present and the walk failed. A real
 *                      negative result (e.g. still 401/403 => the gate row or
 *                      entitlement is not yet provisioned).
 *   exit 2  SKIPPED  — no credential. NOT a pass. Prints what it would have
 *                      measured and the exact owner action that unblocks it.
 *   exit 3  ERROR    — infrastructure, not a verdict (build missing, or the
 *                      edge returned 5xx on every retry). Re-run; the shared
 *                      edge is CPU-starved and 502s intermittently.
 *
 * CREDENTIAL SHAPE
 * ----------------
 * The MCP client (`runtime/src/mcp/client.ts`) reaches an authenticated call
 * with EITHER shape, selected by `kind`:
 *   - EVENTIUM_API_KEY present  -> kind 'api-key'     -> `X-Api-Key: <key>`
 *   - EVENTIUM_MEMORY_TOKEN     -> kind 'oauth-token' -> `Authorization: Bearer`
 * The API-key shape is the smaller owner action (install EVENTIUM_API_KEY +
 * a DURABLE external-access grant, which writes the mcp_user_roles developer
 * row + atlas_api_access; an atlas_api_% entitlement is a NON-GATE). The
 * Bearer shape additionally needs a registered oauth client. This runner takes
 * whichever is present; if both, the API key wins (matches the host, which
 * accepts X-Api-Key on this surface).
 *
 * SECURITY: the credential is read only from the process environment, never
 * from a file. It is NEVER printed. Every line this runner emits is passed
 * through a masker that redacts the credential (and any `ev_live`/`ev_`-style
 * token) before it reaches stdout/stderr, so a thrown error body cannot leak
 * it into evidence.
 */

// McpClient is imported DYNAMICALLY inside main(), after the skip check, so
// that the no-credential skip path exits cleanly (code 2) even when the
// runtime has not been built. A missing build then becomes a loud ERROR
// (code 3), never node's default exit 1 masquerading as a FAIL.

const MCP_URL = process.env.EVENTIUM_MCP_URL ?? 'https://mcp.eventium.ai/mcp';
const HEALTH_URL = (process.env.EVENTIUM_MCP_URL ?? 'https://mcp.eventium.ai/mcp').replace(
  /\/mcp\/?$/,
  '/health',
);
const API_KEY = process.env.EVENTIUM_API_KEY?.trim() || '';
const MEMORY_TOKEN = process.env.EVENTIUM_MEMORY_TOKEN?.trim() || '';
// Memory is project+user scoped and the server resolves NO project from the
// credential — it comes only from X-Eventium-Project-Id (Phase 1 + Phase 2,
// 2026-12-05). So a project id is as necessary as the credential for steps 5-6.
const PROJECT_ID = process.env.EVENTIUM_PROJECT_ID?.trim() || '';
// The API host carries the external-access grant-state endpoint (NOT the MCP
// host). Default to production; overridable for a cert stack.
const API_BASE = (process.env.EVENTIUM_API_BASE ?? 'https://api.eventium.ai').replace(/\/+$/, '');

// ---- credential masking -------------------------------------------------
const SECRETS = [API_KEY, MEMORY_TOKEN].filter((s) => s.length >= 6);
function mask(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of SECRETS) {
    text = text.split(secret).join('«redacted-credential»');
  }
  // Defence in depth: redact anything that looks like an Eventium key even if
  // it is not the one we hold (a rotated key echoed in an error body).
  text = text.replace(/\bev_[a-z]*_[A-Za-z0-9]{6,}/g, 'ev_«redacted»');
  text = text.replace(/\bsk-[A-Za-z0-9-]{6,}/g, 'sk-«redacted»');
  return text;
}
const log = (...parts) => console.log(parts.map((p) => mask(p)).join(' '));
const err = (...parts) => console.error(parts.map((p) => mask(p)).join(' '));

// Distinguish the three memory-path failure causes by MESSAGE (Phase 1 + Phase 2,
// 2026-12-05). The canonical-headers refusal arrives as a fastmcp TOOL error with
// NO HTTP status, so it cannot be keyed on a code — only the message separates it
// from a grant/entitlement refusal, and misreading it sends someone to fix a grant
// that is fine. Returns '' when the text matches none of the three.
function memoryFailureHint(text) {
  const m = String(text || '');
  if (/Canonical tenant, user, project, and session headers are required/i.test(m))
    return (
      'CLIENT DEFECT, not a grant/entitlement problem: the canonical ' +
      'X-Eventium-Project-Id / X-Eventium-Session-Id headers did not reach the server. ' +
      'McpClient now sends them when given a projectId — if you see this, EVENTIUM_PROJECT_ID ' +
      'did not reach the client. Do NOT go check key scopes or Atlas entitlements.'
    );
  if (/The selected project is not available to this credential/i.test(m))
    return (
      'Transport 403: a non-UUID in a canonical id header, OR a project this credential does ' +
      'not own. Confirm EVENTIUM_PROJECT_ID is a real UUID for a project you own.'
    );
  if (/project-memory binding is invalid/i.test(m))
    return 'A genuine project-memory binding fault — distinct from the two above. Escalate with the request id.';
  return '';
}

// ---- small retrying fetch for the public health probe -------------------
async function fetchRetrying(url, init, { tries = 3 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      // Edge CPU starvation shows up as 502/503/504 — a transport fact, not a
      // verdict about the service. Retry before concluding anything.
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

function skipLoud() {
  log('');
  log('================================================================');
  log('  MCP / ATLAS AUTHENTICATED ACCEPTANCE — SKIPPED (NOT A PASS)');
  log('================================================================');
  log('  No credential in the environment. Nothing authenticated was run.');
  log('  This is exit code 2 by design: a skip is not a pass, and an');
  log('  unrun check is not evidence of anything.');
  log('');
  log('  What a credentialed run WOULD measure, in order:');
  log('    1. GET /health            -> running source_digest_prefix');
  log('    2. POST /mcp (no cred)    -> 401 Bearer challenge (gate present)');
  log('    3. initialize             -> authenticated MCP handshake');
  log('    4. tools/list             -> Atlas tool discovery (expect');
  log('                                 memory_recall + memory_store)');
  log('    5. memory_store           -> outcome ingestion');
  log('    6. memory_recall          -> retrieval of what step 5 stored');
  log('');
  log('  To unblock, install ONE of (owner-exclusive):');
  log('    - EVENTIUM_API_KEY  (X-Api-Key shape; the smaller owner action)');
  log('      requires a DURABLE external-access grant for the identity, via');
  log('      POST /api/developer/sandbox/external-access (session-only; it');
  log('      writes the mcp_user_roles developer row + atlas_api_access).');
  log('      NOTE: an atlas_api_% entitlement is a NON-GATE (defaults to');
  log('      atlas_api_free) — do not provision it. The grant MUST be durable:');
  log('      an acceptance grant expires in 8h and then 401s like a bad key.');
  log('    - EVENTIUM_MEMORY_TOKEN  (Bearer shape; needs a registered');
  log('      oauth client — the oauth_clients registry read first).');
  log('    (Must be a PER-DEVELOPER evt_mcp_ key / user token, NOT the shared');
  log('     MCP_API_KEY: that compatibility lane is atlas_only on production and');
  log('     401s before any memory call — a different failure that reads as a');
  log('     bad credential.)');
  log('');
  log('  AND EVENTIUM_PROJECT_ID (a UUID) ALONGSIDE the credential: memory is');
  log('  project-scoped and the server resolves no project from the key, so');
  log('  steps 5-6 fail on the headers without it. Not owner-exclusive —');
  log('  GET /api/developer/sandbox.');
  log('');
  log('  Then re-run:  node runtime/scripts/mcp-authenticated-acceptance.mjs');
  log('================================================================');
  process.exit(2);
}

async function main() {
  if (!API_KEY && !MEMORY_TOKEN) skipLoud();

  if (!PROJECT_ID) {
    err('');
    err('  CREDENTIAL PRESENT but EVENTIUM_PROJECT_ID is not set.');
    err('  Memory is project+user scoped and the server resolves NO project from the');
    err('  credential — it comes only from X-Eventium-Project-Id. Without it the walk');
    err('  would fail at [5] memory_store on the HEADERS, not on the grant, and that');
    err('  failure reads like a credential problem when it is not. Set EVENTIUM_PROJECT_ID');
    err('  (a UUID; GET /api/developer/sandbox or the keys console) and re-run.');
    err('  Exit 3: config, not a verdict.');
    process.exit(3);
  }

  const token = API_KEY || MEMORY_TOKEN;
  const kind = API_KEY ? 'api-key' : 'oauth-token';
  log(`Credential present: shape=${kind} (value redacted). project=${PROJECT_ID} Target: ${MCP_URL}`);

  let McpClient;
  try {
    ({ McpClient } = await import('../dist/index.js'));
  } catch (e) {
    err(`Runtime build not found (../dist/index.js). Run 'npm run build' in`);
    err(`runtime/ first. This is infra, not a verdict: ${mask(String(e))}`);
    process.exit(3);
  }

  // --- step 1: running identity (public) --------------------------------
  let digest = '(unread)';
  try {
    const h = await fetchRetrying(HEALTH_URL, { method: 'GET' });
    if (h && h.ok) {
      const body = await h.json().catch(() => ({}));
      digest = body.source_digest_prefix ?? '(absent)';
      log(
        `[1] /health 200  source_digest_prefix=${digest}  files=${body.source_digest_files ?? '?'}` +
          '  (commit_sha is the stale declared field; ignored)',
      );
    } else if (h) {
      err(`[1] /health HTTP ${h.status} after retries — infra, not a verdict.`);
      process.exit(3);
    } else {
      err('[1] /health unreachable after retries — infra, not a verdict.');
      process.exit(3);
    }
  } catch (e) {
    err(`[1] /health threw after retries — infra, not a verdict: ${mask(String(e))}`);
    process.exit(3);
  }

  // --- step 2: the gate is actually present (unauth 401) ----------------
  try {
    const g = await fetchRetrying(MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize' }),
    });
    if (g && g.status === 401) {
      log(`[2] POST /mcp (no credential) -> 401 ${g.headers.get('www-authenticate') ? 'Bearer challenge present' : '(no challenge header)'} — gate is live.`);
    } else if (g) {
      log(`[2] POST /mcp (no credential) -> HTTP ${g.status} (expected 401; recording, not asserting).`);
    }
  } catch (e) {
    log(`[2] unauth gate probe threw (non-fatal): ${mask(String(e))}`);
  }

  // --- step 2b: grant STATE — the SOUND gate is a SINGLE field, `enabled` ----
  // Phase 2 corrected an earlier conjecture of mine (authority_kind=="durable"
  // AND authority_kinds_agree). It is wrong BOTH ways:
  //  - kinds_agree is bool(role AND access AND kind==kind) (developer_sandbox.py
  //    :537), so it is FALSE whenever EITHER row is absent -> a never-provisioned
  //    developer reads as "malformed / re-enable" when the remedy is "enable".
  //  - DELETE DEACTIVATES the role row but KEEPS it, and KEEPS the plan row, so a
  //    REVOKED grant still has both rows, still agrees, kind still "durable" ->
  //    the conjunction would PASS and certify a revoked grant right before its
  //    401, the exact ambiguity this check exists to remove.
  // The panel's own first branch gates on `enabled` alone; everything else is
  // downstream. So require enabled===true, else classify by the EMPTINESS
  // PATTERN of role/plan (absent arrives as '' — never null) for the right remedy.
  //
  // INERT-WITH-X-API-KEY, named deliberately (Phase 2): this GET is @require_user,
  // so an X-Api-Key CANNOT read it (confirmed live: 401). In the configuration
  // that matters for this runner the pre-check therefore cannot run and is inert
  // here — it is NOT coverage. The real mitigation on the X-Api-Key path is the
  // three-cause [3] message; the session side (the portal panel) covers the
  // malformed case for the Bearer shape, so coverage is complete across the two
  // shapes, just not within this runner.
  function classifyAccess(st) {
    const role = st.role ?? '';
    const plan = st.plan ?? '';
    if (role === '' && plan === '') return { tag: 'NOT_PROVISIONED', remedy: 'enable (grant never issued)' };
    if (role === '' && plan !== '') return { tag: 'PARTIAL_ACCESS_ONLY', remedy: 'enable (plan present, role never POSTed)' };
    if (role !== '' && plan === '') return { tag: 'PARTIAL_ROLE_ONLY', remedy: 'enable (role present, plan missing)' };
    if (st.authority_kinds_agree !== true) return { tag: 'KIND_MISMATCH', remedy: 're-enable' };
    // durable_window_clear is exposed as of c71a4a4 (Phase 2): true only when all three
    // authority_* columns are SQL NULL on BOTH rows (`is None`, not falsiness). A durable
    // row with a leftover binding has enabled=false here AND durable_window_clear=false —
    // the one residual that used to land in INACTIVE/INCOMPLETE ambiguously. Absent on a
    // pre-c71a4a4 host, so `=== false` can't misfire there.
    if (st.authority_kind === 'durable' && st.durable_window_clear === false)
      return {
        tag: 'DURABLE_WITH_RESIDUAL_BINDING',
        remedy:
          're-enable — clear authority_binding_sha256 / authority_granted_at / authority_expires_at ' +
          '(all three must be SQL NULL on both rows; an acceptance->durable upgrade leaves them set)',
      };
    if (st.authority_kind === 'durable') return { tag: 'INACTIVE', remedy: 're-enable (durable+complete but not enabled = revoked)' };
    return { tag: 'INCOMPLETE', remedy: 're-enable' };
  }
  try {
    const s = await fetchRetrying(`${API_BASE}/api/developer/sandbox/external-access`, {
      method: 'GET',
      headers: {
        ...(API_KEY ? { 'X-Api-Key': API_KEY } : { Authorization: `Bearer ${MEMORY_TOKEN}` }),
        accept: 'application/json',
      },
    });
    if (s && s.ok) {
      const st = await s.json().catch(() => ({}));
      if (st.enabled === true) {
        if (st.durable_window_clear === true) {
          log('[2b] grant state OK — enabled===true AND durable_window_clear===true. As of c71a4a4');
          log('     enabled subsumes the three-NULL check, so this is SUFFICIENT for the durable');
          log('     path, not merely necessary. [3] remains arbiter only for the acceptance branch');
          log("     granted_at/expires_at parse, which this field does not re-validate.");
        } else {
          log('[2b] grant state OK — enabled===true, but durable_window_clear is ' +
            `${JSON.stringify(st.durable_window_clear)} (host predates c71a4a4). enabled here does`);
          log('     NOT include the three-NULL check, so it is necessary-not-sufficient for durable;');
          log('     a durable row with a leftover binding would still 401. [3] is the arbiter.');
        }
      } else {
        const c = classifyAccess(st);
        err(`[2b] GRANT NOT USABLE — ${c.tag}. This is NOT a credential failure.`);
        err(
          `     role=${JSON.stringify(st.role ?? '')} plan=${JSON.stringify(st.plan ?? '')} ` +
            `authority_kind=${JSON.stringify(st.authority_kind)} kinds_agree=${JSON.stringify(st.authority_kinds_agree)}`,
        );
        err(`     Remedy: ${c.remedy}.`);
        err('     (enabled is the sound gate; a revoked grant keeps its rows and');
        err('      would pass a durable+kinds-agree check, so that check is not used.)');
        process.exit(1);
      }
    } else if (s) {
      log(
        `[2b] grant-state GET -> HTTP ${s.status}: endpoint is @require_user, so an ` +
          'X-Api-Key cannot read it. Pre-check is INERT in this configuration',
      );
      log('     (NOT coverage) — the [3] three-cause message is the real mitigation here.');
    }
  } catch (e) {
    log(`[2b] grant-state pre-check could not run (non-fatal): ${mask(String(e))}`);
  }

  // --- steps 3-6: the authenticated walk --------------------------------
  const client = new McpClient({ url: MCP_URL, token, kind, projectId: PROJECT_ID });
  const probe = `p3-acceptance ${new Date().toISOString()} digest=${digest}`;

  try {
    await client.initialize();
    log('[3] initialize OK — authenticated MCP handshake succeeded.');
  } catch (e) {
    err(`[3] initialize FAILED: ${mask(String(e))}`);
    err('    A 401/403 here is a real negative, not infra — but it is AMBIGUOUS');
    err('    between three causes, in order of likelihood:');
    err('      (a) the grant was never issued (NOT_PROVISIONED);');
    err('      (b) a grant exists but is not ENABLED — partial, kind-mismatch, or');
    err('          REVOKED (DELETE deactivates the role row but KEEPS both rows),');
    err('          which 401s exactly like (a); see [2b];');
    err('      (c) a genuinely wrong/expired key.');
    err('    If [2b] could not run (X-Api-Key cannot read @require_user state), (b)');
    err('    stays possible — confirm enabled===true on the session side before (a).');
    process.exit(1);
  }

  let tools = [];
  try {
    tools = await client.listTools();
    const names = tools.map((t) => t.name);
    log(`[4] tools/list OK — ${names.length} tool(s): ${names.join(', ') || '(none)'}`);
    for (const need of ['memory_recall', 'memory_store']) {
      if (!names.includes(need)) err(`    WARNING: expected tool '${need}' not discovered.`);
    }
  } catch (e) {
    err(`[4] tools/list FAILED: ${mask(String(e))}`);
    process.exit(1);
  }

  let stored = false;
  try {
    const r = await client.callTool('memory_store', {
      // Server param is `text` (required, min_length 1), with structured data
      // under `payload` — NOT `content`, which is refused "text Field required".
      text: probe,
      payload: { tags: ['p3-acceptance'] },
    });
    stored = !r.isError;
    log(`[5] memory_store ${stored ? 'OK' : 'returned isError'} — ${mask(r.text).slice(0, 200)}`);
    if (r.isError) {
      err('    outcome ingestion refused — recording as FAIL.');
      const hint = memoryFailureHint(r.text);
      if (hint) err(`    CAUSE: ${hint}`);
      process.exit(1);
    }
  } catch (e) {
    err(`[5] memory_store FAILED: ${mask(String(e))}`);
    const hint = memoryFailureHint(e instanceof Error ? e.message : String(e));
    if (hint) err(`    CAUSE: ${hint}`);
    process.exit(1);
  }

  try {
    const r = await client.callTool('memory_recall', { query: 'p3-acceptance digest' });
    const hit = r.text.includes(digest) || r.text.includes('p3-acceptance');
    log(`[6] memory_recall ${r.isError ? 'returned isError' : 'OK'} — hit=${hit} — ${mask(r.text).slice(0, 300)}`);
    if (r.isError || !hit) {
      err('    recall did NOT return the stored record. Ingestion is not');
      err('    verifiably reaching retrieval — recording as FAIL, not PASS.');
      const hint = memoryFailureHint(r.text);
      if (hint) err(`    CAUSE: ${hint}`);
      process.exit(1);
    }
  } catch (e) {
    err(`[6] memory_recall FAILED: ${mask(String(e))}`);
    const hint = memoryFailureHint(e instanceof Error ? e.message : String(e));
    if (hint) err(`    CAUSE: ${hint}`);
    process.exit(1);
  }

  log('');
  log('================================================================');
  log('  PASS — authenticated MCP/Atlas walk completed and recall');
  log(`  returned the stored record. host=mcp.eventium.ai digest=${digest}`);
  log('  Note: fresh-session + cross-surface persistent recall is a');
  log('  SEPARATE acceptance (two sessions) and is NOT claimed here.');
  log('================================================================');
  process.exit(0);
}

main().catch((e) => {
  err(`Unexpected error (not a verdict): ${mask(String(e))}`);
  process.exit(3);
});
