#!/usr/bin/env node
/**
 * Developer-lane TWO-SESSION persistence acceptance (golden-path 006/007, developer-lane half ONLY).
 *
 * Run as TWO SEPARATE OS PROCESSES, each a fresh McpClient with its own canonical session id:
 *   process 1:  node mcp-two-session-acceptance.mjs store  <nonce>
 *   process 2:  node mcp-two-session-acceptance.mjs recall <nonce>
 *
 * The claim this supports, and ONLY this claim: memory is scoped to the PROJECT, not the session —
 * a write made in session 1 is recallable by a session that never saw it, WITHIN THE DEVELOPER LANE.
 * Two separate processes (not two clients in one process, and not a re-initialize) is deliberate:
 * Phase 7's bar is that session 2 must never have seen the write, and a new session id inside one
 * process is not a fresh session for this purpose.
 *
 * This is NOT cross-surface persistence. The recall happens on the SAME surface (the direct MCP
 * developer lane) that wrote. Cross-surface (a different product surface reading it back) is owned
 * by Phase 4, which is not live; that half is UNCOVERED and is not claimed here.
 *
 * Exit: 0 = the mode's step succeeded (store persisted / recall found the nonce); 1 = a real
 * negative; 2 = no credential; 3 = infra / build missing.
 */

import { randomUUID } from 'node:crypto';

const MODE = (process.argv[2] ?? '').trim();
const NONCE = (process.argv[3] ?? '').trim();
const MCP_URL = process.env.EVENTIUM_MCP_URL ?? 'https://mcp.eventium.ai/mcp';
const API_KEY = process.env.EVENTIUM_API_KEY?.trim() || '';
const PROJECT_ID = process.env.EVENTIUM_PROJECT_ID?.trim() || '';

const SECRETS = [API_KEY].filter((s) => s.length >= 6);
const mask = (v) => {
  let t = typeof v === 'string' ? v : JSON.stringify(v);
  for (const s of SECRETS) t = t.split(s).join('«redacted-credential»');
  return t.replace(/\bev[k]?_[a-z]*_?[A-Za-z0-9]{6,}/g, 'ev_«redacted»');
};
const log = (...p) => console.log(p.map(mask).join(' '));
const err = (...p) => console.error(p.map(mask).join(' '));

if (MODE !== 'store' && MODE !== 'recall') {
  err('usage: mcp-two-session-acceptance.mjs <store|recall> <nonce>');
  process.exit(3);
}
if (!NONCE) {
  err('a nonce argument is required (the per-run unique token that discriminates this write).');
  process.exit(3);
}
if (!API_KEY) {
  log('no credential in the environment — nothing run (exit 2, not a pass).');
  process.exit(2);
}
if (!PROJECT_ID) {
  err('EVENTIUM_PROJECT_ID is required: memory is project-scoped and the server refuses without it.');
  process.exit(3);
}

async function main() {
  let McpClient;
  try {
    ({ McpClient } = await import('../dist/index.js'));
  } catch (e) {
    err(`runtime build not found (../dist/index.js); run 'npm run build' in runtime/. Infra: ${mask(String(e))}`);
    process.exit(3);
  }

  // A FRESH canonical session id per process — so session 1 and session 2 differ, which is the
  // whole point. Printed, so the transcript shows two distinct sessions.
  const sessionId = randomUUID();
  const client = new McpClient({
    url: MCP_URL,
    token: API_KEY,
    kind: 'api-key',
    projectId: PROJECT_ID,
    sessionId,
    requestId: randomUUID(),
  });
  log(`[${MODE}] canonical session=${sessionId} project=${PROJECT_ID} pid=${process.pid}`);

  try {
    await client.initialize();
  } catch (e) {
    err(`[${MODE}] initialize FAILED: ${mask(String(e))}`);
    process.exit(1);
  }

  if (MODE === 'store') {
    const text = `p3-twosession ${NONCE} ${new Date().toISOString()}`;
    try {
      const r = await client.callTool('memory_store', {
        text,
        payload: { tags: ['p3-twosession'], nonce: NONCE },
      });
      if (r.isError) {
        err(`[store] memory_store returned isError: ${mask(r.text).slice(0, 400)}`);
        process.exit(1);
      }
      log(`[store] OK — persisted nonce ${NONCE}. ${mask(r.text).slice(0, 200)}`);
      log('[store] session 1 complete. Run the recall process (a fresh session) to prove persistence.');
      process.exit(0);
    } catch (e) {
      err(`[store] memory_store FAILED: ${mask(String(e))}`);
      process.exit(1);
    }
  }

  // MODE === 'recall'
  try {
    const r = await client.callTool('memory_recall', { query: 'p3-twosession' });
    const hit = r.text.includes(NONCE);
    log(`[recall] hit=${hit} (nonce=${NONCE}) — ${mask(r.text).slice(0, 300)}`);
    if (r.isError || !hit) {
      // Instrument before product (Phase 7): a miss that carries the family but not the nonce is
      // normalisation-suspect, not necessarily a persistence failure.
      const sawFamily = r.text.includes('p3-twosession');
      err('[recall] this fresh session did NOT recall session 1\'s nonce. INSTRUMENT before PRODUCT:');
      err(`  nonce expected: ${NONCE}   'p3-twosession' family present: ${sawFamily}`);
      err(`  returned (masked): ${mask(r.text).slice(0, 600)}`);
      err('  Compare to the nonce before reporting a persistence failure; the write may have landed.');
      process.exit(1);
    }
    log('');
    log('================================================================');
    log('  PASS (developer-lane, two-session) — a nonce written by session 1');
    log('  was recalled by session 2, a SEPARATE process with a different');
    log('  canonical session id that never executed the store. Proves memory is');
    log('  PROJECT-scoped, persisting across developer-lane sessions.');
    log('  NOT a cross-surface claim: same surface wrote and read. Cross-surface');
    log('  (Phase 4 surface) is UNCOVERED — Phase 4 not live.');
    log('================================================================');
    process.exit(0);
  } catch (e) {
    err(`[recall] memory_recall FAILED: ${mask(String(e))}`);
    process.exit(1);
  }
}

main().catch((e) => {
  err(`unexpected error (not a verdict): ${mask(String(e))}`);
  process.exit(3);
});
