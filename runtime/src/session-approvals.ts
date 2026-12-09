/**
 * Approval recovery: what is waiting on a human, for a session.
 *
 * ## Why this one is reachable when the rest is not
 *
 * The owner's requirement 5 is "pending approval recovery and stable approval
 * correlation", and it is the only remote-execution requirement with a product
 * path available **today**. Measured in the DEPLOYED route table
 * (`13c02c4:backend/eventium_v1.py`):
 *
 * ```
 * ("/v1/approvals", ("GET",))
 * ("/v1/approvals/<uuid:approval_id>", ("GET",))
 * ("/v1/approvals/<uuid:approval_id>/decision", ("POST",))
 * ```
 *
 * No new deploy, no discovery route, no `/v1` execution transport. A session id
 * is all it needs — and a transferable reattach handle carries one, which is
 * exactly the cross-surface case: a surface that never saw the
 * `approval.required` stream event learns what is waiting.
 *
 * ## Three things measured from the handler, each of which would have been got wrong
 *
 * Read from `Eventium_Apex-phase5/eventium_apex/api/v1.py:2785` rather than
 * assumed:
 *
 * 1. **`session_id` is REQUIRED as a query parameter** and its absence is a
 *    **422**, raised before anything else. A 422 here is not a validation
 *    complaint about the session — it means the parameter was not sent.
 * 2. **The response is a BARE JSON ARRAY**, not an envelope — `return
 *    [_approval_payload(item) for item in items]`. That is a THIRD collection
 *    shape on this platform, after `items` and `sessions`, so `fetchCollection`
 *    would read `body.items` and find nothing: an empty list from a successful
 *    non-empty response, which is the defect that shipped in four SDKs.
 * 3. **503 "Approval authority is inconsistent"** is a real outcome, raised
 *    when a returned approval's `project_id` disagrees with the session's. That
 *    is a server-side integrity refusal and NOT a transient failure, so it must
 *    not be retried into a success.
 *
 * ## What this deliberately does not do
 *
 * **It does not decide approvals.** `POST /approvals/{id}/decision` is an
 * authorization write behind `_require_approval_decision_authority`, with an
 * `apex_approval_decision_requires_interactive` setting. Reading what is
 * pending is safe and is the recovery half of the requirement; deciding is a
 * separate operation with its own authority, and a recovery command is the
 * wrong place to acquire it.
 */

import {
  COLLECTION_ATTEMPTS,
  classifyRefusal,
  refusalDetail,
  type CollectionOutcome,
} from './collections.js';
import { authorizationHeaders } from './transport/credentials.js';

/** One approval, exactly the fields `_approval_payload` builds. */
export interface ApprovalRow {
  readonly approval_id?: string;
  readonly request_id?: string;
  readonly session_id?: string;
  readonly project_id?: string;
  readonly kind?: string;
  readonly title?: string;
  readonly status?: string;
  readonly plan?: unknown;
  readonly decision_note?: string | null;
  readonly created_at?: string | null;
  readonly decided_at?: string | null;
}

