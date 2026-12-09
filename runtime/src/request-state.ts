/**
 * Reading one request's persisted sequence, and deciding whether it is safe to
 * reattach to it.
 *
 * ## The route, and its availability
 *
 * `GET /v1/projects/{p}/sessions/{s}/requests/{r}/events` is documented as
 * returning one exact request's persisted sequence **without redispatching
 * it**, carrying `state` (`ABSENT` | `PRESENT` | `TERMINAL`),
 * `terminal_sequence`, `last_sequence` and `has_more`. Paged, `no-store`.
 *
 * **Registered in a CANDIDATE route table, and NOT reachable today.**
 *
 * An earlier version of this note said "it is not in `PROXY_ROUTES`". That
 * PREMISE HAS EXPIRED WHILE ITS CONCLUSION HELD, which is the dangerous shape:
 * Phase 2 added the route to the proxy table (`84d0a4f`), so a reader checking
 * `PROXY_ROUTES` now FINDS it and could reasonably conclude this note is
 * obsolete and the route usable. It is not.
 *
 * What runs is `13c02c4` / `src-c45dbc465d93`. Measured against
 * `13c02c4:backend/eventium_v1.py` the route is ABSENT -- count 0, with
 * `PROXY_ROUTES` itself present in the same file as the positive control, so
 * the zero is a reading and not a broken search.
 *
 * **The anchor is the DEPLOYED SHA, never the route table.** Phase 5 reported
 * this chain "reachable end to end" and withdrew it; Phase 2 said "all three
 * links are reachable" and withdrew it here. Both had stated it correctly as
 * designed-not-available earlier and loosened it in a summary -- a summary
 * drops the qualifier that made the original true. So this stays **designed,
 * not available**: written against a shape read from the handler and from
 * Phase 2's contract fixtures at `84d0a4f`, not against a response anyone has
 * received, and nothing here should be cited as working.
 *
 * ## Why a read has to gate the reattach
 *
 * Reconnect is a POST of the same `client_request_id`:
 * `store.register_request` returns `False` for an id it already holds, so the
 * POST tails the running execution instead of dispatching a new one.
 *
 * **The dangerous case is the mirror of that.** If the server has never seen
 * the id — `state: ABSENT` — then the same POST *registers* it and
 * **dispatches a fresh execution**. The call succeeds, a healthy stream opens,
 * and the work runs that nobody asked to run again. Nothing in the response
 * distinguishes "tailing" from "just started", which is precisely the
 * duplicate execution the owner's requirement 4 prohibits.
 *
 * ## A false positive on `running`: ADDRESSED server-side, NOT YET DEPLOYED
 *
 * Measured by Phase 5: **Apex performs no startup reconciliation of requests.**
 * The lifespan does not touch them, and the replica guard states why -
 * `APEX_REPLICA_COUNT` must stay at 1 until shared request and outbox leasing
 * exist.
 *
 * Consequence for this module, stated against my own output: under execution
 * survival, a detached task killed by a **broker restart** leaves its request
 * non-terminal **forever**. That is `PRESENT` with no `terminal_sequence`,
 * which {@link classifyRequest} reports as `running`.
 *
 * **So `running` currently means "the server states PRESENT and no terminal
 * sequence", which is NOT the same as "work is in progress".** An orphaned
 * request is indistinguishable from a live one through this document.
 *
 * This module cannot close that gap and must not pretend to. Inferring
 * staleness from a sequence that has not advanced would be reading absence as
 * evidence, which is the error the rest of this file exists to avoid - and the
 * report carries no timestamp to reason from. The fix is server-side and Phase
 * 5 has it: move the existing `interrupt_request()` from the disconnect
 * trigger, where it must stop firing, to a startup sweep over every
 * non-terminal request. It is already idempotent, so re-running it is safe.
 *
 * ### Status as of 2026-11-28: fixed in an unreleased change
 *
 * Phase 5 implemented Option A and the orphan case is addressed -- by a
 * **SHUTDOWN sweep**, not the startup reconciliation described above. That is
 * the better placement and the difference matters: a shutdown sweep cancels
 * each in-flight execution and commits a durable terminal pair **before the
 * stores close**, so it does not depend on the process ever coming back. A
 * startup reconciliation would have left the window open for as long as the
 * process stayed down.
 *
 * Two further changes land in this module's favour:
 *
 *  - **a disconnect now commits nothing.** The durable sequence for a timed-out
 *    turn went from `[accepted, error, error, done]` to
 *    `[accepted, error, done]`, and the removed second error was
 *    `PI_STREAM_INTERRUPTED` -- a terminal event describing the TRANSPORT
 *    appended after one describing the WORK. That is the artifact that made a
 *    reconnecting client correctly report "completed" for abandoned work.
 *  - **explicit cancellation now delivers its terminal pair** rather than
 *    propagating a cancellation out of the iterator, so `error(PI_CANCELLED)`
 *    then `done` is observable. The four endings are discriminable from the
 *    replayed stream alone, which they were not when this module was written.
 *
 * **The caveat above therefore still holds against production as deployed, and
 * stops holding when that change ships.** It is kept rather than deleted for
 * exactly that reason: implemented is not deployed, and a client reading a
 * production response today can still meet the orphan case.
 *
 * The restart case will carry **its own error code**, distinct from
 * `PI_STREAM_INTERRUPTED`, so the six statuses stay separable. The code name is
 * not yet fixed, so this module does not name it - and a `running` verdict here
 * should be reported to a developer as "the server has not ended this" rather
 * than as "this is working".
 *
 * So the read is not an optimisation. **A client that reattaches without it is
 * guessing between two opposite outcomes behind one call.**
 */

