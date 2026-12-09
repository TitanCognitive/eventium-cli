/**
 * Stream sequence tracking.
 *
 * Adopted from Apex's `eventium.stream.v1`; accepted by Phase 2 for EV-GW-1.
 * The point is to replace an inference with a proof: the client currently
 * concludes a stream was dropped from the ABSENCE of `turn_end`, and an
 * absence is the weakest thing to reason from — a cut stream and a clean but
 * silent one look identical. A gap in a monotonic sequence is positive
 * evidence of a specific missing event.
 *
 * The field does not exist on EV-GW-1 yet, so the behaviour that matters most
 * here is what happens when it is absent: nothing must be claimed.
 */

import { describe, expect, it } from 'vitest';

import {
  SequenceTracker,
  describeGaps,
  isPresentable,
  isReplayable,
  readDurability,
  readSequence,
} from '../src/transport/sequence.js';

const frame = (sequence?: number) => (sequence === undefined ? { type: 'x' } : { type: 'x', sequence });

describe('readSequence', () => {
  it('accepts a positive integer', () => {
    expect(readSequence({ sequence: 1 })).toBe(1);
    expect(readSequence({ sequence: 42 })).toBe(42);
  });

  it('refuses anything the contract does not define as a sequence', () => {
    // `int >= 1`. Coercing a string or a float would invent ordering
    // information the server did not provide.
    for (const value of ['3', 3.5, 0, -1, null, undefined, true, {}, []]) {
      expect(readSequence({ sequence: value }), JSON.stringify(value) ?? 'undefined').toBeNull();
    }
    expect(readSequence(null)).toBeNull();
    expect(readSequence('nope')).toBeNull();
  });
});

describe('SequenceTracker', () => {
  it('reports no gap for a contiguous run', () => {
    const tracker = new SequenceTracker();
    for (const n of [1, 2, 3, 4]) expect(tracker.observe(frame(n))).toBeNull();
    const report = tracker.report();
    expect(report.state).toBe('sequenced');
    expect(report.gaps).toEqual([]);
    expect(report.counted).toBe(4);
    expect(tracker.verified).toBe(true);
  });

  it('names the exact missing events', () => {
    const tracker = new SequenceTracker();
    tracker.observe(frame(1));
    tracker.observe(frame(2));
    const gap = tracker.observe(frame(6));
    expect(gap).toEqual({ after: 2, got: 6, missing: 3 });
  });

  it('finds every gap, not only the first', () => {
    const tracker = new SequenceTracker();
    for (const n of [1, 3, 4, 9]) tracker.observe(frame(n));
    const report = tracker.report();
    expect(report.gaps).toHaveLength(2);
    expect(report.gaps.map((g) => g.missing)).toEqual([1, 4]);
  });

  it('does NOT call a duplicate or a reorder a gap', () => {
    // A different fault with a different cause. Calling a duplicate a gap
    // would send someone looking for a lost event that was never lost.
    const tracker = new SequenceTracker();
    for (const n of [1, 2, 2, 1, 3]) tracker.observe(frame(n));
    expect(tracker.report().gaps).toEqual([]);
  });

  it('claims NOTHING when no event carried a sequence', () => {
    // The state EV-GW-1 is in today. "No gaps found" would be a vacuous pass:
    // nothing was checked.
    const tracker = new SequenceTracker();
    for (let i = 0; i < 5; i += 1) tracker.observe(frame());
    const report = tracker.report();
    expect(report.state).toBe('unsequenced');
    expect(report.counted).toBe(0);
    expect(report.gaps).toEqual([]);
    // The assertion that matters: unverified, despite zero gaps.
    expect(tracker.verified).toBe(false);
  });

  it('flags a stream that loses the field halfway', () => {
    // A server that stops sending `sequence` mid-stream would otherwise look
    // like a clean run, because the events it dropped the field on are
    // exactly the ones that cannot be checked.
    const tracker = new SequenceTracker();
    tracker.observe(frame(1));
    tracker.observe(frame(2));
    tracker.observe(frame());
    const report = tracker.report();
    expect(report.state).toBe('inconsistent');
    expect(tracker.verified).toBe(false);
  });

  it('ignores a frame it does not recognise, but still counts its sequence', () => {
    // Frames are offered before normalisation on purpose: an unrecognised
    // event type still occupies a number, and counting only known types would
    // report a gap every time the server adds one.
    const tracker = new SequenceTracker();
    tracker.observe({ type: 'something_new', sequence: 1 });
    tracker.observe({ type: 'text_delta', sequence: 2 });
    expect(tracker.report().gaps).toEqual([]);
    expect(tracker.report().counted).toBe(2);
  });
});

describe('describeGaps', () => {
  it('says nothing when there is nothing to say', () => {
    const tracker = new SequenceTracker();
    for (const n of [1, 2]) tracker.observe(frame(n));
    expect(describeGaps(tracker.report())).toBeNull();
  });

  it('counts the missing events and locates the first gap', () => {
    const tracker = new SequenceTracker();
    for (const n of [1, 5]) tracker.observe(frame(n));
    const text = describeGaps(tracker.report())!;
    expect(text).toMatch(/3 stream events never arrived/);
    expect(text).toMatch(/after #1/);
    expect(text).toMatch(/#5/);
    // The distinction from a truncated stream: content is MISSING, not just
    // cut short at the end.
    expect(text).toMatch(/incomplete/);
  });

  it('explains an unverifiable stream rather than reporting it clean', () => {
    const tracker = new SequenceTracker();
    tracker.observe(frame(1));
    tracker.observe(frame());
    expect(describeGaps(tracker.report())).toMatch(/cannot be checked for completeness/);
  });

  it('singularises one missing event', () => {
    const tracker = new SequenceTracker();
    for (const n of [1, 3]) tracker.observe(frame(n));
    expect(describeGaps(tracker.report())).toMatch(/1 stream event never arrived/);
  });
});

/**
 * Durability, from Apex's `eventium.stream.v1`.
 *
 * `telemetry | replayable | audit`. Phase 2 accepted it with the reason that
 * treating an audit record as replayable is an error that stays invisible
 * until someone replays one.
 */
describe('durability', () => {
  it('reads the three defined values', () => {
    for (const value of ['telemetry', 'replayable', 'audit']) {
      expect(readDurability({ durability: value })).toBe(value);
    }
  });

  it('returns null for absent, unknown or non-string values', () => {
    // Unclassified, not defaulted. Guessing `replayable` would be the
    // dangerous direction: it is the only value that permits replay, so an
    // unknown future value must never fall into it.
    for (const value of [undefined, null, '', 'REPLAYABLE', 'durable', 7, {}]) {
      expect(readDurability({ durability: value }), String(value)).toBeNull();
    }
    expect(readDurability(null)).toBeNull();
  });

  it('withholds only explicit telemetry from the turn', () => {
    expect(isPresentable('telemetry')).toBe(false);
    expect(isPresentable('replayable')).toBe(true);
    expect(isPresentable('audit')).toBe(true);
    // Unclassified passes: withholding content on a guess would silently lose
    // a model's output, and EV-GW-1 sends no durability today.
    expect(isPresentable(null)).toBe(true);
  });

  it('excludes audit AND telemetry from replay', () => {
    // An audit record describes what happened; replaying it would present the
    // record of an action as the action itself.
    expect(isReplayable('audit')).toBe(false);
    expect(isReplayable('telemetry')).toBe(false);
    expect(isReplayable('replayable')).toBe(true);
    expect(isReplayable(null)).toBe(true);
  });
});
