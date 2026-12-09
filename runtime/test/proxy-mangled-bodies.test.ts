/**
 * Bodies the SERVER cannot emit, which a client still has to survive.
 *
 * ## Why these cases exist at all
 *
 * The response model requires `sessions` and sets `extra="forbid"`, so Apex
 * cannot emit any of the documents below. I had treated that as a reason not to
 * handle them. Phase 2's rule, after the same reasoning left a gap in their own
 * fixtures, is the correction:
 *
 * > **"The server cannot emit this" is not a reason to omit the case.** A
 * > fixture's job is to teach a client what to do with what ARRIVES, and what
 * > arrives has been through a proxy. The client is where a truncated,
 * > re-encoded or mixed-up document lands.
 *
 * On this platform that is not hypothetical: the shared edge proxy is
 * CPU-starved and returns intermittent 502s, and a truncated or wrong-document
 * response is exactly what a proxy under load produces.
 *
 * ## What the probe found, which was worse than "unhandled"
 *
 * Three real defects, none of them a graceful degradation:
 *
 * 1. `{ sessions: [null] }` **threw** a TypeError, dereferencing null.
 * 2. `{ sessions: {} }` **threw** `rows is not iterable`.
 * 3. `{ sessions: "notarray" }` **iterated the string character by character**
 *    and reported **`dropped: 8`** — a count fabricated from the string's
 *    length, landing in the exact field a caller reads to decide whether the
 *    list is complete. That is the dangerous one: a crash announces itself, and
 *    a plausible number does not.
 */

import { describe, expect, it } from 'vitest';
import { describeProjectSessions, describeSession } from '../src/project-sessions.js';
import { classifyRequest, reattachDecision } from '../src/request-state.js';

/** Shapes a proxy can deliver and the model forbids. */
const NOT_A_COLLECTION: [string, unknown][] = [
  ['an object instead of an array', { sessions: {} }],
  ['a string instead of an array', { sessions: 'notarray' }],
  ['a number instead of an array', { sessions: 7 }],
  ['no sessions key at all', {}],
  ['a null body', null],
  ['a string body', 'truncated at the proxy'],
  ['a bare array body', [{ session_id: 'x' }]],
];

describe('a body whose `sessions` is not an array', () => {
  it('never throws, and never fabricates a dropped count', () => {
    for (const [name, body] of NOT_A_COLLECTION) {
      const read = describeProjectSessions(body as never);
      expect(read.collectionPresent, name).toBe(false);
      expect(read.sessions, name).toEqual([]);
      // THE FABRICATED COUNT. `{ sessions: "notarray" }` previously reported
      // dropped: 8 -- the string's length -- because a string is iterable.
      expect(read.dropped, `${name} must not invent a dropped count`).toBe(0);
      expect(read.hasMore, name).toBe(false);
    }
  });

  it('is distinguishable from a GENUINELY empty collection', () => {
    // The whole point of `collectionPresent`: both produce an empty list, and
    // only one of them is the server saying "there are none".
    expect(describeProjectSessions({ sessions: [] }).collectionPresent).toBe(true);
    expect(describeProjectSessions({ sessions: {} } as never).collectionPresent).toBe(false);
  });
});

describe('a ROW that is not an object', () => {
  const BAD_ROWS: [string, unknown][] = [
    ['null', null],
    ['a string', 'session-1'],
    ['a number', 123],
    ['an array', []],
    ['a boolean', true],
  ];

  it('drops it and COUNTS it, rather than throwing', () => {
    for (const [name, row] of BAD_ROWS) {
      expect(() => describeSession(row as never), name).not.toThrow();
      expect(describeSession(row as never), name).toBeUndefined();
    }
    const read = describeProjectSessions({ sessions: BAD_ROWS.map(([, row]) => row) } as never);
    expect(read.sessions).toEqual([]);
    // Counted, because a short list presented as a complete one is the failure
    // this parser exists to avoid.
    expect(read.dropped).toBe(BAD_ROWS.length);
    // And the collection WAS present -- the array arrived, its contents did not
    // parse. That is a different fact from "no array at all".
    expect(read.collectionPresent).toBe(true);
  });

  it('keeps GOOD rows beside bad ones, so one bad row is not a lost page', () => {
    // Not vacuous: a parser that bailed on the first bad row would satisfy
    // every assertion above while discarding the sessions that did parse.
    const read = describeProjectSessions({
      sessions: [
        null,
        { session_id: '11111111-1111-4111-8111-111111111111', state: 'PRESENT', request_id: 'r' },
        'junk',
      ],
    } as never);
    expect(read.sessions).toHaveLength(1);
    expect(read.sessions[0]?.status).toBe('running');
    expect(read.dropped).toBe(2);
  });
});

