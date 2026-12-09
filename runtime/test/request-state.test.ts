/**
 * A read gates the reattach, because the same POST has two opposite outcomes.
 *
 * ## The asymmetry this file is about
 *
 * Reconnect is a POST of the same `client_request_id`.
 * `store.register_request` returns `False` for an id it holds, so that POST
 * **tails** the running execution. If the server has never seen the id, the
 * same POST **registers it and dispatches a fresh execution** — successfully,
 * with a healthy stream, and nothing in the response saying which of the two
 * just happened.
 *
 * So a client that reattaches without first reading the request's state is
 * guessing between tailing and duplicating. That is the duplicate execution the
 * owner's requirement 4 prohibits, and it is why `ABSENT` maps to
 * `would-dispatch-new` rather than to anything that sounds harmless.
 *
 * ## Availability, stated so nobody cites this as working
 *
 * `GET /v1/projects/{p}/sessions/{s}/requests/{r}/events` is **registered in a
 * CANDIDATE route table and NOT reachable today.** The old wording here said
 * "not in `PROXY_ROUTES`"; it IS in that table now (`e0e3162`, `84d0a4f`), and
 * what runs is `13c02c4` / `src-c45dbc465d93`, which lacks the route. The
 * anchor is the deployed SHA, never the route table -- measurement and positive
 * control live in `src/request-state.ts`, in one place.
 *
 * FOURTH SITE OF THIS CORRECTION, and the reason it was nearly missed: my first
 * sweep grepped the PHRASE "not in `PROXY_ROUTES`", which in this file wraps
 * across two lines, so a line-oriented search could not match it no matter how
 * many spellings the pattern listed. Grep the one distinctive TOKEN, not the
 * phrase.
 *
 * These vectors are built from the shape Phase 5 read in the handler plus Phase
 * 2's contract fixtures at `84d0a4f`, not from a response anyone has received.
 * Designed, not available.
 */

import { describe, expect, it } from 'vitest';
import {
  CANCELLED_CODE,
  carriesRetiredCursorField,
  classifyRequest,
  reattachDecision,
  type RequestStateReport,
} from '../src/request-state.js';

describe('the known false positive on running, held visible', () => {
  it('records that `running` is not evidence work is in progress', () => {
    // Phase 5 measured that Apex performs NO startup reconciliation of
    // requests. So under execution survival a request orphaned by a broker
    // restart stays non-terminal forever -- PRESENT with no terminal_sequence
    // -- and this classifier reports it as `running`. That is a false positive
    // in my own output, and the only honest handling available to a client is
    // to label it, because the report carries no timestamp and inferring
    // staleness from a sequence that has not advanced would be reading absence
    // as evidence.
    //
    // Pinned as text so the caveat cannot be dropped while the gap is open.
    // When Phase 5's startup sweep and its distinct error code land, this test
    // is what brings someone back to delete the caveat deliberately rather
    // than leaving a stale warning in a shipped module.
    //
    // TWO SITES, NAMED HERE SO THE SWEEP COVERS BOTH. This test originally
    // pinned a COMMENT, which protects the caveat from deletion and shows it
    // to nobody: a developer reading `running` waits or reattaches, and no
    // amount of pinned source text reaches them. So `executionLabel` now
    // attaches a user-visible note on `running` as well, and both come out
    // together -- the comment in `request-state.ts` and the note in
    // `remote-sessions-view.ts`. A fix landing in one and not its neighbour is
    // how a stale warning outlives the gap it described.
    const source = readSource();
    expect(source).toMatch(/false positive on `running`/);
    expect(source).toMatch(/no startup reconciliation/i);
    expect(source).toMatch(/broker restart/i);
    // And it must not name a code that has not been agreed yet.
    expect(source).not.toContain('PI_RESTART');
    expect(source).not.toContain('PI_BROKER');
  });
});

function readSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('node:fs').readFileSync(
    new URL('../src/request-state.ts', import.meta.url),
    'utf8',
  ) as string;
}

