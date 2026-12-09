/**
 * Requirement 1 — reattach, against the agreed source contract.
 *
 * ## EVIDENCE BOUNDARY — read this before citing any result here
 *
 * Every response below is a **controlled fixture** built from
 * `f3c9cab:eventium_apex/api/v1.py` (`exact_request_events`) and
 * `f3c9cab:eventium_apex/contracts/models.py` (`StreamEvent`). **No response
 * from this route has ever been observed**: this client's credential is
 * refused by the Atlas entitlement gate on every `/v1` surface.
 *
 * So a green run here is evidence that the CLIENT conforms to the contract as
 * written, and **nothing whatever** about the deployed server. It is not
 * production acceptance and must not be reported as any part of one. The
 * first real response replaces these fixtures, and any difference between a
 * real response and a fixture is a FINDING, not a fixture to quietly update.
 *
 * ## What the cases are chosen for
 *
 * The contract has edges where the obvious client is wrong rather than
 * merely imprecise: a `has_more` that can be true with nothing to advance on,
 * a server-side ceiling on `after_sequence` that `last_sequence` does not
 * share, and a 503 that is permanent while looking transient.
 */

import { describe, expect, it } from 'vitest';

import {
  MAX_AFTER_SEQUENCE,
  describeRecovery,
  recoverRequest,
  type RecoveryOutcome,
} from '../src/request-recovery.js';

const TARGET = {
  projectId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

/** A StreamEvent as the server serialises it, `by_alias=True`. */
function event(sequence: number, type = 'turn.delta'): Record<string, unknown> {
  return {
    schema: 'eventium.stream.v1',
    event_id: `44444444-4444-4444-8444-${String(sequence).padStart(12, '0')}`,
    sequence,
    type,
    source: 'apex',
    durability: 'replayable',
    request_id: TARGET.requestId,
    trace_id: '55555555-5555-4555-8555-555555555555',
    // Present on every real event, and deliberately not projected by the
    // client. Asserted below.
    tenant_id: '66666666-6666-4666-8666-666666666666',
    user_id: '77777777-7777-4777-8777-777777777777',
    project_id: TARGET.projectId,
    session_id: TARGET.sessionId,
    created_at: '2026-11-29T00:00:00Z',
    payload: { text: `chunk ${sequence}` },
  };
}

function page(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 'eventium.apex-request-events-page.v1',
    state: 'PRESENT',
    project_id: TARGET.projectId,
    session_id: TARGET.sessionId,
    request_id: TARGET.requestId,
    after_sequence: 0,
    page_first_sequence: null,
    page_last_sequence: null,
    last_sequence: 0,
    terminal_sequence: null,
    has_more: false,
    events: [],
    ...over,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Records every request so "it never looped" is assertable. */
function transport(responses: Response[]): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const queue = [...responses];
  return {
    calls,
    fetch: ((input: unknown, init?: { method?: string; body?: unknown }) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      if (init?.body !== undefined) throw new Error('a body was sent on a GET');
      const next = queue.shift();
      if (!next) throw new Error(`unqueued request #${calls.length}: ${String(input)}`);
      return Promise.resolve(next);
    }) as unknown as typeof fetch,
  };
}

const recovered = (outcome: RecoveryOutcome) => {
  expect(outcome.kind, JSON.stringify(outcome)).toBe('recovered');
  return outcome as Extract<RecoveryOutcome, { kind: 'recovered' }>;
};

describe('the request is READ, never redispatched', () => {
  it('sends a GET with no body, which is the whole safety argument', async () => {
    const t = transport([json(page({ state: 'ABSENT' }))]);
    await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });

    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toMatch(/^GET /);
    // A GET cannot have create-if-absent semantics, so this cannot dispatch.
    // The alternative reattach -- POSTing the same client_request_id --
    // registers and dispatches when the id is unknown.
    expect(t.calls[0]).not.toMatch(/^POST /);
    expect(t.calls[0]).toContain(
      `/v1/projects/${TARGET.projectId}/sessions/${TARGET.sessionId}/requests/${TARGET.requestId}/events`,
    );
  });

  it('pages on after_sequence, not on a cursor id', async () => {
    // The session replay route uses `Last-Event-ID`; this one uses a
    // SEQUENCE. Two mechanisms on one platform, and mixing them silently
    // would read as a resume that is really a full replay.
    const t = transport([json(page({ state: 'ABSENT' }))]);
    await recoverRequest('https://api.test', 'k', TARGET, { since: 7, fetchImpl: t.fetch });
    expect(t.calls[0]).toContain('after_sequence=7');
    expect(t.calls[0]).not.toMatch(/Last-Event-ID/i);
  });
});

