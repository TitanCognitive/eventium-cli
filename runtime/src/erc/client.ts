/**
 * The ERC client SDK — ERC-02 criterion (c).
 *
 * This is the client side of the protocol specified in
 * `devtools/docs/erc/ERC-02-PROTOCOL.md` and enumerated as data in
 * `./protocol.ts`. It is a typed facade: each client→relay message maps onto a
 * transport, and the read messages reuse the R1 reattach/recovery/refusal code
 * verbatim rather than growing a second idea of what `/v1` means. §4 of the
 * spec says `request.events` "is backed by the `/v1` GET"; so are the other
 * reads here.
 *
 * ## There is no relay yet, and this SDK does not pretend there is one
 *
 * ERC-03 builds the relay. At ERC-02 the only transport that exists is the
 * `/v1` HTTP surface, so this client speaks the protocol's SHAPE — message
 * names, directions, mutation, idempotency, version negotiation — while its
 * backing is the direct HTTP functions. When the relay lands, the backing
 * moves behind these same method signatures and the invariants below do not
 * change. Nothing here opens a socket or claims a live relay session.
 *
 * ## The invariants are enforced by what this class CANNOT do
 *
 *  - **Attach-only (§2.1).** There is no method that provisions. `attach` is a
 *    READ (`recoverRequest`), and the test asserts the public surface against a
 *    closed allowlist, so a future "create session" method fails a test rather
 *    than shipping — the gaia ceiling ratchets and a provisioning message would
 *    let every reconnect consume a slot.
 *  - **Exactly two mutations, neither provisioning (§2.1 / §4).** `decide` and
 *    `cancel`. Both are checked against `mutatingMessages()` so the SDK's
 *    mutating surface cannot drift from the spec's.
 *  - **A lost transport means the turn is gone (§2.2).** `interpretAbort`
 *    yields `retryable`, never "continuing" — there is no resume-a-running-turn
 *    method, because the server does not checkpoint partial work. `Last-Event-
 *    ID` resumes a stream of EVENTS (`requestEvents`), which is a different
 *    thing wearing a similar name.
 *  - **No E2E encryption claim (§2.4).** Nothing here asserts it, and the
 *    threat model (criterion (d)) is Phase 1's to review before any such claim.
 *  - **Version negotiation is exact (§3).** `initialize` refuses a peer whose
 *    version this build has never seen rather than reporting it compatible.
 *
 * ## Credential (§5, OPEN)
 *
 * `X-Api-Key`, the only live client credential, passed to the wrapped R1
 * functions unchanged. This is the working assumption the spec marks OPEN: if
 * Phase 2 introduces a device-credential class it changes the one field
 * `apiKey` is read from and nothing else here.
 */

import { cancelRequest, type CancelOutcome } from '../cancel-request.js';
import { fetchProjectSessions, type ProjectSessionsOutcome } from '../project-sessions.js';
import {
  recoverRequest,
  type RecoveryOutcome,
  type RecoveryTarget,
} from '../request-recovery.js';
import { fetchSessionApprovals, type ApprovalsOutcome } from '../session-approvals.js';
import { replaySessionEvents, type ReplayOutcome } from '../session-events.js';

import {
  ERC_PROTOCOL_VERSION,
  mutatingMessages,
  speaksProtocol,
  type ErcMessageSpec,
} from './protocol.js';

/**
 * The outcome of `initialize`.
 *
 * Three states, not two, and that is the point of §3: a peer can be
 * compatible, known-incompatible, or a version this build cannot speak to and
 * cannot verify. The third is NOT folded into "incompatible", because a `>=`
 * that reported a future version as compatible is exactly the failure §3 names.
 */
export type ErcHandshake =
  | { kind: 'negotiated'; version: number }
  | { kind: 'incompatible'; ours: number; theirs: number }
  | { kind: 'unverifiable'; ours: number; theirs: number; detail: string };

/**
 * How a client must treat a `turn.aborted` notification (§2.2).
 *
 * There is deliberately no `continuing` arm. The server interrupts and does not
 * checkpoint, so an in-flight turn is over; the only question a client may ask
 * is whether starting a NEW turn is sensible, which is what `retryable` says.
 */
export type AbortInterpretation = {
  readonly turnIsOver: true;
  readonly retryable: boolean;
  readonly detail?: string;
};

/** A decision on an approval, carrying the server-minted id that makes it idempotent (§2.3). */
export interface ApprovalDecision {
  /**
   * The id the SERVER minted for this decision. Not generated here: a
   * client-minted id would let two clients, or one client retrying, mint two
   * ids for one decision and double-decide. Required, and empty is rejected.
   */
  readonly decisionId: string;
  readonly approve: boolean;
}