describe('an UNRECOGNISED state value is disclosed, not absorbed', () => {
  it('reports it as nonconforming instead of quietly rendering not-attached', () => {
    // A garbage or future state falls through to `disconnected`, which renders
    // as "not attached" -- a statement that is TRUE whatever the state said.
    // So nothing fails and nothing is wrong, and a caller is still handed one
    // fact where there were two: "the server says nothing is attached" and "I
    // did not understand the server" are different, and only one of them is
    // actionable.
    const described = describeSession({
      session_id: '22222222-2222-4222-8222-222222222222',
      state: 'AWAITING_APPROVAL',
    });
    expect(described?.status).toBe('disconnected');
    expect(described?.presence).toBeUndefined();
    expect(described?.nonconforming).toMatch(/not one of ABSENT, PRESENT or TERMINAL/);
    // Named deliberately: AWAITING_APPROVAL is the state Phase 5 asserts ABSENT
    // from the vocabulary, so if it ever appears this says so rather than
    // silently treating it as nothing attached.
    expect(described?.nonconforming).toContain('AWAITING_APPROVAL');
  });

  it('says NOTHING when the state is recognised, so this is not noise', () => {
    // The vacuity control. A rule that flagged every row would satisfy the
    // assertion above and make `nonconforming` meaningless.
    for (const state of ['ABSENT', 'PRESENT', 'TERMINAL']) {
      const described = describeSession({
        session_id: '33333333-3333-4333-8333-333333333333',
        state,
        ...(state === 'TERMINAL' ? { terminal_sequence: 9 } : {}),
      });
      expect(described?.nonconforming, state).toBeUndefined();
    }
  });

  it('does not flag a MISSING state, which is absence rather than garbage', () => {
    // A row with no `state` at all is a different fault and is already covered
    // by presence being undefined; flagging it here would conflate "the field
    // is absent" with "the field says something I do not recognise".
    const described = describeSession({ session_id: '44444444-4444-4444-8444-444444444444' });
    expect(described?.nonconforming).toBeUndefined();
  });
});

describe('the PAGE document survives the same shapes', () => {
  it('returns `unknown` rather than throwing or guessing', () => {
    // Measured as already-correct rather than assumed: every one of these
    // yields `unknown`, which is the answer that neither strands a live
    // execution nor dispatches a duplicate.
    for (const body of [null, 'truncated', [], { state: 5 }, { state: {} }, { state: [] }]) {
      expect(() => reattachDecision(body as never)).not.toThrow();
      expect(reattachDecision(body as never), String(JSON.stringify(body))).toBe('unknown');
      // And the decision field keeps "unparseable" distinguishable from ABSENT,
      // which is what stops `disconnected` being a claim about the execution.
      expect(classifyRequest(body as never).decision).toBe('unknown');
    }
  });

  it('keeps ABSENT distinguishable from unparseable', () => {
    // Both are `disconnected`, and the `decision` is what separates them:
    // ABSENT means a POST would dispatch new work; unknown means this client
    // cannot say. Collapsing them would be the ABSENT-is-overloaded defect one
    // level down.
    expect(classifyRequest({ state: 'ABSENT' }).decision).toBe('would-dispatch-new');
    expect(classifyRequest({ state: 'gibberish' }).decision).toBe('unknown');
    expect(classifyRequest({ state: 'ABSENT' }).status).toBe('disconnected');
    expect(classifyRequest({ state: 'gibberish' }).status).toBe('disconnected');
  });
});
