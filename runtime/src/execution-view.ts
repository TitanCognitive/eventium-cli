/**
 * What a client may truthfully say about a remote execution it is watching.
 *
 * ## Why this is a VIEW and not a state machine
 *
 * The owner's constraint is explicit: reuse the existing session architecture,
 * and do **not** introduce a separate client-side execution lifecycle or
 * duplicate the server-side persistence mechanism.
 *
 * So this type owns no lifecycle. It is a **projection** of things observed,
 * and the only durable client-side state it produces is a {@link ReattachHandle}
 * — an execution id plus the last cursor — which belongs in the existing
 * session store rather than in a new one. Nothing here can decide that an
 * execution finished; it can only report having *seen* it finish.
 *
 * ## The rule that makes it safe
 *
 * **A stream that ends without an observed ending is `disconnected`, never
 * `completed`.** Absence of events is indistinguishable from a slow turn, so
 * inferring completion from silence is the one error that would make the client
 * lie about authorized work still running. Today that error is easy to make:
 * a transport disconnect currently commits a terminal `done`, so a naive client
 * replaying from a cursor sees a completed execution and is *correct about the
 * bytes* while wrong about the world.
 *
 * ## The six statuses are the owner's, and cancellation is not one of them
 *
 * `running · disconnected · awaiting-approval · reconnecting · completed ·
 * failed`.
 *
 * "Explicit cancellation distinguished from transport disconnection" is a
 * separate requirement from the status list, and cancellation is absent from
 * that list — so it is carried as an {@link ExecutionEnding} **reason** beside
 * the status, not as a seventh status. A cancelled execution and an interrupted
 * one can both be `disconnected` for a moment; what distinguishes them is why.
 *
 * ## The reconnect contract this is shaped around
 *
 * Measured and relayed by Phase 2 from Phase 5: **reconnect is a POST of the
 * same `client_request_id`**, with `Last-Event-ID` for position.
 * `store.register_request` returns `False` for an existing id, so the second
 * POST tails the running execution instead of re-dispatching it. The
 * duplicate-execution guard is server-side and keyed on that id.
 *
 * The client's whole job is therefore to **not lose the id**. A client that
 * mints a fresh `client_request_id` on reconnect gets a successful POST, a
 * healthy-looking stream, and two executions. Nothing in the response says so.
 * That is why {@link ReattachHandle} requires it and the constructor refuses
 * to build a view without one.
 *
 * ## What this deliberately does NOT do
 *
 * It does not name a single server event. The event body schema is unmeasured,
 * and inventing names would bake a guess into the one component whose job is to
 * be truthful. Observations arrive through the small vocabulary below, and the
 * adapter that maps real event names onto them is a separate step that waits
 * for the schema.
 */

/** The owner's six, verbatim. */
export type ExecutionStatus =
  | 'running'
  | 'disconnected'
  | 'awaiting-approval'
  | 'reconnecting'
  | 'completed'
  | 'failed';

/**
 * Why an execution stopped, when it has. `interrupted` means the transport went
 * away and the server may still be working — which is the case the owner's
 * mandate exists for.
 */
export type ExecutionEnding = 'completed' | 'cancelled' | 'interrupted' | 'failed';

/**
 * The only thing worth persisting client-side: enough to come back.
 *
 * Deliberately NOT a copy of execution state. Storing a status would create a
 * second source of truth that can disagree with the server, which is the
 * duplication the owner prohibited.
 */
export interface ReattachHandle {
  readonly sessionId: string;
  /**
   * **The field that makes reattach reattach.**
   *
   * Measured contract: `store.register_request` returns `False` for an id it
   * already holds, so a POST of the SAME `client_request_id` tails the
   * existing execution rather than dispatching a new one. Duplicate-execution
   * prevention is built server-side and keyed on this value.
   *
   * A handle WITHOUT it is not a reattach handle at all: posting without it
   * mints a new id, which registers, which dispatches a second execution --
   * the "duplicate execution" requirement 4 prohibits. Hence required.
   *
   * **This comment used to call the POST "the supported reconnect", and that
   * is no longer the one to reach for.** Measured 2026-11-29 at
   * `f3c9cab:eventium_apex/api/v1.py`, `exact_request_events` reads the same
   * execution's durable history over a **GET**, and its own docstring states
   * the property: *"without redispatching it"*. A GET cannot have
   * create-if-absent semantics, so it cannot dispatch even when the id is
   * wrong -- where the POST dispatches precisely then. Prefer the GET to
   * READ; the POST remains the only way to CONTINUE one.
   */
  readonly clientRequestId: string;
  /** Last event id seen, for `Last-Event-ID`. Absent before any event. */
  readonly cursor?: string;
  /**
   * The project the session belongs to.
   *
   * OPTIONAL, because handles minted before this field existed are still
   * valid and a parser that refused them would break the transfer the handle
   * exists for. But request recovery REQUIRES it: the route is
   * `/v1/projects/{project_id}/sessions/{session_id}/requests/{request_id}/events`
   * and the handler checks the project against the session before any lookup,
   * answering 403 on drift. So a handle without it can be read and shown, and
   * cannot be recovered from until a project is supplied another way.
   */
  readonly projectId?: string;
}

/** The abstract observations this view accepts. No server event names. */
export type Observation =
  | { kind: 'event'; id?: string }
  | { kind: 'approval-pending'; approvalKey: string }
  | { kind: 'approval-resolved'; approvalKey: string }
  | { kind: 'ended'; ending: ExecutionEnding }
  | { kind: 'transport-lost' }
  | { kind: 'reconnect-started' }
  | { kind: 'reconnect-succeeded' };

