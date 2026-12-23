/**
 * Marking an answer good or poor, so the mark survives the window.
 *
 * ## Why this is not just a UI state
 *
 * The VS Code panel shipped thumbs that set a CSS class and nothing else,
 * and the CLI equivalent was first declined on the grounds that a control
 * recorded locally with nothing to read it is "a button wired to nowhere".
 *
 * That reasoning was right about the control and wrong about what to do:
 * **the same objection applied to the thumbs already shipped**, so
 * the state was one surface having a dead control and the other having
 * none.
 *
 * The fix is to make the mark real rather than to remove it. Feedback is
 * written to the session's audit trail, which already persists per session
 * and already has a viewer on both surfaces — so a developer reviewing a
 * session can see which answers they marked poor and why, which is the
 * thing a thumb is for.
 *
 * ## What it deliberately is not
 *
 * It is **not sent anywhere**. There is no feedback endpoint on this
 * surface, and inventing one would be a new network path for content the
 * developer has not been told is leaving their machine. Both surfaces say
 * so where the control is, rather than in a document nobody reads.
 */

import type { AuditSink } from '../audit/log.js';

/** The event name, used by the writer and by anything that reads it back. */
export const FEEDBACK_EVENT = 'turn.feedback';

export type FeedbackRating = 'good' | 'poor';

export const FEEDBACK_RATINGS: readonly FeedbackRating[] = ['good', 'poor'];

export function isFeedbackRating(value: string): value is FeedbackRating {
  return (FEEDBACK_RATINGS as readonly string[]).includes(value);
}

/**
 * The longest note that will be recorded.
 *
 * Bounded for the same reason custom instructions are: an audit line is a
 * record, and an unbounded one lets a paste turn a reviewable trail into a
 * file nobody can read. Generous enough for a sentence explaining what was
 * wrong, which is what a note is for.
 */
export const MAX_FEEDBACK_NOTE = 500;

export interface FeedbackEntry {
  /** The model call that produced the answer rated, as `turn_end.turn` numbers it. */
  readonly turn: number;
  /**
   * The request that answer served, counted the way `sessionRequests` counts
   * them (1 is the first instruction). A separate field rather than a new
   * meaning for `turn`, so entries written before it existed still read the
   * same. Absent on those entries.
   */
  readonly exchange?: number;
  readonly rating: FeedbackRating;
  readonly note?: string;
}

/**
 * Record a mark against a turn.
 *
 * Returns what was written, so a caller reports the recorded value rather
 * than the one it asked for — they differ when a note is truncated, and a
 * surface that echoes its own input would hide that.
 */
export function recordFeedback(audit: AuditSink, entry: FeedbackEntry): FeedbackEntry {
  const note = (entry.note ?? '').trim().slice(0, MAX_FEEDBACK_NOTE);
  const recorded: FeedbackEntry = {
    turn: entry.turn,
    ...(entry.exchange === undefined ? {} : { exchange: entry.exchange }),
    rating: entry.rating,
    ...(note === '' ? {} : { note }),
  };
  audit.write(FEEDBACK_EVENT, { ...recorded });
  return recorded;
}

/**
 * The marks in an audit trail, latest per turn.
 *
 * Latest wins because changing your mind is the normal case: a developer
 * who marks an answer poor, reads it again and marks it good has one
 * opinion, not two. Keeping both would make a review show a contradiction
 * that never existed.
 */
export function readFeedback(
  records: readonly { event: string; data: Record<string, unknown> }[],
): Map<number, FeedbackEntry> {
  const marks = new Map<number, FeedbackEntry>();
  for (const record of records) {
    if (record.event !== FEEDBACK_EVENT) continue;
    const turn = Number(record.data.turn);
    const rating = String(record.data.rating ?? '');
    if (!Number.isFinite(turn) || !isFeedbackRating(rating)) continue;
    const note = typeof record.data.note === 'string' ? record.data.note : undefined;
    const exchange = Number(record.data.exchange);
    marks.set(turn, {
      turn,
      ...(Number.isInteger(exchange) && exchange >= 1 ? { exchange } : {}),
      rating,
      ...(note === undefined ? {} : { note }),
    });
  }
  return marks;
}
