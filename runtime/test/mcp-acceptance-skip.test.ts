/**
 * The authenticated MCP/Atlas acceptance runner must SKIP LOUDLY — and that
 * skip must never be mistakable for a pass.
 *
 * ## Why this is a guard, not a feature test
 *
 * `runtime/scripts/mcp-authenticated-acceptance.mjs` is credential-blocked in
 * every environment we can run it in today: no developer credential that
 * reaches an authenticated MCP call has been provisioned. So the ONLY path
 * this suite can exercise is the no-credential path — and that is exactly the
 * path whose correctness matters most, because the specific failure this
 * program keeps catching is a skipped check recorded as a pass (an unrun
 * verifier that exits 0).
 *
 * The invariant is therefore a negative about an exit code: with no
 * credential, the runner exits 2, NEVER 0. A refactor that "tidied" the skip
 * into a silent `return` (exit 0) would make the whole R1D acceptance read as
 * green while nothing authenticated had run. This test fails that refactor.
 *
 * It also pins exit 2 specifically rather than merely "non-zero": node's own
 * default failure exit is 1, and a skip that collided with that would be
 * indistinguishable from a real FAIL. The three outcomes (PASS 0 / FAIL 1 /
 * SKIP 2) must stay distinct for whatever records the results to read them.
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('../scripts/mcp-authenticated-acceptance.mjs', import.meta.url));

/** Run the script with both credential variables stripped from the env. */
function runWithoutCredential(): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env };
  delete env.EVENTIUM_API_KEY;
  delete env.EVENTIUM_MEMORY_TOKEN;
  const r = spawnSync(process.execPath, [RUNNER], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('mcp authenticated acceptance — the skip must not read as a pass', () => {
  it('exits 2 (SKIPPED), not 0 and not 1, with no credential', () => {
    const { status } = runWithoutCredential();
    // The whole point: a skip is not a pass (0) and not a FAIL (1).
    expect(status).toBe(2);
    expect(status).not.toBe(0);
  });

  it('says in words that it is not a pass and nothing was run', () => {
    const { stdout } = runWithoutCredential();
    expect(stdout).toContain('SKIPPED (NOT A PASS)');
    expect(stdout).toContain('Nothing authenticated was run');
    // It must tell the reader what unblocks it, by the names an operator acts on:
    // a DURABLE external-access grant (not the atlas_api_% non-gate).
    expect(stdout).toContain('EVENTIUM_API_KEY');
    expect(stdout).toContain('external-access');
    expect(stdout).toMatch(/durable/i);
  });

  it('never prints a PASS banner on the skip path', () => {
    const { stdout } = runWithoutCredential();
    // The PASS banner text lives only behind a completed authenticated walk.
    expect(stdout).not.toMatch(/\bPASS\b —/);
  });
});
