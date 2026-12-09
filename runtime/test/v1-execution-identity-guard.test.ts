/**
 * A dormant guard for the `/v1` execution identity, armed for the day a
 * transport lands.
 *
 * ## The measured contract this protects
 *
 * Phase 5 read this out of the Apex handler rather than inferring it, and it
 * decides a client design that cannot be retrofitted:
 *
 * ```
 * eventium_apex/api/v1.py:304    client_request_id: UUID    <- ChatBody, REQUIRED, no default
 * eventium_apex/api/v1.py:883    request_id = body.client_request_id
 * ```
 *
 * 1. **The CLIENT mints it.** Required, no default, no `Field(default_factory)`.
 *    Omit it and the POST is rejected at validation, so a client cannot let the
 *    server choose.
 * 2. **The server ADOPTS it verbatim.** There is no translation layer and no
 *    server-side id, so the id this client mints *is* the execution identity:
 *    what the events read takes, what discovery returns, and what a reconnect
 *    POST must repeat. **Capturing an id from the first stream event is not an
 *    option** — that event is already keyed by the id we sent.
 * 3. Therefore it must be **persisted BEFORE the POST goes out.** Minting it
 *    after a successful response loses exactly the case the owner's
 *    requirement 2 is about: the client dying between send and first event.
 *
 * And the failure mode if this is got wrong is silent. An unknown
 * `client_request_id` makes the reconnect POST **dispatch a fresh execution**
 * rather than tail — `register_request` returns True for an id it has not seen
 * — so a reconnect with a lost or regenerated id does not fail loudly, it
 * starts a second run.
 *
 * ## Why a guard instead of code
 *
 * There is no `/v1` execution transport in this client today, so there is
 * nothing to mint an id for, and writing the persistence now would add a field
 * that nothing writes and nothing reads. That is the defect this suite spent
 * the day correcting, at a smaller size.
 *
 * So this guard is **deliberately dormant**: it asserts the current state, and
 * it FAILS the moment a new `/v1` path literal appears without the durable
 * identity beside it. A comment saying "remember to mint an id" stops applying
 * silently; a guard keyed on its own precondition turns "this note now matters"
 * into a failing test.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const PACKAGES = [
  path.resolve(import.meta.dirname ?? '.', '..', 'src'),
  path.resolve(import.meta.dirname ?? '.', '..', '..', 'cli', 'src'),
  path.resolve(import.meta.dirname ?? '.', '..', '..', 'vscode', 'src'),
];

/** Every `.ts` file under the client packages. */
function sources(): { file: string; code: string }[] {
  const out: { file: string; code: string }[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts')) continue;
      const raw = readFileSync(full, 'utf8');
      // Comments stripped: this file and several modules DISCUSS `/v1` paths at
      // length, and a guard on code must read code. Without this the prose
      // about the contract would register as an implementation of it.
      out.push({
        file: full,
        code: raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, ''),
      });
    }
  };
  for (const pkg of PACKAGES) walk(pkg);
  return out;
}

/**
 * Code with comments AND quoted string contents removed.
 *
 * Needed because the diagnostic in `execution-view.ts` reads
 * `'...needs both a session id and a client_request_id: '` -- so a regex for
 * `client_request_id\s*:`, meant to find an object key, matched PROSE INSIDE A
 * STRING and reported an implementation that does not exist.
 *
 * Same error shape as a guard that scanned a module's own docstring for the
 * words it was forbidding: **a guard on code must read code**, and a string
 * literal is data. Single and double quotes only -- template literals keep
 * their contents, because a real field access could legitimately sit inside a
 * `${...}` interpolation and stripping it would hide the thing being looked
 * for.
 */
function stripStringsAndComments(code: string): string {
  return code
    .replace(/'(?:[^'\\\\\n]|\\\\.)*'/g, "''")
    .replace(/"(?:[^"\\\\\n]|\\\\.)*"/g, '""');
}

/**
 * Every `/v1` mention this client is KNOWN to contain, and why each is safe.
 *
 * An entry is a claim that this mention starts no execution. Two of the three
 * are English PROSE inside user-facing advice strings, not paths at all --
 * recorded as such rather than excluded by a cleverer regex, because a reader
 * should be able to see what the guard chose to ignore.
 */
