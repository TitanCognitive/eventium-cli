/**
 * Cross-surface discovery: finding the execution you did not start locally.
 *
 * ## Why this is a separate parser and not `fetchCollection`
 *
 * This document names its collection **`sessions`**, not `items`. Phase 5's
 * tie-break was consistency with already-published documents rather than
 * authorship: `ExactRequestEventsDocument` names its collection `events` for
 * its content and is flat, so this one is `sessions` and flat, and a client
 * that already reads the reattach document reads this the same way.
 *
 * `fetchCollection` parses `body.items` and is guarded so that **only**
 * `items`-shaped routes may reach it — the guard exists because reading the
 * wrong collection key yields an **empty list from a successful non-empty
 * response**, indistinguishable from "this project has no sessions". That
 * defect shipped in four official SDKs behind 826 passing tests. So this route
 * gets its own parser rather than a widened one.
 *
 * ## What this closes
 *
 * A reattach handle is `(client_request_id, last cursor)`, and the session
 * store is keyed by a sha256 of the **local workspace path** — so a handle
 * cached by the CLI is unreachable from Apex, which has no local path, and from
 * a VS Code window opened at a different root. Cross-surface continuity cannot
 * be solved client-side; this document is how a surface that never held the
 * pair locally finds it.
 *
 * It is **strictly read-only** (`Cache-Control: no-store`, nothing dispatches),
 * which is what makes it safe to call before deciding to POST. That matters
 * because an unknown `client_request_id` makes the reconnect POST **register
 * and dispatch a fresh execution** rather than tail — so the read is a
 * precondition of reattach, not an optimisation.
 *
 * ## The governing rule, applied twice in this file
 *
 * Phase 2's general form, after the same shape bit this contract twice:
 * **where a document cannot distinguish two states, a client must not pick one
 * -- least of all the one that reads as "fine".**
 *
 * Both applications are here:
 *
 * * **`ABSENT`** covers "no request ever existed" and "one registered and died
 *   before persisting anything" (a request with zero durable events is excluded
 *   from the discovery join on both backend paths). Rendered "not attached",
 *   never "no execution" / "nothing ran" / "idle" -- one wording describes the
 *   client's relationship to an execution, which is knowable; the others
 *   describe the execution's history, which is not.
 * * **An empty list** covers `sessions: []` (the server stating there are none)
 *   and a body with no `sessions` array at all (a wrong envelope, or one that
 *   would not parse). Split into `none` and `unreadable`, because reporting the
 *   second as an empty project is the envelope-key defect that shipped in four
 *   official SDKs -- and reporting it with exit code 0 would attach a success
 *   code to it.
 *
 * Both failures were in the SAME DIRECTION, which is the part worth noticing:
 * each collapsed an unresolvable disjunction onto its reassuring branch. A
 * wording that happens to name the harmless half is not neutral.
 *
 * ## Availability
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
 */

import {
  COLLECTION_ATTEMPTS,
  classifyRefusal,
  refusalDetail,
  type CollectionOutcome,
} from './collections.js';
import { authorizationHeaders } from './transport/credentials.js';
import {
  classifyRequest,
  normalisePresence,
  terminalWithNullSequence,
  type RequestPresence,
} from './request-state.js';
import type { ExecutionEnding, ExecutionStatus, ReattachHandle } from './execution-view.js';

/** One row of the discovery document. Flat, by contract. */
export interface ProjectSessionRow {
  readonly session_id?: string;
  /**
   * The SESSION lifecycle string, and **not** execution state.
   *
   * Phase 5 kept the confusing name and placed it beside `state` so the
   * distinction is visible rather than implied. Treat it as unrelated to
   * liveness: collapsing the two makes "a session exists" and "work is running"
   * one claim.
   */
  readonly status?: string;
  /** Absent or null when no execution is attached. Without it there is nothing to reattach to. */
  readonly request_id?: string | null;
  /**
   * `ABSENT | PRESENT | TERMINAL`, set-equal to the reattach read's vocabulary.
   *
   * **`ABSENT` IS OVERLOADED and no client can de-overload it.** Phase 5
   * verified on both backend paths that a request with zero durable events is
   * excluded from the join, so discovery reports `ABSENT` for *both*:
   *
   * * no request ever existed for this session, and
   * * a request registered and died before persisting anything.
   *
   * POST is the right action in either case -- and under Apex's orphan reclaim
   * that POST adopts the lost registration rather than tailing a store that
   * will never grow -- so the behaviour is correct and this is an
   * OBSERVABILITY limit, not a defect. What a client must not do is render it
   * as "nothing ran", which asserts the reassuring half of a disjunction it
   * cannot resolve.
   */
  readonly state?: string;
  /** May legitimately be 0, meaning "no events". */
  readonly last_sequence?: number | null;
  /** Null IFF not terminal. Never 0 — a server guarantee with a test refusing 0. */
  readonly terminal_sequence?: number | null;
  /** Set without replaying the stream, which is why a cancelled ending needs no events. */
  readonly cancelled?: boolean;
  /** Present when an approval blocks the execution. The fetch target for another surface. */
  readonly pending_approval_id?: string | null;
}

