/**
 * Explicit cancellation of a remote execution.
 *
 * ## Why this is reachable when reattach is not
 *
 * `POST /v1/requests/<uuid:request_id>/cancel` is in the DEPLOYED route table
 * (`13c02c4:backend/eventium_v1.py`), and a transferable reattach handle
 * carries a `request_id`. So the owner's requirement 6 — explicit cancellation
 * distinguished from transport disconnection — has a `/v1` product path with no
 * prerequisites.
 *
 * It is the only WRITE this client makes on the `/v1` surface, and it is a user
 * stopping their own work: `_bound_request` is lookup-plus-authorize, so a
 * caller can only cancel an execution they already hold.
 *
 * ## The two statuses, and why the second is a trap
 *
 * Read from the handler (`Eventium_Apex-phase5/eventium_apex/api/v1.py:3012`):
 *
 * ```py
 * status = "cancelled" if cancelled else "completed"
 * return {"request_id": request_id, "status": status}
 * ```
 *
 * * **`cancelled`** — the execution is now cancelled.
 * * **`completed`** — reserved for *"a request whose durable terminal was
 *   successful before cancellation was attempted"*. **Nothing was cancelled.**
 *   The work had already finished, successfully, and this call changed nothing.
 *
 * A client that reported both as "cancelled" would tell a developer it stopped
 * work that had in fact completed — and that is the reassuring direction, which
 * is the one to distrust. So the two are kept apart by name here.
 *
 * ## What a client CANNOT learn, stated rather than papered over
 *
 * The handler commits the durable terminal pair before stopping the process, so
 * **"both a newly accepted cancellation and its replay are already
 * `cancelled`"**. A caller therefore cannot distinguish *"I just cancelled it"*
 * from *"it was already cancelled before I asked"*. That is fine for the
 * operation — cancelling is idempotent and that is a virtue — but it means a
 * client must not claim authorship of the cancellation. `requestedStop` says
 * what this client did; the status says what is true of the execution.
 */

import { COLLECTION_ATTEMPTS, classifyRefusal, refusalDetail } from './collections.js';
import { authorizationHeaders } from './transport/credentials.js';
import type { CollectionOutcome } from './collections.js';

export type CancelOutcome =
  /**
   * The execution is cancelled. **Possibly by an earlier call**, which is
   * indistinguishable from this one — see the note above.
   */
  | { kind: 'cancelled'; requestId: string }
  /**
   * The execution had ALREADY COMPLETED SUCCESSFULLY and nothing was
   * cancelled. Named separately because reporting it as a cancellation would
   * claim this client stopped work that had finished.
   */
  | { kind: 'already-completed'; requestId: string }
  /** A 200 whose body did not carry a status this client recognises. */
  | { kind: 'unreadable'; detail: string }
  | Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' }>;

/**
 * Cancel one execution.
 *
 * NOT RETRIED on a 5xx, unlike the read paths. A cancel is a write, and while
 * the server's implementation happens to be idempotent, re-sending a write
 * whose outcome is unknown is a decision for the caller rather than a default
 * buried in a transport — the honest answer is "this did not complete and the
 * execution may or may not be cancelled".
 */
export async function cancelRequest(
  baseUrl: string,
  apiKey: string,
  requestId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CancelOutcome> {
  const id = requestId.trim();
  if (id === '') {
    return { kind: 'unreadable', detail: 'no request id: there is nothing to cancel' };
  }

  // One value for the fetch AND the classification, so the path a status came
  // from cannot disagree with the path its meaning is read against -- the
  // 404/405 mapping is per-family and reversed between `/api` and `/v1`.
  const path = `/v1/requests/${encodeURIComponent(id)}/cancel`;

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' },
    });
  } catch (error) {
    return {
      kind: 'unreachable',
      detail: error instanceof Error ? error.message : String(error),
      // ONE attempt, and reported as one. A write is not retried silently, and
      // claiming three attempts would misstate what was sent.
      attempts: 1,
    };
  }

  if (response.ok) {
    let body: { request_id?: unknown; status?: unknown } | undefined;
    try {
      body = (await response.json()) as { request_id?: unknown; status?: unknown };
    } catch {
      body = undefined;
    }
    const status = typeof body?.status === 'string' ? body.status.trim().toLowerCase() : undefined;
    if (status === 'cancelled') return { kind: 'cancelled', requestId: id };
    if (status === 'completed') return { kind: 'already-completed', requestId: id };
    // An unrecognised status is NOT read as success. A cancel whose outcome
    // this client cannot determine must not report the execution as stopped.
    return {
      kind: 'unreadable',
      detail:
        `the server answered 200 with status ${JSON.stringify(status ?? null)}, which this ` +
        'client does not recognise. The execution may or may not be cancelled; this is not ' +
        'reported as success.',
    };
  }

  const detail = await refusalDetail(response);
  const refusal = classifyRefusal(response.status, detail, path);
  if (refusal !== undefined) return refusal;
  // A 5xx. Deliberately NOT retried: see the note on the function.
  return { kind: 'unreachable', detail: detail || `HTTP ${response.status}`, attempts: 1 };
}

/** Shared so the CLI and the extension cannot word this differently. */
export function describeCancelOutcome(outcome: CancelOutcome): {
  readonly exitCode: number;
  readonly severity: 'dim' | 'warn' | 'danger';
  readonly headline: string;
  readonly detail?: string;
} {
  switch (outcome.kind) {
    case 'cancelled':
      return {
        exitCode: 0,
        severity: 'dim',
        headline: 'That execution is cancelled.',
        // The authorship caveat, stated every time rather than in a doc: a
        // replay of a cancellation is indistinguishable from the first one.
        detail:
          'It may have been cancelled by an earlier request — the server answers a replay ' +
          'the same way, so this client cannot claim to be the one that stopped it.',
      };

    case 'already-completed':
      return {
        exitCode: 0,
        severity: 'warn',
        // NOT "cancelled". The work finished; nothing was stopped.
        headline: 'Nothing was cancelled: that execution had already completed successfully.',
        detail:
          'The server reserves this answer for a request whose durable terminal was ' +
          'successful before cancellation was attempted.',
      };

    case 'unreadable':
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'The cancellation result could not be read.',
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
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'Refused.',
        detail: `${outcome.detail} A cancel is authorized against the execution you hold.`,
      };

    case 'not-served':
      return {
        exitCode: 1,
        severity: 'warn',
        headline: 'This deployment does not serve remote cancellation.',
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
        headline: 'The cancellation route exists but refused this method.',
        detail:
          `HTTP ${outcome.status}. The route is registered, so this is not a missing ` +
          'feature: either this client is using the wrong verb or the published contract ' +
          'has changed. Nothing was cancelled, and retrying will not change that.',
      };

    case 'unreachable':
      return {
        exitCode: 75,
        severity: 'danger',
        headline: 'The cancellation did not complete.',
        // THE HONEST ANSWER for a write whose outcome is unknown. Saying "not
        // cancelled" would be a claim this client cannot make.
        detail:
          `${outcome.detail} This was sent once and not retried, because re-sending a write ` +
          'whose outcome is unknown is the caller\'s decision. The execution may or may not ' +
          'be cancelled — check with `eventium approvals` or the console before assuming.',
      };
  }
}
