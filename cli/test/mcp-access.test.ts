/**
 * `eventium mcp access` — the gate, and which gate a refusal names.
 *
 * ## The property worth a test, and why a pure predicate would not prove it
 *
 * The server argues in writing that the grant must be an explicit developer
 * action and never a side effect. The claim
 * this file has to establish is therefore not "a predicate returns false" but
 * **nothing is sent** — so the gate is exercised through the built binary
 * against a recording server, and the assertion is on what that server
 * received.
 *
 * A zero-request assertion is worthless without a positive control: a server
 * that never worked records zero requests too. So the same harness runs with
 * `--yes` and must record exactly one POST. The control shares the harness and
 * differs only in the suspect.
 *
 * ## 🔴 And the control earned its place immediately
 *
 * The first version of this file used `execFileSync`, which **blocks the
 * parent's event loop** — so the in-process recording server could never
 * accept the child's connection. The child hung until its timeout and the
 * server recorded nothing, for every case. The gate assertion *passed*, on an
 * instrument that could not have failed it; only the positive control showed
 * the recorder was dead. Hence the asynchronous spawn below: a synchronous
 * child-process call and an in-process server cannot be combined.
 */

import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { ExternalAccessRefusal } from '@eventium/agent-runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { adviseOnRefusal } from '../src/commands/mcp-access.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(CLI, 'dist', 'main.js');

interface Recorded {
  method: string;
  url: string;
}