describe('paging to the end, and saying so when it cannot', () => {
  it('follows has_more and advances by page_last_sequence', async () => {
    const t = transport([
      json(
        page({
          events: [event(1), event(2)],
          page_first_sequence: 1,
          page_last_sequence: 2,
          last_sequence: 4,
          has_more: true,
        }),
      ),
      json(
        page({
          after_sequence: 2,
          events: [event(3), event(4)],
          page_first_sequence: 3,
          page_last_sequence: 4,
          last_sequence: 4,
          has_more: false,
        }),
      ),
    ]);

    const out = recovered(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));

    expect(out.events.map((e) => e.sequence)).toEqual([1, 2, 3, 4]);
    expect(out.pages).toBe(2);
    expect(t.calls[1]).toContain('after_sequence=2');
    expect(out.incomplete, 'the whole history was read').toBeUndefined();
  });

  it('STOPS when has_more is true and the page is empty', async () => {
    // `has_more` is `(page_last_sequence ?? after_sequence) < last_sequence`,
    // so an empty page with room left sets it and leaves nothing to advance
    // on. A client that advances by `page_last_sequence` would re-send the
    // identical request forever, against a CPU-starved edge.
    const t = transport([
      json(page({ events: [], page_last_sequence: null, last_sequence: 9, has_more: true })),
    ]);

    const out = recovered(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));

    expect(t.calls, 'it must not repeat the same request').toHaveLength(1);
    expect(out.incomplete).toMatch(/returned none/i);
    expect(out.incomplete, 'the caller must learn the server holds more').toContain('9');
  });

  it('STOPS at the server ceiling on after_sequence rather than being refused', async () => {
    // `after_sequence` is capped at 10,000 by the handler's own Query
    // validator; `last_sequence` carries no such cap. So a long execution
    // cannot be paged to its end here, and a client that keeps going sends
    // 10,001 and gets a 422 it cannot explain.
    const t = transport([
      json(
        page({
          events: [event(MAX_AFTER_SEQUENCE)],
          page_first_sequence: MAX_AFTER_SEQUENCE,
          page_last_sequence: MAX_AFTER_SEQUENCE,
          last_sequence: MAX_AFTER_SEQUENCE + 500,
          has_more: true,
        }),
      ),
    ]);

    const out = recovered(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));

    expect(t.calls).toHaveLength(1);
    expect(out.incomplete).toMatch(/10000/);
    expect(out.incomplete).toMatch(/cannot be read through request recovery/i);
  });

  it('refuses a resume point above the ceiling locally rather than sending it', async () => {
    const t = transport([]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, {
      since: MAX_AFTER_SEQUENCE + 1,
      fetchImpl: t.fetch,
    });

    expect(out.kind).toBe('unreadable');
    expect(t.calls, 'nothing should reach the wire').toEqual([]);
  });

  it('honours a page budget and names where it stopped', async () => {
    const t = transport([
      json(
        page({
          events: [event(1)],
          page_last_sequence: 1,
          last_sequence: 50,
          has_more: true,
        }),
      ),
    ]);

    const out = recovered(
      await recoverRequest('https://api.test', 'k', TARGET, { maxPages: 1, fetchImpl: t.fetch }),
    );

    expect(out.incomplete).toMatch(/stopped after 1 pages at sequence 1/);
    expect(out.incomplete).toContain('50');
  });
});

