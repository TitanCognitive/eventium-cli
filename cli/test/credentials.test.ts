/**
 * A developer API key must be presented as `X-Api-Key`, nowhere as a Bearer.
 *
 * ## The defect this exists to prevent, which already shipped
 *
 * Five of six authenticated call sites across the three packages sent the
 * developer API key as `Authorization: Bearer`. Measured against
 * api.eventium.ai on 2026-11-20, on a route carrying the same `require_user`
 * dependency as the agent gateway:
 *
 * ```
 * GET /api/dev/agent/models  -H 'X-Api-Key: garbage'
 *   -> 401 {"error":"Invalid API key"}                      kind accepted
 * GET /api/dev/agent/models  -H 'Authorization: Bearer garbage'
 *   -> 401 AUTHENTICATION_REQUIRED
 *          "Bearer compatibility has expired."              kind REFUSED
 * ```
 *
 * So a valid key would have been refused the moment EV-GW-1 deployed — and the
 * resulting 401 is indistinguishable from "registered and guarded", which is
 * the signal the release was being verified by. The client would have looked
 * broken in a way that pointed at the server.
 *
 * ## Why a source scan rather than a unit test
 *
 * Because a unit test covers the call sites that exist. The defect was six
 * places each choosing independently, and the one that chose correctly
 * (`doctor --scopes`) was the newest — written after the others, by the same
 * author, differently, with nothing comparing them. A scan fails when a
 * SEVENTH place chooses, which is the only version of this test that keeps
 * working.
 *
 * ## Why an exception map rather than a ban
 *
 * `Authorization: Bearer` is correct for an OAuth access token; the rule is
 * that an API key is not a bearer token. So the Bearer sites that remain are
 * listed with what each one carries, and adding to the list is a decision
 * about a credential kind rather than a fix to make a test pass.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { authorizationHeaders, isCredentialKindRefused } from '@eventium/agent-runtime';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEVTOOLS = path.resolve(HERE, '..', '..');

const SOURCES = [
  path.join(DEVTOOLS, 'runtime', 'src'),
  path.join(DEVTOOLS, 'cli', 'src'),
  path.join(DEVTOOLS, 'vscode', 'src'),
];

/**
 * Files that may build an `Authorization` header by hand, and what each sends.
 *
 * Both entries carry an OAuth credential, for which Bearer is the correct
 * kind. Neither is reachable with an API key except where noted.
 */