describe('the schema guarantees, now published as contract', () => {
  it('treats a legitimate ZERO cursor as a cursor, not as absence', () => {
    // `last_sequence` is ge=0 and may legitimately be 0 -- a session with no
    // events yet. This is the classic falsy bug: a truthiness check would drop
    // the cursor, and a missing cursor makes every reattach start from zero,
    // which the fail-open cursor answers with the entire history. Measured
    // rather than assumed, because 0 is exactly the value that breaks it.
    expect(classifyRequest({ state: 'present', last_sequence: 0 }).resumeFrom).toBe('0');
  });

  it('does NOT read the retired cursor spelling, and REPORTS it', () => {
    // THIS TEST REPLACES ONE TITLED "prefers last_event_sequence when both
    // spellings arrive", which asserted the behaviour the contract has since
    // retired -- a test pinning a bug in place.
    //
    // Phase 2 withdrew `last_event_sequence` as their own invention: the
    // model's field is `last_sequence`, the specified discovery route was
    // changed to match rather than given a second spelling, and
    // extra="forbid" means this server CANNOT emit the other name. So the old
    // dual read was unreachable by contract AND preferred the impossible field
    // over the real one.
    //
    // A document carrying it is therefore not from this server. Reading its
    // value as a trusted cursor would be worse than reporting it, so:
    const both = { state: 'present', last_event_sequence: 5, last_sequence: 9 } as RequestStateReport;
    const classified = classifyRequest(both);

    // The REAL field wins -- not 5.
    expect(classified.resumeFrom).toBe('9');
    // And the impossible field is surfaced rather than ignored.
    expect(classified.nonconforming).toMatch(/retired cursor field/i);
    expect(classified.nonconforming).toContain('last_event_sequence');
    expect(carriesRetiredCursorField(both)).toBe(true);

    // Not vacuous: a conforming document reports nothing.
    expect(classifyRequest({ state: 'present', last_sequence: 9 }).nonconforming).toBeUndefined();
    expect(carriesRetiredCursorField({ state: 'present', last_sequence: 9 })).toBe(false);
  });

  it('reports the retired spelling even when its value is unusable', () => {
    // Presence is the signal, not the value: a null or garbage value still
    // means the document came from somewhere this contract does not describe.
    const nulled = { state: 'present', last_sequence: 3, last_event_sequence: null } as RequestStateReport;
    expect(classifyRequest(nulled).resumeFrom).toBe('3');
    expect(classifyRequest(nulled).nonconforming).toMatch(/retired cursor field/i);
  });

  it('reports BOTH violations when a document commits both', () => {
    // The violations are joined rather than one silently shadowing the other,
    // which is what a single-slot `nonconforming` field would have done.
    const bad = {
      state: 'TERMINAL',
      terminal_sequence: null,
      last_event_sequence: 1,
    } as RequestStateReport;
    const why = classifyRequest(bad).nonconforming ?? '';
    expect(why).toMatch(/does not say where/i);
    expect(why).toMatch(/retired cursor field/i);
  });

  it('records that terminal_sequence can never be 0, so the 0-variant is moot', () => {
    // Phase 5: the model constrains terminal_sequence to ge=1, so it is null or
    // >= 1 and NEVER 0. That rules out the 0-variant of the
    // null-reads-as-present confusion at the schema rather than in this client.
    // The handling stays correct for 0 anyway, because a guarantee I did not
    // measure is not a reason to remove a working branch.
    expect(reattachDecision({ state: 'terminal', terminal_sequence: 1 })).toBe('finished');
    expect(reattachDecision({ state: 'PRESENT', terminal_sequence: 0 })).toBe('finished');
  });
});