describe('the states, kept apart', () => {
  it('reports ABSENT without claiming nothing ran', async () => {
    // ABSENT describes only the exact authorized tuple. "Nothing ran" is the
    // reassuring reading and it is not available from this document.
    const t = transport([json(page({ state: 'ABSENT' }))]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });
    const said = describeRecovery(out);

    expect(said.headline).toMatch(/nothing is recorded/i);
    expect(`${said.headline} ${said.detail ?? ''}`).not.toMatch(/nothing ran|never ran|idle/i);
    expect(said.exitCode).toBe(0);
  });

  it('reports TERMINAL at its terminal sequence', async () => {
    const t = transport([
      json(
        page({
          state: 'TERMINAL',
          events: [event(1, 'turn.end')],
          page_last_sequence: 1,
          last_sequence: 1,
          terminal_sequence: 1,
        }),
      ),
    ]);
    const said = describeRecovery(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));
    expect(said.headline).toMatch(/has ended at sequence 1/i);
  });

  it('reports PRESENT as open, NOT as progressing', async () => {
    // Same obligation as `running` on a discovery row: the absence of a
    // terminal event says the server has not ended it, not that work is
    // happening.
    const t = transport([
      json(page({ state: 'PRESENT', events: [event(1)], page_last_sequence: 1, last_sequence: 1 })),
    ]);
    const said = describeRecovery(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));
    expect(said.headline).toMatch(/still open/i);
    expect(said.detail).toMatch(/not a confirmation that work is progressing/i);
  });

  it('refuses an unrecognised state rather than mapping it to a known one', async () => {
    const t = transport([json(page({ state: 'SUSPENDED' }))]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });
    expect(out.kind).toBe('unreadable');
    if (out.kind === 'unreadable') expect(out.detail).toContain('SUSPENDED');
  });
});

describe('the refusals that are not credential problems', () => {
  it('names BINDING DRIFT separately from a plain forbidden', async () => {
    // The handler raises this when the session's project disagrees, or the
    // snapshot's tenant or user does not match the principal. Signing in
    // again cannot fix a tuple that does not belong together.
    const t = transport([json({ error: 'Request access denied' }, 403)]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });

    expect(out.kind).toBe('binding-drift');
    const said = describeRecovery(out);
    expect(said.headline).toMatch(/do not belong together/i);
    expect(said.detail).toMatch(/signing in again cannot change that/i);
  });

  it('names the COLLAPSED history refusal without resolving it', async () => {
    // THE FIXTURE THIS REPLACES ENCODED A RESPONSE THE SERVER CANNOT SEND.
    //
    // It fed `"Request event page exceeds the recovery contract"` and
    // asserted a `page-too-large` category. That string lives in the
    // handler's page-shrink branch, which is DEAD CODE: an event over
    // 256 KiB is refused by the store (registry.py:2501) and the page budget
    // is 1 MiB (api/v1.py:73), so one event cannot overflow a page and the
    // branch never runs. A controlled fixture is only as good as the
    // contract it was built from, and mine had been built from a branch
    // rather than from what the wire carries.
    //
    // What an oversized event ACTUALLY produces is this: the handler catches
    // (KeyError, TypeError, ValueError) around the store read and answers
    // one 503 for all of them.
    const t = transport([
      json({ detail: 'Request event history could not be verified' }, 503),
      json({ detail: 'Request event history could not be verified' }, 503),
      json({ detail: 'Request event history could not be verified' }, 503),
    ]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });

    expect(out.kind).toBe('history-unverifiable');
    // Retried, because the wire gives no way to tell a permanent cause from
    // a transient one, and treating it as permanent would fail a retryable
    // fault fast.
    expect(t.calls.length).toBeGreaterThan(1);

    const said = describeRecovery(out);
    // The ambiguity is REPORTED rather than resolved: the client must not
    // pick one of the causes the server declined to distinguish.
    expect(said.detail).toMatch(/several different causes/i);
    expect(said.detail).toMatch(/does not say which/i);
    // And it must not promise a retry will work.
    expect(said.detail).toMatch(/may never succeed/i);
  });

  it('still retries an ORDINARY 503, so the rule above is not blanket', async () => {
    const t = transport([
      json({ error: 'briefly unavailable' }, 503),
      json({ error: 'briefly unavailable' }, 503),
      json({ error: 'briefly unavailable' }, 503),
    ]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });

    expect(out.kind).toBe('unreachable');
    expect(t.calls.length).toBeGreaterThan(1);
  });
});

