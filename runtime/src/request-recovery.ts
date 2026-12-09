/**
 * Requirement 1 — reattach to one exact execution, without redispatching it.
 *
 * ## The route, and why it is the right one
 *
 * `GET /v1/projects/{project_id}/sessions/{session_id}/requests/{request_id}/events`
 *
 * Measured from the AGREED SOURCE CONTRACT at
 * `f3c9cab:eventium_apex/api/v1.py` (`exact_request_events`) and
 * `f3c9cab:eventium_apex/contracts/models.py` (`StreamEvent`). Its own
 * docstring states the property the requirement needs: *"Return one exact
 * request's persisted sequence **without redispatching it**."*
 *
 * And the safety argument is structural rather than careful, as with
 * discovery and replay: **it is a GET**, so it cannot have create-if-absent
 * semantics and cannot dispatch. The alternative reattach — POSTing the same
 * `client_request_id` — registers and dispatches when the id is unknown,
 * which is the shape that must never be reached for by accident.
 *
 * ## EVIDENCE BOUNDARY, stated here because it is easy to lose
 *
 * Everything below is implemented against the source contract and exercised
 * against CONTROLLED FIXTURES built from it. **No response from this route
 * has ever been observed.** This client's credential is refused by the Atlas
 * entitlement gate (`403 atlas_entitlement_absent`) on every `/v1` surface,
 * so nothing here is production acceptance and no test in this package may be
 * read as one.
 *
 * What IS established about reachability, and it is better than it was: the
 * route exists at the **deployed** Apex pin `f3c9cab` — verified by parsing
 * the decorator list rather than grepping, because the decorator is split
 * across lines and a single-line grep misses it. The discovery COLLECTION
 * (`GET /projects/{id}/sessions`) is genuinely absent there and arrives only
 * with `2c0642d`. So "Apex predates the recovery routes" is half true, and
 * the half that matters for requirement 1 is false.
 *
 * ## Four hazards in the contract, each guarded below
 *
 * 1. **`after_sequence` is capped at 10,000** by the server's own
 *    `Query(ge=0, le=10_000)`. `last_sequence` carries no such ceiling, so a
 *    request with more than 10,000 events CANNOT be paged to its end through
 *    this route. A client that keeps paging sends 10,001 and gets a 422 it
 *    cannot explain.
 * 2. **`has_more` can be true with nothing to advance on** — ON PAPER. It is
 *    `(page_last_sequence ?? after_sequence) < last_sequence`, so an empty
 *    page would set it with nothing to advance by. Measured, THIS server
 *    cannot produce that: the store selects `sequence > after_sequence` and
 *    derives `last_sequence` as the max, so a non-empty remainder is
 *    implied. The guard stays as defence against a future, because the
 *    guarantee lives in SQL in another module where a retention or
 *    compaction change would break it with nothing in the handler to notice.
 * 3. **The history refusal is ONE SENTENCE OVER MANY CAUSES.** The handler
 *    catches `(KeyError, TypeError, ValueError)` around the store read and
 *    answers a single 503, *"Request event history could not be verified"*,
 *    for an oversized stored event, a cursor past the history, a changed
 *    snapshot and a changed authority binding alike. Some permanent, some
 *    retryable, and the wire does not say which — so it is retried and the
 *    ambiguity is reported rather than resolved.
 * 4. **`ABSENT` is overloaded.** It means the exact authorized tuple has no
 *    durable history — never that nothing ran. Rendered accordingly.
 */

import { COLLECTION_ATTEMPTS, classifyRefusal, refusalDetail } from './collections.js';
import { authorizationHeaders } from './transport/credentials.js';
import type { CollectionOutcome } from './collections.js';

/**
 * The typed refusal reasons the recovery route can name.
 *
 * ## Where this comes from, and what it is NOT evidence of
 *
 * Implemented by Phase 5 at `c6322af` on
 * `fix/apex-typed-page-refusals-20261129`, branched off the R1 RC. **Not
 * deployed.** Today's server collapses sixteen store conditions into one
 * untyped 503, so every entry below is unreachable until that branch is the
 * deployed pin — and the client must keep working in the meantime, which is
 * why this is additive and nothing depends on a reason arriving.
 *
 * ## Why `reason` and not the sentence
 *
 * My first version of this hooked on the sentence *"exceeds the recovery
 * contract"*. Measured against the real handler, `event_too_large` reads
 * *"Request event exceeds the recovery **page** contract"* — the store's own
 * wording, which that regex does not match. A sentence is prose the server
 * may reword; `reason` is the contract. Branch on the code.
 *
 * ## Retryability is NOT decided here
 *
 * The server states `retryable` on the wire for every named reason, and this
 * client honours a stated value above its own status guess. This table is
 * for SAYING WHICH THING HAPPENED, not for deciding whether to retry —
 * duplicating the decision here would create a second authority for it, and
 * the two would disagree the first time Phase 5 changed one.
 */
