/**
 * `doctor` tells a developer their configured workspace id is stale BEFORE a
 * turn is spent on it.
 *
 * ## Why a pre-flight rather than better error text
 *
 * `POST /api/dev/agent/turn` read `X-Eventium-Workspace-Id` raw and metered on
 * it, so each distinct header value minted its own daily allowance. Phase 2's
 * candidate resolves the header through workspace membership and returns a
 * terminal **403 WORKSPACE_SCOPE_NOT_FOUND** when there is none.
 *
 * Measured on both clients: the id is sourced from a config file
 * (`cli/src/config.ts`), from `EVENTIUM_WORKSPACE_ID`, or from
 * `.eventium/config.json` at the VS Code workspace root — and **neither client
 * can check membership before sending it.** The project-file path is the worst,
 * because a committed id is inherited by anyone who clones.
 *
 * An error path can only report this after a turn is spent. This reports it
 * first, and it is the only part of the mitigation that is not blocked on a
 * server deploy.
 *
 * ## Verified behaviourally, not only here
 *
 * Against a local stub: a configured id present in the collection reports
 * `ok` ("is yours (Mine Two)"); an absent one reports `warn` naming the
 * provenance and the recovery; no configured id reports `skip`. Against
 * production the collection refused with "Atlas access required", which this
 * check reports as `skip — membership UNVERIFIED`, not as a warning about the
 * developer's configuration.
 *
 * That last case is the one this file exists to protect.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const DOCTOR = readFileSync(new URL('../src/commands/doctor.ts', import.meta.url), 'utf8');

/** The body of one named function, so assertions cannot match a neighbour. */
function bodyOf(signature: string): string {
  const start = DOCTOR.indexOf(signature);
  expect(start, signature).toBeGreaterThan(-1);
  const next = DOCTOR.indexOf(String.fromCharCode(10) + '}' + String.fromCharCode(10), start);
  return DOCTOR.slice(start, next === -1 ? undefined : next);
}