describe('what the client does NOT carry out of an event', () => {
  it('drops tenant_id and user_id, which every event carries', async () => {
    // Nothing here needs them, and a recovery view that prints them puts
    // account identifiers into terminals, screenshots and bug reports.
    const t = transport([
      json(page({ events: [event(1)], page_last_sequence: 1, last_sequence: 1 })),
    ]);
    const out = recovered(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));

    const serialised = JSON.stringify(out.events);
    expect(serialised).not.toContain('66666666-6666-4666-8666-666666666666');
    expect(serialised).not.toContain('77777777-7777-4777-8777-777777777777');
    expect(serialised).not.toMatch(/tenant_id|user_id/);
    // And a positive control, so this cannot pass by projecting nothing.
    expect(out.events[0]?.type).toBe('turn.delta');
    expect(out.events[0]?.payload).toEqual({ text: 'chunk 1' });
  });

  it('COUNTS rows it cannot use rather than silently skipping them', async () => {
    const t = transport([
      json(
        page({
          events: [event(1), { sequence: 2 }, { type: 'no.sequence' }, null, 'string'],
          page_last_sequence: 1,
          last_sequence: 1,
        }),
      ),
    ]);
    const out = recovered(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));

    expect(out.events).toHaveLength(1);
    expect(out.dropped, 'a short history read as a complete one is the same failure as the wrong key').toBe(4);
  });

  it('reads a MISSING events array as unreadable, not as an empty history', async () => {
    const body = page();
    delete (body as Record<string, unknown>).events;
    const t = transport([json(body)]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });
    expect(out.kind).toBe('unreadable');
  });

  it('reads a MISSING last_sequence as unreadable', async () => {
    const body = page({ events: [] });
    delete (body as Record<string, unknown>).last_sequence;
    const t = transport([json(body)]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });
    expect(out.kind).toBe('unreadable');
  });
});

describe('what the server actually sends, after a reachability correction', () => {
  /**
   * This block used to test forward-compatibility for a status change Phase 5
   * was going to make to the page-size 503 — asserting the category still
   * fired at 409, 422 and 400.
   *
   * The repair is not coming, because the branch is dead: an event over
   * 256 KiB is refused by the store and the page budget is 1 MiB, so one
   * event cannot overflow a page. **I had asked what the status and sentence
   * would become and built for the answer; the real answer was that it never
   * fires.** Asking what a thing will become assumes it happens — and a
   * forward-compatible hook on dead code is still a hook on dead code.
   *
   * Phase 5 deliberately did NOT patch the dead branch's status, which is the
   * better call: it would have shown as a repair in the diff and to me, while
   * the live defect — fourteen store conditions collapsed into one sentence —
   * stayed. A fix that changes nothing is worse than none, because it closes
   * the question.
   */

  it('keeps the no-progress guard even once the server stops needing it', async () => {
    // Phase 5 is making the empty-page case stop setting `has_more`, which
    // will make this branch unreachable against a repaired server. It stays:
    // a client that loops forever when a server regresses is not made safe
    // by the server currently not regressing.
    const t = transport([
      json(page({ events: [], page_last_sequence: null, last_sequence: 9, has_more: true })),
    ]);
    const out = recovered(await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch }));
    expect(t.calls).toHaveLength(1);
    expect(out.incomplete).toBeDefined();
  });
});

