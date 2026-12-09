/**
 * Can every code the advice table answers actually happen?
 *
 * ## The direction nobody was asserting
 *
 * Phase 7's R1X-103 reads "Every mapped code is one the runtime emits; no
 * advice for codes that cannot occur" — MAPPED is a subset of EMITTED. The
 * test they passed it on asserts the CONVERSE: it walks
 * `AUTHORIZATION_REASON_CODES` and checks each one has advice, which is
 * EMITTED subset of MAPPED. An extra advice key cannot make that fail.
 *
 * Their row recorded the criterion as checked in both directions. It was one
 * direction twice, and the confidence of the claim is what stopped anyone
 * checking its orientation — the row was green and genuinely so, for a
 * property nobody had measured.
 *
 * This file is the missing direction. It exists because this runtime now
 * synthesises a code of its own, `ATLAS_ENTITLEMENT_UNSPECIFIED`, which the
 * server's reason vocabulary does not contain: the deployed build refuses
 * with `{"error": "Atlas access required"}` and no `reason`, so a client
 * limited to server-emitted reasons has nothing to say about the refusal the
 * owner actually hit.
 *
 * ## Why it reads the SOURCE rather than a hand-kept list
 *
 * The obvious version exports an `ADVISED_CODES` array beside the switch and
 * asserts against that. A list and a switch drift, and the test would then
 * assert a relation between the list and the allowlist while the switch does
 * whatever it likes — an assertion reading something other than its subject.
 *
 * So the `case` labels come out of `advice.ts` itself, and the extractor is
 * validated before anything is concluded from it. An extractor that returns
 * nothing makes every subset assertion below vacuously true, which is the
 * exact failure this file was written to catch one layer up.
 *
 * ## What the first run found, including a flaw in this instrument
 *
 * Two orphans, and they are different in kind:
 *
 *   NOT_AUTHENTICATED     genuinely produced, in `cli/src/context.ts:167`.
 *                         My first scan covered only `runtime/src`, and the
 *                         advice table serves all three packages. Scope was
 *                         wrong, so the scan was widened.
 *
 *   OAUTH_INVALID_GRANT   produced by `cli/src/auth.ts:321`, which builds
 *                         `OAUTH_${code.toUpperCase()}` from the server's
 *                         OAuth error. A LITERAL SCAN CANNOT SEE A
 *                         TEMPLATE-BUILT CODE. That is a false-positive mode
 *                         in this test, not a defect in the client.
 *
 * The second is declared rather than silently excepted, and the declaration
 * carries its own guard: the test asserts the construction site still exists.
 * An allowlist that outlives its justification is an exception nothing
 * checks, which is the thing this file exists to prevent.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { AUTHORIZATION_REASON_CODES, CLIENT_SYNTHESISED_CODES } from '../src/errors.js';
import { authorizationAdvice } from '../src/advice.js';
import { GATEWAY_ERROR_CODES } from '../src/errors.js';

const RUNTIME_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const DEVTOOLS = path.resolve(RUNTIME_SRC, '..', '..');
const ADVICE = path.join(RUNTIME_SRC, 'advice.ts');

/**
 * All three packages, because the advice table is in the runtime and its
 * consumers raise codes of their own.
 *
 * A missing directory makes MORE codes look orphaned, not fewer, so absence
 * fails loudly rather than passing vacuously. That is the safe direction, and
 * it is asserted explicitly so the failure says why.
 */
const SCAN_ROOTS = [
  RUNTIME_SRC,
  path.join(DEVTOOLS, 'cli', 'src'),
  path.join(DEVTOOLS, 'vscode', 'src'),
];

/**
 * Codes assembled at runtime from a server-supplied fragment, which no scan
 * for a string literal can find. Each entry names its construction site, and
 * `the dynamic construction sites still exist` keeps that honest.
 */
const DYNAMIC_CODE_PREFIXES: ReadonlyArray<{
  prefix: string;
  file: string;
  template: string;
}> = [
  {
    prefix: 'OAUTH_',
    file: path.join(DEVTOOLS, 'cli', 'src', 'auth.ts'),
    // `OAUTH_${code.toUpperCase()}` — the OAuth error name, uppercased.
    template: 'OAUTH_${code.toUpperCase()}',
  },
];

