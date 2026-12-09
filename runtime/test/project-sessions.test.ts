/**
 * Discovery: deriving the six statuses from a document with only three states.
 *
 * ## The decided shape
 *
 * `GET /v1/projects/{project_id}/sessions`, collection key **`sessions`**,
 * **flat** rather than nested, `schema_version`
 * `eventium.apex-project-sessions.v1`. Phase 5's tie-break against Phase 2's
 * competing fixture was consistency with already-published documents rather
 * than authorship — `ExactRequestEventsDocument` names its collection for its
 * content and is flat — so a client that reads the reattach document reads this
 * one the same way.
 *
 * ## The gap this closes, and the one it does not
 *
 * The document's `state` is set-equal to the reattach read's
 * `ABSENT | PRESENT | TERMINAL` by an enforced test. There is deliberately **no
 * fourth `AWAITING_APPROVAL`**: breaking that set-equality to save a field
 * lookup would cost the property that lets one parser consume both documents.
 *
 * So `awaiting-approval` — one of the owner's six mandatory statuses — is
 * **derived**: `state === 'PRESENT' && pending_approval_id != null`. Until
 * `pending_approval_id` was added the document could not express it at all, and
 * a client reconnecting from a surface that never saw the stream event had no
 * state to read and no id to fetch.
 *
 * ## Availability
 *
 * **Registered in a CANDIDATE route table; NOT reachable today.** The route
 * IS in `PROXY_ROUTES` as of Phase 2's `84d0a4f` -- so the old wording here
 * ("not in `PROXY_ROUTES`") would now mislead a reader into thinking this note
 * was obsolete. What runs is `13c02c4` / `src-c45dbc465d93`, which lacks the
 * route. The anchor is the deployed SHA, never the route table; see
 * `src/project-sessions.ts` for the measurement and the positive control, kept
 * in ONE place so a correction cannot land in one copy and not the others.
 *
 * These vectors are Phase 5's stated shape plus Phase 2's contract fixtures at
 * `84d0a4f`, not an observed response. The first real response is to be
 * measured. `test/v1-contract-fixtures.test.ts` reads those fixtures directly.
 */

import { describe, expect, it } from 'vitest';
import {
  describeProjectSessions,
  describeSession,
  reattachable,
  type ProjectSessionRow,
} from '../src/project-sessions.js';

const SESSION = '22222222-2222-4222-8222-222222222222';
const REQUEST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const APPROVAL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function row(over: Partial<ProjectSessionRow> = {}): ProjectSessionRow {
  return { session_id: SESSION, status: 'created', state: 'ABSENT', ...over };
}

describe('awaiting-approval is DERIVED, not stated', () => {
  it('derives it from PRESENT plus a pending approval id', () => {
    // THE DERIVATION, and the reason the vocabulary stayed at three states.
    const described = describeSession(
      row({ state: 'PRESENT', request_id: REQUEST, last_sequence: 12, pending_approval_id: APPROVAL }),
    );
    expect(described?.status).toBe('awaiting-approval');
    // And the fetch target comes with it, which is what makes the cross-surface
    // approval reachable from a client that never saw the stream event.
    expect(described?.pendingApprovalId).toBe(APPROVAL);
  });

  it('stays running when PRESENT with no approval', () => {
    const described = describeSession(row({ state: 'PRESENT', request_id: REQUEST, last_sequence: 12 }));
    expect(described?.status).toBe('running');
    expect(described?.pendingApprovalId).toBeUndefined();
  });

  it('ignores a null approval id rather than treating it as present', () => {
    // `null` is how the field says "no approval", so reading it as truthy would
    // report every running execution as blocked on a human.
    const described = describeSession(
      row({ state: 'PRESENT', request_id: REQUEST, pending_approval_id: null }),
    );
    expect(described?.status).toBe('running');
  });

  it('does not invent awaiting-approval on a TERMINAL row', () => {
    // An approval id surviving on a finished execution must not resurrect it.
    const described = describeSession(
      row({
        state: 'TERMINAL',
        request_id: REQUEST,
        terminal_sequence: 40,
        pending_approval_id: APPROVAL,
      }),
    );
    expect(described?.status).not.toBe('awaiting-approval');
    expect(described?.status).toBe('completed');
  });
});

describe('the reattach handle, and its absence', () => {
  it('omits the handle when there is no request_id', () => {
    // THE DISTINCTION THAT PREVENTS A DUPLICATE EXECUTION. No request id means
    // nothing to tail, and a POST would register a fresh id and dispatch. So
    // the absence of a handle is load-bearing, not a missing convenience.
    const described = describeSession(row({ state: 'ABSENT', request_id: null }));
    expect(described?.handle).toBeUndefined();
    expect(reattachable([described!])).toEqual([]);
  });

  it('builds the handle from BOTH ids plus the cursor', () => {
    const described = describeSession(
      row({ state: 'PRESENT', request_id: REQUEST, last_sequence: 1234 }),
    );
    expect(described?.handle).toEqual({
      sessionId: SESSION,
      clientRequestId: REQUEST,
      cursor: '1234',
    });
  });

  it('keeps a legitimate ZERO cursor', () => {
    // `last_sequence` may be 0, meaning no events. A truthiness check would
    // drop it, and a missing cursor makes the reattach start from zero -- which
    // the fail-open cursor answers with the entire history.
    const described = describeSession(row({ state: 'PRESENT', request_id: REQUEST, last_sequence: 0 }));
    expect(described?.handle?.cursor).toBe('0');
  });
});

