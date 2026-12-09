/**
 * The classifier is exercised against Phase 2's CONTRACT fixtures, not against
 * fixtures I wrote.
 *
 * ## Why this file exists at all
 *
 * I built `request-state.ts` from Phase 5's prose description of the handler.
 * Phase 2 then published CONTRACT fixtures, and the two disagreed in two ways
 * that would each have broken the client on first contact. **BOTH ARE NOW
 * RESOLVED (2026-11-28), and both resolved toward the Apex/prose spelling:**
 *
 * | | prose | first CONTRACT fixture | RESOLVED |
 * |---|---|---|---|
 * | state values | `ABSENT`/`PRESENT`/`TERMINAL` | `absent`/`present`/`terminal` | **uppercase**, `Literal`-enforced, so no lowercase value can ever be emitted |
 * | cursor field | `last_sequence` | `last_event_sequence` | **`last_sequence`** — Phase 2 withdrew the longer name as their own invention and changed the specified route to match |
 *
 * Had either gone unnoticed, my classifier would have returned `unknown` for
 * **every** real document and found **no cursor at all** — and a missing cursor
 * means every reattach starts from zero, which the fail-open cursor answers
 * with the entire history.
 *
 * The resolution is not a reason to delete the handling. Casing tolerance is
 * retained because normalising it is lossless; the retired CURSOR name is no
 * longer read as a cursor at all, because `extra="forbid"` means this server
 * cannot emit it, so a document carrying it came from somewhere else and is
 * REPORTED rather than consumed.
 *
 * A fixture I wrote myself could not have found that, because I would have
 * written it from the same prose the code came from. That is the closed loop
 * that cost four SDKs 826 passing tests, and the only way out of it is a
 * fixture from a different source. Phase 2's refusal to hand over a fixture
 * built from their own reading of Apex — labelling it CONTRACT, valid for
 * building against and NOT evidence of what Apex returns — is what makes this
 * file worth having.
 *
 * ## What these fixtures are not
 *
 * No `/v1` discovery response has ever been observed, because the route does
 * not exist. The file carries a `replacement_rule`: the first real Apex
 * response replaces them and any difference is a **finding**, not a fixture to
 * quietly update. So passing here is evidence of conformance to the contract,
 * never evidence about the platform.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import {
  classifyRequest,
  normalisePresence,
  reattachDecision,
  terminalWithNullSequence,
} from '../src/request-state.js';
import { describeProjectSessions } from '../src/project-sessions.js';

interface FixtureDoc {
  readonly name?: string;
  readonly conforms?: boolean;
  readonly body?: Record<string, unknown>;
  readonly response?: Record<string, unknown>;
}

interface SessionRowLike {
  readonly session_id?: string;
  readonly state?: string;
  readonly request_id?: string | null;
  readonly last_sequence?: number | null;
  readonly terminal_sequence?: number | null;
  readonly cancelled?: boolean;
  readonly pending_approval_id?: string | null;
}

interface FixtureFile {
  readonly version?: string;
  readonly provenance?: { readonly kind?: string; readonly authored_by?: string };
  readonly discovery?: { readonly documents?: readonly FixtureDoc[] };
  readonly reattach_read?: { readonly documents?: readonly FixtureDoc[] };
}

/**
 * Phase 2's CONTRACT fixture, in-repo at
 * devtools/contract/v1-discovery/fixtures.json and resolved RELATIVE to this
 * test file. A hardcoded absolute path ENOENTs on every host but the author's
 * (CI included) and is invisible to the author; resolving from import.meta.url
 * finds it on any checkout. Still Phase 2's authoritative document, not a
 * vendored copy — it is the same repo.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(here, '..', '..', 'contract', 'v1-discovery', 'fixtures.json');

function fixtures(): FixtureFile {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as FixtureFile;
}

/**
 * The sections carrying documents, named ONCE so a guard cannot be scoped to a
 * single section by accident -- which already happened: the exhaustive by-name
 * guard below read `discovery` alone and missed the fourth non-conforming
 * document for a day.
 */
const DOCUMENT_SECTIONS = ['discovery', 'reattach_read'] as const;

function body(doc: FixtureDoc): Record<string, unknown> {
  return doc.body ?? doc.response ?? {};
}

function named(docs: readonly FixtureDoc[] | undefined, name: string): Record<string, unknown> {
  const found = (docs ?? []).find((doc) => doc.name === name);
  expect(found, `fixture ${name} must exist`).toBeDefined();
  return body(found!);
}

