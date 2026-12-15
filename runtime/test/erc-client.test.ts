/**
 * ERC-02 criterion (c) — the client SDK, tested.
 *
 * The invariants are the point, so most of these tests assert a NEGATIVE: the
 * client cannot provision, cannot report a future version as compatible, cannot
 * treat an aborted turn as continuing, cannot decide without the server-minted
 * id. A facade's delegation is checked by comparing the client's result to the
 * wrapped function called directly with the same stub, so the test does not
 * re-encode each `/v1` mapping and cannot drift from it.
 */

import { describe, expect, it } from 'vitest';

import { cancelRequest } from '../src/cancel-request.js';
import {
  ErcClient,
  ERC_CLIENT_MUTATIONS,
  ERC_CLIENT_SURFACE,
  specMutations,
  type DecideTransport,
} from '../src/erc/client.js';
import { ERC_PROTOCOL_VERSION } from '../src/erc/protocol.js';
import { fetchProjectSessions } from '../src/project-sessions.js';
import { fetchSessionApprovals } from '../src/session-approvals.js';
import { replaySessionEvents } from '../src/session-events.js';

const BASE = 'https://api.eventium.ai';
const KEY = 'ev_test_key';

/** A fetch stub that answers every request with one fixed response. */
function fixedFetch(status: number, body: unknown): typeof fetch {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return (async () =>
    new Response(text, {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

function clientWith(fetchImpl: typeof fetch, decideTransport?: DecideTransport): ErcClient {
  const c = new ErcClient({ baseUrl: BASE, apiKey: KEY, fetchImpl, ...(decideTransport ? { decideTransport } : {}) });
  c.initialize();
  return c;
}

describe('ERC-02 §3 — version negotiation is exact and has a third state', () => {
  it('no peer version, or the matching one, negotiates', () => {
    const c = new ErcClient({ baseUrl: BASE, apiKey: KEY });
    expect(c.initialize().kind).toBe('negotiated');
    expect(c.initialize(ERC_PROTOCOL_VERSION)).toEqual({ kind: 'negotiated', version: ERC_PROTOCOL_VERSION });
  });

  it('🔴 a FUTURE version is "unverifiable", NOT "incompatible" — the >= trap', () => {
    // The failure §3 names: reporting a version whose wire this build has never
    // seen as compatible. It must also not be reported as a confident
    // INCOMPATIBLE verdict — the honest answer is "cannot verify".
    const c = new ErcClient({ baseUrl: BASE, apiKey: KEY });
    const future = c.initialize(ERC_PROTOCOL_VERSION + 1);
    expect(future.kind).toBe('unverifiable');
  });

  it('a lower, once-spoken version is a genuine incompatible verdict', () => {
    const c = new ErcClient({ baseUrl: BASE, apiKey: KEY });
    // Only meaningful once the version has advanced past 1; guard so the test
    // stays honest at version 1 rather than asserting a vacuous branch.
    if (ERC_PROTOCOL_VERSION > 1) {
      expect(c.initialize(ERC_PROTOCOL_VERSION - 1).kind).toBe('incompatible');
    } else {
      expect(c.initialize(0).kind).toBe('incompatible');
    }
  });

  it('a non-integer version cannot be negotiated', () => {
    const c = new ErcClient({ baseUrl: BASE, apiKey: KEY });
    expect(c.initialize(1.5).kind).toBe('unverifiable');
  });
});

describe('ERC-02 §3 — nothing is sent before a negotiated handshake', () => {
  it('every message method throws before initialize', async () => {
    const c = new ErcClient({ baseUrl: BASE, apiKey: KEY, fetchImpl: fixedFetch(200, {}) });
    await expect(c.sessionsList('p')).rejects.toThrow(/before initialize/);
    await expect(c.requestEvents('s')).rejects.toThrow(/before initialize/);
    await expect(c.approvalsObserve('s')).rejects.toThrow(/before initialize/);
    await expect(c.executionCancel('r')).rejects.toThrow(/before initialize/);
    await expect(c.approvalDecide({ decisionId: 'd', approve: true })).rejects.toThrow(/before initialize/);
  });
});

describe('ERC-02 §4 — the reads are a faithful facade over the released transport', () => {
  // Delegation proven by equality with the wrapped function under the same
  // stub, so the test cannot drift from the /v1 mapping it does not re-encode.
  it('sessionsList === fetchProjectSessions', async () => {
    const f = fixedFetch(401, { error: 'nope' });
    const viaClient = await clientWith(f).sessionsList('proj-1');
    const direct = await fetchProjectSessions(BASE, KEY, 'proj-1', f);
    expect(viaClient).toEqual(direct);
  });

  it('requestEvents === replaySessionEvents', async () => {
    const f = fixedFetch(401, { error: 'nope' });
    const viaClient = await clientWith(f).requestEvents('sess-1');
    const direct = await replaySessionEvents(BASE, KEY, 'sess-1', { fetchImpl: f });
    expect(viaClient).toEqual(direct);
  });

  it('approvalsObserve === fetchSessionApprovals', async () => {
    const f = fixedFetch(401, { error: 'nope' });
    const viaClient = await clientWith(f).approvalsObserve('sess-1');
    const direct = await fetchSessionApprovals(BASE, KEY, 'sess-1', f);
    expect(viaClient).toEqual(direct);
  });

  it('executionCancel === cancelRequest', async () => {
    const f = fixedFetch(401, { error: 'nope' });
    const viaClient = await clientWith(f).executionCancel('req-1');
    const direct = await cancelRequest(BASE, KEY, 'req-1', f);
    expect(viaClient).toEqual(direct);
  });
});

describe('ERC-02 §2.3 — approval.decide is guarded by the server-minted id', () => {
  it('an empty decisionId is rejected locally, never sent', async () => {
    let sent = false;
    const transport: DecideTransport = async () => {
      sent = true;
      return { status: 200, body: '' };
    };
    const out = await clientWith(fixedFetch(200, {}), transport).approvalDecide({ decisionId: '  ', approve: true });
    expect(out.kind).toBe('rejected');
    expect(sent, 'an empty-id decision must not reach the transport').toBe(false);
  });

  it('with no transport a decision is rejected, never faked as a mutation', async () => {
    const out = await clientWith(fixedFetch(200, {})).approvalDecide({ decisionId: 'd1', approve: true });
    expect(out.kind).toBe('rejected');
  });

  it('a 2xx decides; a 409 on the SAME id is a duplicate (the retry story), not a failure', async () => {
    const seen = new Set<string>();
    const transport: DecideTransport = async (d) => {
      if (seen.has(d.decisionId)) return { status: 409, body: 'already decided' };
      seen.add(d.decisionId);
      return { status: 200, body: '' };
    };
    const c = clientWith(fixedFetch(200, {}), transport);
    const first = await c.approvalDecide({ decisionId: 'd1', approve: true });
    const retry = await c.approvalDecide({ decisionId: 'd1', approve: true });
    expect(first).toEqual({ kind: 'decided', decisionId: 'd1', approve: true });
    expect(retry.kind).toBe('duplicate');
  });

  it('a transport throw is unreachable, not a decision', async () => {
    const transport: DecideTransport = async () => {
      throw new Error('socket closed');
    };
    const out = await clientWith(fixedFetch(200, {}), transport).approvalDecide({ decisionId: 'd1', approve: false });
    expect(out).toEqual({ kind: 'unreachable', detail: 'socket closed' });
  });
});

describe('ERC-02 §2.2 — a lost transport means the turn is gone', () => {
  it('interpretAbort never says continuing; it says the turn is over and whether to retry', () => {
    const retryable = ErcClient.interpretAbort({ retryable: true, detail: 'relay dropped' });
    expect(retryable).toEqual({ turnIsOver: true, retryable: true, detail: 'relay dropped' });

    const notRetryable = ErcClient.interpretAbort({ retryable: false });
    expect(notRetryable).toEqual({ turnIsOver: true, retryable: false });

    // A missing `retryable` is the conservative answer: do not invite a retry
    // the server did not sanction.
    expect(ErcClient.interpretAbort({}).retryable).toBe(false);
  });
});

describe('ERC-02 §2.1 / §4 — the invariants are enforced as data', () => {
  it('🔴 the client surface is a CLOSED list with no provisioning method', () => {
    // A "create session" / "provision" method would have to be added here to
    // pass, which is the moment the attach-only invariant is visibly broken.
    expect(ERC_CLIENT_SURFACE).toEqual([
      'initialize',
      'sessionsList',
      'sessionAttach',
      'requestEvents',
      'approvalsObserve',
      'approvalDecide',
      'executionCancel',
    ]);
    for (const name of ERC_CLIENT_SURFACE) {
      expect(/create|provision|spawn|new|start/i.test(name), `${name} looks like provisioning`).toBe(false);
    }
  });

  it('every listed method exists on the client and nothing provisioning sneaks on via the prototype', () => {
    const c = new ErcClient({ baseUrl: BASE, apiKey: KEY });
    for (const name of ERC_CLIENT_SURFACE) {
      if (name === 'initialize') {
        expect(typeof (c as unknown as Record<string, unknown>)[name]).toBe('function');
        continue;
      }
      expect(typeof (c as unknown as Record<string, unknown>)[name]).toBe('function');
    }
    // The real instance methods, minus the constructor and the version getter,
    // must not exceed the declared surface plus a NAMED allowlist of private
    // helpers -- an undeclared method is how a provisioning call would arrive
    // unnoticed. TS `private` is erased at runtime, so a legitimate helper like
    // `requireNegotiated` appears on the prototype; allowlisting it by name
    // keeps the guard strong (a NEW method must still be declared in the
    // surface or consciously added here, where a reviewer sees it).
    const PRIVATE_HELPERS = ['requireNegotiated'];
    const proto = Object.getOwnPropertyNames(ErcClient.prototype).filter(
      (n) => n !== 'constructor' && typeof Object.getOwnPropertyDescriptor(ErcClient.prototype, n)?.value === 'function',
    );
    const undeclared = proto.filter((n) => !ERC_CLIENT_SURFACE.includes(n) && !PRIVATE_HELPERS.includes(n));
    expect(undeclared, `undeclared methods (declare in the surface or allowlist): ${undeclared.join(', ')}`).toEqual([]);
    // And regardless of declaration, no method name may look like provisioning.
    for (const n of proto) {
      expect(/create|provision|spawn/i.test(n), `${n} looks like provisioning`).toBe(false);
    }
  });

  it("the client's mutating surface corresponds EXACTLY to the spec's", () => {
    // Two, no more: approval.decide and execution.cancel. Tied to the spec as
    // data so the SDK cannot grow a mutation the protocol does not name.
    expect(ERC_CLIENT_MUTATIONS).toEqual(['approvalDecide', 'executionCancel']);
    expect([...specMutations()].sort()).toEqual(['approval.decide', 'execution.cancel']);
    expect(ERC_CLIENT_MUTATIONS.length).toBe(specMutations().length);
  });
});
