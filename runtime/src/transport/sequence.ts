/**
 * Stream sequence tracking — turning a dropped stream from an inference into
 * a proof.
 *
 * Adopted from Apex's `eventium.stream.v1`, which carries `sequence: int ≥ 1`
 * on every event. Phase 2 has accepted it for EV-GW-1.
 *
 * ## Why this matters more here than it would elsewhere
 *
 * The client currently concludes a stream was dropped from the **absence** of
 * `turn_end`. An absence is the weakest thing to reason from: a stream that
 * was cut and a stream that ended cleanly but silently look identical. On this
 * platform that is not hypothetical — the shared edge proxy has been measured
 * dropping 4 of 8 requests on one surface.
 *
 * A gap in a monotonic sequence is **positive evidence of a specific missing
 * event**: not "something may be wrong" but "event 7 never arrived".
 *
 * ## Not every surface sends the field, and that shapes the design
 *
 * This said "EV-GW-1 does not send `sequence` today". It does: Phase 2
 * measured the DEPLOYED `routes.py` at `cdfcbf5` and every frame is
 * stamped before its type is consulted, so an unrecognised event type
 * still occupies a number.
 *
 * The three states are not a workaround for a missing field, and that is
 * the stronger justification rather than a weaker one: the constellation
 * executor speaks a different event vocabulary and does not stamp at all,
 * so a runtime pointed at it degrades to `unsequenced` — which claims
 * nothing, rather than reporting a clean run it cannot vouch for.
 *
 * The third state is the one that would be easy to get wrong:
 *
 *  - **unsequenced** — no event carried a sequence. Fall back to the existing
 *    `turn_end` check. Crucially this must NOT be reported as "no gaps found":
 *    nothing was checked, and saying otherwise would be the vacuous pass this
 *    whole mechanism exists to replace.
 *  - **sequenced** — every event carried one. Gaps are detectable.
 *  - **inconsistent** — some did and some did not. That is a contract
 *    violation, and silently ignoring it would let a server lose the field
 *    halfway through a stream and have the client report a clean run.
 */

/** What a finished stream can be said about its sequencing. */
export type SequenceState = 'unsequenced' | 'sequenced' | 'inconsistent';

export interface SequenceGap {
  /** Last sequence seen before the gap. */
  after: number;
  /** The sequence that arrived instead. */
  got: number;
  /** How many events are missing between them. */
  missing: number;
}

/**
 * Gaps across every ordinal observed, in order.
 *
 * Deliberately reports nothing before the lowest ordinal seen. A stream that
 * starts at 10 is a paged read, not nine lost events -- only the caller knows
 * whether it asked for the start, and inventing leading loss is a false
 * positive in the direction that teaches people to ignore the real alert.
 * Phase 5 reached the same conclusion independently for the same reason.
 */
function reconcileGaps(seen: ReadonlySet<number>): SequenceGap[] {
  const ordered = [...seen].sort((left, right) => left - right);
  const gaps: SequenceGap[] = [];

  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!;
    const current = ordered[index]!;
    if (current > previous + 1) {
      gaps.push({ after: previous, got: current, missing: current - previous - 1 });
    }
  }

  return gaps;
}

export interface SequenceReport {
  state: SequenceState;
  /** Events that carried a sequence. */
  counted: number;
  gaps: SequenceGap[];
  /** The highest sequence seen, or null when none was. */
  highest: number | null;
  /**
   * Frames claiming an ordinal already seen.
   *
   * A different anomaly from a gap and asked as a different question: two
   * events claiming one ordinal is not a lost event, and calling it one
   * would send someone looking for something that was never lost.
   */
  duplicates: number;
}

/**
 * Track `sequence` across one stream.
 *
 * Deliberately does not throw: a gap is a fact about the stream that the
 * caller decides what to do with, and a mid-iteration throw would discard
 * content that did arrive.
 */
export class SequenceTracker {
  private last: number | null = null;
  private counted = 0;
  private missingField = 0;
  private duplicates = 0;
  private readonly gaps: SequenceGap[] = [];
  /**
   * Every ordinal seen, so the FINAL report can reconcile out-of-order
   * arrivals that the live signal deliberately ignores.
   *
   * Bounded by the number of sequenced frames in one turn, which is the same
   * order as the events already held for the UI.
   */
  private readonly seen = new Set<number>();

  /**
   * Offer a raw event frame. Returns the gap it revealed, if any.
   *
   * Out-of-order and duplicate sequences are NOT reported as gaps: they are a
   * different fault with a different cause, and calling a duplicate a gap
   * would send someone looking for a lost event that was never lost. They are
   * recorded in {@link report} as inconsistency instead.
   */
  observe(frame: unknown): SequenceGap | null {
    const value = readSequence(frame);
    if (value === null) {
      this.missingField += 1;
      return null;
    }

    this.counted += 1;
    if (this.seen.has(value)) this.duplicates += 1;
    this.seen.add(value);

    const previous = this.last;
    this.last = Math.max(this.last ?? 0, value);

    if (previous === null) return null;
    if (value <= previous) {
      // Duplicate or reordered. Recorded by `counted` vs `highest` in the
      // report rather than invented as a gap.
      return null;
    }
    if (value === previous + 1) return null;

    const gap: SequenceGap = { after: previous, got: value, missing: value - previous - 1 };
    this.gaps.push(gap);
    return gap;
  }