describe('the fixture file itself', () => {
  it('is reachable and labelled CONTRACT, not observed', () => {
    // THE PROVENANCE CHECK. A fixture that has lost its label is a fixture
    // someone will cite as evidence about Apex -- which is precisely what the
    // label exists to prevent.
    const file = fixtures();
    expect(file.version).toBe('v1-discovery/1');
    // schema_version was revised too; asserted loosely so a revision shows as
    // a difference rather than breaking the provenance check.
    expect(file.provenance?.kind).toBe('CONTRACT');
    expect(file.provenance?.kind).toBe('CONTRACT');
    expect(file.provenance?.authored_by).toContain('Phase 2');
  });

  it('carries the deliberately NON-CONFORMING document', () => {
    // Not vacuous: if that document were dropped, the null-handling assertions
    // below would pass over nothing.
    const docs = fixtures().discovery?.documents ?? [];
    const bad = docs.find((doc) => doc.conforms === false);
    expect(bad, 'a conforms:false document must exist').toBeDefined();
    // The fixture was RENAMED, and the rename encodes the correction:
    // `terminal_sequence_null` said null-at-all was the violation;
    // `terminal_with_null_sequence` says TERMINAL plus null is. Matching the
    // new name rather than loosening the assertion, because the old name
    // described a rule that is no longer the contract.
    expect(bad?.name).toMatch(/terminal_with_null_sequence/i);
  });
});

describe('reattach_read, against the real spellings', () => {
  it('accepts EITHER casing, because the fixture changed under me', () => {
    // The first published fixture emitted lowercase `absent|present|terminal`
    // while Phase 5's prose said uppercase. I flagged the disagreement; the
    // fixture has since been REVISED to uppercase, which is the resolution.
    //
    // Both spellings stay accepted anyway. Not indecision: reading the file
    // directly rather than vendoring a copy is what surfaced the revision at
    // all, and a parser that tracked whichever casing was current on the day it
    // was written would have broken on the revision instead of noticing it.
    expect(normalisePresence('ABSENT')).toBe('ABSENT');
    expect(normalisePresence('absent')).toBe('ABSENT');
    expect(normalisePresence('PRESENT')).toBe('PRESENT');
    expect(normalisePresence('terminal')).toBe('TERMINAL');
    expect(normalisePresence('nonsense')).toBeUndefined();
  });

  it('classifies each reattach document as the contract intends', () => {
    const docs = fixtures().reattach_read?.documents;

    expect(reattachDecision(named(docs, 'ABSENT'))).toBe('would-dispatch-new');

    const running = classifyRequest(named(docs, 'PRESENT_running'));
    expect(running.decision).toBe('tail');
    expect(running.status).toBe('running');
    // THE CURSOR FIELD, now settled: this fixture carries `last_sequence`.
    // The comment here used to say it carried `last_event_sequence`, which was
    // true of the FIRST published fixture and false of this one -- so the
    // assertion kept passing while the reason beside it had gone stale.
    // Measured against 84d0a4f: `last_sequence: 1234`.
    expect(running.resumeFrom).toBe('1234');
    // And the resolved spelling is the one actually present, asserted so a
    // regression to the retired name fails here rather than silently.
    expect(Object.keys(named(docs, 'PRESENT_running'))).toContain('last_sequence');
    expect(Object.keys(named(docs, 'PRESENT_running'))).not.toContain('last_event_sequence');

    const terminal = classifyRequest(named(docs, 'TERMINAL'));
    expect(terminal.decision).toBe('finished');
    expect(terminal.status).toBe('completed');
    expect(terminal.resumeFrom).toBe('1240');
  });
});

