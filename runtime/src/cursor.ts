/**
 * Event-stream cursors, and the de-duplication the client is solely responsible
 * for.
 *
 * ## Two measured facts that together make this necessary
 *
 * **1. The cursor fails OPEN.** `_after_cursor` (`eventium_apex/api/v1.py:3834`)
 * returns the events after a *known* id — and on an **unknown** id returns
 * **the whole list**, with no signal to the client. Phase 5 measured it and it
 * is pinned by a test, so it is a deliberate contract rather than a defect.
 * Consequence: a stale, foreign or malformed cursor silently re-delivers the
 * entire history, and **this client is the only de-duplication there is.**
 *
 * **2. The id format exceeds JavaScript's safe integer range.** Phase 2
 * measured the accepted cursor as strictly `0|[1-9][0-9]{0,18}` — up to
 * **nineteen digits**, rejected with a ContractError otherwise.
 * `Number.MAX_SAFE_INTEGER` is 16 digits. Measured:
 *
 * ```
 * Number('9007199254740993') === Number('9007199254740992')   // true  (!)
 * String(Number('9999999999999999999'))                        // '10000000000000000000'
 * ```
 *
 * So `Number(id)` makes **distinct events compare equal**, and a cursor round
 * trip through a `number` produces an id the server has never issued. Those two
 * compound: the mangled cursor is *unknown*, the unknown cursor fails open, the
 * whole history comes back, and a dedup built on the same broken comparison
 * then drops real events while admitting duplicates.
 *
 * **Nothing here converts an id to `number`.** Ordering uses `BigInt`.
 *
 * ## Why an out-of-order id is reported rather than dropped
 *
 * De-duplication by high-water mark is correct only while ids arrive in
 * order. Rather than assume that silently — the assumption is load-bearing and
 * an unlucky stream would lose events, which is worse than seeing a duplicate —
 * an id at or below the mark that was never recorded is classified
 * `out-of-order` and handed back to the caller to deal with. Silent data loss
 * is the one outcome this module refuses to produce.
 */

/** The server's accepted cursor grammar, verbatim: `0|[1-9][0-9]{0,18}`. */
const CURSOR_ID = /^(?:0|[1-9][0-9]{0,18})$/;

/** Whether a value is an id the server would accept as `Last-Event-ID`. */
export function isCursorId(value: unknown): value is string {
  return typeof value === 'string' && CURSOR_ID.test(value);
}

/**
 * Orders two cursor ids. Negative, zero or positive, like a comparator.
 *
 * `BigInt`, never `Number`: a 17-digit id loses precision as a double, and two
 * distinct ids then compare equal.
 */
export function compareCursorIds(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export type EventDisposition = 'new' | 'duplicate' | 'out-of-order' | 'unusable';

/**
 * Tracks what has been seen so a fail-open replay can be absorbed.
 *
 * Memory is O(1) in the stream length: a high-water mark plus a bounded set of
 * the most recent ids, which exists only to tell a genuine duplicate from an
 * ordering violation.
 */
export class StreamDedup {
  private mark: string | undefined;
  private readonly recent = new Set<string>();

  constructor(private readonly recentLimit = 512) {}

  /** The id to send as `Last-Event-ID`, or `undefined` before anything is seen. */
  get cursor(): string | undefined {
    return this.mark;
  }

  /**
   * Classifies an id and records it.
   *
   * - `unusable` — not the server's grammar; the caller must not use it as a
   *   cursor, because a rejected cursor becomes an unknown one and fails open.
   * - `duplicate` — seen before, or at/below the mark and recorded. Drop it.
   * - `out-of-order` — at/below the mark but never recorded. **Not dropped**:
   *   handed back, because silently discarding it would be data loss.
   * - `new` — advance the mark.
   */
  offer(id: unknown): EventDisposition {
    if (!isCursorId(id)) return 'unusable';

    if (this.recent.has(id)) return 'duplicate';

    if (this.mark !== undefined && compareCursorIds(id, this.mark) <= 0) {
      // At or below the mark and not in the recent window. Either the window
      // has rolled past it (a duplicate from a long replay) or the stream is
      // genuinely out of order. The two are indistinguishable from here, so it
      // is reported rather than assumed either way.
      return 'out-of-order';
    }

    this.remember(id);
    this.mark = id;
    return 'new';
  }

  private remember(id: string): void {
    this.recent.add(id);
    if (this.recent.size > this.recentLimit) {
      // Sets iterate in insertion order, so the first key is the oldest.
      const oldest = this.recent.values().next();
      if (oldest.done !== true) this.recent.delete(oldest.value);
    }
  }
}
