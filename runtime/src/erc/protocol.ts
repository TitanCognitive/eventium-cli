/**
 * The ERC message set, as data — ERC-02 criterion (c), the first piece.
 *
 * ## Why this is data and not a markdown table
 *
 * The ERC-02 protocol specification, §4, states the message set and its
 * invariants in prose. A prose table is a record that must be **found**; this
 * is a record that **fires**. The invariants below are asserted by tests, so
 * a future message that breaks one fails a test run rather than waiting to be
 * noticed by someone re-reading the spec.
 *
 * That distinction is not decoration. The most expensive mistake available
 * here is adding a second mutating message, and the only reason anybody would
 * add one is that they did not re-read §4.
 *
 * ## 🔴 This is later-release work and it must not reach the first release's surface
 *
 * ERC ships in a later release. The first release's published surface is `src/index.ts`, and **nothing
 * here is exported from it**. The module is deliberately unreferenced by the
 * bundle entry, so tree-shaking leaves it out of `dist/` entirely — and
 * `erc-protocol.test.ts` asserts that, because "it should be tree-shaken" is
 * a claim about a build rather than about this file, and an unexercised claim
 * about a build is the kind that silently stops being true.
 *
 * ## Nothing here talks to anything
 *
 * No transport, no relay, no client. This is the contract's shape and its
 * self-checks. The relay is ERC-03 and does not exist.
 */

/** Who sends a message. */
export type ErcDirection = 'client-to-relay' | 'relay-to-client';

export interface ErcMessageSpec {
  readonly name: string;
  readonly direction: ErcDirection;
  /**
   * Whether handling this message may change server state.
   *
   * The attach-only invariant (ERC-02 §2.1) is enforceable only because this
   * is `false` for everything except one message. A protocol where several
   * messages mutate cannot be audited against "no message may provision"
   * without reading every handler.
   */
  readonly mutates: boolean;
  /**
   * How a retry is made safe.
   *
   * `'inherent'` — repeating it has the same effect as sending it once.
   * `'server-minted-id'` — the server mints an id the client echoes, so a
   * retry is recognised as the same act rather than a second one.
   * `'n/a'` — a relay-to-client notification; the client does not retry it.
   */
  readonly idempotency: 'inherent' | 'server-minted-id' | 'n/a';
  readonly note: string;
}

/**
 * The message set.
 *
 * Kept in one place so §4 of the spec and the implementation cannot disagree:
 * a test asserts this table satisfies the spec's invariants, and the spec
 * points here.
 */
export const ERC_MESSAGES: readonly ErcMessageSpec[] = Object.freeze([
  {
    name: 'initialize',
    direction: 'client-to-relay',
    mutates: false,
    idempotency: 'inherent',
    note:
      'Carries an integer protocolVersion, independent of any package or document ' +
      'version. Borrowed from ACP because two served OpenAPI documents carry two ' +
      'DIFFERENT hardcoded info.version literals, so that field is ambiguous before ' +
      'it is stale.',
  },
  {
    name: 'sessions.list',
    direction: 'client-to-relay',
    mutates: false,
    idempotency: 'inherent',
    note: 'Existing sessions only. Listing cannot create.',
  },
  {
    name: 'session.attach',
    direction: 'client-to-relay',
    mutates: false,
    idempotency: 'inherent',
    note:
      'A READ over existing state. The attach-only invariant lives here: the gaia ' +
      'ceiling ratchets, so a message that could provision would let every reconnect ' +
      'consume a permanent unit.',
  },
  {
    name: 'request.events',
    direction: 'client-to-relay',
    mutates: false,
    idempotency: 'inherent',
    note:
      'Paged replay, backed by the /v1 exact-request GET. A GET cannot have ' +
      'create-if-absent semantics, so it cannot dispatch -- the structural argument, ' +
      'not a promise about the handler.',
  },
  {
    name: 'approval.state',
    direction: 'relay-to-client',
    mutates: false,
    idempotency: 'n/a',
    note:
      'Observation only. An approval is state ERC transports, never state it models: ' +
      'two authorities for one decision fail silently because both believe they are ' +
      'right.',
  },
  {
    name: 'approval.decide',
    direction: 'client-to-relay',
    mutates: true,
    idempotency: 'server-minted-id',
    note:
      'THE ONLY MUTATING MESSAGE, deliberately. Carries a server-minted decision id ' +
      'so a retry cannot double-decide. Keeping the mutating surface to one message ' +
      'is what makes attach-only auditable rather than aspirational.',
  },
  {
    name: 'execution.cancel',
    direction: 'client-to-relay',
    mutates: true,
    idempotency: 'inherent',
    note:
      'Cancelling twice is cancelling once, so no minted id is needed. It MUTATES ' +
      'but cannot PROVISION, which is the distinction the attach-only invariant ' +
      'actually rests on -- §2.1 forbids provisioning, not mutation. Cancelling is ' +
      'also the one mutation that can only ever reduce what is running.',
  },
  {
    name: 'turn.aborted',
    direction: 'relay-to-client',
    mutates: false,
    idempotency: 'n/a',
    note:
      'A lost transport means the turn is GONE: the server interrupts, aborts and ' +
      'does not checkpoint partial work. Carries retryable. A client must treat the ' +
      'in-flight turn as aborted-and-retryable, never as continuing.',
  },
]);

/** The messages that may change server state. */
export function mutatingMessages(): readonly ErcMessageSpec[] {
  return ERC_MESSAGES.filter((message) => message.mutates);
}

/**
 * The protocol version this build speaks.
 *
 * An integer, and **not** derived from the package version — that is the
 * whole point of §3. `1` because nothing has shipped; it moves when the wire
 * changes, not when the package does.
 */
export const ERC_PROTOCOL_VERSION = 1;

/**
 * Whether this build can talk to a peer announcing `theirs`.
 *
 * Exact equality, deliberately, and this is the decision most likely to be
 * loosened by someone being helpful. A `>=` comparison would report
 * "compatible" for a future version whose wire this build has never seen —
 * the same failure as a release label baked into a predicate, which reports a
 * verdict where it should report that it cannot tell.
 *
 * When ERC needs to span versions, the answer is a negotiated range with an
 * explicit `cannot-verify` third state, not a loosened comparison.
 */
export function speaksProtocol(theirs: number): boolean {
  return Number.isInteger(theirs) && theirs === ERC_PROTOCOL_VERSION;
}