export interface ProjectSessionsDocument {
  readonly schema_version?: string;
  readonly project_id?: string;
  readonly has_more?: boolean;
  readonly sessions?: readonly ProjectSessionRow[];
}

export interface DiscoveredSession {
  readonly sessionId: string;
  /** The SESSION lifecycle string, passed through verbatim and never interpreted. */
  readonly sessionStatus?: string;
  readonly presence?: RequestPresence;
  readonly status: ExecutionStatus;
  readonly ending?: ExecutionEnding;
  readonly pendingApprovalId?: string;
  /**
   * Present only when the row carries a `request_id`. Its absence is the
   * difference between "you may reattach" and "a POST here would dispatch".
   */
  readonly handle?: ReattachHandle;
  /**
   * Set when this document establishes that the execution ENDED but cannot say
   * HOW.
   *
   * **A caller must consult this before telling anyone the work succeeded.**
   * `status: 'completed'` derived from a discovery row means *ended*, not
   * *succeeded* -- the six-status vocabulary has no "ended, outcome unknown",
   * so the distinction lives here rather than in the status.
   */
  readonly outcomeUnknown?: true;
  /** Set when the row violates the contract. Reported, never normalised. */
  readonly nonconforming?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Projects one row onto the owner's status vocabulary.
 *
 * **`awaiting-approval` is derived, not stated.** The document's three states
 * are set-equal to the reattach read's by an enforced test, so there is no
 * fourth `AWAITING_APPROVAL` — and keeping that set-equality is worth more than
 * a convenient state name, because it is what lets one client parser consume
 * both documents. The derivation is
 * `state === 'PRESENT' && pending_approval_id != null`.
 */
export function describeSession(row: ProjectSessionRow): DiscoveredSession | undefined {
  // A NON-OBJECT ROW IS DROPPED RATHER THAN DEREFERENCED. `{ sessions: [null] }`
  // threw a TypeError here before this guard -- reading `session_id` off null.
  //
  // The model requires objects and forbids extras, so the SERVER cannot emit
  // this. That is not a reason to omit the case: the body has been through a
  // proxy, and the client is where a truncated or mixed-up document lands.
  // Phase 2's rule, after the same reasoning left a gap in their fixtures.
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined;

  const sessionId = text(row.session_id);
  if (sessionId === undefined) return undefined;

  const presence = normalisePresence(row.state);
  const requestId = text(row.request_id);
  const approvalId = text(row.pending_approval_id);

  // Reuse the request-state classifier so the two documents cannot drift on
  // what PRESENT or TERMINAL mean. The field names line up deliberately.
  const classified = classifyRequest({
    state: row.state,
    last_sequence: row.last_sequence,
    terminal_sequence: row.terminal_sequence,
  });

  let status = classified.status;
  let ending = classified.ending;

  if (presence === 'PRESENT' && approvalId !== undefined) status = 'awaiting-approval';

  // `cancelled` is a field precisely so a cancelled ending needs no stream
  // replay. It only speaks about an execution that has ENDED: a cancel is a
  // request until the server records the end, so it must not override a live
  // one.
  //
  // IT IS ALSO THE ONLY DEFINITE ENDING THIS DOCUMENT CARRIES. Phase 5's own
  // derivation table says `TERMINAL` with `cancelled: false` is "completed OR
  // failed" -- because **this document has no `error` field at all**. So the
  // absence of an error here is NOT evidence of success, unlike on the
  // request-events page where an error could have appeared and did not.
  //
  // `classifyRequest` is shared between the two documents on purpose, so that
  // PRESENT and TERMINAL cannot drift in meaning. But its completed/failed
  // split reads an error field this document does not have, and inheriting
  // that inference INVENTS A SUCCESS. That is the same error as reading one
  // document's terminal_sequence rule into the other -- a rule's scope is the
  // document, not the field or the function.
  let outcomeUnknown = false;
  if (presence === 'TERMINAL') {
    if (row.cancelled === true) {
      ending = 'cancelled';
    } else {
      // Ended, and this document cannot say how. Drop the inherited ending
      // rather than report an outcome nothing established.
      ending = undefined;
      outcomeUnknown = true;
    }
  }

  // An UNRECOGNISED `state` is disclosed rather than absorbed.
  //
  // Without this, a garbage or future state value falls through to
  // `disconnected` and renders exactly like a legitimately ABSENT row, with no
  // signal that the document was not understood. The rendering happens to be
  // TRUE either way -- "not attached" holds whatever the state said -- but a
  // caller that cannot tell "the server says nothing is attached" from "I did
  // not understand the server" is being handed one fact in place of two.
  const unrecognisedState =
    row.state !== undefined && row.state !== null && presence === undefined
      ? `state ${JSON.stringify(String(row.state)).slice(0, 40)} is not one of ` +
        'ABSENT, PRESENT or TERMINAL: this document was not understood'
      : undefined;

  const violation = terminalWithNullSequence({
    state: row.state,
    terminal_sequence: row.terminal_sequence,
  })
    ? 'state is terminal with a null terminal_sequence: the end is not recorded'
    : (unrecognisedState ?? classified.nonconforming);

  return {
    sessionId,
    ...(text(row.status) === undefined ? {} : { sessionStatus: text(row.status) }),
    ...(presence === undefined ? {} : { presence }),
    status,
    ...(ending === undefined ? {} : { ending }),
    ...(approvalId === undefined ? {} : { pendingApprovalId: approvalId }),
    ...(requestId === undefined
      ? {}
      : {
          handle: {
            sessionId,
            clientRequestId: requestId,
            ...(typeof row.last_sequence === 'number' && Number.isFinite(row.last_sequence)
              ? { cursor: String(row.last_sequence) }
              : {}),
          },
        }),
    ...(outcomeUnknown ? { outcomeUnknown: true as const } : {}),
    ...(violation === undefined ? {} : { nonconforming: violation }),
  };
}

/**
 * Reads the whole document.
 *
 * A row without a `session_id` is dropped and counted rather than silently
 * skipped: a parser that quietly discards rows reports a short list as a
 * complete one, which is the same failure as reading the wrong collection key.
 */
export function describeProjectSessions(document: ProjectSessionsDocument | undefined): {
  readonly sessions: readonly DiscoveredSession[];
  readonly dropped: number;
  readonly hasMore: boolean;
  /**
   * Whether the document actually CARRIED a `sessions` array.
   *
   * The distinction a caller cannot make without it: `{ sessions: [] }` is the
   * server saying "this project has none", while `{}`, an `items`-shaped body
   * and an unparseable body all produce the same empty list while saying
   * nothing of the kind. Collapsing those is the envelope-key defect that
   * shipped in four official SDKs -- an empty collection from a successful
   * response, indistinguishable from an account that has none.
   */
  readonly collectionPresent: boolean;
} {
  const collectionPresent = Array.isArray(document?.sessions);
  // ITERATE ONLY A REAL ARRAY, and the reason is a measured bug rather than
  // defensiveness.
  //
  // `document?.sessions ?? []` passes any non-nullish value straight through,
  // and two shapes then misbehave in opposite ways. `{ sessions: {} }` THREW
  // (`rows is not iterable`). Worse, `{ sessions: "notarray" }` **iterated the
  // STRING CHARACTER BY CHARACTER** and reported `dropped: 8` -- a count
  // fabricated from the string's length, arriving in the field a caller reads
  // to decide whether the list is complete. A plausible number is worse than a
  // crash, because nothing about it invites a second look.
  const rows: readonly unknown[] = collectionPresent
    ? (document?.sessions as readonly unknown[])
    : [];
  const sessions: DiscoveredSession[] = [];
  let dropped = 0;
  for (const row of rows) {
    const described = describeSession(row as ProjectSessionRow);
    if (described === undefined) dropped += 1;
    else sessions.push(described);
  }
  return { sessions, dropped, hasMore: document?.has_more === true, collectionPresent };
}

/** The sessions a client may reattach to, i.e. those carrying a request id. */
export function reattachable(
  sessions: readonly DiscoveredSession[],
): readonly DiscoveredSession[] {
  return sessions.filter((session) => session.handle !== undefined);
}

/**
 * The answer from the discovery route, classified.
 *
 * The refusal cases are **not re-derived here** -- they come from
 * {@link classifyRefusal}, shared with the `items`-shaped collections, because
 * which 403 is an entitlement grant and which 404 means "this deployment does
 * not serve the route" is the subtle part and a second copy would drift. Only
 * the envelope read and the attempt loop are local, and the envelope read is
 * local ON PURPOSE: this document says `sessions`, and `fetchCollection`
 * parses `items` behind a guard that refuses any other shape.
 *
 * `not-served` is the EXPECTED outcome today and the caller must say so rather
 * than blame the developer: the route is registered in a candidate route table
 * and absent from the deployed `13c02c4`.
 */
export type ProjectSessionsOutcome =
  | {
      kind: 'listed';
      sessions: readonly DiscoveredSession[];
      /** Rows the parser could not use. Counted, never silently skipped. */
      dropped: number;
      /** `has_more` at the 200-row bound: the caller must page, not assume. */
      hasMore: boolean;
    }
  /**
   * A 200 that genuinely carried `sessions: []`. An authorized project with
   * nothing in it, which is a successful answer.
   */
  | { kind: 'none' }
  /**
   * A 200 this client could not read: no `sessions` array at all, or a body
   * that would not parse.
   *
   * **Separated from `none` deliberately.** Both produce an empty list, and
   * reporting the unreadable case as "this project has no sessions" asserts the
   * reassuring half of a disjunction the client cannot resolve -- the same
   * defect as rendering `ABSENT` as "no execution", and the same defect that
   * shipped in four official SDKs behind 826 passing tests.
   */
  | { kind: 'unreadable'; detail: string }
  | Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' }>;

/**
 * GET the sessions of one project.
 *
 * **Read-only, and that is load-bearing rather than incidental.** Reconnect is
 * a POST of the same `client_request_id`: the server tails an id it already
 * holds, but REGISTERS AND DISPATCHES an id it has never seen. So a client that
 * guesses wrong starts work nobody asked to run again. This read is how the
 * client learns which case it is in, which makes it a **precondition of
 * reattach, not an optimisation** -- and the reason nothing here may acquire a
 * write verb.
 *
 * The path literal appears in full rather than assembled from fragments, so
 * the contract scan can see it.
 */
export async function fetchProjectSessions(
  baseUrl: string,
  apiKey: string,
  projectId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProjectSessionsOutcome> {
  let last = '';
  for (let attempt = 1; attempt <= COLLECTION_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/v1/projects/${projectId}/sessions`, {
        method: 'GET',
        headers: { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' },
      });
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      if (attempt === COLLECTION_ATTEMPTS) {
        return { kind: 'unreachable', detail: last, attempts: attempt };
      }
      continue;
    }

    if (response.ok) {
      let document: ProjectSessionsDocument | undefined;
      try {
        document = (await response.json()) as ProjectSessionsDocument;
      } catch {
        document = undefined;
      }
      const read = describeProjectSessions(document);
      // THREE empties, not one, and they are different facts.
      //
      // `{ sessions: [] }` is the server stating this project has none, which
      // is a successful answer and not a not-found. A body with NO `sessions`
      // array -- `{}`, an `items`-shaped document, or one that would not parse
      // -- states nothing, and reporting it as "no sessions" would be the
      // envelope-key defect with a success exit code attached. And a document
      // whose rows were all unusable is not "none" either, so `dropped`
      // decides that one.
      if (!read.collectionPresent) {
        return {
          kind: 'unreadable',
          detail:
            'the response carried no `sessions` array. Either the body did not parse or it ' +
            'is a different document shape; this client will not report it as an empty project.',
        };
      }
      if (read.sessions.length === 0 && read.dropped === 0) return { kind: 'none' };
      return {
        kind: 'listed',
        sessions: read.sessions,
        dropped: read.dropped,
        hasMore: read.hasMore,
      };
    }

    const detail = await refusalDetail(response);
    const refusal = classifyRefusal(response.status, detail, `/v1/projects/${projectId}/sessions`);
    if (refusal !== undefined) return refusal;

    last = detail || `HTTP ${response.status}`;
    if (attempt === COLLECTION_ATTEMPTS) {
      return { kind: 'unreachable', detail: last, attempts: attempt };
    }
  }
  return { kind: 'unreachable', detail: last, attempts: COLLECTION_ATTEMPTS };
}