const KNOWN_V1_MENTIONS: {
  file: string;
  path: string;
  /** False for prose inside a message string, which is not a route at all. */
  isPath: boolean;
  /** For a real path: the HTTP method. See the create-if-absent note below. */
  method?: 'GET' | 'POST';
  /**
   * Required for a POST, and a POST only.
   *
   * The rule is not "no POSTs" -- it is that **a POST may create**, so one must
   * arrive with an explicit statement that this particular one does not, and a
   * reason a reader can check. Declaring it is the forcing function; the
   * assertion below refuses a POST without it.
   */
  createsNothing?: true;
  why: string;
}[] = [
  {
    file: 'project-sessions.ts',
    path: '/v1/projects/',
    isPath: true,
    method: 'GET',
    why: 'session discovery: read-only, Cache-Control no-store, dispatches nothing',
  },
  {
    file: 'session-events.ts',
    path: '/v1/sessions/',
    isPath: true,
    method: 'GET',
    why:
      'durable event replay from a Last-Event-ID cursor. Deployed and proxied in ' +
      '13c02c4. Requirement 4 asks for replay WITHOUT starting duplicate ' +
      'execution, and a GET is what guarantees that: it cannot have ' +
      'create-if-absent semantics, so replay is safe from a client with no ' +
      'execution transport.',
  },
  {
    file: 'cancel-request.ts',
    path: '/v1/requests/',
    isPath: true,
    method: 'POST',
    createsNothing: true,
    why:
      'explicit cancellation: the ONE write this client makes on /v1, and a user ' +
      'stopping their own work. Deployed in 13c02c4. `_bound_request` is ' +
      'lookup-plus-authorize, so a caller can only cancel an execution they hold. ' +
      'It creates nothing: there is no create-if-absent path on a cancel, which is ' +
      'why a POST is acceptable here and would not be on a discovery read.',
  },
  {
    file: 'reattach.ts',
    path: '/v1/projects/',
    // PROSE, not a path this module issues. It quotes the route in a
    // user-facing message so a developer told "all three ids are required"
    // can see why; the request itself is made by request-recovery.ts, whose
    // entry carries the contract reasoning and the GET guarantee. I first
    // declared this `isPath: true, method: GET` and the guard rejected it --
    // correctly, because a GET-path module must contain the verb and this one
    // issues nothing.
    isPath: false,
    why:
      'PROSE in a user-facing message naming the route, not a path this module issues.',
  },
  {
    file: 'request-recovery.ts',
    path: '/v1/projects/',
    isPath: true,
    method: 'GET',
    why:
      'requirement 1, reattach to one exact execution. The handler at ' +
      'f3c9cab:eventium_apex/api/v1.py (exact_request_events) states the property in ' +
      'its own docstring -- "Return one exact request persisted sequence without ' +
      'redispatching it" -- and the GET is what guarantees it: no create-if-absent ' +
      'semantics, so it cannot dispatch even when the request id is wrong. The POST ' +
      'alternative (re-posting the same client_request_id) dispatches precisely then. ' +
      'Paged on after_sequence, which the server caps at 10000, so a long history ' +
      'reports INCOMPLETE rather than looping or being refused 422.',
  },
  {
    file: 'session-approvals.ts',
    path: '/v1/approvals',
    isPath: true,
    method: 'GET',
    why:
      'approval recovery: a read of what is waiting on a human for one session. ' +
      'Deployed in 13c02c4. The sibling POST /approvals/{id}/decision is an ' +
      'authorization write behind an interactive-authority gate and is deliberately ' +
      'NOT implemented here -- reading what is pending is the recovery half of the ' +
      'requirement; deciding is a separate operation with its own authority.',
  },
  {
    file: 'advice.ts',
    path: '/v1/',
    isPath: false,
    why: 'PROSE in a user-facing advice string ("the /v1/ session API require..."), not a path',
  },
  {
    file: 'doctor.ts',
    path: '/v1/',
    isPath: false,
    why: 'PROSE in a user-facing advice string, not a path',
  },
];

/**
 * Every `/v1/...` mention in comment-stripped code.
 *
 * DELIBERATELY UNANCHORED, and the first version of this was not.
 *
 * It required a quote immediately before `/v1`, which found **zero** -- because
 * the one real path in this client is
 * `` `${baseUrl}/v1/projects/${projectId}/sessions` ``, where the backtick sits
 * before `${baseUrl}` and the path begins mid-template. The positive control
 * below caught it; without that control the main guard would have passed
 * vacuously and shipped an instrument that could never fire.
 */