/**
 * Codes the SERVER emits verbatim, which this client receives and never
 * constructs.
 *
 * READ FROM THE SOURCE TABLE, not kept here. The first version of this was a
 * hand-written list in this file — and `r1x-103-advice-reachability.test.ts`
 * already guards the same property with its own `SERVER_DERIVED` set built
 * from real tables. Two allowlists for one property drift, and the second
 * guard promptly failed on a code the first had been taught to excuse, which
 * is how the duplication announced itself.
 *
 * So the fact lives in `GATEWAY_ERROR_CODES` in `errors.ts`, both guards read
 * it, and neither can excuse a code the other rejects.
 */
const isServerEmitted = (code: string): boolean =>
  (GATEWAY_ERROR_CODES as readonly string[]).includes(code);

/** Every `case 'CODE':` label in the advice switch, read from the real file. */
function advisedCodes(): string[] {
  const source = readFileSync(ADVICE, 'utf8');
  const codes: string[] = [];
  // Written as a loop rather than `.map((m) => m[1])` because a match group
  // is `string | undefined` under strict TS, and the obvious fix is a `!`
  // assertion. Discarding an absent group explicitly is better here: if the
  // pattern ever stops capturing, this returns FEWER codes, and the
  // extractor-validation test below fails on the count rather than a `!`
  // quietly pushing `undefined` into a list the subset checks then pass over.
  for (const match of source.matchAll(/case '([A-Z0-9_]+)':/g)) {
    const code = match[1];
    if (code) codes.push(code);
  }
  return codes;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/**
 * Does anything OUTSIDE the advice table name this code?
 *
 * The operational form of "the runtime emits it". A code appearing only in
 * `advice.ts` has nothing that can produce it, so the advice is dead and the
 * criterion is violated. Deliberately not a taxonomy of where codes come
 * from: they arrive from the server's `reason`, from status mapping, from the
 * documented Apex envelope and from local failures, and an invented
 * classification would be a rubber stamp rather than a measurement.
 */
/**
 * Source with comments removed.
 *
 * THE SCAN BELOW USED TO READ RAW TEXT, and a mention in a COMMENT counted as
 * production. Found when `IDEMPOTENCY_KEY_REUSED` was added to the advice
 * table and this file passed: the only occurrence outside `advice.ts` was a
 * docblock in `gateway.ts` explaining what the gateway returns on replay.
 * Prose about a code is not a site that emits it, and a guard satisfied by
 * its own documentation measures nothing.
 *
 * Measured across all 21 advised codes and 100 source files, exactly one code
 * was passing this way, so the weakness was real and narrow.
 */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function producedOutsideAdvice(code: string): string[] {
  const where: string[] = [];
  for (const root of SCAN_ROOTS) {
    if (!existsSync(root)) continue;
    for (const file of sourceFiles(root)) {
      if (file === ADVICE) continue;
      if (withoutComments(readFileSync(file, 'utf8')).includes(code)) {
        where.push(path.relative(DEVTOOLS, file).replace(/\\/g, '/'));
      }
    }
  }
  return where;
}

const isDynamic = (code: string) =>
  DYNAMIC_CODE_PREFIXES.some(({ prefix }) => code.startsWith(prefix));

describe('the advice table answers only codes that can occur', () => {
  it('the extractor finds the cases it is meant to find', () => {
    // THE INSTRUMENT, VALIDATED FIRST. Every assertion below is a subset
    // check, and a subset check over nothing passes.
    const codes = advisedCodes();

    expect(codes.length).toBeGreaterThan(10);
    expect(codes).toContain('ATLAS_ENTITLEMENT_ABSENT');
    expect(codes).toContain('AUTHENTICATION_REQUIRED');
    // No duplicates: a switch with the same label twice has a dead branch.
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('scans every package that can raise a code', () => {
    // Named rather than assumed. The first version of this file scanned only
    // runtime/src and reported NOT_AUTHENTICATED as an orphan when
    // cli/src/context.ts raises it.
    for (const root of SCAN_ROOTS) {
      expect(existsSync(root), `missing source root ${root}`).toBe(true);
    }
    // And the scan must actually be reading files, or the orphan list below
    // is every advised code and the failure looks like a client defect.
    expect(producedOutsideAdvice('AUTHENTICATION_REQUIRED').length).toBeGreaterThan(0);
  });

  it('advises no code that nothing in the product can produce', () => {
    const orphans = advisedCodes()
      .filter((code) => !isDynamic(code))
      .filter((code) => !isServerEmitted(code))
      .filter((code) => producedOutsideAdvice(code).length === 0)
      .sort();

    expect(orphans).toEqual([]);
  });

  it('exempts as server-emitted ONLY codes this codebase never RAISES', () => {
    // The direction that keeps the table from becoming a dumping ground: if
    // the client raises the code itself, the exemption is wrong and the
    // ordinary check should cover it.
    //
    // DECLARING a code is not RAISING it. The first version of this asserted
    // no occurrence anywhere and promptly failed on `errors.ts` -- the file
    // holding the table that declares the code. So the declaring file is
    // allowed, and the occurrence there is then pinned to the declaration
    // itself, which is stricter than excusing the whole file.
    const DECLARING = 'runtime/src/errors.ts';
    const source = readFileSync(path.join(DEVTOOLS, 'runtime', 'src', 'errors.ts'), 'utf8');
    const declaration = source.slice(
      source.indexOf('export const GATEWAY_ERROR_CODES'),
      source.indexOf('/** Every `case'),
    );
    expect(declaration.length, 'the declaration block was not found').toBeGreaterThan(50);

    for (const code of GATEWAY_ERROR_CODES) {
      const elsewhere = producedOutsideAdvice(code).filter((file) => file !== DECLARING);
      expect(elsewhere, `${code} IS raised in this codebase, so it needs no exemption`).toEqual([]);
      expect(declaration, `${code} is not in the declaration block`).toContain(code);
    }
  });

  it('advises every gateway code, so the table is not a silent exemption list', () => {
    // A code in GATEWAY_ERROR_CODES that nothing advises would be excused
    // here and unexplained to a user — the table would be buying silence
    // rather than coverage.
    const advised = new Set(advisedCodes());
    for (const code of GATEWAY_ERROR_CODES) {
      expect(advised.has(code), `${code} is exempted but has no advice`).toBe(true);
    }
  });

  it('the dynamic construction sites still exist', () => {
    // The carve-out above is only honest while the template it describes is
    // real. If the dynamic construction were removed or renamed, every
    // `OAUTH_*` branch would become dead advice and the exemption would hide
    // exactly what this file measures.
    for (const { prefix, file, template } of DYNAMIC_CODE_PREFIXES) {
      expect(existsSync(file), `${prefix} construction site is gone: ${file}`).toBe(true);
      expect(readFileSync(file, 'utf8'), `${prefix} template changed`).toContain(template);
    }
  });

  it('exempts a prefix only where something is advised under it', () => {
    // A prefix carve-out that covers nothing is a hole kept open for no
    // reason, and it would silently admit a future orphan sharing the prefix.
    for (const { prefix } of DYNAMIC_CODE_PREFIXES) {
      expect(
        advisedCodes().some((code) => code.startsWith(prefix)),
        `nothing advised under ${prefix}`,
      ).toBe(true);
    }
  });

  it('declares every code it invents, rather than leaving it implicit', () => {
    // The synthesised codes must BE advised — a declaration for a code with
    // no advice is a list that has drifted from the thing it describes.
    for (const code of CLIENT_SYNTHESISED_CODES) {
      expect(advisedCodes(), code).toContain(code);
      expect(authorizationAdvice(code), code).not.toBeNull();
    }
  });

  it('lists only genuine inventions, not server vocabulary wearing the label', () => {
    // Keeps the declaration honest in the other direction. If a server reason
    // code were added to CLIENT_SYNTHESISED_CODES, the list would stop meaning
    // "the client invented this".
    const serverVocabulary = new Set(Object.values(AUTHORIZATION_REASON_CODES));

    for (const code of CLIENT_SYNTHESISED_CODES) {
      expect(serverVocabulary.has(code), `${code} is server vocabulary`).toBe(false);
    }
  });

  it('synthesises a code only where the server can be silent', () => {
    // The justification for the one entry, pinned so a future entry has to
    // meet it rather than inherit it. A silent server is the whole reason:
    // the deployed build sends `{"error": "Atlas access required"}` with no
    // reason field, and the advice must not guess which of three causes
    // applied — naming one would tell a fully entitled developer their
    // entitlement is absent on the strength of a failed lookup.
    const advice = authorizationAdvice('ATLAS_ENTITLEMENT_UNSPECIFIED')!;

    expect(advice).toMatch(/did not say which cause/);
    expect(advice).not.toMatch(/has no Eventium entitlement recorded/);
  });
});

/**
 * DIRECTION B — and the honest limit of what a test can assert here.
 *
 * Phase 7 measured the two directions at `bbe108e` and found them asymmetric:
 *
 *   advised subset of produced   NEW, and WIDE — all three packages
 *   produced subset of advised   OLD, and NARROW — `absence.test.ts:219`
 *                                filters AUTHORIZATION_REASON_CODES only,
 *                                which is the runtime's server-reason
 *                                vocabulary
 *
 * So a refusal raised in `cli/src` whose code is not in that map had NO
 * coverage check at all: it passes the orphan direction trivially (it IS
 * produced) and the coverage direction never looks at it. That is the more
 * harmful direction, because an orphan is dead advice nobody sees while a
 * missing entry is a refusal reaching a developer with nothing — the owner's
 * original acceptance finding.
 *
 * ## The mirror assertion would be FALSE, which is why this is a list
 *
 * "Filter the produced set for null advice, require empty" asserts something
 * untrue by design: most produced codes correctly have no advice, and
 * R1X-103's own clause 2 REQUIRES null for UNAUTHENTICATED, QUOTA_EXCEEDED
 * and HTTP_500. The symmetric test fails immediately and correctly.
 *
 * The property that would close it generally is a single declared
 * vocabulary — every authorization refusal anywhere is a member of
 * AUTHORIZATION_REASON_CODES — and the obstacle is that authorization
 * refusals are not DISTINGUISHABLE from ordinary errors at the raise site.
 * No such classification exists, which is exactly why neither existing test
 * spans the gap.
 *
 * ## So: a declared inventory, because the real set is eleven
 *
 * Measured rather than assumed. Every code below was read at its raise site
 * before being classified; the quoted fragments are why each lands where it
 * does. Three of them were moved INTO the advice table by this change,
 * because their messages stated what happened and not what to do.
 *
 * ## WHAT THIS CANNOT ASSERT, stated plainly
 *
 * It cannot judge whether a message is genuinely helpful. That is a human
 * reading, recorded here as a classification. What it DOES guarantee is that
 * the reading happened: a new code raised outside the runtime fails the
 * completeness check until someone classifies it, and a classification that
 * disagrees with the advice table fails too. A declared decision instead of
 * an exception nothing checks.
 */
const RAISED_OUTSIDE_THE_RUNTIME: Readonly<
  Record<string, 'advised' | 'message-states-the-remedy' | 'platform-side-no-user-remedy'>
> = {
  NOT_AUTHENTICATED: 'advised',

  // Moved into the advice table by this change. Each message stated the
  // event and not the action, on the login path, which is the critical path
  // for acceptance.
  OAUTH_TIMEOUT: 'advised', // "No sign-in was completed within Ns."
  OAUTH_STATE_MISMATCH: 'advised', // "...did not match this sign-in attempt"
  OAUTH_DENIED: 'advised', // "The authorization server refused the request: ..."

  // The message IS the remedy at the raise site, so advice would duplicate it.
  // `eventium login` is named, and so is the credential distinction the owner
  // asked to be made explicit.
  NO_MEMORY_TOKEN: 'message-states-the-remedy',
  // "...no refresh token, so run 'eventium login' again."
  MEMORY_TOKEN_EXPIRED: 'message-states-the-remedy',
  // "Project memory is scoped to a project, and none is configured. Set one
  // with 'eventium config set projectId <id>'..." — memory needs a project id,
  // which the server resolves only from the header, never from the credential.
  NO_PROJECT_ID: 'message-states-the-remedy',
  // "...is not served by <origin>. The agent gateway is not deployed there."
  MODEL_NOT_AVAILABLE: 'message-states-the-remedy',
  // "There are no sessions for this repository yet."
  NO_SESSION: 'message-states-the-remedy',
  // "Session <id> has no checkpoint to resume from."
  NO_CHECKPOINT: 'message-states-the-remedy',

  // Nothing the developer can do. Advice saying "try again" would be worse
  // than silence: it would send someone to retry a platform fault, which is
  // the client naming the wrong cause.
  // "The authorization server metadata is missing its endpoints."
  OAUTH_DISCOVERY_FAILED: 'platform-side-no-user-remedy',
  // "The token response carried no access token."
  OAUTH_NO_TOKEN: 'platform-side-no-user-remedy',
};

/** Codes raised with a literal `code:` field outside `runtime/src`. */
function codesRaisedOutsideTheRuntime(): string[] {
  const found = new Set<string>();
  for (const root of [
    path.join(DEVTOOLS, 'cli', 'src'),
    path.join(DEVTOOLS, 'vscode', 'src'),
  ]) {
    if (!existsSync(root)) continue;
    for (const file of sourceFiles(root)) {
      for (const match of readFileSync(file, 'utf8').matchAll(/code: '([A-Z0-9_]+)'/g)) {
        const code = match[1];
        if (code) found.add(code);
      }
    }
  }
  return [...found].sort();
}

describe('a code raised outside the runtime reaches the developer with something', () => {
  it('the raise-site scan is not blind', () => {
    // The instrument first, again. An empty scan makes the completeness check
    // below pass over nothing.
    const raised = codesRaisedOutsideTheRuntime();

    expect(raised.length).toBeGreaterThan(5);
    expect(raised).toContain('NOT_AUTHENTICATED');
    expect(raised).toContain('OAUTH_TIMEOUT');
  });

  it('classifies every LITERALLY raised code outside the runtime, and nothing else', () => {
    // BOTH directions of the inventory. An unclassified new code fails, and
    // so does a stale entry for a code no longer raised -- otherwise the list
    // decays into a record of what used to be true.
    const raised = codesRaisedOutsideTheRuntime();
    const declared = Object.keys(RAISED_OUTSIDE_THE_RUNTIME).sort();

    expect(raised.filter((c) => !(c in RAISED_OUTSIDE_THE_RUNTIME))).toEqual([]);
    expect(declared.filter((c) => !raised.includes(c))).toEqual([]);
  });

  it('agrees with the advice table about which are advised', () => {
    // The classification is a claim about the advice table, so it is checked
    // against the advice table rather than trusted. This is what fails if a
    // code is moved in or out of the switch without revisiting its reason.
    for (const [code, kind] of Object.entries(RAISED_OUTSIDE_THE_RUNTIME)) {
      const advice = authorizationAdvice(code);
      if (kind === 'advised') {
        expect(advice, `${code} is classified advised`).not.toBeNull();
      } else {
        expect(advice, `${code} is classified ${kind}`).toBeNull();
      }
    }
  });

  it('the login-path advice names an action rather than restating the event', () => {
    // The specific defect these three were added for. A message that says
    // what happened and stops is the owner's finding; the test that it is
    // fixed has to look for an instruction, not for text.
    expect(authorizationAdvice('OAUTH_TIMEOUT')).toMatch(/Run the login again/);
    expect(authorizationAdvice('OAUTH_STATE_MISMATCH')).toMatch(/Close any stale sign-in tabs/);
    // And OAUTH_DENIED must NOT promise a retry, because consent-declined and
    // client-unregistered arrive through the same branch and only one retries.
    expect(authorizationAdvice('OAUTH_DENIED')).toMatch(/retrying will not change it/);
  });
});

/**
 * EVERY place a code is BUILT rather than written, declared.
 *
 * Phase 7 found the blind spot in the mechanism built to cover blind spots:
 * `DYNAMIC_CODE_PREFIXES` had one entry, and there were THREE template-built
 * `code:` constructions outside `runtime/src`. The two `HTTP_` sites were not
 * carved out — they were UNSEEN. The extractors above read string literals,
 * so a template-built code never enters `raised` at all, and the completeness
 * assertion therefore has nothing to be incomplete about.
 *
 * "Completeness asserted in both directions" was true of LITERAL raises, not
 * of raises. I built the carve-out precisely because a literal scan cannot
 * see a template, then applied it to the one template that had already bitten
 * me.
 *
 * Widening the sweep to answer them found two more inside the runtime, so it
 * was one of FIVE rather than one of three.
 *
 * ## Why this is not a defect today, and costs later
 *
 * `HTTP_*` and `MCP_*` are transport statuses, not authorization reasons, and
 * correctly have no advice — R1X-103's clause 2 explicitly requires null for
 * `HTTP_500`. So nothing is wrong now.
 *
 * What it costs is the guard's purpose: catching "a new code appeared outside
 * the runtime and nobody classified it". A third template family, or a change
 * at either `HTTP_` site producing something that DOES need advice, would be
 * invisible to the check written to detect exactly that — passing green.
 *
 * ## THE HONEST SCOPE, AND WHY THERE IS NO FOURTH WIDENING
 *
 * These sweeps are complete over LITERAL `code:` raises and BACKTICK-LEADING
 * templates. They are NOT complete over raises. Phase 7 measured what is
 * still invisible, at 7a8f83e, by classifying all 84 `code:` lines in the
 * three packages on the token after the colon:
 *
 *   runtime/src/errors.ts:413
 *       code: opaque ? `HTTP_${status}` : 'CONNECTION_FAILED'
 *     A template inside a TERNARY, so the first token is `opaque` and a scan
 *     keyed on a leading backtick cannot see it. A SECOND `HTTP_`
 *     construction in the same file as the declared :394, with a DIFFERENT
 *     template string.
 *
 *   transport/gateway.ts:397   REQUEST_FAILED, only as
 *       { code: retryable ? 'CONNECTION_FAILED' : 'REQUEST_FAILED' }
 *   transport/gateway.ts:593   GATEWAY_ERROR, only as
 *       String(record.code ?? 'GATEWAY_ERROR')
 *
 * Neither has a literal raise anywhere, so neither enters `raised`.
 *
 * AND THE CONTROL IS WHAT MAKES THAT MEANINGFUL: `CONNECTION_FAILED` sits in
 * the SAME ternary and IS visible, because it happens to also have a literal
 * raise at gateway.ts:383. So the blindness is a property of THE FORM AT A
 * SITE, not of the code, and a code can be half-visible depending on where
 * else it coincidentally appears.
 *
 * Nothing fails today because none of the three is advised — measured, zero
 * occurrences in `advice.ts`. The sweep is therefore correct BY COINCIDENCE
 * rather than by construction, which is exactly the weakness worth naming:
 * advising `REQUEST_FAILED` would make the orphan check flag a genuine code
 * as a phantom, and the pressure would then be to add a third carve-out —
 * widening the exemption instead of the instrument.
 *
 * A fourth form would be as incomplete as the first three. The ternary, the
 * nullish fallback, a helper taking the code as a parameter, a code assembled
 * in a switch: an open-ended grep has no last case. The durable fix removes
 * the question rather than chasing it — every raised code comes from one
 * exported const object, so the TYPE SYSTEM enumerates the vocabulary and no
 * scan is needed. Same move as exactness replacing a blocklist.
 *
 * That is a refactor across three packages and it does not block acceptance,
 * so it is recorded here and NOT done now. Until it is, this file asserts
 * completeness over literal and backtick-leading raises, and says so.
 *
 * So the sites are declared and the declaration is swept. An undeclared
 * template fails loudly rather than sitting silently outside the inventory's
 * scope.
 */
const TEMPLATE_CODE_SITES: ReadonlyArray<{
  file: string;
  template: string;
  family: string;
  coverage: 'advised-family-carved-out' | 'not-an-authorization-reason';
}> = [
  {
    file: 'cli/src/auth.ts',
    template: 'OAUTH_${code.toUpperCase()}',
    family: 'OAUTH_',
    // The only advised dynamic family, hence the orphan carve-out above.
    coverage: 'advised-family-carved-out',
  },
  // RETIRED 2026-11-27: `cli/src/commands/config.ts :: HTTP_${response.status}`
  //
  // `config models` built its own error from the status and never read the
  // response body, so a live daily-budget 429 printed "The gateway returned
  // 429 for the model list" and then claimed the service had not said whether
  // it was a rate limit or a spent budget — while the body carried
  // `limit: 200`, `day` and `accounting`, and `doctor` printed the server's
  // own sentence from the same refusal in the same minute. It now routes
  // through `normaliseGatewayError`, so the synthesised code is gone.
  //
  // Retired rather than amended, and this guard is why it had to be: it
  // checks BOTH directions, so a declared site that no longer exists fails
  // just as loudly as an undeclared one. Deleting the construction without
  // deleting its declaration would have left this list describing a tree that
  // does not exist — which is the same defect as an exception list outliving
  // its reason.
  //
  // `logout.ts` below still has its own `HTTP_${response.status}`. Left
  // alone deliberately: it reports a failed self-revocation, where the status
  // is the whole finding and there is no documented body to mine. Worth
  // revisiting if that route starts sending a structured refusal.
  {
    file: 'cli/src/commands/logout.ts',
    template: 'HTTP_${response.status}',
    family: 'HTTP_',
    coverage: 'not-an-authorization-reason',
  },
  {
    file: 'runtime/src/errors.ts',
    template: "HTTP_${frameworkStatus ?? 'UNKNOWN'}",
    family: 'HTTP_',
    coverage: 'not-an-authorization-reason',
  },
  {
    file: 'runtime/src/mcp/client.ts',
    template: "MCP_${response.error.code ?? 'ERROR'}",
    family: 'MCP_',
    coverage: 'not-an-authorization-reason',
  },
];

/** Every `code:` built from a template, across all three packages. */
function templateCodeSites(): Array<{ file: string; template: string }> {
  const sites: Array<{ file: string; template: string }> = [];
  for (const root of SCAN_ROOTS) {
    if (!existsSync(root)) continue;
    for (const file of sourceFiles(root)) {
      for (const match of readFileSync(file, 'utf8').matchAll(
        /code: `([^`]*\$\{[^`]*)`/g,
      )) {
        const template = match[1];
        if (template) {
          sites.push({
            file: path.relative(DEVTOOLS, file).replace(/\\/g, '/'),
            template,
          });
        }
      }
    }
  }
  return sites;
}

const asKey = (s: { file: string; template: string }) => `${s.file} :: ${s.template}`;

describe('every code built from a template is declared', () => {
  it('the template sweep is not blind', () => {
    // The third anti-vacuity control in this file, and the one whose absence
    // caused the gap: a sweep that finds nothing makes the equality below
    // hold trivially, which is exactly how one of five read as one of one.
    const found = templateCodeSites();

    expect(found.length).toBeGreaterThan(2);
    expect(found.map(asKey)).toContain('cli/src/auth.ts :: OAUTH_${code.toUpperCase()}');
  });

  it('declares exactly the backtick-leading template sites that exist', () => {
    // Both directions. An undeclared template fails; a declared site that has
    // moved or been deleted fails too, so the list cannot describe a tree that
    // no longer exists.
    const found = new Set(templateCodeSites().map(asKey));
    const declared = new Set(TEMPLATE_CODE_SITES.map(asKey));

    expect([...found].filter((s) => !declared.has(s)).sort()).toEqual([]);
    expect([...declared].filter((s) => !found.has(s)).sort()).toEqual([]);
  });

  it('links the orphan carve-out to a declared template site', () => {
    // Keeps the two lists from drifting. A prefix carved out of the orphan
    // check must correspond to a real construction, and a construction
    // claiming its family is advised must actually be carved out -- otherwise
    // one list could exempt a family the other has never heard of.
    const carvedFamilies = DYNAMIC_CODE_PREFIXES.map(({ prefix }) => prefix).sort();
    const advisedFamilies = TEMPLATE_CODE_SITES.filter(
      (s) => s.coverage === 'advised-family-carved-out',
    )
      .map((s) => s.family)
      .sort();

    expect(carvedFamilies).toEqual([...new Set(advisedFamilies)]);
  });

  it('advises nothing in a family declared not to be an authorization reason', () => {
    // The claim each HTTP_/MCP_ entry makes, checked rather than trusted. If
    // advice were added for one of those families, the declaration would be
    // stale and the family would need carving out instead.
    const notReasons = TEMPLATE_CODE_SITES.filter(
      (s) => s.coverage === 'not-an-authorization-reason',
    ).map((s) => s.family);

    for (const family of new Set(notReasons)) {
      const advised = advisedCodes().filter((code) => code.startsWith(family));
      expect(advised, `${family} is declared not an authorization reason`).toEqual([]);
    }
  });
});