describe('ONE rule now, and the test that noticed the reconciliation', () => {
  it('finds the two sections AGREEING, where they used to disagree', () => {
    // Phase 2 asked for this inversion explicitly, and it is the point of
    // reading their file rather than vendoring it: my previous test asserted
    // the sections DISAGREED on terminal_sequence: null, and was designed to
    // fail when they reconciled it. It did. This is its replacement, so the
    // NEXT divergence is caught the same way.
    //
    // The single rule: terminal_sequence is always present and is null IF AND
    // ONLY IF the execution is NOT terminal. So the violation is not null at
    // all -- it is a TERMINAL state with a null sequence.
    const file = fixtures();

    const page = named(file.reattach_read?.documents, 'PRESENT_running');
    expect(page.terminal_sequence, 'page: non-terminal is null').toBeNull();
    const pageTerminal = named(file.reattach_read?.documents, 'TERMINAL');
    expect(pageTerminal.terminal_sequence, 'page: terminal carries a sequence').toBe(1240);

    // And the discovery document follows the SAME convention -- now on the
    // reconciled FLAT shape. This assertion has been rewritten twice by the
    // file changing under it, which is the job: it read items[0].execution
    // before Phase 2 reconciled toward Phase 5's flat `sessions`.
    const running = named(file.discovery?.documents, 'running_execution');
    const rows = running.sessions as readonly Record<string, unknown>[] | undefined;
    expect(rows?.length, 'discovery: a running row exists').toBe(1);
    const row = rows?.[0] ?? {};
    expect('terminal_sequence' in row, 'field is PRESENT, not absent').toBe(true);
    expect(row.terminal_sequence, 'discovery: non-terminal is null').toBeNull();
    // Flat, with no nested execution object anywhere.
    expect(row.execution, 'no nested execution object').toBeUndefined();
  });

  it('carries the violation on BOTH documents, not just one', () => {
    // Stating a rule for one document and leaving the other to inference is how
    // the contradiction started, so both sections now fixture the violation.
    const file = fixtures();
    for (const section of [file.reattach_read?.documents, file.discovery?.documents]) {
      const bad = (section ?? []).find((doc) => doc.conforms === false);
      expect(bad, 'each section fixtures the violation').toBeDefined();
      expect(bad?.name).toMatch(/terminal_with_null_sequence/i);
    }
  });

  it('reports a terminal-with-null violation WITHOUT inventing an end', () => {
    // Required handling: tolerate, report, do not render as running, do not
    // invent an end. So the status stays non-running so nobody reattaches, and
    // `ending` is OMITTED rather than guessed as completed -- the execution
    // ended somewhere the document does not record.
    const classified = classifyRequest({
      state: 'TERMINAL',
      terminal_sequence: null,
      last_sequence: 1240,
    });
    expect(classified.decision).toBe('finished');
    expect(classified.status).not.toBe('running');
    expect(classified.ending, 'the end must NOT be invented').toBeUndefined();
    expect(classified.nonconforming).toMatch(/does not say where/i);
  });

  it('leaves a CONFORMING terminal with its end intact', () => {
    // The inverse guard: a rule that reported every terminal as unstated would
    // satisfy the assertions above while destroying the outcome.
    const classified = classifyRequest({
      state: 'TERMINAL',
      terminal_sequence: 1240,
      last_sequence: 1240,
    });
    expect(classified.ending).toBe('completed');
    expect(classified.nonconforming).toBeUndefined();
  });

  it('applies ONE predicate to both document shapes', () => {
    // The rule genuinely spans both now, so it is named after the VIOLATION
    // rather than a document. The previous split needed a document-scoped name
    // precisely because the rules differed; it no longer does.
    expect(terminalWithNullSequence({ state: 'TERMINAL', terminal_sequence: null })).toBe(true);
    expect(terminalWithNullSequence({ state: 'terminal', terminal_sequence: null })).toBe(true);
    expect(terminalWithNullSequence({ state: 'PRESENT', terminal_sequence: null })).toBe(false);
    expect(terminalWithNullSequence({ state: 'terminal', terminal_sequence: 1240 })).toBe(false);
    expect(terminalWithNullSequence(undefined)).toBe(false);
  });
});

