/**
 * `approval_id` is the only correlation key, and no timestamp is ever parsed.
 *
 * ## Why the id is sufficient, which is stronger than "safer"
 *
 * `_approval_payload` (`eventium_apex/api/v1.py:3514`) is the single builder for
 * **all four** channels — the stream event, the list, the read and the
 * decision-ack — with `approval_id` as its first field. Phase 5 measured that.
 * So the id is present and identically named everywhere.
 *
 * That makes the two-encoder asymmetry **unreachable** rather than something to
 * be careful around. It is still real — `_approval_timestamp`
 * (`api/v1.py:3495`) documents that the stream renders UTC as `Z` while the
 * decision-ack and the HTTP read render it `+00:00`, and the contract's own
 * fallback correlation is exact text equality — but a client that never uses
 * the timestamp cannot be caught by it.
 *
 * ## What changed, and why the earlier version was the trap wearing a seatbelt
 *
 * This module first fell back to the raw `created_at` text when no id was
 * present. That is still correlation by timestamp: two approvals created in the
 * same millisecond would have matched, against an **authorization decision**.
 * Phase 2's contract says correlate by `approval_id` ONLY, and the fallback is
 * now known to be unreachable on a well-formed document and harmful on a
 * malformed one. A document without an id is malformed, and "cannot correlate"
 * is the right answer.
 *
 * Removing it also obsoleted the `Z`-versus-`+00:00` diagnostic, and that is
 * worth stating: with id-only keys that branch was reachable only when two
 * documents **both** had ids that **differed** — genuinely different approvals
 * — and it would then have blamed a timestamp reformat. A diagnostic built for
 * a strategy that no longer exists does not become harmless when the strategy
 * goes; it becomes a confident wrong explanation.
 */

import { describe, expect, it } from 'vitest';
import {
  approvalCorrelationKey,
  describeCorrelationFailure,
  sameApproval,
} from '../src/approvals.js';

/** The same instant, as the two channels actually render it. */
const STREAM_FORM = '2026-11-28T01:15:42.123456Z';
const HTTP_FORM = '2026-11-28T01:15:42.123456+00:00';

describe('the id is the only key', () => {
  it('confirms the two renderings really are the same instant', () => {
    // THE PREMISE of the trap this module routes around. Asserted so that if it
    // ever stops being true, this file says so rather than quietly passing.
    expect(Date.parse(STREAM_FORM)).toBe(Date.parse(HTTP_FORM));
    expect(STREAM_FORM).not.toBe(HTTP_FORM);
  });

  it('correlates across channels by id, regardless of the rendering', () => {
    // The whole point: the two encoders disagree and it does not matter.
    expect(
      sameApproval({ id: 'ap-1', created_at: STREAM_FORM }, { id: 'ap-1', created_at: HTTP_FORM }),
    ).toBe(true);
    expect(approvalCorrelationKey({ id: 'ap-1', created_at: STREAM_FORM })).toBe('id:ap-1');
  });

  it('produces NO key from a timestamp alone', () => {
    // THE CRITERION. A key here would be correlation by timestamp under another
    // name, and would match two approvals created in the same millisecond.
    expect(approvalCorrelationKey({ created_at: STREAM_FORM })).toBeUndefined();
    expect(sameApproval({ created_at: STREAM_FORM }, { created_at: STREAM_FORM })).toBe(false);
    // Even identical text. Especially identical text -- that is the case the
    // old fallback would have called a match.
  });

  it('reports a missing id as malformed, naming which side lacks it', () => {
    const neither = describeCorrelationFailure(
      { created_at: STREAM_FORM },
      { created_at: HTTP_FORM },
    );
    expect(neither).toMatch(/No approval_id on the presented approval and the acknowledged/);
    expect(neither).toMatch(/NOT correlated by created_at/);

    const onlyAcked = describeCorrelationFailure({ id: 'ap-1' }, { created_at: HTTP_FORM });
    expect(onlyAcked).toMatch(/No approval_id on the acknowledged approval/);
    expect(onlyAcked).not.toMatch(/the presented approval and/);
  });

  it('says plainly when both have ids and they differ', () => {
    // And notably does NOT mention timestamps. These two were created in the
    // same millisecond, which the removed diagnostic would have blamed.
    const why = describeCorrelationFailure(
      { id: 'ap-1', created_at: STREAM_FORM },
      { id: 'ap-2', created_at: HTTP_FORM },
    );
    expect(why).toBe('These are different approvals.');
  });

  it('says nothing when they correlate', () => {
    expect(describeCorrelationFailure({ id: 'ap-1' }, { id: 'ap-1' })).toBeUndefined();
  });

  it('does not invent a key from nothing', () => {
    expect(approvalCorrelationKey(undefined)).toBeUndefined();
    expect(approvalCorrelationKey({})).toBeUndefined();
    expect(approvalCorrelationKey({ id: '   ' })).toBeUndefined();
    expect(sameApproval({}, {})).toBe(false);
    expect(sameApproval(undefined, undefined)).toBe(false);
  });

  it('parses no timestamp ANYWHERE, which is stronger than the old guard', () => {
    // The old structural guard allowed one parse inside the failure
    // description. That description is gone, so the stronger invariant holds:
    // this module never converts a timestamp at all, and cannot be made to
    // correlate by one without failing here.
    //
    // Scanned with comments stripped, because the docstring quotes the field
    // names in order to explain the trap.
    const code = stripComments(readSource());
    expect(code).not.toMatch(/Date\.parse/);
    expect(code).not.toMatch(/new Date\(/);
    expect(code).not.toMatch(/getTime\(\)/);
    // Not vacuous: the module still reads the field for its diagnostic.
    expect(code).toContain('created_at');
  });
});

/** Source with comments removed, so a guard on code reads code. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
}

function readSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('node:fs').readFileSync(
    new URL('../src/approvals.ts', import.meta.url),
    'utf8',
  ) as string;
}