export const RECOVERY_REFUSAL_REASONS: Readonly<Record<string, string>> = {
  // Permanent, and the caller's input is what to fix.
  cursor_invalid: 'the cursor or limit was the wrong type or out of range',
  absent_cursor_invalid: 'a non-zero cursor was given for a request that does not exist',
  cursor_ahead_of_history: 'the resume point is beyond the end of the recorded history',
  // Permanent, and server-side: nothing the caller can change.
  page_unavailable: 'the server could not assemble a page of this history',
  events_without_binding: 'the stored events carry no request binding',
  session_binding_unavailable: 'the session binding for this request is unavailable',
  empty_statistics_invalid: 'the history statistics are empty where they must not be',
  sequence_invalid: 'a stored sequence number is not valid',
  event_too_large: 'one stored event is too large to return within the page contract',
  terminal_evidence_missing: 'a cancelled request is missing its terminal evidence',
  // Retryable: a concurrent-read inconsistency, where a fresh snapshot can
  // succeed. These are the only three where trying again is meaningful.
  snapshot_changed: 'the history changed while it was being read',
  page_sequence_changed: 'the page sequence changed while it was being read',
  page_incomplete: 'the page came back incomplete',
};

/**
 * The reasons Phase 5 deliberately does NOT name, and why that is correct.
 *
 * `identity_binding_changed`, `terminal_binding_changed`,
 * `authority_binding_changed` and the absent-with-cursor case all keep the
 * generic refusal with a byte-identical body. Naming them would make this
 * route an existence oracle: those fire when the request **exists under a
 * different tenant or user**, while a request that does not exist answers
 * `200 ABSENT`. Distinguishing the refusal is an information-disclosure
 * decision before it is a usability one.
 *
 * I proposed returning `200 ABSENT` for a non-zero cursor to close it, and
 * that was wrong in an instructive way: it relocates the signal rather than
 * removing it — absent would then answer 200 at every cursor while
 * cross-tenant answers 503. **The distinction is the signal, whatever
 * carries it.**
 *
 * Recorded so a future reader does not file the missing codes as a gap and
 * "fix" them.
 */
export const DELIBERATELY_UNNAMED_REFUSALS = Object.freeze([
  'identity_binding_changed',
  'terminal_binding_changed',
  'authority_binding_changed',
  'absent-with-a-cursor',
] as const);

/** The server's own ceiling on `after_sequence`. Not a client preference. */
export const MAX_AFTER_SEQUENCE = 10_000;
/** The server's own page ceiling, `MAX_EXACT_REQUEST_EVENTS_PAGE`. */
export const MAX_RECOVERY_PAGE = 100;

/** One durable event, projected to what a client can act on. */
export interface RecoveredEvent {
  readonly sequence: number;
  readonly type: string;
  readonly source?: string;
  readonly durability?: string;
  readonly eventId?: string;
  readonly createdAt?: string;
  readonly payload: Record<string, unknown>;
}

export type RecoveryState = 'ABSENT' | 'PRESENT' | 'TERMINAL';

export interface RecoveryReport {
  readonly state: RecoveryState;
  readonly events: readonly RecoveredEvent[];
  /** The highest sequence the SERVER holds, which may exceed what was read. */
  readonly lastSequence: number;
  readonly terminalSequence?: number;
  /** How many pages were fetched. One request is one page. */
  readonly pages: number;
  /** Rows the parser could not use. Counted, never silently skipped. */
  readonly dropped: number;
  /**
   * Set when paging stopped before reaching `lastSequence`, with the reason.
   * Its presence means **the history read here is INCOMPLETE** — the caller
   * must not render it as the whole execution.
   */
  readonly incomplete?: string;
}