describe('the typed refusal vocabulary, built against c6322af and NOT deployed', () => {
  /**
   * EVIDENCE BOUNDARY: Phase 5 implemented these at `c6322af` on a branch off
   * the R1 RC. **Not deployed.** Today's server collapses sixteen store
   * conditions into one untyped 503, so every case below is unreachable
   * against production and the client must keep working without a reason
   * ever arriving. These assert the client's handling of a contract that
   * exists in source, which is not the same as one that has answered.
   *
   * Branching on `reason` rather than on the sentence is load-bearing:
   * `event_too_large` reads "Request event exceeds the recovery PAGE
   * contract", which my original regex `/exceeds the recovery contract/`
   * does not match. A sentence is prose; the code is the contract.
   */

  const refusal = (over: Record<string, unknown>, status = 503): Response =>
    json({ error: 'refused', ...over }, status);

  it('names a known reason and explains it', async () => {
    const t = transport([refusal({ reason: 'event_too_large', retryable: false }, 503)]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });

    expect(out.kind).toBe('refused');
    if (out.kind !== 'refused') return;
    expect(out.reason).toBe('event_too_large');
    expect(describeRecovery(out).headline).toMatch(/too large to return/i);
    expect(t.calls, 'the server said it is not retryable').toHaveLength(1);
  });

  it('makes a stale cursor SELF-HEALING with last_sequence', async () => {
    // The field I asked Phase 5 for, scoped by them to this reason alone
    // because on the withheld bucket it would leak a history length for a
    // request that may not be the caller's.
    const t = transport([
      refusal({ reason: 'cursor_ahead_of_history', retryable: false, last_sequence: 417 }, 409),
    ]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, {
      since: 500,
      fetchImpl: t.fetch,
    });

    expect(out.kind).toBe('refused');
    const said = describeRecovery(out);
    expect(said.detail).toContain('417');
    expect(said.detail).toMatch(/resume from there rather than starting again/i);
  });

  it('LEAVES RETRYABILITY TO THE SERVER, not to the table', async () => {
    // THE BUG THIS CAUGHT IN MY OWN CHANGE. I returned on every named
    // reason, which would have failed the three concurrent-read
    // inconsistencies on their first attempt and made this client's table
    // the retry authority — the second authority I had just written a
    // comment promising not to create.
    let attempts = 0;
    const t = {
      calls: [] as string[],
      fetch: ((input: unknown) => {
        attempts += 1;
        t.calls.push(String(input));
        return Promise.resolve(refusal({ reason: 'snapshot_changed', retryable: true }, 503));
      }) as unknown as typeof fetch,
    };

    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });

    expect(attempts, 'a stated-retryable refusal must be retried').toBeGreaterThan(1);
    // And once the attempts are spent it is still reported by NAME, not
    // degraded to the collapsed sentence.
    expect(out.kind).toBe('refused');
    if (out.kind === 'refused') expect(out.reason).toBe('snapshot_changed');
  });

  it('reports an UNKNOWN reason as itself rather than inventing a meaning', async () => {
    // A newer server is the likely source. Naming it beats discarding the
    // only structured field in the response, and inventing an explanation
    // would be the client asserting a contract it has not read.
    const t = transport([refusal({ reason: 'something_new_entirely', retryable: false }, 500)]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });

    expect(out.kind).toBe('refused');
    if (out.kind !== 'refused') return;
    expect(out.reason).toBe('something_new_entirely');
    expect(out.meaning, 'no meaning may be invented').toBeUndefined();
    expect(describeRecovery(out).detail).toMatch(/server is newer than the client/i);
  });

  it('still takes the COLLAPSED path when no reason is named', async () => {
    // The four withheld refusals and today's entire server. This must keep
    // working unchanged, because the typed branch is not deployed.
    const t = transport([
      json({ detail: 'Request event history could not be verified' }, 503),
      json({ detail: 'Request event history could not be verified' }, 503),
      json({ detail: 'Request event history could not be verified' }, 503),
    ]);
    const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });
    expect(out.kind).toBe('history-unverifiable');
  });
});

describe('the disclosure boundary on last_sequence, mirrored client-side', () => {
  it('does NOT surface last_sequence on any reason but cursor_ahead_of_history', () => {
    // Phase 5 scoped this field to one reason deliberately: on the withheld
    // bucket it would leak a history LENGTH for a request that may not be
    // the caller's, which is the same oracle the four unnamed refusals exist
    // to avoid. They assert it server-side even if a future raise site
    // supplies it; this is the client half, because a boundary enforced at
    // one end only is enforced until someone changes the other end.
    //
    // Uncaught by every test above until this one: widening the extraction
    // to all reasons broke nothing, because no fixture supplied the field on
    // a different reason.
    const bodies = [
      { reason: 'identity_binding_changed', last_sequence: 999 },
      { reason: 'event_too_large', last_sequence: 999 },
      { reason: 'snapshot_changed', last_sequence: 999 },
    ];
    // Asserted through the real path rather than by reading the extractor.
    return Promise.all(
      bodies.map(async (body) => {
        const t = transport([json({ error: 'refused', retryable: false, ...body }, 503)]);
        const out = await recoverRequest('https://api.test', 'k', TARGET, { fetchImpl: t.fetch });
        expect(out.kind, body.reason).toBe('refused');
        if (out.kind !== 'refused') return;
        expect(out.lastSequence, `${body.reason} must not carry a history length`).toBeUndefined();
        expect(describeRecovery(out).detail ?? '', body.reason).not.toContain('999');
      }),
    );
  });
});