function v1Mentions(): { path: string; file: string }[] {
  const found: { path: string; file: string }[] = [];
  for (const { file, code } of sources()) {
    for (const match of code.matchAll(/\/v1\/[A-Za-z0-9_\-/.]*/g)) {
      found.push({ path: match[0], file });
    }
  }
  return found;
}

describe('the /v1 execution identity guard', () => {
  it('can actually find a /v1 path, so a zero result is a reading', () => {
    // THE POSITIVE CONTROL, and it is not optional. Every assertion below is
    // about an ABSENCE, and an absence measured by a scanner that finds nothing
    // is indistinguishable from a broken scanner. The discovery route added
    // today is the known-present target.
    const literals = v1Mentions();
    expect(literals.length, 'the scanner must find the discovery route').toBeGreaterThan(0);
    expect(literals.some((entry) => entry.path.startsWith('/v1/projects/'))).toBe(true);
    // All three known mentions, so a regex that silently narrows fails here.
    expect(literals.length).toBeGreaterThanOrEqual(3);
  });

  it('strips comments, so prose about /v1 is not read as an implementation', () => {
    // Not vacuous: several modules discuss these paths in detail, and this very
    // file quotes the handler. If comments were scanned, the guard would report
    // dozens of phantom /v1 usages and could never fire meaningfully.
    const discussing = sources().filter(({ code }) => code.includes('/v1/chat'));
    expect(discussing, 'no CODE references a /v1 chat path yet').toEqual([]);
  });

  it('finds NO /v1 path outside the known read-only set', () => {
    // THE GUARD. It is dormant today and fires the moment someone adds a `/v1`
    // path literal -- which, given the contract above, is overwhelmingly likely
    // to be the execution transport.
    //
    // Whoever trips this must do one of two things, deliberately: add the path
    // to KNOWN_V1_PATHS with a reason it starts no execution, or implement the
    // durable execution identity before the POST and satisfy the test below.
    const unknown = v1Mentions()
      .filter(
        (entry) =>
          !KNOWN_V1_MENTIONS.some(
            (known) => path.basename(entry.file) === known.file && entry.path.startsWith(known.path),
          ),
      )
      .map((entry) => `${entry.path} in ${path.basename(entry.file)}`);
    expect(
      [...new Set(unknown)],
      'a new /v1 path appeared: see this file for what the execution identity requires',
    ).toEqual([]);
  });

  it('records EXACTLY where client_request_id appears, which is not nowhere', () => {
    // CORRECTED, and the correction matters because I had reported the looser
    // claim to two peers and one of them published it.
    //
    // I said "10 occurrences, EVERY ONE a comment". Measured properly: **11**
    // occurrences, of which **9** are comments and **2** are in code -- both
    // fragments of a single error-message string in `execution-view.ts`, which
    // NAMES the field to explain why a handle needs it.
    //
    // The substance is unchanged and is now better supported: nothing mints,
    // sends or reads the id. But "every one a comment" was false, and a
    // diagnostic string is code even though it reads like prose. So the test
    // pins the two it IS allowed to appear in rather than asserting zero.
    const inCode = sources().filter(({ code }) => code.includes('client_request_id'));
    // The files allowed to NAME the field, each because it explains to a
    // developer why a reattach handle needs one. LISTED rather than counted, so
    // a new file naming it must be considered rather than absorbed -- this
    // guard already caught `handle-transfer.ts` the moment it was added.
    expect(inCode.map(({ file }) => path.basename(file)).sort()).toEqual([
      'execution-view.ts',
      'handle-transfer.ts',
      // ADDED 2026-11-29 and considered rather than absorbed, which is what
      // this list is for. The CLI help text for `eventium reattach` names the
      // field to explain the hazard it exists to avoid: a GET reads the
      // execution back, while re-posting the same client_request_id would
      // DISPATCH one. Naming it is the point of the sentence.
      //
      // I first added `reattach.ts` here, assuming the command that owns the
      // feature was the file naming the field. Measured: the command mentions
      // it only in a COMMENT, which this scan strips, and the occurrence is
      // in `help.ts`. The owner of a feature is not automatically the file
      // that trips a scan about it.
      'help.ts',
    ]);

    // THE PROPERTY, checked PER FILE: the name may appear in a diagnostic and
    // never as a wire field. An object key or a property access is what would
    // mean an implementation had arrived.
    //
    // Read with STRING CONTENTS STRIPPED, because these messages contain
    // `client_request_id: ` with a colon, and scanning raw code reported a wire
    // field that does not exist.
    for (const entry of inCode) {
      const name = path.basename(entry.file);
      const bare = stripStringsAndComments(entry.code);
      expect(bare, name).not.toMatch(/client_request_id\s*:/);
      expect(bare, name).not.toMatch(/\.client_request_id/);
      expect(bare, name).not.toMatch(/\[['"`]client_request_id['"`]\]/);
      // Positive control PER FILE: the string is there before stripping, so
      // each check is a reading rather than an empty scan.
      expect(entry.code, name).toContain('client_request_id');
    }
  });

  it('REQUIRES a durable mint-before-POST once client_request_id reaches code', () => {
    // The armed half. Today the antecedent is false and this passes without
    // asserting anything -- which is stated plainly rather than hidden, because
    // a conditional guard that looks like a passing check is how an unfired
    // arm gets counted as a verified one.
    // The antecedent is "the field is used as a WIRE FIELD", not "the string
    // appears" -- the diagnostic message above would otherwise arm this guard
    // permanently against a transport that does not exist.
    const usesIt = sources().filter(({ code }) => {
      const bare = stripStringsAndComments(code);
      return (
        /client_request_id\s*:/.test(bare) ||
        /\.client_request_id/.test(bare) ||
        /\[['"`]client_request_id['"`]\]/.test(bare)
      );
    });
    if (usesIt.length === 0) {
      // ANTECEDENT NOT MET. Nothing is verified here yet, stated plainly rather
      // than reported as a passing check.
      expect(usesIt).toEqual([]);
      return;
    }

    // Once it IS used, the identity must be minted and persisted somewhere that
    // survives the process, and it must happen before the request is sent.
    // Asserted as the existence of a named, searchable seam rather than a
    // specific implementation, so the design stays free.
    const all = sources();
    const mints = all.some(({ code }) => /mintExecutionId|newExecutionId|createExecutionId/.test(code));
    const persists = all.some(({ code }) =>
      /persistExecutionId|executionId.*(?:store|save|write)/i.test(code),
    );
    expect(mints, 'a /v1 execution id must be minted by a named function').toBe(true);
    expect(persists, 'the execution id must be persisted BEFORE the POST').toBe(true);
  });

  it('warns against deriving reconnect position from a clock', () => {
    // Phase 5: the position is `Last-Event-ID` against a per-request monotonic
    // SEQUENCE assigned by the server, and sequence 1 is always
    // `request.accepted`. Not a timestamp -- this host's wall clock was
    // measured stepping BACKWARD 42.7s inside one 75-second window, so a
    // clock-derived position would silently rewind.
    //
    // Guarded where it can be: no module that handles cursors may parse a date.
    for (const name of ['cursor.ts', 'request-state.ts', 'project-sessions.ts']) {
      const file = path.resolve(import.meta.dirname ?? '.', '..', 'src', name);
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*/g, '');
      expect(code, `${name} must not parse a timestamp`).not.toMatch(/Date\.parse|new Date\(/);
    }
  });
});

/**
 * CREATE-IF-ABSENT SEMANTICS ON A POST, and why this is a method rule.
 *
 * I endorsed a framing that was wrong and worth recording as such. I called the
 * reconnect hazard "a property of the ID rather than of the resume route" --
 * Phase 2 had written it, retracted it, and Phase 5 caught it. Verified here
 * independently at `b8a32cc:eventium_apex/api/v1.py:698`:
 *
 * ```py
 * @router.post("/projects/{project_id}/resume")
 * async def resume_project(project_id: UUID, request: Request, principal: Authenticated):
 *     session = await registry(request).create_session(principal, project_id)
 * ```
 *
 * **`resume` takes no id at all** and calls `create_session` unconditionally --
 * zero `request_id` mentions in the handler body, against five elsewhere in the
 * file, so the grep was sound.
 *
 * Why my wording was dangerous rather than merely imprecise: if the hazard is a
 * property of an id, a reader checks `resume` for an id, finds none, and
 * concludes **the hazard does not apply** -- when `resume` is the WORSE case,
 * because it always creates.
 *
 * The correct property is **create-if-absent semantics on a POST**, reached by
 * two different mechanisms: `chat/stream` by create-if-absent registration
 * keyed on a client-supplied id, `resume` by an unconditional create. **A POST
 * may create, so a POST named for discovery can create**, and no amount of
 * implementation care changes what the method permits.
 *
 * Which gives the rule this test enforces: **a GET cannot have create-if-absent
 * semantics, so discovery is safe BY METHOD rather than by discipline** -- and
 * "it starts nothing" becomes checkable in this client without reading an Apex
 * handler.
 *
 * And the general form, which is the part that generalises to operations nobody
 * has looked at yet: **a route's NAME is a claim about intent, its handler is
 * the behaviour, and the two are independent.** `resume` names an intent it
 * does not implement; `chat/stream` implements a creation its name does not
 * advertise. Same gap, opposite directions.
 */
describe('safe by METHOD, not by discipline', () => {
  it('declares a method for every known /v1 PATH', () => {
    const paths = KNOWN_V1_MENTIONS.filter((entry) => entry.isPath);
    expect(paths.length, 'the allowlist must contain at least one real path').toBeGreaterThan(0);
    for (const entry of paths) {
      expect(['GET', 'POST'], `${entry.path} must declare its method`).toContain(entry.method);
    }
  });

  it('requires a POST to state explicitly that it CREATES NOTHING', () => {
    // THE RULE, and it is not "no POSTs" -- that would have been a rule I broke
    // the first time a legitimate write arrived, which is how a guard gets
    // weakened in a hurry instead of sharpened.
    //
    // A POST *may* create, so one must arrive with an explicit assertion that
    // this particular one does not, plus a reason. The declaration is the
    // forcing function: a developer adding a POST has to answer the question
    // rather than inherit a default.
    for (const entry of KNOWN_V1_MENTIONS.filter((e) => e.isPath && e.method === 'POST')) {
      expect(
        entry.createsNothing,
        `${entry.path} is a POST and must declare createsNothing with a reason`,
      ).toBe(true);
      // And the reason must actually address creation, not just be long.
      expect(
        /creates nothing|create-if-absent|no create/i.test(entry.why),
        `${entry.path}'s reason must say why it creates nothing`,
      ).toBe(true);
    }
  });

  it('keeps GET as the DEFAULT-SAFE method, with at least one GET path', () => {
    // Not vacuous: if every path became a POST the rule above would still pass
    // while the structural guarantee -- a GET cannot have create-if-absent
    // semantics -- would have been traded away entirely.
    const gets = KNOWN_V1_MENTIONS.filter((e) => e.isPath && e.method === 'GET');
    expect(gets.length, 'the reads must still be GETs').toBeGreaterThan(0);
  });

  it('uses no write verb in the module that holds a /v1 GET path', () => {
    // Scoped to GET-path modules by the filter below. A module holding a
    // declared POST is exempt BY DECLARATION, not by accident -- and its
    // createsNothing assertion is what earns the exemption.
    // The declaration above is a claim; this checks it against the code. Scoped
    // to modules holding a real /v1 path, because a module containing PROSE
    // about /v1 may legitimately POST to other surfaces.
    for (const entry of KNOWN_V1_MENTIONS.filter((e) => e.isPath && e.method === 'GET')) {
      const match = sources().find(({ file }) => path.basename(file) === entry.file);
      expect(match, `${entry.file} must exist`).toBeDefined();
      const code = stripStringsAndComments(match?.code ?? '');
      for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(code, `${entry.file} holds a /v1 GET path and must not ${verb}`).not.toContain(verb);
      }
      // Not vacuous -- and checked on the RAW source, not the stripped copy.
      //
      // **THIS LOOKS LIKE DUPLICATION AND IS NOT. DO NOT COLLAPSE IT.**
      //
      // `method: 'GET'` is itself a string literal, so the stripper that makes
      // the absence check sound removes the very token the presence check
      // needs. Absence of a write verb is a question about CODE; presence of
      // the GET declaration is a question about the TEXT. Two instruments for
      // the two halves of one assertion, and anyone who simplifies them to one
      // breaks whichever half they did not have in mind: strip for both and the
      // control goes vacuous; strip for neither and a comment mentioning POST
      // fails the guard.
      expect(match?.code).toContain('GET');
    }
  });

  it('does not rely on a route NAME to decide whether it creates', () => {
    // `resume` names an intent its handler does not implement. So nothing in
    // this client may treat a path's name as evidence about its behaviour --
    // no allowlist entry may be justified by the word in the path.
    for (const entry of KNOWN_V1_MENTIONS) {
      expect(
        entry.why.length,
        `${entry.file} must give a REASON, not rely on the path name`,
      ).toBeGreaterThan(20);
      expect(
        /^because it is called|^the name says/i.test(entry.why),
        'a reason may not be the route name',
      ).toBe(false);
    }
  });
});