  /**
   * What the stream looks like once it has ended.
   *
   * Gaps are RECONCILED here rather than reused from the live signal, and
   * the difference is the whole point. `observe` answers "did this frame
   * reveal a jump, right now?", and correctly stays quiet about a reordered
   * arrival because the frames it skipped may still be in flight. At end of
   * stream the question is "what never arrived", and there an out-of-order
   * arrival must be reconciled.
   *
   * Found by Phase 5's differential: a stream delivering 5, 1, 3 is missing
   * 2 and 4, and this reported it clean because 1 and 3 each arrived below
   * the running maximum and were dismissed as reordering. Their batch
   * function sorted first and got it right.
   */
  report(): SequenceReport {
    const state: SequenceState =
      this.counted === 0
        ? 'unsequenced'
        : this.missingField > 0
          ? 'inconsistent'
          : 'sequenced';

    return {
      state,
      counted: this.counted,
      // EMPTY when the stream cannot be checked, as data rather than as a
      // verdict. A frame without an ordinal may BE the one a gap names, so
      // `[{seq:1}, {}, {seq:3}]` reporting "2 is missing" is not merely
      // unverified — it is probably wrong.
      //
      // `describeGaps` already refused to speak here because it tests
      // `state` first, but that is protection by ORDERING. `gaps` is a
      // public field and a consumer reading it directly got the confident
      // answer. Found by running Phase 5's defect inputs against this
      // tracker instead of trusting its doc comment.
      gaps: state === 'inconsistent' ? [] : reconcileGaps(this.seen),
      highest: this.last,
      duplicates: this.duplicates,
    };
  }

  /**
   * Whether this stream's completeness was actually verified.
   *
   * The distinction the caller needs: `sequenced` with no gaps is a checked
   * claim; `unsequenced` is no claim at all.
   */
  get verified(): boolean {
    return this.report().state === 'sequenced';
  }
}

/**
 * Read `sequence` from a frame, accepting only a positive integer.
 *
 * A string "3", a float, zero or a negative is not a sequence this contract
 * defines (`int ≥ 1`), and coercing one would invent ordering information the
 * server did not provide.
 */
export function readSequence(frame: unknown): number | null {
  if (frame === null || typeof frame !== 'object') return null;
  const value = (frame as Record<string, unknown>).sequence;
  if (typeof value !== 'number') return null;
  if (!Number.isInteger(value) || value < 1) return null;
  return value;
}

/** One line a human can act on, or null when nothing is wrong. */
export function describeGaps(report: SequenceReport): string | null {
  if (report.state === 'inconsistent') {
    return (
      `The gateway sent ${report.counted} sequenced events and at least one without a ` +
      'sequence. The stream cannot be checked for completeness: a server that loses the ' +
      'field mid-stream would otherwise look like a clean run.'
    );
  }
  if (report.gaps.length === 0) return null;

  const total = report.gaps.reduce((sum, gap) => sum + gap.missing, 0);
  const first = report.gaps[0]!;
  return (
    `${total} stream event${total === 1 ? '' : 's'} never arrived ` +
    `(${report.gaps.length} gap${report.gaps.length === 1 ? '' : 's'}; the first after ` +
    `#${first.after}, which was followed by #${first.got}). The turn is incomplete: ` +
    'content is missing rather than merely truncated at the end.'
  );
}

// ---------------------------------------------------------------------------
// Durability
// ---------------------------------------------------------------------------

/**
 * How a stream event may be used, from Apex's `eventium.stream.v1`.
 *
 *  - `telemetry`   observability only. Never content, never persisted.
 *  - `replayable`  may be replayed when a session resumes.
 *  - `audit`       a record of what happened. Must be kept, must NOT be
 *                  replayed: replaying an audit record fabricates history.
 */
export type Durability = 'telemetry' | 'replayable' | 'audit';

const DURABILITIES = new Set<Durability>(['telemetry', 'replayable', 'audit']);

/**
 * Read `durability` from a frame.
 *
 * Returns `null` for an absent or unrecognised value, and the caller treats
 * null as "unclassified" rather than guessing a default. Guessing
 * `replayable` would be the dangerous direction — it is the only value that
 * permits replay, so an unknown future value must never fall into it.
 *
 * Null must behave exactly as the client behaved before the field
 * existed, because a surface that does not label its events is not
 * making a claim about them.
 *
 * This said "EV-GW-1 does not send this field today". It does — Phase 2
 * measured the deployed `routes.py` at `cdfcbf5`: content events
 * `replayable`, `usage` and `error` `audit`, nothing `telemetry`. So null
 * is no longer the normal case on that surface; it is the normal case on
 * every surface that does not classify, which is why the null path stays
 * load-bearing rather than becoming dead.
 */
export function readDurability(frame: unknown): Durability | null {
  if (frame === null || typeof frame !== 'object') return null;
  const value = (frame as Record<string, unknown>).durability;
  if (typeof value !== 'string') return null;
  return DURABILITIES.has(value as Durability) ? (value as Durability) : null;
}

/**
 * Whether an event may be surfaced as part of the turn.
 *
 * Only `telemetry` is withheld, and only when explicitly labelled. Everything
 * else — including an unclassified event — passes, because withholding
 * content on a guess would silently lose a model's output.
 */
export function isPresentable(durability: Durability | null): boolean {
  return durability !== 'telemetry';
}

/**
 * Whether an event may be replayed into a resumed conversation.
 *
 * `audit` is excluded deliberately: an audit record describes what happened,
 * and feeding it back as conversation would present the record of an action
 * as the action itself. Unclassified events are replayable, which is the
 * pre-existing behaviour and the only choice that does not change today's
 * streams.
 */
export function isReplayable(durability: Durability | null): boolean {
  return durability !== 'audit' && durability !== 'telemetry';
}