export type RecoveryOutcome =
  | ({ kind: 'recovered' } & RecoveryReport)
  /** A 200 whose body did not match the contract. NOT read as an empty history. */
  | { kind: 'unreadable'; detail: string }
  /**
   * 403 from the binding checks rather than from authorization: the tuple
   * does not belong together. Named separately because "access denied" here
   * means the ids disagree, and re-authenticating cannot fix that.
   */
  | { kind: 'binding-drift'; detail: string }
  /**
   * The server could not verify this request's durable history.
   *
   * ONE SENTENCE OVER MANY CAUSES, which is why this is not reported as
   * permanent OR as transient. The handler catches
   * `(KeyError, TypeError, ValueError)` around the store read and answers a
   * single 503, so an oversized stored event, a cursor ahead of the history,
   * an invalid absent cursor, a changed snapshot and a changed authority
   * binding all arrive identically. Some are permanent and some are genuinely
   * retryable, and **the wire does not say which**.
   *
   * So this is retried like any other 503 and the ambiguity is reported
   * rather than resolved. Phase 5 is replacing the collapsed catch with typed
   * errors; until then, guessing a category here would be inventing a
   * distinction the response does not carry.
   */
  | { kind: 'history-unverifiable'; detail: string; attempts: number }
  /**
   * The server NAMED why it refused, using the typed vocabulary.
   *
   * Unreachable until Phase 5's `c6322af` is deployed; today every one of
   * these arrives as the collapsed `history-unverifiable` instead. Additive
   * on purpose — nothing in the client depends on a reason arriving.
   *
   * `retryable` is NOT decided here: the server states it on the wire and
   * this client honours a stated value above its own status guess. Deciding
   * again here would make two authorities for one question.
   */
  | {
      kind: 'refused';
      reason: string;
      /** The plain-English meaning, when the reason is one this build knows. */
      meaning?: string;
      detail: string;
      /** Present only on `cursor_ahead_of_history`, which makes it self-healing. */
      lastSequence?: number;
    }
  | Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' }>;

/**
 * The `reason` code a refusal names, if it names one.
 *
 * Read from the BODY rather than from the rendered detail. The detail string
 * carries `[reason]` in brackets for display, and parsing a code back out of
 * a human-readable sentence is how a renderer becomes a protocol.
 */