describe('the grant is gated, measured by what reaches the server', () => {
  let server: Server;
  let received: Recorded[];
  let origin: string;

  beforeEach(async () => {
    received = [];
    server = createServer((request, response) => {
      received.push({ method: request.method ?? '', url: request.url ?? '' });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          schema_version: 'eventium.developer.external-access.v1',
          enabled: true,
          authority_kind: 'durable',
          role: 'developer',
          plan: 'free',
          authority_kinds_agree: true,
          project_id: 'prj_test',
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const spawn = promisify(execFile);

  async function run(args: string[]): Promise<{ status: number; output: string }> {
    try {
      const { stdout, stderr } = await spawn(process.execPath, [BIN, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          EVENTIUM_BASE_URL: origin,
          EVENTIUM_ALLOW_INSECURE_LOOPBACK: '1',
          EVENTIUM_API_KEY: 'ev_test_key',
          NO_COLOR: '1',
        },
        timeout: 20_000,
      });
      return { status: 0, output: `${stdout}${stderr}` };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return {
        status: typeof failure.code === 'number' ? failure.code : 1,
        output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
      };
    }
  }

  it('🔴 enable with no terminal and no --yes SENDS NOTHING', async () => {
    // THE SECURITY PROPERTY. `execFileSync` gives the child a pipe, not a TTY,
    // which is exactly the unattended case: a script, a CI job, an agent. The
    // absence of someone to ask is not consent, so the grant must not proceed
    // — and "must not proceed" is a statement about the wire.
    const { status, output } = await run(['mcp', 'access', 'enable']);
    expect(status).toBe(2);
    expect(output).toMatch(/--yes/);
    expect(received).toEqual([]);
  });

  it('the POSITIVE CONTROL: --yes sends exactly one POST', async () => {
    // Without this, the assertion above cannot tell a working gate from a
    // broken recording server. It differs from the test above in one flag.
    const { status } = await run(['mcp', 'access', 'enable', '--yes']);
    expect(status).toBe(0);
    expect(received).toEqual([
      { method: 'POST', url: '/api/developer/sandbox/external-access' },
    ]);
  });

  it('🔴 a successful grant tells the developer nothing only WE can act on', async () => {
    // The criterion, applied to this CLI's own output rather than only
    // recommended to others. This line used to name `mcp_user_roles` and the
    // 0 → 1 row count, which is an internal acceptance signal: true,
    // internal, and unactionable by the person reading it. Asserted on the
    // rendered output rather than on the source, because what matters is what
    // reaches the terminal.
    const { status, output } = await run(['mcp', 'access', 'enable', '--yes']);
    expect(status).toBe(0);
    expect(output).not.toMatch(/mcp_user_roles|atlas_api_access/);
    expect(output).not.toMatch(/platform/i);
    // And it must still say something useful: the next thing they can do.
    expect(output).toMatch(/eventium mcp tools/);
  });

  it('status reads with GET and nothing else', async () => {
    // Licensed as side-effect-free by the server's own
    // tests, and pinned here so a later edit
    // cannot quietly make the unprompted call a write.
    const { status } = await run(['mcp', 'access']);
    expect(status).toBe(0);
    expect(received.map((entry) => entry.method)).toEqual(['GET']);
  });

  it('revoke is gated the same way, and is reachable rather than hidden', async () => {
    expect((await run(['mcp', 'access', 'revoke'])).status).toBe(2);
    expect(received).toEqual([]);
    const { status } = await run(['mcp', 'access', 'revoke', '--yes']);
    expect(status).toBe(0);
    expect(received.map((entry) => entry.method)).toEqual(['DELETE']);
  });

  it('an unknown verb is refused rather than treated as status', async () => {
    // `access enabel` must not silently read, and must certainly not write.
    const { status } = await run(['mcp', 'access', 'enabel']);
    expect(status).toBe(2);
    expect(received).toEqual([]);
  });
});

describe('a refusal names which gate said no', () => {
  function advise(status: number, reason?: string): string {
    return adviseOnRefusal(new ExternalAccessRefusal('POST', status, reason, undefined));
  }

  it('a key that may no longer change its own MCP access is sent to the signed-in page', () => {
    // Security ruling 2026-12-24: POST/DELETE need a session. The advice must
    // name the page, not the raw route, and say the read still works with a key.
    const advice = advise(403, 'EXTERNAL_ACCESS_REQUIRES_SESSION');
    expect(advice).toContain('https://developer.eventium.ai/keys');
    expect(advice).toMatch(/signed-in session/);
    expect(advice).toMatch(/eventium mcp access/);
    expect(advice).not.toContain('/api/developer/sandbox');
  });

  it('a sandbox key is told it cannot touch external access at all', () => {
    const advice = advise(403, 'SANDBOX_CREDENTIAL_NOT_ACCEPTED');
    expect(advice).toMatch(/sandbox key cannot/i);
    expect(advice).toContain('https://developer.eventium.ai/keys');
  });

  it('🔴 does not send a contract-gate refusal to ask for MCP access', () => {
    // The expensive error. This 403 means the operation is withheld from API
    // keys on this deployment; the account's MCP authority is not in question.
    // Advising "ask for a grant" would have someone request what they may
    // already hold, while the real cause stays unexamined.
    const advice = advise(403, 'outside_published_contract');
    expect(advice).toMatch(/contract/i);
    expect(advice).toMatch(/says nothing about/i);
  });

  it('separates the SCOPE gate, where scope genuinely is the missing part', () => {
    const advice = advise(403, 'capability_not_in_key_scopes');
    expect(advice).toMatch(/scope/i);
    // And still says that clearing it may reveal a second refusal, because
    // MCP authority is a different object from scope.
    expect(advice).toMatch(/different object/i);
  });

  it('🔴 names the ENTITLEMENT gate, which is what production actually returns', () => {
    // MEASURED, not hypothetical: run against production on 2026-12-02 with a
    // real API key, the GET was refused by this gate — so this is the branch a
    // developer meets today, before MCP authority is ever consulted.
    const advice = advise(403, 'atlas_entitlement_absent');
    expect(advice).toMatch(/entitlement/i);
    expect(advice).toMatch(/before authorization/i);
  });

  it('🔴 tells a developer a green portal and this 403 are BOTH correct', () => {
    // A state that is reachable by design: the portal signs in
    // with a browser session, which the entitlement gate does not apply to,
    // while an API key passes through it. So a
    // developer can enable external access, see a green panel, and be refused
    // here — with both surfaces telling the truth. Without this sentence the
    // only conclusion available is that one of them is broken, which sends
    // someone to debug a product working as designed.
    const advice = advise(403, 'atlas_entitlement_absent');
    expect(advice).toMatch(/not a\s+contradiction/);
    expect(advice).toMatch(/browser session/);
    expect(advice).toMatch(/grant is on, and the entitlement is what is missing/);
  });

  it('treats a 5xx as a failure to answer, not as a verdict on the account', () => {
    // An edge proxy can return intermittent 502s. One
    // probe is not a verdict on the account.
    const advice = advise(502);
    expect(advice).toMatch(/retry/i);
    expect(advice).not.toMatch(/\baccess is off\b/i);
  });

  it('says the cause is NOT ESTABLISHED when the response does not name a gate', () => {
    // The honest residue. A 403 with no reason could be any of the three, and
    // guessing is how a developer is sent to fix the wrong thing.
    const advice = advise(403);
    expect(advice).toMatch(/not established/i);
  });

  it('a 401 is about the credential, and is the one case login fixes', () => {
    const advice = advise(401);
    expect(advice).toMatch(/eventium login|EVENTIUM_API_KEY/);
  });
});