import type { ExecutionEnding, ExecutionStatus } from './execution-view.js';

/** The server's own vocabulary for whether a request's sequence exists. */
export type RequestPresence = 'ABSENT' | 'PRESENT' | 'TERMINAL';

/** The error code that marks an explicit cancellation rather than a failure. */
export const CANCELLED_CODE = 'PI_CANCELLED';

/**
 * The fields this module reads. Deliberately a subset: the response is paged
 * and carries more, and reading only what is needed keeps the classifier honest
 * about what it depends on.
 */
export interface RequestStateReport {
  /**
   * Compared CASE-INSENSITIVELY, because the two descriptions of this field
   * disagree. Phase 5's reading of the handler gave `ABSENT|PRESENT|TERMINAL`;
   * Phase 2's CONTRACT fixture emits `absent|present|terminal`. One of them is
   * wrong and it is not mine to decide, so both are accepted and the observed
   * spelling is reported back -- absorbing the difference silently is how a
   * contract disagreement survives to first contact.
   */
  readonly state?: string;
  readonly terminal_sequence?: number | null;
  /**
   * The cursor. **ONE spelling, resolved 2026-11-28.**
   *
   * This interface also declared `last_event_sequence`, and the reader
   * PREFERRED it. Phase 2 has since retired that name as their own invention:
   * the model's field is `last_sequence`, the specified discovery route was
   * changed to match rather than found a second spelling, and
   * `model_config = ConfigDict(extra="forbid")` means the server can **never**
   * emit the other name. So the dual read was a branch unreachable by
   * contract that preferred the impossible field over the real one.
   *
   * A document carrying `last_event_sequence` is therefore not from this
   * server, and consuming its value as a trusted cursor would be worse than
   * saying so -- see {@link RETIRED_CURSOR_FIELD}.
   */
  readonly last_sequence?: number | null;
  readonly has_more?: boolean;
  /** The terminal error, when the sequence ended in one. */
  readonly error?: { readonly code?: string } | null;
}

export type ReattachDecision =
  /** The id is live: POSTing it tails the existing execution. */
  | 'tail'
  /**
   * The server has no such id. POSTing it would REGISTER and DISPATCH a new
   * execution — so a client intending to reattach must not post it.
   */
  | 'would-dispatch-new'
  /** The sequence is terminal. There is nothing to reattach to. */
  | 'finished'
  /** The report could not be understood. Do nothing destructive on a guess. */
  | 'unknown';

/** `true` for a number the server actually sent, excluding `null`. */
function sequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The cursor spelling Phase 2 invented and then retired (2026-11-28).
 *
 * Kept as a named constant rather than deleted, so that a document carrying it
 * is REPORTED instead of silently ignored. `extra="forbid"` on the response
 * model means this server can never emit it, so its presence says the document
 * came from somewhere else -- which a client should surface, not consume.
 */
export const RETIRED_CURSOR_FIELD = 'last_event_sequence';