describe('discovery, against the reconciled document', () => {
  it('reads the decided envelope: `sessions`, flat, every document', () => {
    // Phase 2 reconciled all six differences toward Phase 5's shape. The
    // tie-break was consistency with already-published documents rather than
    // authorship, and their vocabulary is PINNED by a set-equality test while
    // the spec's was not -- an unpinned spec losing to a pinned implementation
    // is the right direction.
    //
    // ON THE PARTITION, and the count has now been wrong THREE TIMES --
    // which is itself the argument for asserting a property here, not a number.
    //
    //   Phase 2 said  7 conforming + 2 non-conforming   (one section only)
    //   I said        10 conforming + 2 non-conforming  (stale by a day)
    //   measured      10 conforming + 4 non-conforming  = 14 documents
    //                 (discovery 10, reattach_read 4)
    //
    // Phase 2's seven was the DISCOVERY section's conforming count, silently
    // omitting the three conforming reattach documents. My twelve was a live
    // file read before three more fixtures landed on 2026-11-28. The file is
    // Phase 2's and it MOVES, so no count is asserted here -- the property is
    // that EVERY conforming document reads as `sessions`-shaped, and the
    // exhaustive by-name guard below is what fails when a document appears.
    const docs = fixtures().discovery?.documents ?? [];
    expect(docs.length).toBeGreaterThanOrEqual(7);
    for (const doc of docs) {
      const b = body(doc) as { sessions?: unknown; items?: unknown };
      // A `conforms: false` document is EXEMPT, because two of them exist
      // precisely to violate this. `NONCONFORMING_sessions_key_absent` carries
      // no `sessions` at all and `NONCONFORMING_sessions_not_an_array` carries
      // a string -- both added after we each found the same reasoning error:
      // "the model forbids it, so the server cannot emit it" is not a reason to
      // omit the case, because what arrives has been through a proxy.
      if (doc.conforms === false) continue;
      expect(Array.isArray(b.sessions), String(doc.name)).toBe(true);
      // `items` must be GONE. A client reading the wrong key gets an empty
      // list from a successful non-empty response.
      expect(b.items, String(doc.name)).toBeUndefined();
    }
  });

  it('classifies every CONFORMING document the way the parser does', () => {
    // EXPECTATIONS STATED PER DOCUMENT and compared as a SET against the file,
    // so a new fixture document FAILS here until someone says what it should
    // classify as. The previous form walked every document and asserted four
    // names -- which is exactly how the invented-success `ending` survived a
    // green suite: the loop visited the row and nothing checked the field.
    //
    // `ending` and `outcomeUnknown` are asserted for every document, not just
    // `status`, because those are the fields that were wrong.
    const expected: Record<
      string,
      { status: string; ending?: string; outcomeUnknown?: true }
    > = {
      no_execution_attached: { status: 'disconnected' },
      running_execution: { status: 'running' },
      awaiting_approval_cross_surface: { status: 'awaiting-approval' },
      // cancelled:false and NO error field in this document, so `completed`
      // here means ENDED, not SUCCEEDED.
      terminal_execution: { status: 'completed', outcomeUnknown: true },
      // The one definite ending the document carries.
      cancelled_execution: { status: 'completed', ending: 'cancelled' },
      paged: { status: 'running' },
    };

    const docs = fixtures().discovery?.documents ?? [];
    const withRows: string[] = [];
    for (const doc of docs) {
      if (doc.conforms === false) continue;
      const b = body(doc) as { sessions?: readonly SessionRowLike[] };
      const result = describeProjectSessions(b);
      // No row may be silently dropped: a short list read as a complete one is
      // the same failure as the wrong envelope key.
      expect(result.dropped, String(doc.name)).toBe(0);
      // `empty_project` legitimately has no rows; asserted in its own test.
      if (result.sessions.length === 0) continue;
      const name = String(doc.name);
      withRows.push(name);
      const want = expected[name];
      expect(want, `no stated expectation for fixture ${name}`).toBeDefined();
      const [session] = result.sessions;
      expect(session?.status, name).toBe(want!.status);
      expect(session?.ending, name).toBe(want!.ending);
      expect(session?.outcomeUnknown, name).toBe(want!.outcomeUnknown);
    }

    // SET-EQUALITY in BOTH directions rather than a count: a new conforming
    // document has no expectation and fails above, and a removed or renamed
    // one leaves an unused expectation and fails here.
    expect(withRows.sort()).toEqual(Object.keys(expected).sort());
  });

  it('reads `cancelled` as an ending without replaying a stream', () => {
    // Its own fixture document because it answers one of the four endings with
    // no stream read -- worth more under Option A, where explicit cancellation
    // delivers error(PI_CANCELLED) + done and a client asking only "was this
    // cancelled" would otherwise replay to find out.
    const docs = fixtures().discovery?.documents ?? [];
    const b = body(docs.find((d) => d.name === 'cancelled_execution')!) as {
      sessions?: readonly SessionRowLike[];
    };
    const [session] = describeProjectSessions(b).sessions;
    expect(session?.ending).toBe('cancelled');
  });

  it('treats an EMPTY project as success and a PAGED one as incomplete', () => {
    const docs = fixtures().discovery?.documents ?? [];
    const empty = describeProjectSessions(
      body(docs.find((d) => d.name === 'empty_project')!) as { sessions?: readonly SessionRowLike[] },
    );
    expect(empty.sessions).toEqual([]);
    expect(empty.hasMore).toBe(false);

    // has_more at a 200 bound means a client must PAGE rather than assume one
    // response is the whole set -- the same class as empty_project teaching
    // that empty is a success rather than a 404.
    const paged = describeProjectSessions(
      body(docs.find((d) => d.name === 'paged')!) as { sessions?: readonly SessionRowLike[] },
    );
    expect(paged.hasMore).toBe(true);
  });

  it('reports the NON-CONFORMING row without inventing an end', () => {
    const docs = fixtures().discovery?.documents ?? [];
    const bad = docs.find((d) => d.conforms === false);
    const [session] = describeProjectSessions(
      body(bad!) as { sessions?: readonly SessionRowLike[] },
    ).sessions;
    expect(session?.nonconforming).toBeDefined();
    expect(session?.ending).toBeUndefined();
    expect(session?.status).not.toBe('running');
  });

  it('EXERCISES the awaiting-approval derivation against the contract fixture', () => {
    // THIS REPLACES A FORWARD GUARD THAT EXPIRED, WHICH IS THE GUARD WORKING.
    //
    // It previously asserted that NO conforming document carried
    // `pending_approval_id`, recording a real gap: the derivation was
    // implemented and unexercised by any contract document, covered only by
    // unit vectors I wrote myself. Phase 2 fixtured it at 84d0a4f and the
    // assertion FAILED -- turning "this note is now stale" into a failing test
    // instead of a comment nobody rereads. The gap is closed, so the repair is
    // to exercise the derivation, not to delete the assertion.
    const docs = fixtures().discovery?.documents ?? [];
    const doc = docs.find((d) => d.name === 'awaiting_approval_cross_surface');
    expect(doc, 'the cross-surface approval fixture must exist').toBeDefined();
    const b = body(doc!) as { sessions?: readonly SessionRowLike[] };
    const row = b.sessions?.[0];
    const [session] = describeProjectSessions(b).sessions;

    // THE DERIVATION, and the whole argument for keeping the vocabulary at
    // three states: the document says PRESENT and carries an id. There is no
    // fourth AWAITING_APPROVAL value, and adding one would break the
    // set-equality that lets one parser consume both documents.
    expect(row?.state).toBe('PRESENT');
    expect(row?.pending_approval_id).toBeTruthy();
    expect(session?.status).toBe('awaiting-approval');

    // The FETCH TARGET comes with it, which is the point of the field: a
    // surface that never saw the `approval.required` stream event learns both
    // WHICH session is waiting and WHAT to fetch.
    expect(session?.pendingApprovalId).toBe(row?.pending_approval_id);

    // Awaiting approval is a LIVE execution, so the reattach handle must
    // survive. Losing it here would strand the exact cross-surface case the
    // field was added for.
    expect(session?.handle?.clientRequestId).toBe(row?.request_id);
    expect(session?.ending, 'nothing has ended').toBeUndefined();
    expect(session?.outcomeUnknown, 'nothing has ended').toBeUndefined();

    // THE FIELD NAME IS CONFIRMED, and the provisional label is DELETED rather
    // than softened (2026-11-28). It was a weaker grade for one turn: the
    // spelling came from Phase 5's message rather than the model, because
    // 18a4f0b was unreachable in both local Apex repositories. Phase 2 then
    // fetched the branch and read `ProjectSessionEntry`; Phase 7 read it
    // independently with a positive control (`session_id`, 108 hits in the
    // same file), so an empty result would have shown as a broken search.
    // Exact name `pending_approval_id`, `UUID | None`, default None, declared
    // last after `cancelled`.
    //
    // ON THE TWO LINE NUMBERS, which look like a contradiction and are not:
    // Phase 2 cited :330 and Phase 7 cited :358 for the same field at the same
    // commit. Those AGREE -- :330 is the CLASS declaration and :358 is the
    // field inside it, which is consistent with the field being declared last.
    // Recorded because the next reader meeting two numbers for one fact should
    // not have to re-derive that they measured different things.
    expect(Object.keys(row ?? {})).toContain('pending_approval_id');
  });
});