/** The result of `approvalDecide`. `duplicate` is a no-op success — the retry story. */
export type DecideOutcome =
  | { kind: 'decided'; decisionId: string; approve: boolean }
  | { kind: 'duplicate'; decisionId: string }
  | { kind: 'rejected'; detail: string }
  | { kind: 'unreachable'; detail: string };

/** What `approvalDecide` needs to reach the server. Injected so the SDK stays transport-light and testable. */
export type DecideTransport = (
  decision: ApprovalDecision,
) => Promise<{ status: number; body: string }>;

export interface ErcClientOptions {
  readonly baseUrl: string;
  /** §5: the X-Api-Key value, the only live client credential. */
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
  /**
   * The transport for the one message with no R1 equivalent, `approval.decide`.
   * Optional because every read works without it; a decide without it is
   * `rejected` rather than throwing, so a client that never decides needs no
   * transport. No live default: a missing transport must not silently become a
   * real mutation against production.
   */
  readonly decideTransport?: DecideTransport;
}

/**
 * The client side of ERC. Construct, `initialize`, then call the message
 * methods. Every method name is a protocol message; nothing here is a
 * convenience that is not in the spec.
 */
export class ErcClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly decideTransport: DecideTransport | undefined;
  private negotiated = false;

  constructor(options: ErcClientOptions) {
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.decideTransport = options.decideTransport;
  }

  /** The version this build speaks. Exposed so a caller can announce it without reaching into the protocol module. */
  get protocolVersion(): number {
    return ERC_PROTOCOL_VERSION;
  }

  /**
   * `initialize` (§3) — settle the protocol version before any other message.
   *
   * With no `peerVersion` this records that the local side is ready and reports
   * its own version; a real relay handshake (ERC-03) supplies the peer's. With
   * one, it applies `speaksProtocol` — exact equality — and distinguishes a
   * version it KNOWS is incompatible (an older integer it once spoke) from one
   * it simply cannot verify (anything it has never seen, including every future
   * version). Only `negotiated` unlocks the other methods.
   */
  initialize(peerVersion?: number): ErcHandshake {
    if (peerVersion === undefined || peerVersion === ERC_PROTOCOL_VERSION) {
      this.negotiated = true;
      return { kind: 'negotiated', version: ERC_PROTOCOL_VERSION };
    }
    if (!Number.isInteger(peerVersion)) {
      return {
        kind: 'unverifiable',
        ours: ERC_PROTOCOL_VERSION,
        theirs: peerVersion,
        detail: 'peer version is not an integer; §3 negotiates integer protocolVersion only',
      };
    }
    // Known-incompatible vs cannot-verify. A LOWER integer is a version that
    // once existed and this build no longer speaks -- genuinely incompatible. A
    // HIGHER one is the future, whose wire this build has never seen: not
    // "incompatible" (that would be a verdict) but "cannot verify" (the honest
    // third state §3 insists on, the one a loosened >= would erase).
    if (peerVersion < ERC_PROTOCOL_VERSION) {
      return { kind: 'incompatible', ours: ERC_PROTOCOL_VERSION, theirs: peerVersion };
    }
    return {
      kind: 'unverifiable',
      ours: ERC_PROTOCOL_VERSION,
      theirs: peerVersion,
      detail: 'peer announces a newer protocol than this build has seen; negotiate a range, do not assume',
    };
  }

  /** Guard: a message may only be sent after a negotiated handshake. */
  private requireNegotiated(message: string): void {
    if (!this.negotiated) {
      throw new Error(`ERC ${message} before initialize: §3 requires a negotiated version first`);
    }
    // Belt and braces against drift: speaksProtocol is the single source of the
    // compatibility rule, so if `negotiated` were ever set without it agreeing,
    // this still refuses.
    if (!speaksProtocol(ERC_PROTOCOL_VERSION)) {
      throw new Error('ERC internal: own version fails speaksProtocol');
    }
  }

  /** `sessions.list` — existing sessions only (read). */
  async sessionsList(projectId: string): Promise<ProjectSessionsOutcome> {
    this.requireNegotiated('sessions.list');
    return fetchProjectSessions(this.baseUrl, this.apiKey, projectId, this.fetchImpl);
  }

  /**
   * `session.attach` — a READ over existing state (§2.1). Attaching is
   * recovery, never creation: it surfaces what already runs and can produce
   * nothing. This is where the attach-only invariant lives.
   */
  async sessionAttach(target: RecoveryTarget): Promise<RecoveryOutcome> {
    this.requireNegotiated('session.attach');
    return recoverRequest(this.baseUrl, this.apiKey, target, { fetchImpl: this.fetchImpl });
  }

  /** `request.events` — paged event replay, backed by the `/v1` GET (§4). */
  async requestEvents(sessionId: string, since?: string): Promise<ReplayOutcome> {
    this.requireNegotiated('request.events');
    return replaySessionEvents(this.baseUrl, this.apiKey, sessionId, {
      fetchImpl: this.fetchImpl,
      ...(since === undefined ? {} : { since }),
    });
  }

  /** `approval.state` — observation only (§2.3). An approval is state ERC transports, never models. */
  async approvalsObserve(sessionId: string): Promise<ApprovalsOutcome> {
    this.requireNegotiated('approval.state');
    return fetchSessionApprovals(this.baseUrl, this.apiKey, sessionId, this.fetchImpl);
  }

  /**
   * `approval.decide` (§2.3) — the ONLY message that can change a decision, and
   * it mutates. Idempotent by the SERVER-minted `decisionId`: a retry carrying
   * the same id must not double-decide, so a `duplicate` result is a success.
   * An empty id is rejected locally rather than sent, because the whole
   * protection is that the id came from the server.
   */
  async approvalDecide(decision: ApprovalDecision): Promise<DecideOutcome> {
    this.requireNegotiated('approval.decide');
    if (decision.decisionId.trim() === '') {
      return { kind: 'rejected', detail: 'approval.decide requires the server-minted decisionId (§2.3)' };
    }
    if (this.decideTransport === undefined) {
      return {
        kind: 'rejected',
        detail: 'no decide transport configured; a decision is a mutation and must not be faked',
      };
    }
    let result: { status: number; body: string };
    try {
      result = await this.decideTransport(decision);
    } catch (error) {
      return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) };
    }
    // 409 is the idempotency signal: the server already recorded this decision
    // id. A retry landing here is the retry story working, not a failure.
    if (result.status === 409) return { kind: 'duplicate', decisionId: decision.decisionId };
    if (result.status >= 200 && result.status < 300) {
      return { kind: 'decided', decisionId: decision.decisionId, approve: decision.approve };
    }
    return { kind: 'rejected', detail: result.body || `HTTP ${result.status}` };
  }

  /**
   * `execution.cancel` (§4) — mutates but cannot provision: the one mutation
   * that only ever REDUCES what runs. Idempotent inherently (cancelling twice
   * is cancelling once), so it needs no minted id.
   */
  async executionCancel(requestId: string): Promise<CancelOutcome> {
    this.requireNegotiated('execution.cancel');
    return cancelRequest(this.baseUrl, this.apiKey, requestId, this.fetchImpl);
  }

  /**
   * `turn.aborted` (§2.2) — interpret a relay→client abort. There is no
   * "continuing": a lost transport means the turn is gone, so the client is
   * told only that the turn is over and whether a NEW one may be started.
   */
  static interpretAbort(notice: { retryable?: boolean; detail?: string }): AbortInterpretation {
    return {
      turnIsOver: true,
      retryable: notice.retryable === true,
      ...(notice.detail === undefined ? {} : { detail: notice.detail }),
    };
  }
}

/**
 * The names of the client→relay methods this SDK exposes, as data.
 *
 * Exported so a test can assert the public surface against a CLOSED list —
 * the same shape as the mutating-message test in `protocol.ts`. A new method
 * that provisions would have to be added here to pass, which is the moment a
 * reviewer sees the attach-only invariant being broken. `turn.aborted` and
 * `approval.state` are relay→client; `interpretAbort` is the only one that is
 * static because it sends nothing.
 */
export const ERC_CLIENT_SURFACE: readonly string[] = Object.freeze([
  'initialize',
  'sessionsList',
  'sessionAttach',
  'requestEvents',
  'approvalsObserve',
  'approvalDecide',
  'executionCancel',
]);

/**
 * The SDK methods that mutate server state, as data. Must correspond exactly to
 * `mutatingMessages()` from the spec — asserted in the test so the SDK's
 * mutating surface cannot drift from the protocol's.
 */
export const ERC_CLIENT_MUTATIONS: readonly string[] = Object.freeze(['approvalDecide', 'executionCancel']);

/** The spec's mutating message names, for the test that ties the two together. */
export function specMutations(): readonly string[] {
  return mutatingMessages().map((m: ErcMessageSpec) => m.name);
}