/** Whether a report carries the retired cursor spelling at all, value aside. */
export function carriesRetiredCursorField(report: unknown): boolean {
  return (
    typeof report === 'object' &&
    report !== null &&
    RETIRED_CURSOR_FIELD in (report as Record<string, unknown>)
  );
}

/**
 * Whether it is safe to POST this `client_request_id` expecting to tail.
 *
 * Returns `unknown` rather than guessing when `state` is missing or
 * unrecognised. A classifier that defaulted to `tail` would turn an
 * unparseable response into a duplicate execution, and one that defaulted to
 * `would-dispatch-new` would strand a live execution — so neither default is
 * acceptable and the caller is told it does not know.
 */
export function reattachDecision(report: RequestStateReport | undefined): ReattachDecision {
  switch (normalisePresence(report?.state)) {
    case 'PRESENT':
      // A terminal_sequence here is a finished sequence that still has pages;
      // the work is over either way. `null` counts -- see below.
      return terminalStated(report) ? 'finished' : 'tail';
    case 'TERMINAL':
      return 'finished';
    case 'ABSENT':
      return 'would-dispatch-new';
    default:
      return 'unknown';
  }
}

/** Accepts either spelling of the state, or `undefined` if unrecognised. */
export function normalisePresence(state: unknown): RequestPresence | undefined {
  if (typeof state !== 'string') return undefined;
  const upper = state.trim().toUpperCase();
  return upper === 'ABSENT' || upper === 'PRESENT' || upper === 'TERMINAL' ? upper : undefined;
}

/**
 * Whether THIS document -- the request-events PAGE -- says the sequence ended.
 *
 * **Only a finite `terminal_sequence` counts. `null` means NOT terminal.**
 *
 * I had this right, changed it to treat `null` as terminal, and have changed it
 * back. The round trip is worth recording because the mistake was not about
 * this field -- it was about WHICH DOCUMENT a rule belongs to.
 *
 * Phase 2's fixture notes state: *"ABSENT and NULL MEAN DIFFERENT THINGS. The
 * contract specifies the field is PRESENT IFF state == terminal, so absence
 * means 'not terminal'"*, with a deliberately non-conforming nulled document.
 * That is true -- **of the discovery SESSION document's `execution` block.**
 *
 * The request-events PAGE document is the opposite. In the same fixture file,
 * `reattach_read` carries `terminal_sequence: null` on **both** the
 * `PRESENT_running` and `ABSENT` documents, neither flagged non-conforming. So
 * on this document null is the ordinary non-terminal representation.
 *
 * | document | `terminal_sequence: null` |
 * |---|---|
 * | discovery session `execution` | a VIOLATION; absence means not terminal |
 * | request-events page (this one) | the NORMAL non-terminal value |
 *
 * **Applying the session rule here reports a RUNNING execution as COMPLETED**,
 * which is strictly worse than the error it was meant to fix: the original
 * complaint was a finished execution read as running, and this is a running
 * one read as finished -- it would strand live work AND satisfy a reader
 * looking for a terminal state.
 *
 * The field name matching across two documents is what made the substitution
 * invisible. One concept, two surfaces, opposite rules. Raised with Phase 2 as
 * a contract defect; this module follows the document it actually parses.
 */
function terminalStated(report: RequestStateReport | undefined): boolean {
  return sequence(report?.terminal_sequence);
}

/**
 * The ONE rule, now true of both documents: `terminal_sequence` is always
 * present and is null **if and only if** the execution is NOT terminal.
 *
 * So the violation is not "null at all" -- null is the ordinary non-terminal
 * value -- it is **a terminal state with a null sequence**: a finished
 * execution whose end is unknown.
 *
 * Phase 2 adopted Apex's convention across the discovery document rather than
 * scoping the note to one document, which was my preference and the smaller
 * change. Their reason is better than mine: a contract requiring a reader to
 * track per-document presence rules for one field name is the
 * two-surfaces-disagree pattern founded inside a single file. Scoping the note
 * would have made my mistake unreachable for a careful reader and still
 * available to a fast one.
 *
 * **The type system does not enforce this.** Apex's model is
 * `int | None = Field(default=None, ge=1)` with `extra=forbid`, which permits
 * null on a terminal state and cannot express "null only when not terminal".
 * A non-conforming document carries all declared fields in declared order, so
 * `extra=forbid` does not catch it either. The contract carries the rule; the
 * schema cannot.
 *
 * Named after the VIOLATION rather than a document, because unlike the
 * previous split this rule genuinely spans both.
 */