const MAY_SEND_BEARER: Record<string, string> = {
  // The table itself. Somewhere has to spell the mapping out, and the reason
  // every other site may not is that this one does — so it belongs here as the
  // first entry rather than as an awkward exclusion in the scanner.
  //
  // Found by this test on its first run, which is the evidence the scan is
  // reading real source rather than passing over an empty list.
  'runtime/src/transport/credentials.ts': 'defines the kind → header mapping',

  // `runtime/src/mcp/client.ts` WAS here, and its removal is the point.
  //
  // It hand-built `Authorization: Bearer ${token}` for every credential,
  // including developer API keys. That was measured-acceptable on
  // `mcp.eventium.ai` — Phase 1 read `http_server.py` and found X-API-Key
  // with a Bearer fallback converging before validation — which is why the
  // exception existed and was honest.
  //
  // It stopped being true when the client learned the credential KIND and
  // started routing through `authorizationHeaders`. The exception then
  // described a file that no longer sends a hand-built Bearer, and the
  // `records no exception for a file that no longer sends one` test below
  // caught it on the first run after the change.
  //
  // That direction is the one that rots silently: an exception outlives the
  // reason for it, and a later reader treats the list as the set of places
  // that MAY misbehave rather than the set that still does.

  // `logout --revoke` presents the OAuth access token being revoked, by the
  // self-revocation carve-out. Correct kind — and refused on production today
  // regardless, because Bearer compatibility has expired there. A platform
  // state, not a header this client can fix.
  'cli/src/commands/logout.ts': 'the OAuth access token revoking itself',

  // `eventium memory init` GENERATES a native MCP-client config (Claude Code /
  // VS Code `mcpServers`) whose header reaches the hosted MCP endpoint
  // `mcp.eventium.ai` — the developer/OAuth lane, which accepts `Bearer` (the
  // removed `mcp/client.ts` entry recorded the same: X-API-Key with a Bearer
  // fallback converging before validation). This is NOT the EV-GW-1
  // `api.eventium.ai` API-key path the defect above was about.
  //
  // Two things keep it honest and distinct from that defect: the value is an
  // environment-variable REFERENCE (`Bearer ${EVENTIUM_MCP_TOKEN}`), never a
  // literal or an API key; and the string is written into a developer's own
  // config file, not sent by this client on a live request.
  'cli/src/mcp-config.ts': 'generated MCP-client config: Bearer ${EVENTIUM_MCP_TOKEN} for mcp.eventium.ai',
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

/** Files containing an `Authorization:` header literal, comments stripped. */
function handBuiltAuthHeaders(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  // Matches the header being SET, not the word in prose or a type name:
  // `Authorization:` followed by a backtick or quote on the same line.
  const pattern = /Authorization:\s*[`'"]/g;

  for (const dir of SOURCES) {
    for (const file of filesUnder(dir)) {
      const text = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');

      const lines: string[] = [];
      for (const line of text.split('\n')) {
        if (pattern.test(line)) lines.push(line.trim());
        pattern.lastIndex = 0;
      }
      if (lines.length > 0) {
        found.set(path.relative(DEVTOOLS, file).replace(/\\/g, '/'), lines);
      }
    }
  }
  return found;
}

describe('credential kinds', () => {
  it('sends an API key as X-Api-Key and nothing else', () => {
    const headers = authorizationHeaders('ev_live_abc', 'api-key');
    expect(headers).toEqual({ 'X-Api-Key': 'ev_live_abc' });
    // Sending BOTH would still be refused: production's Bearer branch runs on
    // the header's presence, not on whether a better one is also there.
    expect(Object.keys(headers)).not.toContain('Authorization');
  });

  it('sends an OAuth token as a Bearer', () => {
    expect(authorizationHeaders('tok', 'oauth-token')).toEqual({
      Authorization: 'Bearer tok',
    });
  });

  it('finds the Bearer sites it is meant to be checking', () => {
    // The scanner is the instrument. If it matched nothing, the assertion
    // below would pass over an empty map and mean nothing at all.
    const found = handBuiltAuthHeaders();
    expect([...found.keys()].sort()).toEqual(Object.keys(MAY_SEND_BEARER).sort());
  });

  it('builds no Authorization header outside the recorded exceptions', () => {
    const violations = [...handBuiltAuthHeaders().entries()]
      .filter(([file]) => !(file in MAY_SEND_BEARER))
      .map(([file, lines]) => `${file}: ${lines.join(' / ')}`);

    expect(violations).toEqual([]);
  });

  it('records no exception for a file that no longer sends one', () => {
    // The other direction, so the list cannot outlive its reason and become a
    // place a real violation hides.
    const found = handBuiltAuthHeaders();
    const stale = Object.keys(MAY_SEND_BEARER).filter((file) => !found.has(file));
    expect(stale).toEqual([]);
  });

  it('tells a refused credential KIND apart from a rejected value', () => {
    // Same code and same status for both, so the server's sentence is the only
    // discriminator available. Both strings are production's, verbatim.
    expect(
      isCredentialKindRefused('Bearer compatibility has expired. Exchange it through /api/auth/session.'),
    ).toBe(true);
    expect(isCredentialKindRefused('Invalid API key')).toBe(false);
    expect(isCredentialKindRefused('Missing bearer token or API key')).toBe(false);
    // Fails open: an unrecognised message is treated as a value problem, which
    // is the commoner case and the advice that does no harm if wrong.
    expect(isCredentialKindRefused('something nobody has seen yet')).toBe(false);
  });
});