describe('resume is never a reattach path', () => {
  it('reaches for no resume route anywhere in the reattach modules', () => {
    // OWNER-STATED FROM MEASUREMENT, relayed by Phase 2 as the most
    // consequential line in the /v1 contract: POST /v1/projects/{id}/resume
    // CREATES SESSIONS. It does not discover one. So calling it to FIND an
    // execution creates an execution -- the duplicate dispatch the acceptance
    // criteria forbid, reached by a route whose name says the opposite.
    //
    // It was listed under continuity in the first 14-operation wave. Nothing
    // here ever called it, so this guard protects the /v1 client that does not
    // exist yet -- which is the only moment it can be added for free.
    //
    // `resumeFrom` is a CURSOR field and is deliberately allowed; the route
    // path is not.
    const fs = require('node:fs');
    for (const file of ['request-state.ts', 'execution-view.ts', 'cursor.ts', 'approvals.ts']) {
      const code = stripComments(
        fs.readFileSync(new URL('../src/' + file, import.meta.url), 'utf8') as string,
      );
      expect(code, file).not.toContain('/resume');
      expect(code, file).not.toMatch(/projects\/[^']*\/resume/);
    }
  });
});

/** Source with comments removed, so a guard on code reads code. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
}

describe('the reattach decision', () => {
  it('tails a live request', () => {
    expect(reattachDecision({ state: 'PRESENT', last_sequence: 12 })).toBe('tail');
  });

  it('refuses to tail an ABSENT id, because posting it would DISPATCH', () => {
    // THE CRITERION. The name says what would happen rather than what the
    // server said, because the consequence is the thing a caller must act on.
    expect(reattachDecision({ state: 'ABSENT' })).toBe('would-dispatch-new');
  });

  it('treats a terminal sequence as finished, both ways it can be stated', () => {
    expect(reattachDecision({ state: 'TERMINAL', terminal_sequence: 9 })).toBe('finished');
    // PRESENT with a terminal_sequence is a finished sequence that still has
    // pages. The work is over either way, so tailing it would be wrong.
    expect(reattachDecision({ state: 'PRESENT', terminal_sequence: 9, has_more: true })).toBe(
      'finished',
    );
  });

  it('says UNKNOWN rather than defaulting, when the report is not understood', () => {
    // Neither default is acceptable: defaulting to `tail` turns an unparseable
    // response into a duplicate execution, and defaulting to
    // `would-dispatch-new` strands a live one. So the caller is told.
    expect(reattachDecision(undefined)).toBe('unknown');
    expect(reattachDecision({})).toBe('unknown');
    // Lowercase is now ACCEPTED, not unknown: Phase 2's CONTRACT fixture
    // emits `absent|present|terminal` while Phase 5's prose said uppercase.
    // Both are taken, because which is right is unsettled and absorbing the
    // difference silently is how a contract disagreement reaches first contact.
    expect(reattachDecision({ state: 'present' })).toBe('tail');
    expect(reattachDecision({ state: 'RUNNING' })).toBe('unknown');
    expect(reattachDecision({ state: 'RUNNING' as never })).toBe('unknown');
  });

  it('reads a NULL terminal_sequence as NOT terminal, on THIS document', () => {
    // I had this right, changed it, and changed it back. The round trip is the
    // finding, and it was not about this field -- it was about WHICH DOCUMENT
    // a rule belongs to.
    //
    // Phase 2's notes say ABSENT and NULL mean different things and that the
    // field is PRESENT IFF state == terminal. True -- of the DISCOVERY SESSION
    // document's `execution` block. The request-events PAGE document this
    // module parses is the opposite: the same fixture file carries
    // terminal_sequence: null on both PRESENT_running and ABSENT, neither
    // flagged non-conforming.
    //
    // Applying the session rule here reports a RUNNING execution as COMPLETED
    // -- strictly worse than the error it was meant to fix, because it strands
    // live work while satisfying a reader looking for a terminal state.
    expect(reattachDecision({ state: 'PRESENT', terminal_sequence: null })).toBe('tail');
    expect(reattachDecision({ state: 'PRESENT' })).toBe('tail');
    // A finite value is still terminal.
    expect(reattachDecision({ state: 'PRESENT', terminal_sequence: 1240 })).toBe('finished');
  });
});

describe('projecting onto the six statuses', () => {
  it('separates cancelled from failed by the terminal error CODE', () => {
    // The discriminator the server already emits, so neither has to be
    // inferred from absence. Requirement 6 is exactly this distinction.
    const cancelled = classifyRequest({
      state: 'TERMINAL',
      terminal_sequence: 4,
      error: { code: CANCELLED_CODE },
    });
    const failed = classifyRequest({
      state: 'TERMINAL',
      terminal_sequence: 4,
      error: { code: 'PI_TOOL_EXPLODED' },
    });
    expect(cancelled.ending).toBe('cancelled');
    expect(failed.ending).toBe('failed');
    expect(cancelled.ending).not.toBe(failed.ending);
  });

  it('reports completed only for a terminal sequence with NO error', () => {
    const done = classifyRequest({ state: 'TERMINAL', terminal_sequence: 4 });
    expect(done.status).toBe('completed');
    expect(done.ending).toBe('completed');
    // A null error is the same as none, and must not read as a failure.
    expect(classifyRequest({ state: 'TERMINAL', terminal_sequence: 4, error: null }).ending).toBe(
      'completed',
    );
    // An empty code is not a failure code either.
    expect(
      classifyRequest({ state: 'TERMINAL', terminal_sequence: 4, error: { code: '  ' } }).ending,
    ).toBe('completed');
  });

  it('reports running for a live request, from a STATEMENT and not from absence', () => {
    const live = classifyRequest({ state: 'PRESENT', last_sequence: 7 });
    expect(live.status).toBe('running');
    expect(live.ending).toBeUndefined();
    expect(live.decision).toBe('tail');
  });

  it('never reports an OUTCOME for ABSENT or unparseable', () => {
    // THE SAFETY PROPERTY, and the same one the execution view enforces: not
    // knowing is `disconnected`, never `completed` and never `failed`.
    for (const report of [
      undefined,
      {},
      { state: 'ABSENT' } as RequestStateReport,
      { state: 'nonsense' as never } as RequestStateReport,
    ]) {
      const classified = classifyRequest(report);
      expect(classified.status, JSON.stringify(report)).toBe('disconnected');
      expect(classified.ending, JSON.stringify(report)).toBeUndefined();
    }
  });

  it('carries a resume cursor as TEXT, never as a number', () => {
    // Cursor ids go on the wire as `Last-Event-ID` and the accepted grammar
    // runs to 19 digits -- past the safe integer range. Keeping the cursor a
    // string here stops a sequence number becoming a lossy double on the way
    // to the header.
    const classified = classifyRequest({ state: 'PRESENT', last_sequence: 9007199254740993 });
    expect(typeof classified.resumeFrom).toBe('string');
    expect(classified.resumeFrom).not.toBeUndefined();
  });

  it('omits the cursor rather than inventing one', () => {
    expect(classifyRequest({ state: 'PRESENT' }).resumeFrom).toBeUndefined();
    expect(classifyRequest({ state: 'PRESENT', last_sequence: null }).resumeFrom).toBeUndefined();
  });
});
