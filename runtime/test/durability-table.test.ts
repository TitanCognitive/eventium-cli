/**
 * How this client treats the durability labels production actually sends.
 *
 * ## Provenance, stated because it is not my measurement
 *
 * Phase 2 read the **deployed** `routes.py` at `cdfcbf5` — not their working
 * copy — and reported the table below. This file asserts how THIS CLIENT
 * handles each label. It is not a claim that production emits exactly this;
 * that is their measurement, cited here.
 *
 * ```
 * turn_start text_delta tool_use_start
 * tool_use_delta tool_use_end turn_end   -> replayable
 * usage error                            -> audit
 * ```
 *
 * ## Why this is worth pinning
 *
 * `isPresentable` and `isReplayable` differ by exactly one label, and that
 * difference is the entire behaviour. `error` is labelled `audit`:
 *
 * - if `audit` were withheld from presentation, an error would be counted as
 *   terminal and then dropped — the turn would end and the developer would
 *   see nothing, which is worse than either outcome alone;
 * - if `audit` were replayable, the record of a failure would be fed back
 *   into a resumed conversation as though the model had said it.
 *
 * Both are currently correct. Neither was verified against the real table
 * until the table existed.
 */

import { describe, expect, it } from 'vitest';

import { isPresentable, isReplayable, type Durability } from '../src/transport/sequence.js';

/** Phase 2's reading of the deployed `routes.py` at `cdfcbf5`. */
const DEPLOYED: { event: string; durability: Durability }[] = [
  { event: 'turn_start', durability: 'replayable' },
  { event: 'text_delta', durability: 'replayable' },
  { event: 'tool_use_start', durability: 'replayable' },
  { event: 'tool_use_delta', durability: 'replayable' },
  { event: 'tool_use_end', durability: 'replayable' },
  { event: 'turn_end', durability: 'replayable' },
  { event: 'usage', durability: 'audit' },
  { event: 'error', durability: 'audit' },
];

describe('the durability table production sends', () => {
  it('shows every content event to the developer', () => {
    for (const row of DEPLOYED) {
      expect(isPresentable(row.durability), `${row.event} (${row.durability})`).toBe(true);
    }
  });

  it('shows the ERROR event, which is labelled audit', () => {
    // Called out separately because it is the row where withholding would be
    // worst: `error` is counted terminal BEFORE the durability filter, so
    // dropping it would end the turn and show nothing.
    const error = DEPLOYED.find((row) => row.event === 'error')!;
    expect(error.durability).toBe('audit');
    expect(isPresentable(error.durability)).toBe(true);
  });

  it('replays the content events and not the records', () => {
    // The distinction the two functions exist for. An audit record describes
    // what happened; replaying it presents the record of an action as the
    // action itself.
    const replayed = DEPLOYED.filter((row) => isReplayable(row.durability)).map((row) => row.event);
    expect(replayed).toEqual([
      'turn_start',
      'text_delta',
      'tool_use_start',
      'tool_use_delta',
      'tool_use_end',
      'turn_end',
    ]);
  });

  it('withholds nothing today, because production labels nothing telemetry', () => {
    // The state of the deployed table, asserted so that a future `telemetry`
    // label is a visible change here rather than a silent one in behaviour.
    // Phase 2 verified no terminal event is labelled telemetry; this records
    // that none is, at all.
    expect(DEPLOYED.some((row) => row.durability === 'telemetry')).toBe(false);
    expect(DEPLOYED.every((row) => isPresentable(row.durability))).toBe(true);
  });

  it('still passes an event the table does not classify', () => {
    // The pre-existing behaviour, and the one that must not change: an
    // unlabelled event is content until the server says otherwise.
    // Withholding on a guess loses a model's output.
    expect(isPresentable(null)).toBe(true);
    expect(isReplayable(null)).toBe(true);
  });

  it('withholds telemetry when it is labelled, or the filter does nothing', () => {
    // The positive control. Every assertion above would hold of a filter that
    // withheld nothing at all.
    expect(isPresentable('telemetry')).toBe(false);
    expect(isReplayable('telemetry')).toBe(false);
  });
});
