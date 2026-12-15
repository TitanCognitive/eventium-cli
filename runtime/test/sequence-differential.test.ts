/**
 * The service's ten gap-detection vectors, run against this client's tracker.
 *
 * The measured outputs of the service's own `findSequenceGaps` were compared
 * with this tracker's, with the explicit framing that **agreement is the weak
 * result**: two implementations written from the same contract in close
 * collaboration are not independent, and a shared misreading agrees
 * perfectly. The valuable output is a vector where the two differ, because that is
 * where the contract is ambiguous enough for two careful readers to land
 * apart.
 *
 * Pinned here rather than reported and forgotten, for the same reason the
 * service pins its own: a differential is only a measurement once, and becomes a
 * guard only if something asserts it afterwards.
 *
 * ## The structural difference, which is part of the answer
 *
 * The service's is a batch function over a list of ordinals. This one is a **streaming**
 * tracker that observes frames in arrival order and accumulates gaps as they
 * appear — because it runs inside a live SSE loop where the whole set does
 * not exist yet. Sorting is not available here; by the time a later ordinal
 * arrives, the earlier decision has already been reported to the UI.
 */

import { describe, expect, it } from 'vitest';

import { SequenceTracker, describeGaps } from '../src/transport/sequence.js';

/** The ordinals this tracker considers missing, expanded from its gap ranges. */
function missing(ordinals: readonly number[]): number[] {
  const tracker = new SequenceTracker();
  for (const value of ordinals) tracker.observe({ sequence: value });

  const out: number[] = [];
  for (const gap of tracker.report().gaps) {
    for (let n = gap.after + 1; n < gap.got; n += 1) out.push(n);
  }
  return out;
}

describe('gap detection, against the service’s vectors', () => {
  it('agrees on the unambiguous cases', () => {
    expect(missing([1, 2, 3, 4, 5])).toEqual([]); // V1 contiguous
    expect(missing([1, 2, 4, 5])).toEqual([3]); // V2 single hole
    expect(missing([1, 5])).toEqual([2, 3, 4]); // V3 wide hole
    expect(missing([])).toEqual([]); // V5 empty
    expect(missing([7])).toEqual([]); // V6 single element
    expect(missing([1, 3, 5])).toEqual([2, 4]); // V9 two holes
  });

  it('V7: does not invent leading loss for a stream starting at 10', () => {
    // Agreement, and for the same stated reason: only the caller knows
    // whether it asked for the start, so nine phantom missing events for
    // someone reading page two is a false positive in the direction that
    // trains people to ignore the real alert.
    expect(missing([10, 11, 12])).toEqual([]);
  });

  it('V8: counts a duplicate ordinal rather than absorbing it', () => {
    // Agreement on the output. Worth recording that it is reached
    // differently: the tracker takes `Math.max` of the running maximum, so a
    // repeat is simply not an advance. Two events claiming one ordinal is a
    // real anomaly and a DIFFERENT question from "what is missing"; neither
    // implementation answers it, and this tracker has no state for it either.
    expect(missing([1, 2, 2, 3])).toEqual([]);

    // And it is now REPORTED rather than silently absorbed, which answers
    // the open question: two events claiming one ordinal is a real
    // anomaly, and a consumer that only ever hears about gaps cannot see it.
    const tracker = new SequenceTracker();
    for (const value of [1, 2, 2, 3]) tracker.observe({ sequence: value });
    expect(tracker.report().duplicates).toBe(1);
  });

  it('V4 and V10: arrival order is not sequence order, which this tracker once got wrong', () => {
    // THE DISAGREEMENT, and the reason the exercise was worth doing. On V4
    // the service returned [2, 4] and this tracker returned [] — a stream delivering 5, 1, 3
    // and nothing else is missing 2 and 4, and it was called clean.
    //
    // The cause was not a careless comparison. `observe` answers a LIVE
    // question — "did this frame reveal a jump, right now?" — and correctly
    // stays quiet about a reordered arrival, because the frames it skipped
    // may still be in flight. `report()` reused that answer, and at end of
    // stream the question is different: not "is this a jump" but "what never
    // arrived". There an out-of-order arrival must be reconciled.
    //
    // Fixed by computing the final gaps from the full observed set while
    // leaving the incremental signal alone. Two questions, two answers, one
    // set of data.
    expect(missing([5, 1, 3])).toEqual([2, 4]); // V4
    expect(missing([4, 3, 2, 1])).toEqual([]); // V10
  });

  it('reports a stream that loses the field mid-way as INCONSISTENT, not clean', () => {
    // The state none of the service's vectors covers, and the one that must
    // not be lost in any reconciliation: a server that stops sending
    // `sequence` partway cannot be checked for completeness, and reporting
    // "no gaps" there is the vacuous pass this whole family is about.
    const tracker = new SequenceTracker();
    tracker.observe({ sequence: 1 });
    tracker.observe({});
    tracker.observe({ sequence: 2 });

    const report = tracker.report();
    expect(report.state).toBe('inconsistent');
    expect(report.gaps).toEqual([]);
  });
});


