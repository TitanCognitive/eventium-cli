/**
 * Correlating an approval across the two channels that deliver it.
 *
 * ## The measured contract, from Phase 5 at the deployed ref
 *
 * An approval reaches a client on **both** channels, not one:
 *
 *  - as a stream event `approval.required` (`eventium_apex/api/v1.py:2337`),
 *    `durability="audit"`, appended to the durable store *before* it is yielded;
 *  - and via `GET /v1/approvals` / `GET /v1/approvals/{id}`, plus the
 *    decision-ack.
 *
 * It also **replays**: `tests/test_api_v1.py:2432-2438` replays
 * `/v1/chat/stream` with `Last-Event-ID: "0"`, asserts the replayed text is
 * **byte-identical**, and asserts `approval.required` is among those events. So
 * a reconnect gets a pending approval back.
 *
 * ## The trap this module exists for
 *
 * `_approval_timestamp` (`api/v1.py:3495`) documents that the approval document
 * reaches the client **twice through different encoders**:
 *
 * | channel | renders UTC as |
 * |---|---|
 * | stream event, via the contract model | `Z` |
 * | decision-ack or read, via the HTTP encoder | `+00:00` |
 *
 * The contract expects the client to correlate an ack with the presented
 * approval by **exact `created_at` equality**. That works *only* because the
 * payload carries the timestamp as **text** before either encoder touches it.
 *
 * **So a client that parses and re-formats `created_at`, or that normalises
 * timestamps in order to correlate, breaks the correlation silently.** It is a
 * silent break because both strings denote the same instant: a reader comparing
 * them by eye sees a match, and a reader comparing them after `new Date(...)`
 * also sees a match. Only exact text comparison sees what the contract sees.
 *
 * ## Why this module never parses, and prefers a loud miss
 *
 * `id` is the correlation key where present. `created_at` is treated as an
 * **opaque token** and compared as raw text.
 *
 * Normalising would be the "robust" instinct and it is the wrong one twice
 * over. It would correlate two *different* approvals created in the same
 * millisecond, and it would mask the day an encoder does start reformatting the
 * field — turning a loud failure to correlate into a confident wrong match. An
 * approval is an authorization decision: matching the wrong one is strictly
 * worse than failing to match.
 */

/** The fields this module reads. Everything else on an approval is ignored. */
export interface ApprovalRef {
  readonly id?: string;
  /**
   * Opaque correlation text. **Never parsed, never reformatted.** The server
   * renders the same instant as `Z` on one channel and `+00:00` on another.
   */
  readonly created_at?: string;
}

/** `true` when a value is a non-empty string, which both fields must be to be usable. */
function usable(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * A key that identifies one approval across channels, or `undefined` when the
 * document carries no id.
 *
 * **The id is the ONLY correlation key.** An earlier version fell back to the
 * raw `created_at` text when no id was present, which was the trap wearing a
 * seatbelt: it is still correlation by timestamp, and two approvals created in
 * the same millisecond would have matched.
 *
 * The fallback is removed because it is now known to be unreachable on a
 * well-formed document and harmful on a malformed one. `_approval_payload`
 * (`api/v1.py:3514`) is the single builder for **all four** channels -- the
 * stream event, the list, the read and the decision-ack -- with `approval_id`
 * as its first field. So the id is present and identically named everywhere,
 * which makes the two-encoder `Z` versus `+00:00` asymmetry **unreachable**
 * rather than something to be careful around.
 *
 * A document without an id is therefore malformed, and "cannot correlate" is
 * the right answer. Correlating it by timestamp would convert a malformed
 * document into a confident wrong match against an authorization decision.
 */
export function approvalCorrelationKey(approval: ApprovalRef | undefined): string | undefined {
  if (approval === undefined) return undefined;
  if (usable(approval.id)) return `id:${approval.id.trim()}`;
  return undefined;
}

/**
 * Whether two approval documents are the same approval.
 *
 * Exact text comparison, deliberately. Two documents whose `created_at` differ
 * only by `Z` versus `+00:00` are reported as **different**, which is the
 * contract's own semantics — and a loud non-match is the outcome to prefer,
 * because the alternative is approving something the user was not shown.
 */
export function sameApproval(left: ApprovalRef | undefined, right: ApprovalRef | undefined): boolean {
  const a = approvalCorrelationKey(left);
  const b = approvalCorrelationKey(right);
  if (a === undefined || b === undefined) return false;
  return a === b;
}

/**
 * The reason a correlation failed, for a message a developer can act on.
 *
 * Only two causes remain now that the id is the sole key, and **neither
 * involves a timestamp**. An earlier version also explained the `Z` versus
 * `+00:00` case by parsing both values and reporting when they denoted the
 * same instant. That branch is removed, and removing it matters:
 *
 * with id-only correlation it was reachable **only** when two documents both
 * had ids and those ids differed -- in other words when they genuinely were
 * different approvals. It would then have reported "something re-formatted
 * created_at" about two approvals created in the same millisecond. A
 * diagnostic built for a correlation strategy that no longer exists does not
 * become harmless when that strategy goes; it becomes a confident wrong
 * explanation.
 *
 * The encoder asymmetry is still real and is still why the id is the only key.
 * It belongs in the reasoning above, not in a runtime branch. **Nothing in this
 * module parses a timestamp at all.**
 */
export function describeCorrelationFailure(
  presented: ApprovalRef | undefined,
  acked: ApprovalRef | undefined,
): string | undefined {
  if (sameApproval(presented, acked)) return undefined;

  const missing = [
    usable(presented?.id) ? undefined : 'the presented approval',
    usable(acked?.id) ? undefined : 'the acknowledged approval',
  ].filter((part): part is string => part !== undefined);

  if (missing.length > 0) {
    return (
      `No approval_id on ${missing.join(' and ')}. The id is the only `+
      'correlation key and every channel carries it, so a document without one '+
      'is malformed. It is deliberately NOT correlated by created_at: that '+
      'would match two approvals created in the same millisecond.'
    );
  }

  return 'These are different approvals.';
}