export function terminalWithNullSequence(report: RequestStateReport | undefined): boolean {
  return normalisePresence(report?.state) === 'TERMINAL' && report?.terminal_sequence === null;
}

/**
 * Whether a DISCOVERY SESSION document's `execution` block violates the
 * present-IFF-terminal rule by nulling the field.
 *
 * Exported for the session-document parser, which does not exist yet. It is
 * deliberately NOT applied to the request-events page, where null is normal --
 * see {@link terminalStated}. Naming it after the document rather than the
 * field is the whole point: the field name is shared and the rules are not.
 */
export function sessionExecutionNullsTerminalSequence(execution: {
  readonly terminal_sequence?: number | null;
} | undefined): boolean {
  return execution !== undefined && execution.terminal_sequence === null;
}

export interface ClassifiedRequest {
  readonly status: ExecutionStatus;
  readonly ending?: ExecutionEnding;
  readonly decision: ReattachDecision;
  /** Cursor to resume from, when the report gives one. */
  readonly resumeFrom?: string;
  /** Set when the document violates the contract. Reported, never normalised. */
  readonly nonconforming?: string;
}

/**
 * Projects a request-state report onto the six statuses.
 *
 * `cancelled` and `failed` are separated by the terminal error code, which is
 * the discriminator the server already emits — so neither has to be inferred
 * from absence, and absence is never read as an outcome.
 */
export function classifyRequest(report: RequestStateReport | undefined): ClassifiedRequest {
  const decision = reattachDecision(report);
  // ONE spelling. `last_sequence` is ge=0, so 0 is a VALID cursor meaning "no
  // events" and a truthiness check here would drop it -- and a missing cursor
  // restarts the reattach from zero, which the fail-open cursor answers with
  // the entire history.
  const raw = sequence(report?.last_sequence) ? report?.last_sequence : undefined;
  const resume = raw === undefined ? undefined : String(raw);
  const withResume = resume === undefined ? {} : { resumeFrom: resume };

  // Tolerate and REPORT, which is the contract's own prescribed behaviour for
  // a non-conforming document: report it, do not pick a reading.
  const violations: string[] = [];
  if (terminalWithNullSequence(report)) {
    violations.push(
      'state is terminal with a null terminal_sequence: the execution ended ' +
        'but the document does not say where. Tolerated and reported; the end ' +
        'is NOT inferred.',
    );
  }
  if (carriesRetiredCursorField(report)) {
    violations.push(
      `document carries the retired cursor field \`${RETIRED_CURSOR_FIELD}\`, which ` +
        'extra="forbid" means this server cannot emit. Its value is NOT read as a ' +
        'cursor; `last_sequence` is the only spelling.',
    );
  }
  const violation = violations.length === 0 ? {} : { nonconforming: violations.join(' | ') };

  if (decision === 'finished') {
    const code = report?.error?.code;
    if (code === CANCELLED_CODE) {
      return { status: 'failed', ending: 'cancelled', decision, ...withResume, ...violation };
    }
    if (typeof code === 'string' && code.trim() !== '') {
      return { status: 'failed', ending: 'failed', decision, ...withResume, ...violation };
    }
    // A conforming terminal with no error is completed. A VIOLATING one ended
    // somewhere the document does not record, so `ending` is omitted rather
    // than guessed -- "do not render as running, do not invent an end". The
    // status stays non-running so nobody reattaches, and `nonconforming`
    // obliges the caller to disclose that the outcome is unstated.
    if (terminalWithNullSequence(report)) {
      return { status: 'completed', decision, ...withResume, ...violation };
    }
    return { status: 'completed', ending: 'completed', decision, ...withResume, ...violation };
  }

  if (decision === 'tail') {
    // Live. Not `completed`, not `failed`, and crucially not derived from the
    // absence of a terminal event -- the server stated PRESENT.
    return { status: 'running', decision, ...withResume, ...violation };
  }

  // ABSENT or unparseable: this client knows nothing about the execution's
  // state, which is `disconnected` in the owner's vocabulary rather than any
  // kind of outcome.
  return { status: 'disconnected', decision, ...withResume, ...violation };
}