export interface DescribedApproval {
  readonly approvalId: string;
  /** The execution this blocks. The link back to a reattach handle. */
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly kind?: string;
  readonly title?: string;
  /** The server's own status word, passed through and never remapped. */
  readonly status?: string;
  /**
   * Whether this approval is still waiting on a human.
   *
   * Derived from `decided_at` being absent, NOT from the status vocabulary:
   * this client cannot enumerate that vocabulary, and inventing
   * "pending"/"done" labels would be a second vocabulary for one concept,
   * guaranteed to disagree the first time a status is added.
   */
  readonly awaitingDecision: boolean;
  readonly decisionNote?: string;
  /** Set when the row contradicts itself. Reported, never normalised. */
  readonly nonconforming?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Project one approval row.
 *
 * No timestamp is PARSED, only tested for presence. `_approval_timestamp`
 * renders the stream channel's UTC as `Z` and the HTTP channel's as `+00:00`
 * for the same instant, so any client comparing the text would see two
 * different values — and correlation is by `approval_id` alone for exactly that
 * reason. Presence is safe to read; the value is not safe to compare.
 */
export function describeApproval(row: ApprovalRow): DescribedApproval | undefined {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined;
  const approvalId = text(row.approval_id);
  if (approvalId === undefined) return undefined;

  const decidedAt = text(row.decided_at);
  const awaitingDecision = decidedAt === undefined;

  // A row claiming a decision time AND a status this client would read as
  // waiting is self-contradictory. Reported rather than resolved: picking
  // either reading would be a guess about an authorization decision.
  const statusWord = text(row.status)?.toLowerCase();
  const nonconforming =
    !awaitingDecision && statusWord === 'pending'
      ? 'the row carries a decision time and a pending status at once: this client ' +
        'cannot tell whether the approval was decided'
      : undefined;

  return {
    approvalId,
    ...(text(row.request_id) === undefined ? {} : { requestId: text(row.request_id) }),
    ...(text(row.session_id) === undefined ? {} : { sessionId: text(row.session_id) }),
    ...(text(row.kind) === undefined ? {} : { kind: text(row.kind) }),
    ...(text(row.title) === undefined ? {} : { title: text(row.title) }),
    ...(text(row.status) === undefined ? {} : { status: text(row.status) }),
    awaitingDecision,
    ...(text(row.decision_note) === undefined ? {} : { decisionNote: text(row.decision_note) }),
    ...(nonconforming === undefined ? {} : { nonconforming }),
  };
}

export type ApprovalsOutcome =
  | {
      kind: 'listed';
      approvals: readonly DescribedApproval[];
      /** Rows the parser could not use. Counted, never silently skipped. */
      dropped: number;
    }
  /** A 200 carrying an empty array: nothing is waiting on a human. */
  | { kind: 'none' }
  /** A 200 whose body was not an array at all. NOT reported as "nothing pending". */
  | { kind: 'unreadable'; detail: string }
  /** The session id was not sent. A client bug, not a server refusal. */
  | { kind: 'session-required'; detail: string }
  /** 503: the server states its own approval authority is inconsistent. */
  | { kind: 'authority-inconsistent'; detail: string }
  | Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' }>;

/**
 * GET the approvals for one session.
 *
 * The path literal appears in full so a contract scan can see it, and the
 * session id travels as a query parameter because that is what the handler
 * requires.
 */
export async function fetchSessionApprovals(
  baseUrl: string,
  apiKey: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ApprovalsOutcome> {
  if (sessionId.trim() === '') {
    // Refused here rather than sent, because the server answers a missing
    // session id with a 422 that reads like a validation failure about the
    // session rather than a missing parameter.
    return {
      kind: 'session-required',
      detail: 'no session id: GET /v1/approvals requires `session_id` and answers 422 without it',
    };
  }

  let last = '';
  for (let attempt = 1; attempt <= COLLECTION_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(
        `${baseUrl}/v1/approvals?session_id=${encodeURIComponent(sessionId.trim())}`,
        {
          method: 'GET',
          headers: { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' },
        },
      );
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      if (attempt === COLLECTION_ATTEMPTS) {
        return { kind: 'unreachable', detail: last, attempts: attempt };
      }
      continue;
    }

    if (response.ok) {
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      // A BARE ARRAY, not an envelope. Checked with `Array.isArray` rather than
      // read off a key, and a non-array body is `unreadable` rather than empty:
      // "nothing is waiting" and "I could not read the answer" are different
      // facts, and only one of them should ever reassure anyone.
      if (!Array.isArray(body)) {
        return {
          kind: 'unreadable',
          detail:
            'the response was not a JSON array. This route returns a bare array rather than ' +
            'an envelope, so this is a shape this client does not recognise — NOT an empty list.',
        };
      }
      const approvals: DescribedApproval[] = [];
      let dropped = 0;
      for (const row of body) {
        const described = describeApproval(row as ApprovalRow);
        if (described === undefined) dropped += 1;
        else approvals.push(described);
      }
      if (approvals.length === 0 && dropped === 0) return { kind: 'none' };
      return { kind: 'listed', approvals, dropped };
    }

    const detail = await refusalDetail(response);

    // 422 means the session id did not arrive. Named separately because the
    // shared classifier would call it `forbidden`, sending a developer to look
    // at their credential for a request this client built wrong.
    if (response.status === 422) {
      return {
        kind: 'session-required',
        detail: `${detail} — GET /v1/approvals requires a \`session_id\` query parameter`,
      };
    }
    // 503 here is the server stating an integrity problem with its own
    // approval authority, not a transient outage, so it must NOT be retried
    // into a success.
    if (response.status === 503 && /approval authority/i.test(detail)) {
      return { kind: 'authority-inconsistent', detail };
    }

    const refusal = classifyRefusal(response.status, detail, '/v1/approvals');
    if (refusal !== undefined) return refusal;

    last = detail || `HTTP ${response.status}`;
    if (attempt === COLLECTION_ATTEMPTS) {
      return { kind: 'unreachable', detail: last, attempts: attempt };
    }
  }
  return { kind: 'unreachable', detail: last, attempts: COLLECTION_ATTEMPTS };
}