export interface ExecutionSnapshot {
  readonly status: ExecutionStatus;
  readonly ending?: ExecutionEnding;
  readonly pendingApprovals: readonly string[];
  readonly handle: ReattachHandle;
  /**
   * True when the status is NOT a conclusion about the server — `disconnected`
   * and `reconnecting` describe this client's view of the connection, and the
   * execution may well be running. Callers rendering status to a human must not
   * present these as outcomes.
   */
  readonly serverStateUnknown: boolean;
}

/**
 * The stable identity of a run, with its POSITION deliberately excluded.
 *
 * Phase 7's acceptance criterion RX-E-08 requires evidence that a run observed
 * after a client drop is **the same run** -- because a client that
 * transparently restarts will look exactly like survival from the user's side
 * (their refusal E-R3). So the identity has to be captured BEFORE the drop and
 * compared afterwards.
 *
 * **A whole {@link ReattachHandle} is the wrong artifact for that comparison.**
 * It carries the cursor, which ADVANCES across the drop by design -- that is
 * the point of surviving. So a before/after diff of the full handle shows a
 * difference on every successful survival, and the obvious reading of that
 * difference is "different run". The evidence would refute the very property
 * it was gathered to prove.
 *
 * Identity is `(sessionId, clientRequestId)`. The cursor is position. Comparing
 * positions says nothing about identity in either direction: it can differ for
 * the same run, and it can match across two different runs replaying the same
 * prefix.
 */
export interface ExecutionIdentity {
  readonly sessionId: string;
  readonly clientRequestId: string;
}

/** The identity half of a handle, for before/after capture. */
export function executionIdentity(handle: ReattachHandle): ExecutionIdentity {
  return { sessionId: handle.sessionId, clientRequestId: handle.clientRequestId };
}

/**
 * A stable one-line rendering, for an evidence capture that is compared as
 * text rather than by eye.
 *
 * Field order is fixed here rather than left to `JSON.stringify` over an object
 * literal, so two captures taken by different surfaces -- a CLI before the drop
 * and whatever reads it afterwards -- are byte-comparable.
 */
export function formatExecutionIdentity(identity: ExecutionIdentity): string {
  return `session=${identity.sessionId} request=${identity.clientRequestId}`;
}

/**
 * Whether two captures are the same run.
 *
 * Both fields must match. `clientRequestId` alone is not enough: it is minted
 * by the client, so a client that reused one against a different session would
 * compare equal while being a different run.
 */
export function sameExecution(left: ExecutionIdentity, right: ExecutionIdentity): boolean {
  return left.sessionId === right.sessionId && left.clientRequestId === right.clientRequestId;
}

export class RemoteExecutionView {
  private ending: ExecutionEnding | undefined;
  private connected = true;
  private reconnecting = false;
  private cursor: string | undefined;
  private readonly approvals = new Set<string>();

  /**
   * Both ids are required. A view that could be built without a
   * `clientRequestId` would hand out a handle that re-dispatches, and the
   * caller would have no way to notice -- the POST succeeds, the stream looks
   * healthy, and the work runs twice.
   */
  constructor(
    private readonly sessionId: string,
    private readonly clientRequestId: string,
    cursor?: string,
  ) {
    if (sessionId.trim() === '' || clientRequestId.trim() === '') {
      throw new Error(
        'A reattach handle needs both a session id and a client_request_id: ' +
          'reconnect is a POST of the SAME client_request_id, and posting without ' +
          'it dispatches a duplicate execution.',
      );
    }
    this.cursor = cursor;
  }

  observe(observation: Observation): void {
    switch (observation.kind) {
      case 'event':
        // Any event is evidence of liveness, so it clears a disconnected view.
        this.connected = true;
        this.reconnecting = false;
        if (observation.id !== undefined) this.cursor = observation.id;
        return;
      case 'approval-pending':
        this.approvals.add(observation.approvalKey);
        return;
      case 'approval-resolved':
        this.approvals.delete(observation.approvalKey);
        return;
      case 'ended':
        // An ending is the ONLY route to a terminal status, and `interrupted`
        // is not terminal: it is the server telling us it stopped talking, not
        // that it stopped working.
        this.ending = observation.ending;
        if (observation.ending === 'interrupted') this.connected = false;
        return;
      case 'transport-lost':
        this.connected = false;
        this.reconnecting = false;
        return;
      case 'reconnect-started':
        this.reconnecting = true;
        return;
      case 'reconnect-succeeded':
        this.connected = true;
        this.reconnecting = false;
        return;
    }
  }

  snapshot(): ExecutionSnapshot {
    const status = this.deriveStatus();
    const unknown = status === 'disconnected' || status === 'reconnecting';
    return {
      status,
      ...(this.ending === undefined ? {} : { ending: this.ending }),
      pendingApprovals: [...this.approvals],
      handle: {
        sessionId: this.sessionId,
        clientRequestId: this.clientRequestId,
        ...(this.cursor === undefined ? {} : { cursor: this.cursor }),
      },
      serverStateUnknown: unknown,
    };
  }

  private deriveStatus(): ExecutionStatus {
    // Terminal endings win, and ONLY these two are terminal. `cancelled` is
    // deliberately not terminal-by-itself: the cancel call is a request, and
    // until the server confirms the stop this client has not seen it stop.
    if (this.ending === 'completed') return 'completed';
    if (this.ending === 'failed') return 'failed';

    if (this.reconnecting) return 'reconnecting';
    if (!this.connected) return 'disconnected';

    // An awaited approval blocks progress, so it outranks `running` — a
    // developer told "running" while the server waits on them would wait
    // forever for each other.
    if (this.approvals.size > 0) return 'awaiting-approval';

    return 'running';
  }
}
