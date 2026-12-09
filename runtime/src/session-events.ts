/**
 * Durable event replay from a cursor, with deduplication.
 *
 * ## Requirement 4, and why it is reachable
 *
 * The owner's requirement is "durable event replay and deduplication **without
 * starting duplicate execution**". Measured in the deployed proxy table and
 * read from the handler (`eventium_apex/api/v1.py:2891`):
 *
 * ```py
 * @router.get("/sessions/{session_id}/events")
 * async def session_events(session_id, request, principal):
 *     session = _bound_session(registry(request), principal, session_id)
 *     cursor = request.headers.get("Last-Event-ID", "").strip()
 *     events = registry(request).get_session_events(session_id)
 *     return StreamingResponse((_sse(e) for e in _after_cursor(events, cursor)), ...)
 * ```
 *
 * **The "without starting duplicate execution" half is satisfied by the METHOD,
 * not by care.** It is a GET, so it cannot have create-if-absent semantics and
 * cannot dispatch — the structural guarantee rather than a discipline. That is
 * the whole reason replay is safe to do from a client that has no execution
 * transport.
 *
 * ## THE CURSOR FAILS OPEN, which is the hazard this module exists for
 *
 * `_after_cursor` returns the **entire history** when the cursor is unknown,
 * with no signal that it did so. So a client whose cursor the server did not
 * recognise receives every event from the beginning and — unless it checks —
 * treats them as new. For a developer reattaching to a long session that is a
 * screenful of already-seen output presented as progress.
 *
 * A client cannot ask whether its cursor was honoured, so it must INFER it:
 * if a cursor was sent and the first event's id is not greater than it, the
 * server ignored it. That is reported, not corrected — the events are real and
 * the caller may want them; what they must not do is mistake them for new.
 */

import { authorizationHeaders } from './transport/credentials.js';
import { classifyRefusal, refusalDetail } from './collections.js';
import { readSSE } from './transport/sse.js';
import { StreamDedup, compareCursorIds, isCursorId } from './cursor.js';
import type { CollectionOutcome } from './collections.js';

export interface ReplayedEvent {
  /** The SSE id, carried as TEXT. 19-digit ids exceed a safe integer. */
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
}

export interface ReplayReport {
  readonly events: readonly ReplayedEvent[];
  /** Events whose id had already been seen. Counted, never silently dropped. */
  readonly duplicates: number;
  /** Ids that arrived out of order. REPORTED, because the server promises order. */
  readonly outOfOrder: number;
  /** Events with no usable id. They cannot be deduplicated, so they are counted. */
  readonly unusableIds: number;
  /**
   * Set when a cursor was sent and the server appears to have IGNORED it.
   *
   * The fail-open case. Inferred from the first event's id not exceeding the
   * requested cursor, because the response carries no field that would say so.
   */
  readonly cursorIgnored?: string;
  /** The last id seen, for the next call's `Last-Event-ID`. */
  readonly lastId?: string;
}

export type ReplayOutcome =
  | ({ kind: 'replayed' } & ReplayReport)
  /** A 200 that carried no parseable SSE at all. */
  | { kind: 'unreadable'; detail: string }
  | Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' }>;

/**
 * Replay a session's durable events, optionally from a cursor.
 *
 * `since` is sent as `Last-Event-ID`. It is validated locally first: a cursor
 * the grammar rejects would be sent, not recognised, and answered with the
 * whole history — so refusing it here turns a silent full replay into an error
 * the caller can act on.
 */
export async function replaySessionEvents(
  baseUrl: string,
  apiKey: string,
  sessionId: string,
  options: { readonly since?: string; readonly fetchImpl?: typeof fetch } = {},
): Promise<ReplayOutcome> {
  const id = sessionId.trim();
  if (id === '') {
    return { kind: 'unreadable', detail: 'no session id: there is nothing to replay' };
  }
  const since = options.since?.trim();
  if (since !== undefined && since !== '' && !isCursorId(since)) {
    // Refused rather than sent. An unrecognised cursor is answered with the
    // ENTIRE history and no signal, so sending a malformed one buys a silent
    // full replay instead of a diagnosis.
    return {
      kind: 'unreadable',
      detail:
        `\`${since}\` is not a valid cursor id (0 or a 1-19 digit integer). Sending it would ` +
        'return the entire history with no indication the cursor was ignored.',
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/v1/sessions/${encodeURIComponent(id)}/events`, {
      method: 'GET',
      headers: {
        ...authorizationHeaders(apiKey, 'api-key'),
        Accept: 'text/event-stream',
        // Only when there is one. An empty header is not the same as no header
        // and the handler strips it, but sending nothing is unambiguous.
        ...(since === undefined || since === '' ? {} : { 'Last-Event-ID': since }),
      },
    });
  } catch (error) {
    return {
      kind: 'unreachable',
      detail: error instanceof Error ? error.message : String(error),
      attempts: 1,
    };
  }

  if (!response.ok) {
    const detail = await refusalDetail(response);
    const refusal = classifyRefusal(response.status, detail, `/v1/sessions/${encodeURIComponent(id)}/events`);
    if (refusal !== undefined) return refusal;
    return { kind: 'unreachable', detail: detail || `HTTP ${response.status}`, attempts: 1 };
  }

  if (response.body === null) {
    return { kind: 'unreadable', detail: 'the response carried no body to read' };
  }

  const dedup = new StreamDedup();
  const events: ReplayedEvent[] = [];
  let duplicates = 0;
  let outOfOrder = 0;
  let unusableIds = 0;
  let lastId: string | undefined;
  let cursorIgnored: string | undefined;
  let first = true;

  for await (const message of readSSE(response.body)) {
    if (first) {
      first = false;
      // THE FAIL-OPEN CHECK. If a cursor was sent and the first event is not
      // beyond it, the server did not honour it and this is a full replay.
      if (since !== undefined && since !== '' && message.id !== undefined) {
        if (isCursorId(message.id) && compareCursorIds(message.id, since) <= 0) {
          cursorIgnored =
            `a cursor of ${since} was sent and the first event is ${message.id}: the server ` +
            'returned history at or before the cursor, so this is a FULL REPLAY rather than ' +
            'the events after it. The events are real; they are not new.';
        }
      }
    }

    if (message.id === undefined) {
      // No id means it cannot be deduplicated. Counted rather than assumed
      // unique, because assuming would hide a repeat.
      unusableIds += 1;
      events.push({ event: message.event, data: message.data });
      continue;
    }

    switch (dedup.offer(message.id)) {
      case 'duplicate':
        duplicates += 1;
        continue;
      case 'out-of-order':
        // REPORTED and kept. The server orders its durable history, so this
        // means something is wrong upstream -- dropping it would hide that.
        outOfOrder += 1;
        break;
      case 'unusable':
        unusableIds += 1;
        break;
      default:
        break;
    }
    lastId = message.id;
    events.push({ id: message.id, event: message.event, data: message.data });
  }

  if (events.length === 0 && duplicates === 0 && unusableIds === 0) {
    // Nothing parsed. Distinguished from "no events after the cursor", which
    // is a legitimate empty answer -- but only when the stream was readable.
    return {
      kind: 'replayed',
      events: [],
      duplicates: 0,
      outOfOrder: 0,
      unusableIds: 0,
      ...(cursorIgnored === undefined ? {} : { cursorIgnored }),
    };
  }

  return {
    kind: 'replayed',
    events,
    duplicates,
    outOfOrder,
    unusableIds,
    ...(cursorIgnored === undefined ? {} : { cursorIgnored }),
    ...(lastId === undefined ? {} : { lastId }),
  };
}