describe('endings without replaying the stream', () => {
  it('reads cancelled from the FIELD', () => {
    // Which is the point of the field: a reconnecting client would otherwise
    // replay events purely to learn the run was cancelled.
    const described = describeSession(
      row({ state: 'TERMINAL', request_id: REQUEST, terminal_sequence: 40, cancelled: true }),
    );
    expect(described?.ending).toBe('cancelled');
  });

  it('does not let `cancelled` override a LIVE execution', () => {
    // A cancel is a request until the server records the end. Treating the flag
    // as terminal on a PRESENT row would report work as stopped while it runs.
    const described = describeSession(
      row({ state: 'PRESENT', request_id: REQUEST, last_sequence: 9, cancelled: true }),
    );
    expect(described?.status).toBe('running');
    expect(described?.ending).toBeUndefined();
  });

  it('reports a terminal row with a null sequence, without inventing an end', () => {
    const described = describeSession(
      row({ state: 'TERMINAL', request_id: REQUEST, terminal_sequence: null }),
    );
    expect(described?.nonconforming).toMatch(/not recorded|does not say/i);
    expect(described?.ending).toBeUndefined();
    expect(described?.status).not.toBe('running');
  });
});

describe('this document cannot say HOW an execution ended', () => {
  it('does NOT claim completed for a non-cancelled terminal row', () => {
    // THE BUG THIS PINS, AND IT SURVIVED BECAUSE NOTHING ASSERTED THE ENDING.
    // The whole suite stayed green when the behaviour was wrong, because every
    // existing test checked `status` and none checked `ending`. A guard absent
    // is a guard that cannot fire.
    //
    // Phase 5's own derivation table says TERMINAL with cancelled:false is
    // "completed OR failed" -- because this document has NO `error` field. So
    // the absence of an error here is not evidence of success, unlike on the
    // request-events page where an error could have appeared and did not.
    //
    // `classifyRequest` is shared between the documents deliberately so
    // PRESENT and TERMINAL cannot drift, but inheriting its completed/failed
    // split read a field this document lacks and INVENTED A SUCCESS. Same
    // error as reading one document's terminal_sequence rule into the other.
    const described = describeSession(
      row({ state: 'TERMINAL', request_id: REQUEST, terminal_sequence: 40, cancelled: false }),
    );
    expect(described?.ending, 'must not invent completed').toBeUndefined();
    expect(described?.outcomeUnknown).toBe(true);
  });

  it('treats an ABSENT `cancelled` the same as false, not as permission to guess', () => {
    const described = describeSession(
      row({ state: 'TERMINAL', request_id: REQUEST, terminal_sequence: 40 }),
    );
    expect(described?.ending).toBeUndefined();
    expect(described?.outcomeUnknown).toBe(true);
  });

  it('DOES give a definite ending when cancelled is true', () => {
    // The inverse guard: a rule that reported every terminal as unknown would
    // satisfy the assertions above while discarding the one ending this
    // document genuinely carries.
    const described = describeSession(
      row({ state: 'TERMINAL', request_id: REQUEST, terminal_sequence: 40, cancelled: true }),
    );
    expect(described?.ending).toBe('cancelled');
    expect(described?.outcomeUnknown).toBeUndefined();
  });

  it('does not mark a LIVE execution as outcome-unknown', () => {
    // outcomeUnknown is about a finished execution whose result is unstated,
    // not about anything still running -- conflating them would tell a
    // developer their running work had an unknown result.
    const described = describeSession(
      row({ state: 'PRESENT', request_id: REQUEST, last_sequence: 9 }),
    );
    expect(described?.outcomeUnknown).toBeUndefined();
    expect(describeSession(row({ state: 'ABSENT' }))?.outcomeUnknown).toBeUndefined();
  });
});

describe('session status is not execution state', () => {
  it('passes the session lifecycle string through WITHOUT interpreting it', () => {
    // Phase 5 kept the confusing name and put it beside `state` so the
    // distinction is visible. Collapsing them would make "a session exists" and
    // "work is running" one claim -- the same error as my own `running` false
    // positive.
    const described = describeSession(row({ status: 'created', state: 'ABSENT' }));
    expect(described?.sessionStatus).toBe('created');
    // `created` must not become a status, and ABSENT is not an outcome.
    expect(described?.status).toBe('disconnected');
    expect(described?.ending).toBeUndefined();
  });
});

describe('the document as a whole', () => {
  it('COUNTS dropped rows rather than silently skipping them', () => {
    // A parser that quietly discards rows reports a short list as a complete
    // one -- the same failure as reading the wrong collection key.
    const result = describeProjectSessions({
      sessions: [row(), { status: 'created' }, row({ session_id: '   ' })],
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.dropped).toBe(2);
  });

  it('reads an EMPTY project as a successful empty answer', () => {
    // items: [] with a 200 is not project-not-found, and must not become one.
    const result = describeProjectSessions({ sessions: [] });
    expect(result.sessions).toEqual([]);
    expect(result.dropped).toBe(0);
    expect(result.hasMore).toBe(false);
  });

  it('does not read `items`, which is the OTHER document shape', () => {
    // The envelope-key defect: a client reading the wrong key gets an empty
    // list from a successful non-empty response, indistinguishable from "no
    // sessions". Phase 2's competing fixture used `items`; this document uses
    // `sessions`. Asserted so a future widening is deliberate.
    const wrong = { items: [row(), row()] } as unknown as { sessions?: ProjectSessionRow[] };
    expect(describeProjectSessions(wrong).sessions).toEqual([]);
  });

  it('survives an absent document without inventing sessions', () => {
    expect(describeProjectSessions(undefined).sessions).toEqual([]);
    expect(describeProjectSessions({}).sessions).toEqual([]);
  });
});