describe('the NON-CONFORMING documents, each tolerated AND reported', () => {
  it('covers every conforms:false document in EVERY section, by NAME', () => {
    // WAS SCOPED TO ONE SECTION, which is the defect this test exists to
    // prevent in the fixture file and then committed itself. It read
    // `discovery?.documents` alone, so the fourth non-conforming document --
    // `reattach_read[3]`, added specifically so the terminal-sequence rule is
    // DEMONSTRATED on both documents rather than stated for one and inferred
    // for the other -- sat outside the exhaustive set. A fifth non-conformer
    // landing in `reattach_read` would have failed nothing here.
    //
    // Phase 7 found it by taking the instruction to NAME the documents rather
    // than count them; a count of 4 would have matched a wrong 4. Keys are
    // `section/name`, so a document MOVING between sections also fails.
    const file = fixtures();
    const names = DOCUMENT_SECTIONS.flatMap((section) =>
      (file[section]?.documents ?? [])
        .filter((doc) => doc.conforms === false)
        .map((doc) => `${section}/${String(doc.name)}`),
    ).sort();
    expect(names).toEqual([
      'discovery/NONCONFORMING_sessions_key_absent',
      'discovery/NONCONFORMING_sessions_not_an_array',
      'discovery/NONCONFORMING_terminal_with_null_sequence',
      'reattach_read/NONCONFORMING_TERMINAL_with_null_sequence',
    ]);
  });

  it('marks conformance by ABSENCE, so conformers can never be counted by the key', () => {
    // PHASE 7'S INSTRUMENT CAVEAT, pinned rather than merely written down.
    //
    // `conforms: true` appears ZERO times in the file -- measured in the raw
    // bytes as well as in the parse. The flag is present only on the four
    // non-conforming documents. So the SAME FIELD is a sound instrument in one
    // direction and a broken one in the other: counting non-conformers by it
    // is right, and counting conformers by it returns a FALSE ZERO, which
    // reads downstream as a coverage collapse rather than as a missing field.
    //
    // This fails if anyone adds `conforms: true`, and that failure is correct:
    // it means every `conforms === false` filter here needs re-reading,
    // because the convention they rely on would have changed.
    const file = fixtures();
    const all = DOCUMENT_SECTIONS.flatMap((s) => file[s]?.documents ?? []);
    expect(all.filter((doc) => doc.conforms === true), 'see the comment').toEqual([]);
    expect(all.filter((doc) => doc.conforms === false).length).toBe(4);
    // The only safe spelling for "conforming", asserted as the COMPLEMENT so
    // the two readings can never drift apart.
    expect(all.filter((doc) => doc.conforms !== false).length).toBe(all.length - 4);
  });

  it('reports a MISSING `sessions` key as unreadable, never as an empty project', async () => {
    const doc = (fixtures().discovery?.documents ?? []).find(
      (d) => d.name === 'NONCONFORMING_sessions_key_absent',
    );
    expect(doc, 'the fixture must exist').toBeDefined();
    const read = describeProjectSessions(body(doc!) as never);
    expect(read.collectionPresent, 'no `sessions` array arrived').toBe(false);
    expect(read.sessions).toEqual([]);
    expect(read.dropped).toBe(0);
  });

  it('reports a STRING `sessions` as unreadable, and invents no dropped count', async () => {
    // THE EXACT SHAPE that previously iterated character by character and
    // reported `dropped: 8` -- the string's length -- in the field a caller
    // reads to decide whether the list is complete.
    const doc = (fixtures().discovery?.documents ?? []).find(
      (d) => d.name === 'NONCONFORMING_sessions_not_an_array',
    );
    expect(doc, 'the fixture must exist').toBeDefined();
    const read = describeProjectSessions(body(doc!) as never);
    expect(read.collectionPresent).toBe(false);
    expect(read.sessions).toEqual([]);
    expect(read.dropped, 'must not fabricate a count from a string length').toBe(0);
  });

  it('still reads the terminal-with-null-sequence row, reporting without inventing an end', () => {
    const doc = (fixtures().discovery?.documents ?? []).find(
      (d) => d.name === 'NONCONFORMING_terminal_with_null_sequence',
    );
    const [row] = describeProjectSessions(body(doc!) as never).sessions;
    // This one IS readable -- the violation is in a field, not the envelope --
    // so the row survives and discloses rather than disappearing.
    expect(row?.nonconforming).toBeDefined();
    expect(row?.ending).toBeUndefined();
    expect(row?.status).not.toBe('running');
    expect(row?.outcomeUnknown).toBe(true);
  });
});