describe('the service’s malformed inputs, run against this tracker', () => {
  /**
   * Three defects were found in the service's function by asking what happens
   * when a frame has no usable ordinal — including an infinite loop, because
   * `"1" + 1` is `"11"` and its inner bound compared as a string.
   *
   * Running the same inputs here found one defect in this tracker, and confirmed
   * four non-findings. Recording both matters: a probe that finds something
   * everywhere is not discriminating.
   */
  function inspect(frames: unknown[]) {
    const tracker = new SequenceTracker();
    for (const frame of frames) tracker.observe(frame);
    return { report: tracker.report(), verified: tracker.verified };
  }

  it('THIS TRACKER’S DEFECT: a stream with an unnumbered frame reports no gaps as DATA', () => {
    // Was `gaps: [1->3]` with `state: inconsistent` — a confident claim
    // beside a flag saying it could not be checked. The unnumbered frame may
    // BE event 2, so "2 never arrived" is probably wrong, not just
    // unverified.
    //
    // `describeGaps` was already safe because it tests state first. That is
    // protection by ORDERING; `gaps` is public and a consumer reading it got
    // the wrong answer.
    const { report, verified } = inspect([{ sequence: 1 }, {}, { sequence: 3 }]);

    expect(report.state).toBe('inconsistent');
    expect(report.gaps).toEqual([]);
    expect(verified).toBe(false);
    // And the prose still says why, rather than going silent along with it.
    expect(describeGaps(report)).toMatch(/cannot be checked for completeness/);
  });

  it('makes no claim at all about a stream carrying no ordinals', () => {
    const { report, verified } = inspect([{}, {}, {}]);

    expect(report.state).toBe('unsequenced');
    expect(verified).toBe(false);
    // Null, not a reassuring sentence: `unsequenced` is no claim, and
    // "no gaps found" for a stream nobody could check is the vacuous pass.
    expect(describeGaps(report)).toBeNull();
  });

  it('does not hang, coerce or claim on string ordinals', () => {
    // The identical input made the service's function loop forever. `readSequence` accepts only an
    // integer >= 1, so a string is a frame without a sequence — which means
    // no ordering information is invented from it.
    const { report, verified } = inspect([{ sequence: '1' }, { sequence: '3' }]);

    expect(report.state).toBe('unsequenced');
    expect(report.counted).toBe(0);
    expect(verified).toBe(false);
  });

  it('treats a float, a zero and a negative as no ordinal', () => {
    // Each is outside `int >= 1`, so each makes the stream unverifiable
    // rather than contributing a coerced position.
    expect(inspect([{ sequence: 1.5 }, { sequence: 3 }]).report.state).toBe('inconsistent');
    expect(inspect([{ sequence: 0 }, { sequence: -1 }, { sequence: 2 }]).report.state).toBe(
      'inconsistent',
    );
  });
});