describe('the workspace-scope pre-flight', () => {
  it('is gated behind the same opt-in as the other unpublished-endpoint check', () => {
    // `/api/workspaces` is absent from the published contract, exactly like the
    // key-scopes endpoint, and doctor's existing comment states the rule: it
    // does not call such an endpoint on a developer's behalf without being
    // asked. A default network call to an unpublished route would have been a
    // new live exposure added by a diagnostic.
    const gate = DOCTOR.indexOf("flagBoolean(_args, 'scopes') === true");
    const call = DOCTOR.indexOf('await checkConfiguredScope(context, apiKey)');
    const gateClose = DOCTOR.indexOf('\n  }\n', gate);
    expect(gate).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(gate);
    expect(call).toBeLessThan(gateClose);
  });

  it('reuses fetchWorkspaces rather than adding a second fetcher', () => {
    // A second fetcher would bring its own idea of what a 403 means. The
    // runtime collection already classifies seven outcomes and is the only
    // place that judgement should live.
    expect(DOCTOR).toContain('fetchWorkspaces');
    // ASSERT THE REUSE, NOT THE WHOLE CALL. This test exists to say "no second
    // fetcher", and it used to pin the entire call expression -- which froze
    // the ARGUMENT too, and the argument was wrong: `context.config.baseUrl`
    // instead of the resolved `context.endpoint.baseUrl`. A test written by
    // copying the code asserts whatever the code does, so it certified the bug
    // and stayed green. The baseUrl property now has its own guard below.
    expect(bodyOf('async function checkConfiguredScope(')).toContain('await fetchWorkspaces(');
  });

  it('routes every NON-definitive outcome through ONE helper, as skip', () => {
    // THE CRITERION, and it MOVED. It used to be five `case` arms inside the
    // workspace check; adding the symmetric project check would have meant
    // duplicating them, which is how two copies drift. They now route through
    // `unverified`.
    //
    // This test FAILED when the arms moved, by name -- 'unauthenticated must be
    // handled' -- which is the only reason the relocation did not leave a test
    // that passed while guarding nothing. A criterion that moves out from under
    // its assertion is the quietest way to lose a guard.
    const helper = bodyOf('function unverified(');
    expect(helper).toContain("status: 'skip',");
    expect(helper).toContain('UNVERIFIED');
    // Not a warning, in the one place the decision is now made.
    expect(helper).not.toContain("status: 'warn'");

    // And BOTH checks must actually reach it, or the helper guards a path
    // nothing takes.
    for (const fn of ['async function checkConfiguredScope(', 'async function checkConfiguredProject(']) {
      const body = bodyOf(fn);
      expect(body, fn).toContain('default:');
      expect(body, fn).toContain('return unverified(');
    }
  });

  it('checks the PROJECT id too, and uses that collection own spelling', () => {
    // The asymmetry this closes: both clients send X-Eventium-Project-Id
    // alongside the workspace header and the server authorizes project scope
    // independently, so a stale project id fails the same way -- yet only the
    // workspace id was checked.
    const body = bodyOf('async function checkConfiguredProject(');
    // Reuse only -- see the note above on why the argument is not pinned here.
    expect(body).toContain('await fetchProjects(');
    // `id`, NOT `project_id`: this collection identifies items differently from
    // the workspace collection, and reading one off the other is a mistake this
    // client has made before.
    expect(body).toContain('item.id === configured');
    expect(body).not.toContain('project_id === configured');
    // Two causes it cannot separate, stated rather than guessed between.
    expect(body).toContain('cannot');
  });

  it('matches BOTH id spellings, because both are optional on this collection', () => {
    // `WorkspaceItem.workspace_id` and `.scope_id` are each optional, and
    // scope_id is the documented fallback. Matching on one would report a
    // developer's valid id as stale whenever the server sent the other.
    expect(bodyOf('async function checkConfiguredScope(')).toContain('item.workspace_id === configured || item.scope_id === configured');
  });

  it('labels provenance as INFERRED, since the CLI does not track it', () => {
    // The config layer a value came from is not recorded. The inference is
    // sound only when the environment variable matches, so the other branch
    // must say "or" rather than asserting the file -- otherwise the advice
    // sends someone to edit a file that does not hold the value.
    const body = bodyOf('async function checkConfiguredScope(');
    expect(body).toContain("process.env.EVENTIUM_WORKSPACE_ID?.trim() === configured");
    expect(body).toContain('the config file or .eventium/config.json');
  });

  it('says nothing is wrong when no id is configured', () => {
    // No header is sent and turns meter on the account's own scope. That is the
    // documented, unchanged path and must not read as a finding.
    const body = bodyOf('async function checkConfiguredScope(');
    const at = body.indexOf("configured === ''");
    expect(at).toBeGreaterThan(-1);
    expect(body.slice(at, at + 300)).toContain("status: 'skip'");
  });
});

describe('the probes use the RESOLVED endpoint, not the raw config field', () => {
  // A REAL DEFECT THIS PINS, found by running the typecheck that `npm test`
  // runs and that a bare `vitest run` skips -- the CLI gate was already red.
  //
  // `context.config.baseUrl` is the UNRESOLVED config value: optional, and
  // undefined unless somebody set it explicitly. `context.endpoint.baseUrl` is
  // the resolved endpoint and carries a default plus its source. Two of the
  // eight probe sites in doctor.ts used the raw field, so with no baseUrl
  // configured -- the DEFAULT case, i.e. the common one -- those two checks
  // requested `undefined/api/projects` and `undefined/api/workspaces`.
  //
  // The type error was the ONLY thing reporting it. Nothing else would: the
  // call returns an outcome either way, and `unreachable` is a legitimate
  // answer on this platform, so a broken URL is indistinguishable from the
  // CPU-starved edge proxy it would be blamed on. Hence a guard that does not
  // depend on the field staying optional.
  const SOURCE = readFileSync(new URL('../src/commands/doctor.ts', import.meta.url), 'utf8');

  it('finds the probe call sites at all, so the assertion is not vacuous', () => {
    // The positive control. Without it, a renamed field or a moved file would
    // read as "no misuse found".
    expect(SOURCE).toContain('endpoint.baseUrl');
    expect(SOURCE.match(/endpoint\.baseUrl/g)?.length ?? 0).toBeGreaterThanOrEqual(8);
  });

  it('uses the raw config.baseUrl NOWHERE', () => {
    // Scanned with comments stripped, because the fix's own note names the
    // field it retired -- the fix and the record of it are the same bytes.
    const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
    expect(code).not.toContain('config.baseUrl');
  });
});