function refusalReason(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const value = (body as { reason?: unknown }).reason;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Project one event, keeping only what a client acts on.
 *
 * The wire model carries `tenant_id` and `user_id` on EVERY event. They are
 * deliberately not projected: nothing in this client needs them, and a
 * recovery view that prints them puts account identifiers into terminals,
 * screenshots and bug reports. Naming the fields to keep is narrower than
 * filtering the ones to drop.
 */
function describeEvent(row: unknown): RecoveredEvent | undefined {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined;
  const record = row as Record<string, unknown>;
  const sequence = nonNegativeInt(record.sequence);
  const type = text(record.type);
  // A row without a sequence cannot be ordered or resumed from, and one
  // without a type cannot be rendered. Either makes it unusable rather than
  // partially usable.
  if (sequence === undefined || sequence < 1 || type === undefined) return undefined;
  const payload =
    typeof record.payload === 'object' && record.payload !== null && !Array.isArray(record.payload)
      ? (record.payload as Record<string, unknown>)
      : {};
  return {
    sequence,
    type,
    payload,
    ...(text(record.source) === undefined ? {} : { source: text(record.source) as string }),
    ...(text(record.durability) === undefined
      ? {}
      : { durability: text(record.durability) as string }),
    ...(text(record.event_id) === undefined ? {} : { eventId: text(record.event_id) as string }),
    ...(text(record.created_at) === undefined
      ? {}
      : { createdAt: text(record.created_at) as string }),
  };
}

export interface RecoveryTarget {
  readonly projectId: string;
  readonly sessionId: string;
  readonly requestId: string;
}

interface PageOutcome {
  readonly document?: Record<string, unknown>;
  readonly failure?: Exclude<RecoveryOutcome, { kind: 'recovered' }>;
}

/** One page. Separated so the paging loop can be read without the transport. */
async function fetchPage(
  baseUrl: string,
  apiKey: string,
  target: RecoveryTarget,
  afterSequence: number,
  limit: number,
  fetchImpl: typeof fetch,
): Promise<PageOutcome> {
  // The path literal appears in full so a contract scan can see it; a path
  // assembled from fragments is invisible to one.
  const path =
    `/v1/projects/${encodeURIComponent(target.projectId)}` +
    `/sessions/${encodeURIComponent(target.sessionId)}` +
    `/requests/${encodeURIComponent(target.requestId)}/events`;
  const query = `?after_sequence=${afterSequence}&limit=${limit}`;

  let last = '';
  for (let attempt = 1; attempt <= COLLECTION_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}${query}`, {
        // GET, and NO BODY. The handler refuses a body with 400 before it
        // does anything else, and a GET cannot dispatch — which is the whole
        // safety argument for using this route to reattach.
        method: 'GET',
        headers: { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' },
      });
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      if (attempt === COLLECTION_ATTEMPTS) {
        return { failure: { kind: 'unreachable', detail: last, attempts: attempt } };
      }
      continue;
    }

    if (response.ok) {
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        return {
          failure: {
            kind: 'unreadable',
            detail: `the recovery page was not JSON: ${
              error instanceof Error ? error.message : String(error)
            }`,
          },
        };
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return { failure: { kind: 'unreadable', detail: 'the recovery page was not an object' } };
      }
      return { document: body as Record<string, unknown> };
    }

    // The body is read TWICE on a refusal -- once for the rendered detail and
    // once for the structured fields -- because `Response.json()` cannot be
    // called twice and `refusalDetail` consumes it. Cloning first is cheaper
    // than threading the parsed body through a shared signature, and the
    // clone is discarded immediately.
    let refusalBody: unknown;
    try {
      refusalBody = await response.clone().json();
    } catch {
      refusalBody = undefined;
    }
    const detail = await refusalDetail(response);

    const reason = refusalReason(refusalBody);
    // THE SERVER DECIDES RETRYABILITY, NOT THIS TABLE.
    //
    // Three of the named reasons -- snapshot_changed, page_sequence_changed,
    // page_incomplete -- are concurrent-read inconsistencies the server marks
    // `retryable: true`, where a fresh snapshot can succeed. Returning on
    // every named reason would have failed those on the first attempt and
    // made this table the retry authority, which is the second authority I
    // said it must not become. So a stated-retryable refusal falls through to
    // the ordinary loop and is only reported once the attempts are spent.
    const statedRetryable =
      refusalBody !== null &&
      typeof refusalBody === 'object' &&
      (refusalBody as { retryable?: unknown }).retryable === true;
    if (reason !== undefined && !(statedRetryable && attempt < COLLECTION_ATTEMPTS)) {
      // A NAMED refusal. Reported as itself whether or not this build
      // recognises the code: an unknown reason from a newer server is still
      // more useful than the collapsed sentence, and pretending not to see
      // it would discard the only structured field in the response.
      const known = RECOVERY_REFUSAL_REASONS[reason];
      const last =
        reason === 'cursor_ahead_of_history' && refusalBody !== null &&
        typeof refusalBody === 'object'
          ? nonNegativeInt((refusalBody as { last_sequence?: unknown }).last_sequence)
          : undefined;
      return {
        failure: {
          kind: 'refused',
          reason,
          detail,
          ...(known === undefined ? {} : { meaning: known }),
          ...(last === undefined ? {} : { lastSequence: last }),
        },
      };
    }

    // 403 from the BINDING checks, not from authorization. The handler raises
    // it when the session's project disagrees, or when the snapshot's tenant
    // or user does not match the principal. Re-authenticating cannot fix a
    // tuple that does not belong together, so it must not be reported as a
    // credential problem.
    if (response.status === 403 && /request access denied/i.test(detail)) {
      return { failure: { kind: 'binding-drift', detail } };
    }
    // A `page-too-large` CATEGORY USED TO LIVE HERE AND WAS INERT. Removed
    // 2026-11-29 after Phase 5 measured reachability and I verified it:
    //
    //   registry.py:2501  an event over 256 KiB raises ValueError
    //   api/v1.py:73      the page budget is 1 MiB
    //
    // so a single event cannot overflow a page and the handler's shrink
    // branch -- the only place that emits "exceeds the recovery contract" --
    // never executes. My hook matched a real string in dead code, which is
    // the worst kind of guard: it reads as a handled case and handles
    // nothing. The store's own message is "request event exceeds the
    // recovery PAGE contract" and never reaches a client, because the
    // handler replaces it with the collapsed sentence below.
    //
    // I had also asked Phase 5 what status and sentence the repair would use
    // and built for the answer. The real answer was that the branch is dead,
    // which no amount of forward-compatibility would have fixed. Asking what
    // a thing will become assumes it happens.

    const refusal = classifyRefusal(response.status, detail, path);
    if (refusal !== undefined) return { failure: refusal };

    last = detail || `HTTP ${response.status}`;
    if (attempt === COLLECTION_ATTEMPTS) {
      // THE COLLAPSED SENTENCE, named but not resolved. Retried like any
      // other 503 -- because the wire gives no way to tell a permanent cause
      // from a transient one -- and then reported as the ambiguity it is,
      // rather than as a plain "could not reach", which would imply the
      // network.
      if (/history could not be verified/i.test(last)) {
        return { failure: { kind: 'history-unverifiable', detail: last, attempts: attempt } };
      }
      return { failure: { kind: 'unreachable', detail: last, attempts: attempt } };
    }
  }
  return { failure: { kind: 'unreachable', detail: last, attempts: COLLECTION_ATTEMPTS } };
}

/**
 * Read one exact request's durable history, paging to the end or saying why not.
 *
 * `since` is a SEQUENCE, not a cursor id: this route pages on
 * `after_sequence`, unlike the session replay route which uses
 * `Last-Event-ID`. The two are different mechanisms on the same platform and
 * mixing them silently would read as a resume that is really a full replay.
 */
export async function recoverRequest(
  baseUrl: string,
  apiKey: string,
  target: RecoveryTarget,
  options: {
    readonly since?: number;
    readonly limit?: number;
    readonly maxPages?: number;
    readonly fetchImpl?: typeof fetch;
  } = {},
): Promise<RecoveryOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const limit = Math.min(Math.max(options.limit ?? MAX_RECOVERY_PAGE, 1), MAX_RECOVERY_PAGE);
  const maxPages = Math.max(options.maxPages ?? 50, 1);

  let afterSequence = options.since ?? 0;
  if (!Number.isInteger(afterSequence) || afterSequence < 0) {
    return {
      kind: 'unreadable',
      detail: `a sequence to resume after must be a whole number of 0 or more, not ${String(
        options.since,
      )}`,
    };
  }
  if (afterSequence > MAX_AFTER_SEQUENCE) {
    // Refused here rather than sent. The server validates `le=10_000` and
    // would answer 422, which reads like a malformed request rather than
    // like the ceiling it is.
    return {
      kind: 'unreadable',
      detail:
        `the server accepts after_sequence up to ${MAX_AFTER_SEQUENCE} and ${afterSequence} ` +
        'exceeds it, so this history cannot be resumed from there through this route',
    };
  }

  const events: RecoveredEvent[] = [];
  let dropped = 0;
  let pages = 0;
  let state: RecoveryState = 'ABSENT';
  let lastSequence = 0;
  let terminalSequence: number | undefined;
  let incomplete: string | undefined;

  for (;;) {
    const page = await fetchPage(baseUrl, apiKey, target, afterSequence, limit, fetchImpl);
    if (page.failure !== undefined) return page.failure;
    const document = page.document as Record<string, unknown>;
    pages += 1;

    const rawState = text(document.state);
    if (rawState !== 'ABSENT' && rawState !== 'PRESENT' && rawState !== 'TERMINAL') {
      // Reported, not guessed. An unrecognised state is a contract the client
      // does not know, and rendering it as one it does know is how a new
      // server state becomes an old client's wrong answer.
      return {
        kind: 'unreadable',
        detail: `the recovery page carried an unrecognised state: ${String(document.state)}`,
      };
    }
    state = rawState;

    const pageLast = nonNegativeInt(document.page_last_sequence);
    const serverLast = nonNegativeInt(document.last_sequence);
    if (serverLast === undefined) {
      return { kind: 'unreadable', detail: 'the recovery page carried no last_sequence' };
    }
    lastSequence = serverLast;
    terminalSequence = nonNegativeInt(document.terminal_sequence);

    const rows = Array.isArray(document.events) ? (document.events as readonly unknown[]) : [];
    if (!Array.isArray(document.events)) {
      // A missing or non-array `events` is not an empty page: the collection
      // did not arrive, and reporting "no events" would be an answer this
      // client cannot support.
      return { kind: 'unreadable', detail: 'the recovery page carried no events array' };
    }
    for (const row of rows) {
      const described = describeEvent(row);
      if (described === undefined) dropped += 1;
      else events.push(described);
    }

    if (document.has_more !== true) break;

    // THE NO-PROGRESS GUARD. `has_more` is
    // `(page_last_sequence ?? after_sequence) < last_sequence`, so an empty
    // page with room left sets it and leaves nothing to advance on. Without
    // this the loop never terminates.
    // DEFENCE AGAINST A FUTURE, NOT AGAINST TODAY -- corrected after Phase 5
    // measured reachability, having first told me this guard was
    // "load-bearing" before they had.
    //
    // `get_request_event_page` computes `last_sequence` as the max sequence
    // over the request's events and selects `sequence > after_sequence`, so
    // `after_sequence < last_sequence` implies at least the row AT
    // `last_sequence` matches and the page cannot be empty. This server does
    // not emit `has_more: true` with nothing to advance on.
    //
    // It stays anyway, and their own reason is the better one: the guarantee
    // lives in a SQL statement in another module, so a retention or
    // compaction change there would make this reachable with nothing in the
    // handler to notice. A client that loops forever when a server regresses
    // is not made safe by the server currently not regressing, and the cost
    // of keeping it is one comparison.
    //
    // Their repair is the better-shaped one and worth recording: they are
    // making the two states DISTINGUISHABLE rather than flipping the
    // boolean, because flipping it alone would trade this infinite poll for
    // a silently short history -- worse, since nothing would report it.
    if (pageLast === undefined || pageLast <= afterSequence) {
      incomplete =
        `the server reported more events after sequence ${afterSequence} but returned none, ` +
        `so paging stopped rather than repeating the same request (it holds ${lastSequence})`;
      break;
    }

    afterSequence = pageLast;

    if (afterSequence >= MAX_AFTER_SEQUENCE) {
      // THE CEILING. `after_sequence` is capped at 10,000 server-side and
      // `last_sequence` is not, so a long execution cannot be paged to its
      // end here. Said plainly rather than discovered as a 422.
      //
      // WHAT WOULD MAKE THIS WRONG, recorded because it is scheduled rather
      // than hypothetical: Phase 5 has confirmed the cap is a DEFECT and not
      // a limit -- a large `after_sequence` is a filter, not an allocation --
      // and is removing it. When that deploys, this message becomes false in
      // the worst direction: it would tell a developer a history "cannot be
      // read" when it can.
      //
      // AND THE ANSWER IS NOW KNOWN, so this is no longer a thing to go and
      // check: at `f47b26d` the bound is GONE, not raised --
      // `Query(default=0, ge=0)`, with `minimum: 0` retained in the
      // published schema and no `maximum`. A too-far cursor is then refused
      // by the store, which knows the request's actual length, instead of by
      // a validator that does not. That commit sits in the cumulative R1 RC
      // `f2ca2140c1f90bb24595ea53baa3cba9ca1fa5a4`.
      //
      // So this branch and `MAX_AFTER_SEQUENCE` come out TOGETHER when that
      // RC is the deployed pin -- and not before, because the deployed pin
      // is still `f3c9cab`, where the cap is real and this message is true.
      // Removing it early would send a resume point the current server
      // answers with a 422 nobody can act on.
      incomplete =
        `this route accepts after_sequence up to ${MAX_AFTER_SEQUENCE} and the history ` +
        `continues past it (the server holds ${lastSequence}), so the remainder cannot be ` +
        'read through request recovery';
      break;
    }
    if (pages >= maxPages) {
      incomplete =
        `stopped after ${pages} pages at sequence ${afterSequence} (the server holds ` +
        `${lastSequence}); raise the page budget to read further`;
      break;
    }
  }

  return {
    kind: 'recovered',
    state,
    events,
    lastSequence,
    pages,
    dropped,
    ...(terminalSequence === undefined ? {} : { terminalSequence }),
    ...(incomplete === undefined ? {} : { incomplete }),
  };
}

/**
 * The words for a recovery outcome, shared so both surfaces cannot drift.
 *
 * `ABSENT` is the one that must not be improved upon: it establishes that the
 * exact authorized tuple has no durable history, and says nothing about
 * whether work ran. "Nothing ran" is the reassuring reading and it is not
 * available from this document.
 */
export function describeRecovery(outcome: RecoveryOutcome): {
  readonly exitCode: number;
  readonly severity: 'dim' | 'warn' | 'danger';
  readonly headline: string;
  readonly detail?: string;
} {
  switch (outcome.kind) {
    case 'recovered':
      switch (outcome.state) {
        case 'ABSENT':
          return {
            exitCode: 0,
            severity: 'dim',
            headline: 'Nothing is recorded for that request.',
            // Stated POSITIVELY rather than as a denial. The obvious
            // wording -- "this is not a statement that nothing ran" --
            // contains the very phrase it disclaims, which a reader skims
            // and a guard cannot distinguish from the claim itself.
            detail:
              'The server holds no durable history for this exact project, session and request ' +
              'together. Whether work ran is a separate question, and this document does not ' +
              'answer it.',
          };
        case 'TERMINAL':
          return {
            exitCode: 0,
            severity: 'dim',
            headline: `That execution has ended at sequence ${outcome.terminalSequence ?? outcome.lastSequence}.`,
            ...(outcome.incomplete === undefined ? {} : { detail: outcome.incomplete }),
          };
        case 'PRESENT':
          return {
            exitCode: 0,
            severity: 'warn',
            headline: `That execution is still open at sequence ${outcome.lastSequence}.`,
            detail:
              outcome.incomplete ??
              'No terminal event has been recorded, so the server has not ended it. That is not ' +
                'a confirmation that work is progressing.',
          };
      }
    // eslint-disable-next-line no-fallthrough -- every state returns above
    case 'binding-drift':
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'Those ids do not belong together.',
        detail:
          `${outcome.detail} The project, session and request must name one authorized tuple; ` +
          'signing in again cannot change that.',
      };
    case 'refused':
      return {
        exitCode: 1,
        severity: 'danger',
        headline:
          outcome.meaning === undefined
            ? `That recovery was refused: ${outcome.reason}.`
            : `That recovery was refused because ${outcome.meaning}.`,
        detail:
          outcome.lastSequence === undefined
            ? // An unknown code is named rather than explained. Inventing a
              // meaning for a reason this build does not know would be the
              // client asserting a contract it has not read.
              `${outcome.detail}${
                outcome.meaning === undefined
                  ? ' This build does not recognise that reason, which usually means the server is newer than the client.'
                  : ''
              }`
            : // SELF-HEALING, which is the whole point of asking for this
              // field: the caller can resume from the real end instead of
              // restarting from the beginning.
              `${outcome.detail} The recorded history ends at sequence ` +
              `${outcome.lastSequence}; resume from there rather than starting again.`,
      };
    case 'history-unverifiable':
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'The server could not verify that execution\u2019s recorded history.',
        detail:
          `${outcome.detail} Tried ${outcome.attempts} time(s). This one message covers ` +
          'several different causes \u2014 among them a stored event too large to return, a ' +
          'resume point beyond the recorded history, and a change to the snapshot or the ' +
          'authority binding. Some are permanent and some are transient, and the response ' +
          'does not say which, so a further retry may never succeed.',
      };
    case 'unreadable':
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'That recovery answer could not be read.',
        detail: outcome.detail,
      };
    case 'unauthenticated':
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'That credential was not accepted.',
        detail: outcome.detail,
      };
    case 'entitlement':
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'This account lacks the entitlement for remote execution.',
        detail: outcome.detail,
      };
    case 'forbidden':
      return { exitCode: 1, severity: 'danger', headline: 'Refused.', detail: outcome.detail };
    case 'not-served':
      return {
        exitCode: 1,
        severity: 'warn',
        headline: 'This deployment does not serve request recovery.',
        detail: `HTTP ${outcome.status}.`,
      };
    case 'method-not-allowed':
      // 🔴 NOT `not-served`. On `/v1` a 405 means the route IS registered and
      // refused the METHOD, so the fault is on this side -- a client calling
      // the wrong verb, or a contract that moved. Reporting it as an absent
      // route would send the developer to look at the deployment, which is
      // the one place the answer is not.
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'Request recovery exists here but refused this method.',
        detail:
          `HTTP ${outcome.status}. The route is registered, so this is a client or ` +
          'contract mismatch rather than a missing feature, and retrying will not help.',
      };
    case 'unreachable':
      return {
        exitCode: 75,
        severity: 'danger',
        headline: 'Could not reach request recovery.',
        detail: outcome.detail,
      };
  }
}
