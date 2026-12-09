/**
 * R1X-089 — the byte ceiling's relation to the model catalogue.
 *
 * ## The row, and why the repair is not the one that was proposed
 *
 * `advice.ts` asserted, in a comment, *"the ceiling sits above the widest routed
 * context window, so this cannot refuse a turn any model would have accepted"* —
 * with nothing beside it. Recorded FAIL by Phase 7 and independently re-read by
 * Phase 2. **The worse half was that it said the same thing to the USER:** "This
 * turn was larger than any model could accept."
 *
 * The proposed remedy was to assert `ceiling >= max(context_window)`. That is
 * **not implementable in this package**, and measuring why is the finding:
 *
 *   - there is **no byte ceiling constant anywhere in this runtime** — searched
 *     with a positive control that finds the constants which do exist
 *     (`maxSteps ?? 40`, `EX_TEMPFAIL = 75`), so the empty result is a reading
 *     and not a broken instrument;
 *   - `context_window` is a field read off the **server's** model descriptor,
 *     not a catalogue this client defines.
 *
 * Both operands are server-side. The invariant is real and worth guarding — in
 * the lane that holds them. Routed to the API lane.
 *
 * It would also have been unsound here even if the operands existed:
 * `types.ts:140` makes `context_window` **optional**, so `max()` silently skips
 * every model lacking it, and those are the models most likely to be new. Phase
 * 7 flagged that hazard and Phase 2 confirmed it independently.
 *
 * **So the repair is to stop making the claim, not to guard it.** This file
 * pins that it stays stopped.
 *
 * ## Acceptance condition, from Phase 7, met
 *
 * > "An assertion added without a mutation check is indistinguishable from a
 * > comment that compiles" — which is the defect this row records, so an
 * > unverified repair reproduces it in a new form.
 *
 * Mutation-verified: restoring the original claim to either the comment or the
 * user-facing string fails this file, and the failure names which.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { authorizationAdvice } from '../src/advice.js';
import { APEX_RETRYABILITY } from '../src/errors.js';

const ADVICE_SRC = readFileSync(new URL('../src/advice.ts', import.meta.url), 'utf8');
const TYPES_SRC = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');
const ERRORS_SRC = readFileSync(new URL('../src/errors.ts', import.meta.url), 'utf8');

/** Claims about model capacity that this client cannot substantiate. */
const UNSUBSTANTIABLE = [
  /larger than any model could accept/i,
  /no model (?:could|can)(?: have)? accept(?:ed)?/i,
  /any model would have accepted/i,
  /above the widest routed context window/i,
  /exceeds every model/i,
];

describe('R1X-089 — the client makes no claim it cannot substantiate', () => {
  it('still produces advice for TURN_TOO_LARGE, so the rest is not vacuous', () => {
    // THE VACUITY GUARD. Deleting the case would satisfy every "must not say"
    // assertion below while removing a message developers rely on. That is the
    // cheapest wrong way to make this file pass.
    const advice = authorizationAdvice('TURN_TOO_LARGE');
    expect(advice).not.toBeNull();
    expect(advice!.length).toBeGreaterThan(80);
  });

  it('keeps the ACTIONABLE half, which was never the defect', () => {
    // The fork/new-session guidance is the part that helps. A repair that
    // removed it would be a regression dressed as a correction.
    const advice = authorizationAdvice('TURN_TOO_LARGE')!;
    expect(advice).toMatch(/resent and grown each turn/i);
    expect(advice).toContain('eventium sessions --fork');
    // And what the client CAN observe: refused on size, before a provider.
    expect(advice).toMatch(/before calling a provider/i);
    expect(advice).toMatch(/retrying/i);
  });

  it('tells the USER nothing about what models would have accepted', () => {
    // THE CRITERION, on the user-facing string. Named rather than counted, so a
    // failure says which claim came back.
    const advice = authorizationAdvice('TURN_TOO_LARGE')!;
    const offending = UNSUBSTANTIABLE.filter((pattern) => pattern.test(advice)).map(String);
    expect(offending).toEqual([]);
  });

  it('does not restate the claim in ERRORS.TS, where a THIRD copy was found', () => {
    // Found by accident while looking up an export name: errors.ts carried
    // "the turn exceeded a size no model could have accepted" -- the same
    // claim, in a third file. And the first version of the pattern list above
    // MISSED it, because "could have accepted" does not match
    // /no model (could|can) accept/. So the guard had a hole shaped exactly
    // like the wording it had not seen.
    //
    // A claim retired in one file and left standing in another is still live,
    // so both files are scanned with the same patterns.
    const offending = UNSUBSTANTIABLE.filter((pattern) => pattern.test(ERRORS_SRC)).map(String);
    expect(offending).toEqual([]);
  });

  it('does not restate the claim in a COMMENT either', () => {
    // The comment was the original finding, and a comment asserting an
    // unguarded invariant is what this row is about. Checked across the whole
    // file rather than the one case, since the claim could reappear anywhere.
    const offending = UNSUBSTANTIABLE.filter((pattern) => pattern.test(ADVICE_SRC)).map(String);
    expect(offending).toEqual([]);
  });

  it('records WHY no assertion is possible here, so nobody re-adds a hollow one', () => {
    // A bare "not implementable" would invite the next reader to try the
    // unsound `max()` repair. The reasoning has to survive with the decision.
    expect(ADVICE_SRC).toContain('THIS CLIENT HOLDS NEITHER OPERAND');
    expect(ADVICE_SRC).toMatch(/OPTIONAL/);
    // And the premise of the hazard, asserted against the type rather than
    // trusted from a peer's message: the field really is optional.
    expect(TYPES_SRC).toMatch(/context_window\?:\s*number/);
  });

  it('leaves the retryable classification alone — it was correct', () => {
    // What WAS asserted near the defect is the TURN_TOO_LARGE/503 split, and it
    // is right: this refusal is terminal. Pinned so the repair above cannot
    // have disturbed it.
    expect(APEX_RETRYABILITY.TURN_TOO_LARGE).toBe(false);
  });

  it('has no byte-ceiling constant to compare against, and says so', () => {
    // The forward guard. If a ceiling is ever introduced into this package then
    // one operand becomes local, the calculus changes, and this file's
    // reasoning is stale — so fail and make someone revisit R1X-089 rather than
    // leaving a note that no longer applies.
    const ceiling = /\b(?:MAX_TURN_BYTES|TURN_BYTE_CEILING|BYTE_CEILING|MAX_REQUEST_BYTES)\b/;
    expect(ceiling.test(ADVICE_SRC)).toBe(false);
  });
});
