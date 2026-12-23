/**
 * `eventium doctor` — check what actually works.
 *
 * The rule this command exists to keep: **nothing is inferred.** Each check
 * probes the thing it names and reports what came back. The agent gateway is
 * reported unavailable because a request to it failed, never because tests
 * passed or because a different endpoint answered.
 *
 * It also retries before concluding. Eventium's shared edge proxy is CPU
 * starved and returns intermittent 502s, so a single failed probe is not a
 * verdict about a service — and a doctor that reports a healthy service as
 * down is worse than no doctor.
 */

import {
  authorizationHeaders,
  isCredentialKindRefused,
  methodNotAllowed,
  routeNotServed,
  accountSignInCoversExecution,
  accountExecutionEnabled,
} from '@eventium/agent-runtime';
import { createHash } from 'node:crypto';
import {
  EventiumRuntimeError,
  MODELS_PATH,
  backoffMs,
  fetchProjects,
  fetchWorkspaces,
  normaliseGatewayError,
} from '@eventium/agent-runtime';

import { flagBoolean, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { discover } from '../auth.js';
import { tokenExpired, tokenLifetime } from '../credentials.js';
// From the runtime, so the extension says the same thing. The reasoning for
// the fourteen-day window lives with the constant.
import {
  LAPSE_WARNING_SECONDS,
  describeLifetime,
  secondsUntilLapse,
} from '@eventium/agent-runtime';
import { McpClient } from '@eventium/agent-runtime';
import { explainMcpRefusal, mcpUrlMayCarryCredential, type McpCredential } from './mcp.js';
import { formatDuration } from '../ui/terminal.js';
import { BUILD_ID, BUILT_AT, VERSION } from '../identity.js';

type Status = 'ok' | 'warn' | 'fail' | 'skip';

interface CheckResult {
  name: string;
  status: Status;
  detail: string;
  /** Shown indented under the result. */
  note?: string;
  elapsedMs?: number;
  /**
   * The server's own `X-Request-Id` for the request this result came from, when
   * the server emitted one. Surfaced so a gate refusal carries the correlation
   * id that finds the same request in the gateway's logs -- the one durable,
   * server-generated artifact of an acceptance probe. Set only where it is a
   * real header off a real response; never minted here.
   */
  requestId?: string;
}

/**
 * How long to wait before calling a probe unanswered.
 *
 * 45s, not the 20s this started at, and the number comes from measurement
 * rather than taste. The MCP health path was sampled three times in one
 * pass and took 6.8s, 12.3s and 15.8s — on an endpoint that returns a tiny JSON
 * body. The shared edge can be slow under load, so a 20s cutoff sits close enough to
 * the observed spread that an ordinary slow response would have been reported
 * as no response: a timeout presented as a verdict about the service.
 *
 * Erring long costs a developer seconds in the worst case. Erring short makes
 * the tool lie about whether their platform is up.
 */
const PROBE_TIMEOUT_MS = 45_000;

/**
 * Three attempts, because one probe is not a verdict on this infrastructure.
 * Measured: 502, 200, 502 on the *same* path within twenty seconds —
 * a single sample would have reported the service healthy or down depending
 * on which way the coin came up.
 */
const PROBE_ATTEMPTS = 3;

export async function runDoctor(context: Context, _args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;

  write(`\n${style.bold('eventium doctor')}\n`);
  // WHICH BUILD is reporting, first line of the report.
  //
  // This command already reasons about attribution — it warns below that a
  // version-dependent result from an endpoint that will not name itself must
  // be treated as unattributed. It was making that argument while saying
  // nothing about its own identity, and a diagnostic someone pastes into a
  // bug report is exactly where that matters.
  write(`${style.dim(`cli       ${BUILD_ID} (built ${BUILT_AT})`)}\n`);
  write(`${style.dim(`endpoint  ${context.endpoint.baseUrl} (${context.endpoint.source})`)}\n`);
  write(`${style.dim(`workspace ${context.workspaceRoot}`)}\n\n`);

  const credential = await context.credential();
  const results: CheckResult[] = [];

  results.push(await checkCredentialStore(context));
  results.push(credentialCheck(context, credential));
  results.push(await checkApiHealth(context));
  results.push(await checkOAuthMetadata(context));
  results.push(await checkMemoryToken(context, credential));
  results.push(await checkAgentGateway(context, credential));
  results.push(await checkMcp(context, credential));
  results.push(await checkAccountIdentity(context, credential));
  results.push(await checkRemoteRecovery(context, credential));

  // Opt-in: the only endpoint that reports a key's scopes is absent from the
  // published contract, so doctor does not call it on a developer's behalf
  // without being asked.
  if (flagBoolean(_args, 'scopes') === true) {
    const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey || null;
    results.push(await checkKeyScopes(context, apiKey));
    // Gated by the SAME flag for the SAME reason: `/api/workspaces` is also
    // absent from the published contract, so doctor does not call it unasked.
    results.push(await checkConfiguredScope(context, apiKey));
    results.push(await checkConfiguredProject(context, apiKey));
  }

  for (const result of results) {
    const marker =
      result.status === 'ok'
        ? style.ok(glyphs.check)
        : result.status === 'warn'
          ? style.warn(glyphs.warn)
          : result.status === 'skip'
            ? style.dim(glyphs.pending)
            : style.danger(glyphs.cross);

    const elapsed = result.elapsedMs === undefined ? '' : ` ${style.dim(formatDuration(result.elapsedMs))}`;
    write(`  ${marker} ${result.name.padEnd(22)} ${result.detail}${elapsed}\n`);
    if (result.note) write(`      ${style.dim(result.note)}\n`);
    // The server correlation id, when there is one. On its own line so it is
    // quotable: a developer (or an acceptance record) pastes it to find the
    // exact request in the gateway logs.
    if (result.requestId) write(`      ${style.dim(`request id ${result.requestId}`)}\n`);
  }

  const failures = results.filter((result) => result.status === 'fail').length;

  write('\n');
  const summary = summarise(results);
  write(`${failures === 0 && summary.clean ? style.ok(summary.tally) : summary.tally}`);
  write(summary.note ? ` ${style.dim(summary.note)}\n` : '\n');
  write('\n');

  return failures > 0 ? 1 : 0;
}

/**
 * The one line someone pastes into a readiness note.
 *
 * Counts **unexecuted** checks beside failed ones, because "0 failed" with
 * half the suite skipped is a sentence that reads as a pass. A skipped check
 * proves nothing about what it would have found, and the summary is where that
 * gets lost -- the body marks every skip and says why.
 *
 * Pure, and exported, so the sentence is asserted rather than eyeballed. It
 * was inline in a command that writes through a context, which is exactly why
 * it went unchecked while the rest of this file grew careful.
 */
export function summarise(results: readonly CheckResult[]): {
  tally: string;
  note: string | null;
  /**
   * Whether this is the unqualified all-clear.
   *
   * Never true with a skip, a warning, a failure — or an empty set, which is
   * the one that got through. Zero checks is not zero problems.
   */
  clean: boolean;
} {
  const count = (status: CheckResult['status']) =>
    results.filter((result) => result.status === status).length;

  const failures = count('fail');
  const warnings = count('warn');
  const skipped = count('skip');

  // `results.length > 0` is not defensive padding. Without it,
  // `summarise([])` returned `clean: true` with the sentence "everything was
  // checked" -- `all()` over an empty sequence, sitting inside the fix for
  // that exact family. The strengthened wording made it worse rather than
  // better: the old "everything CHECKED is working" was merely vacuous on an
  // empty set, while "everything was checked" is a false assertion.
  //
  // Unreachable from the command today, since the check list is never empty.
  // It is guarded because `clean` is a public return value and someone will
  // eventually pass a filtered subset.
  if (results.length > 0 && failures === 0 && warnings === 0 && skipped === 0) {
    return { tally: 'Everything checked is working, and everything was checked.', note: null, clean: true };
  }

  if (results.length === 0) {
    return { tally: 'No checks ran.', note: 'That is not a pass.', clean: false };
  }

  const parts = [`${failures} failed`, `${warnings} need attention`];
  if (skipped > 0) parts.push(`${skipped} of ${results.length} did not run`);

  const notes: string[] = [];
  if (failures > 0) {
    notes.push('A check that failed once may be the shared edge proxy; each was retried.');
  }
  if (skipped > 0) {
    notes.push('A check that did not run proves nothing about what it would have found.');
  }

  return {
    tally: `${parts.join(', ')}.`,
    note: notes.length > 0 ? notes.join(' ') : null,
    clean: false,
  };
}

async function checkCredentialStore(context: Context): Promise<CheckResult> {
  try {
    const backend = await context.credentials.backend();
    return {
      name: 'credential store',
      status: backend.name === 'file' ? 'warn' : 'ok',
      detail: backend.description,
      ...(backend.name === 'file'
        ? { note: 'No OS keystore was available; credentials sit in a 0600 file under ~/.eventium.' }
        : {}),
    };
  } catch (error) {
    return {
      name: 'credential store',
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function credentialCheck(
  context: Context,
  credential: Awaited<ReturnType<Context['credential']>>,
): CheckResult {
  const fromEnvironment = Boolean(process.env.EVENTIUM_API_KEY?.trim());

  if (!credential && !fromEnvironment) {
    return {
      name: 'signed in',
      status: 'warn',
      detail: 'no credential for this origin',
      note: `Run ‘eventium login’. Credentials are keyed per origin (${context.endpoint.origin}).`,
    };
  }

  // NAMED BY PURPOSE, not just by presence.
  //
  // This read `API key stored, memory token unexpired` — accurate, and it
  // collapsed the distinction a user tripped over: they held both,
  // read "Signed in", and `eventium exec` returned 403. Three separate
  // facts live here and the row reported one.
  //
  //   API key            -> EXECUTION, and MEMORY first: `memoryCredential`
  //                         prefers the key, and the hosted MCP accepts it
  //                         when the account has hosted memory enabled.
  //   browser credential -> MEMORY only, used when there is no key. It never
  //                         runs a task.
  //   entitlement        -> whether that key may actually execute, which
  //                         is neither credential and is checked below.
  const parts: string[] = [];
  if (fromEnvironment) parts.push('API key from EVENTIUM_API_KEY (execution and memory)');
  else if (credential?.apiKey) parts.push('API key stored (execution and memory)');
  // A timestamp, never the token. `expiresAt` is stored only when the server
  // stated `expires_in`, which is why `unstated` is a separate outcome below
  // rather than a default of zero.
  const remaining = credential === null ? undefined : secondsUntilLapse(credential);

  if (credential?.accessToken) {
    // "UNEXPIRED", not "valid". `tokenExpired` reads the token's own stored
    // `expiresAt` against the clock and never asks a server, so it cannot
    // know whether any host accepts it.
    //
    // Measured on production: this line said "memory token valid" in the
    // same run where `mcp.eventium.ai` answered 401. Both were true. A
    // developer reads "valid" as "works", sees the host refuse, and
    // concludes the server is broken — which is the wrong place to look.
    // AND "unexpired" was still two claims. `tokenExpired` returns false both
    // for a stated expiry in the future and for NO EXPIRY EVER STATED, so
    // this line reported an unknown lifetime as unexpired. RFC 6749 §5.1
    // makes `expires_in` only RECOMMENDED, so the silent case is legitimate
    // and was indistinguishable here.
    // Since 2026-12-23 an account sign-in can run the agent as well as reach
    // memory. Whether THIS one asked for execution is read from its scopes;
    // a sign-in made before then asked for memory only.
    // Execution through a sign-in is HELD until the gateway enforces it, so
    // a sign-in that covers execution still reads as memory-only until then.
    const covers = accountExecutionEnabled() ? accountSignInCoversExecution(credential.scopes) : false;
    const what =
      covers === true
        ? 'memory and execution'
        : covers === false
          ? (accountExecutionEnabled()
            ? 'memory only; run ‘eventium login’ again to add execution'
            : 'memory; running the agent needs an API key until account execution is enabled')
          : 'scopes not recorded';
    parts.push(
      {
        absent: `account sign-in token missing (${what})`,
        expired: `account sign-in expired (${what})`,
        // WITH THE REMAINING LIFETIME, because "unexpired" is said once at
        // login and never again, and there is no refresh token to renew it.
        // Measured against the live metadata on 2026-12-02:
        // `/.well-known/oauth-authorization-server` advertises
        // `grant_types_supported: ["authorization_code"]` and NO
        // `refresh_token`, so a lapse is an interactive sign-in and not a
        // background renewal. A developer who learns that on the day it
        // lapses learns it at the worst moment.
        valid:
          remaining === undefined
            ? `account sign-in unexpired (${what})`
            : `account sign-in unexpired (${what}), lapses ${describeLifetime(remaining)}`,
        unstated: `account sign-in present, expiry NEVER STATED (${what}) — ` +
          'cannot tell whether it still works',
      }[tokenLifetime(credential)],
    );
  }

  // WHICH key, not just whether there is one. "A credential is present" does
  // not answer the question a developer will have when a key's scopes
  // decide what it may reach.
  //
  // A LOCAL fingerprint, never the key: the first 8 hex of its SHA-256.
  //
  // This used to claim it was "enough to match one against the Portal's
  // list". It is not, and the claim cost someone real time: a server-side
  // lookup by this fingerprint returned zero rows, and the key's holder was
  // asked whether their key existed. It did. A FALSE ABSENCE BY CONSTRUCTION —
  // the lookup could not have matched whatever the table held.
  //
  // THE MECHANISM: this is `sha256(key)` while the server stores a
  // peppered hash of the key. Two
  // different functions of the same input. It is not a near miss that
  // better prefixes would fix.
  //
  // THE REJECTED FIX, recorded so nobody applies it: do NOT pepper this to
  // make it match the server's stored key hash. That would make the client's output
  // depend on a server secret, and a support workflow built on it would be
  // hard to reverse. The label is the fix.
  //
  // The failure shape is worth naming because it is not the usual one: this
  // is not a wrong artifact or a broken instrument, but an identifier that
  // LOOKS like a database key and is a different function of the same
  // input. It invites the cross-reference it cannot support, and it fails
  // by returning nothing rather than by erroring — so the reader concludes
  // something about the world instead of about the identifier.
  //
  // It is labelled as local so nobody carries it to the server again. It
  // tells two keys apart on THIS machine and reconstructs nothing, which is
  // all it ever did.
  const key = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  if (key) parts.push(`key ${fingerprint(key)} (local fingerprint — not the server key id or key_hash)`);

  const expired = Boolean(credential?.accessToken) && tokenExpired(credential!);
  // Which half is ABSENT, said plainly. "API key stored" does not tell a
  // developer that memory will refuse them, and the reverse is worse:
  // holding only a browser token, every task fails and the row looks fine.
  const missing: string[] = [];
  if (!fromEnvironment && !credential?.apiKey) {
    missing.push('no API key, so tasks cannot run');
  }
  if (!credential?.accessToken && !key) {
    // Memory takes the API key first and the browser token only without one
    // (`memoryCredential`), so it is out of reach only when BOTH are absent.
    // This line used to fire on every key-only setup -- written before memory
    // learned to use the key -- and told developers whose key reaches memory
    // that it could not. Whether the ACCOUNT may use hosted memory is the
    // `mcp` check's question, not this one's.
    missing.push('no browser token either, so this CLI cannot reach project memory');
  }
  if (missing.length > 0) parts.push(...missing);

  // What a lapse COSTS depends on the key, for the same reason as the line
  // above: memory takes the key first (`memoryCredential`). With a key, the
  // browser token is not what memory uses, so telling that developer memory
  // "simply stops working" contradicts the `(execution and memory)` this same
  // row just printed. Only without a key does the lapse take memory with it.
  const lapseCost = key
    ? 'Project memory uses the API key first, so this does not stop it.'
    : 'Project memory stops working when it does.';

  return {
    name: 'signed in',
    status: expired ? 'warn' : 'ok',
    detail: parts.join(', ') || 'credential present',
    ...(expired
      ? {
          note: key
            ? 'The memory token has lapsed and there is no refresh token. Project memory ' +
              'uses the API key first, so this does not stop it; run ‘eventium login’ to ' +
              'renew the browser token.'
            : 'The memory token has lapsed. There is no refresh token; run ‘eventium login’ again.',
        }
      : remaining !== undefined && remaining > 0 && remaining <= LAPSE_WARNING_SECONDS
        ? {
            note:
              `The memory token lapses ${describeLifetime(remaining)}. The authorization ` +
              'server advertises only the authorization_code grant and no refresh token ' +
              '(measured 2026-12-02), so nothing renews this in the background. ' +
              `${lapseCost} Run ‘eventium login’ before then.`,
          }
        : {}),
  };
}


/**
 * A stable, non-reversible handle for a credential.
 *
 * The first 8 hex characters of its SHA-256. It identifies a key across runs
 * and lets a developer match one against the Portal's list, and it discloses
 * nothing: a diagnostic that prints part of a secret is a diagnostic nobody
 * can paste into a bug report.
 */
export function fingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 8);
}


/**
 * What scopes the current key carries, if anything will say.
 *
 * Opt-in via `--scopes`, and the reason changed on 2026-11-21. It used to be
 * that the only endpoint answering this was absent from the published
 * contract, so calling it was a strict-mode exposure taken deliberately.
 * The contract now publishes it, and that exposure is gone.
 *
 * What remains is smaller and still real: it is an extra round trip on a
 * diagnostic people run when something is already wrong, against an estate
 * whose edge proxy drops requests under load. So it stays behind a flag —
 * but as a cost, not as a risk, and saying so matters because the old reason
 * would otherwise justify the flag forever after it stopped being true.
 *
 * Worth having wherever scopes decide what a key may reach: "which key am
 * I on and what does it carry" is then the question.
 */
/**
 * The five collection outcomes that mean the question was NOT ANSWERED.
 *
 * Shared by both scope checks so the criterion lives in exactly one place.
 * It is a `skip`, never a `warn`: an unanswered question reported as a problem
 * names a gate that refused nothing and sends a developer to edit a correct
 * file. Measured live 2026-11-28 -- production answers `entitlement`
 * ("Atlas access required") -- so this is the branch that actually fires.
 */
function unverified(
  name: string,
  configured: string,
  source: string,
  outcome: { kind: string; detail?: string; status?: number; attempts?: number },
): CheckResult {
  const why =
    outcome.kind === ('not-served' as string)
      ? `the collection is not served here (${String(outcome.status)})`
      : outcome.kind === ('unreachable' as string)
        ? `${String(outcome.detail)} after ${String(outcome.attempts)} attempts`
        : String(outcome.detail);
  return {
    name,
    status: 'skip',
    detail: `${configured} set via ${source}; membership UNVERIFIED: ${why}`,
  };
}

/**
 * Is the CONFIGURED project id one this credential can see?
 *
 * The symmetric half of the workspace check, and it was missing. Both clients
 * send `X-Eventium-Project-Id` alongside the workspace header, both source it
 * from a file or an environment variable, and the server authorizes project
 * scope independently of what the client nominates. So a stale project id has
 * the same shape of failure as a stale workspace id, and warning about one
 * while staying silent about the other is an asymmetry in my own diagnostic.
 *
 * NOTE the spelling: this collection identifies items by `id`, while the
 * workspace collection uses `workspace_id`. The two genuinely disagree, and
 * reading one off the other is a mistake this client has made before.
 */
async function checkConfiguredProject(
  context: Context,
  apiKey: string | null,
): Promise<CheckResult> {
  const name = 'project scope';
  const configured = (context.config.projectId ?? '').trim();

  if (configured === '') {
    return { name, status: 'skip', detail: 'none configured; no project header is sent' };
  }

  const fromEnv = process.env.EVENTIUM_PROJECT_ID?.trim() === configured;
  const source = fromEnv ? 'EVENTIUM_PROJECT_ID' : 'the config file or .eventium/config.json';

  if (apiKey === null) {
    return {
      name,
      status: 'skip',
      detail: `${configured} set via ${source}; no API key, so visibility is UNVERIFIED`,
    };
  }

  // RESOLVED endpoint, not the raw config field. `config.baseUrl` is the
  // unresolved value and is undefined unless someone set it explicitly, so this
  // requested `undefined/api/projects` in the DEFAULT case -- the common one.
  // Every other probe in this file already used `endpoint.baseUrl`; these two
  // were the odd ones out, and the type error was the only thing saying so.
  const outcome = await fetchProjects(context.endpoint.baseUrl, apiKey);

  switch (outcome.kind) {
    case 'listed': {
      const match = outcome.items.find((item) => item.id === configured);
      if (match !== undefined) {
        return { name, status: 'ok', detail: `${configured} is visible (${match.name ?? '(unnamed)'})` };
      }
      return {
        name,
        status: 'warn',
        detail: `${configured} is NOT among the ${outcome.items.length} this credential can see`,
        note:
          `It came from ${source}. Two causes are possible and this check cannot ` +
          `separate them: the project may not exist, or it may exist and not be ` +
          `visible to this credential. Run \`eventium projects\` to see what is.`,
      };
    }
    case 'none':
      return {
        name,
        status: 'warn',
        detail: `${configured} is configured but this credential sees NO projects`,
        note: `It came from ${source}. Clear it to send no project header.`,
      };
    default:
      return unverified(name, configured, source, outcome);
  }
}

/**
 * Is the CONFIGURED workspace id one this credential may actually use?
 *
 * A pre-flight, which is the whole point. `POST /api/dev/agent/turn` read
 * `X-Eventium-Workspace-Id` raw and metered on it; the server now resolves
 * it through workspace membership instead and returns a terminal
 * **403 WORKSPACE_SCOPE_NOT_FOUND** when there is none. Both clients source that
 * id from a file or an environment variable and NEITHER can check membership
 * before sending it, so a developer who left a workspace -- or who cloned a
 * repository carrying a committed `.eventium/config.json` -- gets a terminal
 * refusal on every turn.
 *
 * An error path can only say so after a turn is spent. This says so before.
 *
 * Reuses `fetchWorkspaces`, which already classifies seven outcomes, rather
 * than adding a second fetcher with its own idea of what a 403 means.
 */
async function checkConfiguredScope(
  context: Context,
  apiKey: string | null,
): Promise<CheckResult> {
  const name = 'workspace scope';
  const configured = (context.config.workspaceId ?? '').trim();

  if (configured === '') {
    // Not a problem. No header is sent, and turns meter on the account's own
    // scope -- the documented, unchanged path.
    return { name, status: 'skip', detail: 'none configured; turns use this credential own scope' };
  }

  // Provenance is INFERRED, not tracked, and labelled as such: the CLI config
  // does not record which layer a value came from. The inference is sound only
  // when the environment variable matches, so the other branch says "or" rather
  // than asserting the file.
  const fromEnv = process.env.EVENTIUM_WORKSPACE_ID?.trim() === configured;
  const source = fromEnv
    ? 'EVENTIUM_WORKSPACE_ID'
    : 'the config file or .eventium/config.json';

  if (apiKey === null) {
    return {
      name,
      status: 'skip',
      detail: `${configured} set via ${source}; no API key, so membership is UNVERIFIED`,
    };
  }

  // RESOLVED endpoint, not the raw config field -- see the note in the project
  // scope check above. Same defect, same fix.
  const outcome = await fetchWorkspaces(context.endpoint.baseUrl, apiKey);

  switch (outcome.kind) {
    case 'listed': {
      // Match on BOTH spellings. `workspace_id` and `scope_id` are each
      // optional on this collection, and scope_id is the documented fallback.
      const match = outcome.items.find(
        (item) => item.workspace_id === configured || item.scope_id === configured,
      );
      if (match !== undefined) {
        const label = match.display_name ?? '(unnamed)';
        return { name, status: 'ok', detail: `${configured} is yours (${label})` };
      }
      return {
        name,
        status: 'warn',
        detail: `${configured} is NOT among the ${outcome.items.length} this credential may use`,
        note:
          `It came from ${source}. Turns sending it are refused once the server ` +
          `resolves this header through membership. Run \`eventium workspaces\` to see ` +
          `the ids you may use, or clear the configured value to use your own scope.`,
      };
    }
    case 'none':
      return {
        name,
        status: 'warn',
        detail: `${configured} is configured but this credential has NO workspaces`,
        note: `It came from ${source}. Clear it to meter on this account's own scope.`,
      };
    // The remaining five outcomes mean the question was NOT ANSWERED. Routed
    // through one shared helper so the criterion lives in exactly one place --
    // duplicating the arms per collection is how they drift apart.
    default:
      return unverified(name, configured, source, outcome);
  }
}

async function checkKeyScopes(context: Context, apiKey: string | null): Promise<CheckResult> {
  if (!apiKey) {
    return {
      name: 'key scopes',
      status: 'skip',
      detail: 'no API key to ask about',
    };
  }

  const CATALOG_PATH = '/api/developer/mcp-test/catalog';
  const probe = await probe_(`${context.endpoint.baseUrl}${CATALOG_PATH}`, {
    'X-Api-Key': apiKey,
  });

  if (isNotRegistered(probe.status, CATALOG_PATH)) {
    return {
      name: 'key scopes',
      status: 'skip',
      detail: 'this endpoint is not served here',
      note:
        'No PUBLISHED endpoint reports a key’s own scopes. The only one that does is absent ' +
        'from /api/openapi.json, so it may not exist on every deployment. Check the Portal.',
    };
  }

  if (probe.status === 401 || probe.status === 403) {
    return {
      name: 'key scopes',
      status: 'warn',
      detail: `refused (${probe.status})`,
      // Two causes, and they need different actions.
      note:
        'Either this key may not call that endpoint, or the gateway is enforcing its ' +
        'published contract in strict mode — that route is not in it. Not a statement ' +
        'about the key’s scopes either way.',
    };
  }

  if (!probe.ok) {
    return { name: 'key scopes', status: 'warn', detail: probe.summary };
  }

  let scopes: string[] = [];
  try {
    const body = JSON.parse(probe.body) as { api_key_scopes?: unknown };
    if (Array.isArray(body.api_key_scopes)) {
      scopes = body.api_key_scopes.filter((scope): scope is string => typeof scope === 'string');
    }
  } catch {
    return { name: 'key scopes', status: 'warn', detail: 'the response was not readable' };
  }

  if (scopes.length === 0) {
    return {
      name: 'key scopes',
      status: 'warn',
      detail: 'this key declares no scopes',
      note:
        'Reissue this key with explicit scopes, so that what it may do is stated on the ' +
        'key itself and does not depend on a default.',
    };
  }

  const hasDevApi = scopes.includes('dev:api');
  return {
    name: 'key scopes',
    status: 'ok',
    detail: scopes.join(', '),
    note: hasDevApi
      ? undefined
      : 'This key does not carry ‘dev:api’. It reaches the agent gateway today because ' +
        'that route carries no scope check — if that changes, this key stops working.',
  };
}

async function checkApiHealth(context: Context): Promise<CheckResult> {
  const started = Date.now();
  const probe = await probe_(`${context.endpoint.baseUrl}/api/health`, {});

  if (!probe.ok) {
    return {
      name: 'api',
      status: 'fail',
      detail: probe.summary,
      elapsedMs: Date.now() - started,
      ...(probe.attempts > 1 ? { note: `Retried ${probe.attempts} times.` } : {}),
    };
  }

  return { ...describeHealth(probe.body), elapsedMs: Date.now() - started };
}

/** The `/api/health` fields this reads. Everything is optional: the shape
 *  differs by deployed lineage, and `main`'s response carries no source at
 *  all. */
interface HealthBody {
  commit_sha?: string;
  commit_sha_source?: string;
  /** The service's own statement about whether its identity can be trusted. */
  identity_verifiable?: boolean;
  /** Why not, in the service's words. */
  identity_note?: string;
  declared_commit_sha?: string;
  commit_sha_mismatch?: boolean;
  status?: string;
}

/**
 * Report what the service said, labelled as the service's own claim.
 *
 * Three things were being thrown away here, and each is the difference between
 * a diagnostic and a decoration.
 *
 * **`status`** was parsed and never read, so a body saying anything other than
 * `ok` was still reported as `ok` on the strength of the HTTP code. A 200 from
 * a service describing itself as degraded is not a healthy service.
 *
 * **`commit_sha_source`** says who is speaking, not how true it is. `declared`
 * means the service is repeating the pin it was handed — a claim about
 * configuration rather than about code. `build` claims to be derived from the
 * running build, and on this platform that claim has been measured FALSE:
 * on 2026-11-20 at 20:36Z `api.eventium.ai` reported the previous commit with
 * `commit_sha_source: "build"` four minutes after a newer one went live and
 * while the new container was serving it. Deploy-wait scripts
 * read that as a failed deployment.
 *
 * So neither value is evidence, and the label says so rather than ranking them.
 * `doctor` holds no independent signal about what a remote service is running —
 * a claim a subject makes about itself cannot be audited by reading it — so the
 * only honest report names the speaker and leaves the verifying to behaviour.
 * Printing a bare seven characters presented a self-description as a fact.
 *
 * **`commit_sha_mismatch`** is that incident, detected and reported by the
 * service itself, with both SHAs. Discarding it meant `doctor` would print a
 * confident `reachable abc1234` for precisely the condition it exists to
 * surface.
 *
 * Absence is handled as absence: `main`'s response has no `commit_sha_source`,
 * so no source is claimed rather than one assumed. "The service did not say"
 * is a different report from "the service said build".
 */
export function describeHealth(raw: string): CheckResult {
  let body: HealthBody = {};
  try {
    body = JSON.parse(raw) as HealthBody;
  } catch {
    // A reachable service with an unreadable body is reachable, and that is
    // all that can honestly be said about it.
    return { name: 'api', status: 'ok', detail: 'reachable' };
  }

  const sha = typeof body.commit_sha === 'string' ? body.commit_sha.trim() : '';
  const short = sha && sha !== 'unknown' ? sha.slice(0, 7) : '';
  const source = typeof body.commit_sha_source === 'string' ? body.commit_sha_source : '';

  // The service's own disclaimer outranks any label this client could pick.
  // Before the payload carried it there was no way to ask, so `doctor` carried its own
  // hedge; now the payload says it outright and repeating a guess over an
  // answer would be reading past it.
  const unverifiable = body.identity_verifiable === false;

  const label = unverifiable
    ? ' (the service says this is not verifiable)'
    : source === 'build'
      ? ' (build \u2014 self-reported, not verifiable from here)'
      : source === 'declared'
        ? ' (declared pin — not verified against the running build)'
        : source === 'unavailable'
          ? ' (the service could not determine its own commit)'
          : source
            ? ` (${source})`
            : // No source field at all: an older lineage. Saying nothing is
              // right, because inventing "build" would upgrade the claim.
              '';

  const detail = short ? `reachable ${short}${label}` : 'reachable';

  // Deliberately NOT a warning. A service reporting that its identity cannot
  // be verified is being honest, not unhealthy; flagging it as a fault would
  // train someone to ignore the one field that tells the truth here. The
  // mismatch and non-ok branches below still outrank this and still warn.
  const identityNote =
    unverifiable && typeof body.identity_note === 'string' ? body.identity_note : undefined;
  const serviceStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';

  // The mismatch outranks everything else here: it is the one condition where
  // every other field is reassuring and the deployment is not what anyone
  // thinks it is.
  if (body.commit_sha_mismatch === true) {
    const declared =
      typeof body.declared_commit_sha === 'string' ? body.declared_commit_sha.slice(0, 7) : 'unknown';
    return {
      name: 'api',
      status: 'warn',
      detail,
      note:
        `The service reports that its running build (${short || 'unknown'}) does not match its ` +
        `declared pin (${declared}). The deployment is not the commit it was configured to be; ` +
        `treat any version-dependent result from this endpoint as unattributed.`,
    };
  }

  if (serviceStatus && serviceStatus !== 'ok') {
    return {
      name: 'api',
      status: 'warn',
      detail,
      note: `The service describes itself as “${body.status}”, not “ok”, despite answering 200.`,
    };
  }

  return {
    name: 'api',
    status: 'ok',
    detail,
    ...(identityNote ? { note: identityNote } : {}),
  };
}

async function checkOAuthMetadata(context: Context): Promise<CheckResult> {
  const started = Date.now();
  try {
    const metadata = await discover(context.endpoint.baseUrl);
    const methods = metadata.code_challenge_methods_supported ?? [];
    const scopes = metadata.scopes_supported ?? [];
    return {
      name: 'oauth',
      status: 'ok',
      detail: `${methods.join('/') || 'no PKCE advertised'} · ${scopes.length} scopes`,
      elapsedMs: Date.now() - started,
      note: `Scopes: ${scopes.join(', ') || 'none advertised'}`,
    };
  } catch (error) {
    return {
      name: 'oauth',
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
      elapsedMs: Date.now() - started,
    };
  }
}

/**
 * The scope check, exposed for tests.
 *
 * Exported rather than reached through a full `doctor` run because the whole
 * property under test is which SENTENCE a given credential record produces,
 * and a full run needs a network and a credential store to say it.
 */
export async function checkMemoryTokenForTest(
  credential: Awaited<ReturnType<Context['credential']>>,
): Promise<CheckResult> {
  return checkMemoryToken(undefined as unknown as Context, credential);
}

async function checkMemoryToken(
  context: Context,
  credential: Awaited<ReturnType<Context['credential']>>,
): Promise<CheckResult> {
  if (!credential?.accessToken) {
    return { name: 'memory scopes', status: 'skip', detail: 'no memory token' };
  }
  if (tokenExpired(credential)) {
    return { name: 'memory scopes', status: 'warn', detail: 'token expired' };
  }
  const scopes = (credential.scopes ?? []).join(', ');

  // SAY WHICH IT IS. This line used to print the scope list flat, and the
  // list is the server's GRANT only when the token response carried `scope`;
  // otherwise `login` stored what this client ASKED FOR. Printing a request
  // as a measurement is the defect, not the fallback -- RFC 6749 §5.1 lets a
  // server omit `scope` when the grant matches the request, so the fallback
  // is correct and only its provenance was missing.
  const provenance =
    credential.scopeProvenance === 'server-stated'
      ? 'granted — the server stated these'
      : credential.scopeProvenance === 'requested'
        ? 'REQUESTED — the server did not state a grant, so the real grant may be narrower'
        : 'provenance unknown — this credential predates the field, so whether the ' +
          'server stated these cannot be recovered. Sign in again to find out.';

  return {
    name: 'memory scopes',
    // `warn`, not `ok`, when the list is only what we asked for: a developer
    // reading green beside a scope list will take it as the grant.
    status: credential.scopeProvenance === 'server-stated' ? 'ok' : 'warn',
    detail: scopes === '' ? provenance : `${scopes} (${provenance})`,
  };
}

/**
 * The gateway the agent needs.
 *
 * Reported from what the endpoint answers, and nothing else.
 *
 * This said a 404 means the endpoint is not deployed, "which is the
 * honest state today". **EV-GW-1 deployed on 2026-11-20.** So a 404 here
 * no longer explains itself — it means the route is absent from a server
 * that should have it, which is a finding rather than the expected state.
 *
 * Left as a comment that names its dependency: this paragraph is about a
 * DEPLOYED route, and it becomes wrong again if the route is withdrawn.
 * The previous version is why that matters — a diagnostic explaining away
 * its own symptom is worse than one that says nothing, because the reader
 * stops looking.
 */
async function checkAgentGateway(
  context: Context,
  credential: Awaited<ReturnType<Context['credential']>>,
): Promise<CheckResult> {
  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  if (!apiKey) {
    return {
      name: 'agent gateway',
      status: 'skip',
      detail: 'needs an API key to probe',
      note: 'Sign in first; an unauthenticated probe cannot tell "not deployed" from "not allowed".',
    };
  }

  const started = Date.now();
  const probe = await probe_(`${context.endpoint.baseUrl}${MODELS_PATH}`, {
    ...authorizationHeaders(apiKey, 'api-key'),
  });

  if (isNotRegistered(probe.status, MODELS_PATH)) {
    return {
      name: 'agent gateway',
      status: 'fail',
      detail: `not deployed (${probe.status})`,
      elapsedMs: Date.now() - started,
      note:
        `${MODELS_PATH} is not served by this endpoint. The agent cannot run without it; ` +
        'everything else in the CLI still works.',
    };
  }

  if (!probe.ok) {
    const error = toError(probe);
    return {
      name: 'agent gateway',
      status: 'fail',
      detail: error.describeForUser(),
      elapsedMs: Date.now() - started,
      // A refusal of the credential's KIND reads exactly like a refusal of its
      // value: same 401, same AUTHENTICATION_REQUIRED. The remedies are
      // opposites, though — signing in again mints another credential of the
      // same unusable kind — so the one case where the server's sentence
      // carries more than its code is worth repeating here rather than
      // letting a developer re-run `login` three times.
      //
      // This client no longer presents a key as a Bearer, so reaching this
      // means something else did: a stale extension build, or a deployment
      // reached through another path.
      ...noteForGatewayRefusal(error, probe.status, probe.body),
    };
  }

  let available = 0;
  let total = 0;
  let unavailable: string[] = [];
  try {
    const body = JSON.parse(probe.body) as {
      models?: { id?: string; available?: boolean; unavailable_reason?: string }[];
    };
    const models = body.models ?? [];
    total = models.length;
    available = models.filter((model) => model.available).length;
    unavailable = models
      .filter((model) => !model.available)
      .map((model) => `${model.id}: ${model.unavailable_reason ?? 'unavailable'}`);
  } catch {
    /* fall through to the counts we have */
  }

  // SCOPE, stated because this check was read as more than it is. On
  // 2026-11-27 it reported `2/5 models available` -- true, and measured from
  // the gateway -- while every turn was refused before starting, 12 attempts
  // over four minutes, by an unreachable usage authority behind
  // `/api/dev/agent/turn`. A reachable model list is not a runnable agent,
  // and a user reading `OK agent gateway` went on to watch `exec` fail.
  //
  // The honest fix is to name what was measured rather than to probe a turn:
  // a turn costs a real model call and a real quota reservation, which a
  // diagnostic should not spend without being asked.
  const scope =
    'Measured by listing models. A turn is NOT probed here, so this says ' +
    'nothing about whether `eventium exec` can start one.';
  const notes = [...(unavailable.length > 0 ? [unavailable.join('; ')] : []), scope];

  return {
    name: 'agent gateway',
    status: available > 0 ? 'ok' : 'warn',
    detail: `${available}/${total} models listed available`,
    elapsedMs: Date.now() - started,
    note: notes.join('; '),
  };
}


/**
 * What to tell a developer about a refused gateway probe.
 *
 * Two refusals here have remedies the server's own wording points away from,
 * so repeating its sentence is worse than useless.
 */
/**
 * Only a `/`-rooted path of unremarkable characters. Deliberately an
 * acceptance pattern rather than a blocklist.
 *
 * This value arrives in a server response and is printed into a terminal for
 * a developer to copy and open. An absolute `https://...` from the body is
 * REJECTED on purpose: accepting one is how a remedy line becomes a link to
 * somewhere else entirely. If the server starts sending absolute URLs, that
 * is a change to review and then allow, not a case to guess at.
 */
const SERVER_REMEDY_PATH = /^\/[A-Za-z0-9._~\-/]*$/;

function safeServerPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SERVER_REMEDY_PATH.test(trimmed)) return null;
  if (trimmed.includes('..')) return null;
  // A LEADING `//` IS A HOST, NOT A PATH. `//evil.example/pay` satisfies the
  // pattern above — it is all slashes, letters and dots — and reads as a
  // rooted path right up until someone pastes it into a browser, where it is
  // protocol-relative and resolves to another origin. Found by writing the
  // test for the absolute-URL case and then asking what else the pattern
  // admits.
  if (trimmed.startsWith('//')) return null;
  return trimmed;
}

/** Server prose, stripped of anything that can move a terminal cursor. */
function oneLine(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function absolutize(path: string, apiBase?: string): string {
  // Measured 2026-11-26 on the real hosts, not through a test client:
  //   api.eventium.ai/docs/guides/plans-and-usage.html  -> 302
  //     -> developer.eventium.ai/docs/guides/plans-and-usage.html -> 200 (1 hop)
  // So joining the server's relative path to the API base resolves correctly.
  // Without a base, say what the path is relative to rather than printing a
  // bare `/docs/...` that resolves against nothing the reader can see.
  //
  // THE JOIN IS FAITHFUL TO THE CONFIGURED HOST, AND THAT IS DELIBERATE.
  // The same path was measured on a pre-production stack: its API host
  // answers 404 (both tries), and its developer host does not connect at all.
  // So a CLI pointed at that API host prints a remedy that 404s.
  //
  // Do NOT "fix" that by mapping such a host to a developer host, or by
  // hardcoding developer.eventium.ai here. The server sent a path relative
  // to itself; reporting it against the host that sent it is the honest
  // thing, and a 404 is then a property of that deployment rather than a
  // client bug. Hardcoding an origin is correct exactly until the hosts
  // change, and this tree has already been bitten by that.
  //
  // The consequence that matters is for EVIDENCE, not for the client: a
  // remedy re-probe must name the host it ran against, or it records
  // something production does not have.
  if (!apiBase) return `${path}   (relative to the API host)`;
  return `${apiBase.replace(/\/+$/, '')}${path}`;
}

/**
 * The remedy the server named, when it names one.
 *
 * The server's richer refusal carries `detail`, `activation_guide`,
 * `developer_portal` and `activation_requires_session`. This CONSUMES those
 * fields when present and says nothing when they are absent, which is the
 * pre-deploy shape and also any future shape that drops one.
 *
 * It does NOT assert on the field set anywhere: pinning a body is how a
 * later DX improvement reads as a regression.
 */
function serverRemedy(body: string, apiBase?: string): string | null {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== 'object') return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }

  const lines: string[] = [];
  if (typeof parsed.detail === 'string') {
    const detail = oneLine(parsed.detail);
    if (detail) lines.push(detail);
  }
  const guide = safeServerPath(parsed.activation_guide);
  if (guide) lines.push(`Guide:  ${absolutize(guide, apiBase)}`);
  const portal = safeServerPath(parsed.developer_portal);
  if (portal) lines.push(`Portal: ${absolutize(portal, apiBase)}`);
  if (parsed.activation_requires_session === true) {
    lines.push(
      'Activation needs a signed-in session — an API key cannot grant its own entitlement.',
    );
  }
  return lines.length ? lines.join('\n') : null;
}

export function noteForGatewayRefusal(
  error: { message: string },
  status: number,
  body: string,
  apiBase?: string,
): { note?: string } {
  // The server's own classification, when it offers one.
  //
  // Read from the RAW BODY rather than the mapped error: the body is what
  // changes when the server's richer refusal is deployed, and a mapping cannot be
  // relied on to carry a field it has never seen. It may be absent, which is
  // why every branch below has a fallback.
  let reason = '';
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    if (typeof parsed.reason === 'string') reason = parsed.reason;
  } catch {
    /* not JSON, or not this shape — the status-based branches still apply */
  }

  // THE ONE THAT WOULD COST THE READER MONEY.
  //
  // `atlas_entitlement_unverified` is 503 and retryable: the entitlement
  // LOOKUP failed, which is a dependency problem and not a claim about the
  // account. Reporting it as "no Atlas access" would tell a fully entitled
  // developer to go and buy something. Matched on the reason OR the status,
  // so it is right before the field exists and after.
  if (reason === 'atlas_entitlement_unverified' || status === 503) {
    return {
      note:
        'The entitlement LOOKUP failed — this says nothing about your account. It is a ' +
        'dependency failure and it is retryable; try again shortly. Do not buy anything on ' +
        'the strength of this message.',
    };
  }

  if (reason === 'atlas_entitlement_inactive') {
    return {
      note:
        'An Atlas entitlement exists on this account but is NOT ACTIVE. That is a different ' +
        'state from having none — reactivating is the remedy, not purchasing again.',
    };
  }
  // A refusal of the credential's KIND reads exactly like a refusal of its
  // value: same 401, same AUTHENTICATION_REQUIRED. The remedies are
  // opposites — signing in again mints another credential of the same
  // unusable kind.
  //
  // This client no longer presents a key as a Bearer, so reaching this means
  // something else did: a stale extension build, or another path.
  if (isCredentialKindRefused(error.message)) {
    return {
      note:
        'The server refused the KIND of credential, not its value — re-running ‘eventium login’ ' +
        'will not help. This build presents API keys as X-Api-Key, so a Bearer refusal means an ' +
        'older build or another client made the request.',
    };
  }

  // "Atlas access required" on THIS path is not about your Atlas plan.
  //
  // THIS FUNCTION IS THE GATEWAY LANE, and that is what makes the advice
  // below safe to state so firmly. The server exempts exactly two routes
  // from the Atlas entitlement check, by path prefix:
  //
  //     /api/dev/agent/
  //
  // pinned by a server-side test to
  // `{/api/dev/agent/models, /api/dev/agent/turn}` — the two this client
  // calls (`transport/gateway.ts:39-40`). So on this lane a 403 means the
  // exemption is not live on the RUNNING build: not yet deployed, or
  // regressed. It is never the developer's entitlement.
  //
  // The same status on `/v1/` means the OPPOSITE — there the gate is
  // deliberate and permanent, and no deploy clears it. Do not reuse this
  // note for that lane; an earlier version of it said "This is a DEPLOYMENT
  // gap, not your entitlement" for any Atlas 403, which is actively wrong
  // for `/v1/` and sends a developer to wait for a release that will never
  // fix them.
  //
  // The server's check returns early for a sandbox key, so a SANDBOX key is
  // not subject to the gate while a real one is. That is why sandbox-based testing never saw
  // it, and it is worth telling a developer who is about to conclude their
  // own key is broken.
  if (status === 403 && /atlas access required/i.test(error.message)) {
    const remedy = serverRemedy(body, apiBase);
    return {
      note:
        'This is a DEPLOYMENT state, not your entitlement. The Developer Agent Gateway is exempt ' +
        'from the Atlas entitlement check by design, and a 403 here means that exemption ' +
        'is not live on the build currently running — so every real API key is refused while a ' +
        'sandbox key is not. Nothing you can change locally affects it. Atlas MEMORY routes and ' +
        'the /v1/ session API genuinely do need an account entitlement, which is a separate ' +
        'matter and is NOT fixed by any deploy.' +
        (remedy ? `\n${remedy}` : ''),
    };
  }

  return {};
}

/** Exported for its tests. */
export async function checkMcp(
  context: Context,
  credential: Awaited<ReturnType<Context['credential']>>,
): Promise<CheckResult> {
  const started = Date.now();

  // The MCP endpoint is advertised by the API rather than assumed, so a
  // different deployment is followed rather than hard-coded.
  //
  // The production MCP is assumed ONLY for the production API host. For any
  // other host a silent public-config ends the check here: probing the
  // production MCP would send this host's credential to it.
  let mcpUrl: string | null =
    context.endpoint.isProduction ? 'https://mcp.eventium.ai/mcp' : null;
  const config = await probe_(`${context.endpoint.baseUrl}/api/public-config`, {});
  if (config.ok) {
    try {
      const body = JSON.parse(config.body) as { mcp_url?: unknown };
      if (typeof body.mcp_url === 'string' && body.mcp_url.trim() !== '') mcpUrl = body.mcp_url.trim();
    } catch {
      /* keep what we have */
    }
  }
  if (mcpUrl === null) {
    return {
      name: 'mcp',
      status: 'fail',
      detail: "could not find this host's MCP",
      note:
        `${context.endpoint.origin} did not say where its MCP is in its public configuration, and ` +
        "only the production host's MCP is assumed. Nothing was sent to any MCP.",
    };
  }
  // The same rule `resolveMcpUrl` applies, before any probe below uses it.
  if (!mcpUrlMayCarryCredential(mcpUrl)) {
    return {
      name: 'mcp',
      status: 'fail',
      detail: 'this host names an MCP that is not https',
      note:
        `${context.endpoint.origin} says its MCP is at ${mcpUrl}, which is not an https address. ` +
        'Nothing was sent to it. Its operator has to publish an https address.',
    };
  }

  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  const token = credential?.accessToken;
  if (!apiKey && !token) {
    return { name: 'mcp', status: 'skip', detail: 'no credential to probe with' };
  }

  // REACHABILITY FIRST, so an unreachable host and a refused credential are
  // distinguishable rather than collapsed.
  const probe = await probe_(mcpUrl.replace(/\/mcp$/, '/health'), {});
  if (!probe.ok) {
    return {
      name: 'mcp',
      status: 'warn',
      detail: probe.summary,
      elapsedMs: Date.now() - started,
      note: `Advertised endpoint: ${mcpUrl}`,
    };
  }

  // THEN AUTHORIZATION, which is what this check previously never tested.
  //
  // It used to stop at the line above and report `reachable at <url>` as OK.
  // Measured against production with a real credential, `doctor` said OK
  // while `eventium mcp` was refused on the same host in the same minute --
  // and a developer reads `OK mcp` directly under `OK signed in` and
  // concludes authorized MCP works.
  //
  // The mechanism was worse than the symptom: the credential above was
  // resolved, used only to decide whether to SKIP, and then discarded. The
  // probe hit `/health`, which does not authenticate. So this check could
  // never fail for an authorization reason -- the only reason it has ever
  // failed in practice.
  //
  // `listTools()` is the same call `eventium mcp` makes, deliberately: a
  // diagnostic that predicts a command must exercise that command's path,
  // or it is answering an easier question than the one being asked.
  const mcpToken = tokenForMcp(apiKey, credential);
  const client = new McpClient({
    url: mcpUrl,
    token: mcpToken.token,
    clientVersion: VERSION,
    kind: headerKind(mcpToken.kind),
  });
  try {
    const tools = await client.listTools();
    return {
      name: 'mcp',
      status: 'ok',
      detail: `authorized at ${mcpUrl} · ${tools.length} tool${tools.length === 1 ? '' : 's'}`,
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    const status = (error as { status?: number }).status;

    // THE DISCRIMINATOR, and its premise narrowed on 2026-11-29.
    //
    // It read "one refusal cannot separate the three causes
    // `explainMcpRefusal` lists". The server in fact NAMES the cause -- it
    // answers that a narrow product assertion or a registered developer
    // credential is required -- so the three-guess framing is gone and the
    // message now repeats what was said.
    //
    // The second credential is still worth trying, for a narrower reason:
    // it separates "this CREDENTIAL is not registered" from "this ACCOUNT
    // is on neither lane". This host accepts both kinds, so if the API key
    // is accepted where the memory token was not, the problem is the token
    // rather than the account, and `eventium login` is then right advice
    // instead of wrong.
    //
    // Only attempted when the first try FAILED and a genuinely different
    // credential exists, so the ordinary path costs nothing.
    const other = otherCredential(mcpToken, apiKey, credential);
    let secondOpinion = '';
    if (other) {
      try {
        const retry = new McpClient({
          url: mcpUrl,
          token: other.token,
          clientVersion: VERSION,
          // The OTHER kind, in the OTHER header. Sending it as Bearer too
          // would make this a second measurement sharing the first one's
          // defect, which looks like corroboration and is not.
          kind: headerKind(other.kind),
        });
        const tools = await retry.listTools();
        // The primary lane was refused but the OTHER lane WORKS, so MCP is
        // authorized for this account — and `eventium mcp`/`eventium memory`
        // fall back to exactly this lane (measured 2026-12-11), so the honest
        // verdict is OK rather than a FAIL that contradicts commands the
        // developer can run successfully right now.
        return {
          name: 'mcp',
          status: 'ok',
          detail:
            `authorized at ${mcpUrl} via the ${describeKind(other.kind)} · ` +
            `${tools.length} tool${tools.length === 1 ? '' : 's'}`,
          elapsedMs: Date.now() - started,
          note:
            `The ${describeKind(mcpToken.kind)} was refused` +
            `${status === undefined ? '' : ` (HTTP ${status})`}, but the ` +
            `${describeKind(other.kind)} is accepted — the lane the CLI falls back to. ` +
            'A stale memory token is not a broken account.',
        };
      } catch (retryError) {
        const retryStatus = (retryError as { status?: number }).status;
        secondOpinion =
          ` The ${describeKind(other.kind)} is also refused` +
          `${retryStatus === undefined ? '' : ` (HTTP ${retryStatus})`}. Two different ` +
          'credentials refused by the same host points past either of them, at the account.';
      }
    }

    return {
      name: 'mcp',
      status: 'fail',
      // Says WHICH gate refused. "reachable" was true and useless here.
      detail: `reachable but NOT authorized${status === undefined ? '' : ` (HTTP ${status})`}`,
      elapsedMs: Date.now() - started,
      note:
        (explainMcpRefusal(status ?? 0, mcpToken.kind, {
          // The server's sentence, which this check also used to discard.
          said: error instanceof Error ? error.message : undefined,
          // And the structured code, which is what decides WHICH gate refused.
          // Without it this check would print the two-lane explanation for an
          // entitlement refusal — naming the wrong gate in a diagnostic whose
          // whole job is to name the right one.
          code: typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined,
        }) ??
          `The host answered at ${mcpUrl} and refused this credential. Reachability is not authorization.`) +
        secondOpinion,
    };
  }
}

/** MCP's credential vocabulary mapped to the transport's header kinds. */
function headerKind(kind: McpCredential['kind']): 'api-key' | 'oauth-token' {
  return kind === 'api-key' ? 'api-key' : 'oauth-token';
}

function describeKind(kind: McpCredential['kind']): string {
  return kind === 'memory-token' ? 'memory token' : 'developer API key';
}

/**
 * A credential of the OTHER kind, when one exists.
 *
 * Returns null when there is nothing genuinely different to try — retrying
 * the same credential and reporting agreement would be a second measurement
 * of the first, which looks like corroboration and is not.
 */
function otherCredential(
  tried: McpCredential,
  apiKey: string | undefined,
  credential: Awaited<ReturnType<Context['credential']>>,
): McpCredential | null {
  if (tried.kind === 'memory-token') {
    return apiKey ? { token: apiKey, kind: 'api-key' } : null;
  }
  return credential?.accessToken
    ? { token: credential.accessToken, kind: 'memory-token' }
    : null;
}

/**
 * Which credential the MCP host should be offered, and what kind it is.
 *
 * Mirrors `commands/mcp.ts`: the memory token when there is one, otherwise
 * the developer API key. The KIND travels with it because the refusal
 * explanation differs -- an expired OAuth token and an unentitled API key
 * produce the same status from that host.
 */
function tokenForMcp(
  apiKey: string | undefined,
  credential: Awaited<ReturnType<Context['credential']>>,
): McpCredential {
  if (credential?.accessToken) return { token: credential.accessToken, kind: 'memory-token' };
  return { token: apiKey ?? '', kind: 'api-key' };
}

interface ProbeResult {
  ok: boolean;
  status: number;
  body: string;
  summary: string;
  attempts: number;
  headers: Headers | null;
}

/**
 * One probe, retried.
 *
 * The retry exists because of this platform specifically: the shared edge
 * proxy is CPU-starved and returns intermittent 502s, so concluding from a
 * single failure would make the doctor itself unreliable.
 */
/**
 * Can the remote-recovery commands reach their routes?
 *
 * `eventium events`, `eventium approvals` and their editor equivalents depend
 * on `/v1` routes that nothing else in this file looks at — and this page is
 * what the documentation tells a developer to trust over the docs, so a
 * capability it cannot see is a capability they cannot diagnose.
 *
 * ## REGISTRATION IS NOT AVAILABILITY, which is the whole point of this check
 *
 * The gateway's auth layer refuses BEFORE forwarding to Apex. So a 401 proves
 * only that the route is registered at the edge; it says nothing about whether
 * Apex serves it. That is not hypothetical — it is the live state at the time
 * of writing: the API proxy carries the discovery routes and Apex was rolled
 * back to a build that predates them, so the edge answers 401 and an
 * authenticated call would reach Apex's 404. A check reporting "reachable" off
 * a 401 would be confidently wrong, and re-running it would never say
 * otherwise.
 *
 * So the two outcomes are named separately and an unauthenticated run says
 * explicitly which of the two it measured.
 *
 * ## The cancel route is deliberately NOT probed
 *
 * `POST /v1/requests/{id}/cancel` is the third route these commands use, and a
 * diagnostic does not send writes. Probing it with an unused id would almost
 * certainly 404 harmlessly — "almost certainly" is not a standard a diagnostic
 * gets to apply to a write it did not have to make. Its absence is stated
 * rather than left as a silent gap in the coverage.
 */
/**
 * WHICH ACCOUNT this credential authenticates as.
 *
 * ## The gap this fills, which the `signed in` row already admitted
 *
 * That row reports `key <fingerprint> (local fingerprint -- not the server
 * key id or key_hash)`. The parenthetical is an admission: the fingerprint is
 * computed here from the key material and identifies nothing on the server.
 * So a developer refused with *"This account lacks the entitlement"* had no
 * way to find out WHICH account that is -- and the two surfaces that would
 * say (`/api/projects`, `/api/workspaces`, which return an `owner_user_id`)
 * are behind the very gate doing the refusing. Circular by construction.
 *
 * `GET /api/me/capabilities` is in the published contract, it requires an
 * authenticated user, and the server's identity check accepts `X-Api-Key` -- so a
 * key can ask. The document's `subject.id` is the authenticated user id.
 *
 * ## Only two fields are read, deliberately
 *
 * `subject.id` and `subject.type`, never the document. A capability document
 * carries subscription state, trial timestamps and scope rows, none of which
 * this check needs, and a diagnostic that prints whatever it received is how
 * something lands in a terminal, a screenshot or a bug report that should
 * not have. Naming the two fields is narrower than filtering out the rest.
 */
async function checkAccountIdentity(
  context: Context,
  credential: Awaited<ReturnType<Context['credential']>>,
): Promise<CheckResult> {
  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  if (!apiKey) {
    return {
      name: 'account',
      status: 'skip',
      detail: 'needs an API key to ask',
      note: 'Sign in first. Without a credential there is no account to report.',
    };
  }

  const started = Date.now();
  const CAPABILITIES_PATH = '/api/me/capabilities';
  const probe = await probe_(`${context.endpoint.baseUrl}${CAPABILITIES_PATH}`, {
    ...authorizationHeaders(apiKey, 'api-key'),
    Accept: 'application/json',
  });
  const elapsedMs = Date.now() - started;

  if (isNotRegistered(probe.status, CAPABILITIES_PATH)) {
    return {
      name: 'account',
      status: 'warn',
      detail: `not served (${probe.status})`,
      elapsedMs,
      note: 'This deployment does not serve /api/me/capabilities, so the account cannot be named here.',
    };
  }

  if (!probe.ok) {
    const spoken = refusalSentence(probe.body);
    return {
      name: 'account',
      status: 'warn',
      detail: `could not be read (HTTP ${probe.status})${spoken === undefined ? '' : `: ${spoken}`}`,
      elapsedMs,
      ...(probe.headers?.get('x-request-id')
        ? { requestId: probe.headers.get('x-request-id')! }
        : {}),
      note:
        'The credential did not resolve to an account here. That is not proof the credential is ' +
        'bad: this endpoint has its own gate, and a refusal from it says nothing about the ' +
        'others.',
    };
  }

  let subjectId: string | undefined;
  let subjectType: string | undefined;
  try {
    const body = JSON.parse(probe.body) as {
      subject?: { id?: unknown; type?: unknown };
    };
    if (typeof body.subject?.id === 'string' && body.subject.id.trim() !== '') {
      subjectId = body.subject.id.trim();
    }
    if (typeof body.subject?.type === 'string') subjectType = body.subject.type;
  } catch {
    /* fall through to the unreadable branch below */
  }

  if (subjectId === undefined) {
    return {
      name: 'account',
      status: 'warn',
      detail: 'answered, but named no subject',
      elapsedMs,
      note: 'A 200 carrying no `subject.id` is not an anonymous account — it is an answer this client could not read.',
    };
  }

  return {
    name: 'account',
    status: 'ok',
    detail: `${subjectId}${subjectType === undefined ? '' : ` (${subjectType})`}`,
    elapsedMs,
    note:
      'The AUTHENTICATED account id, read from /api/me/capabilities under this credential — ' +
      'not inferred from a config file or an email address. This is the subject any ' +
      'account-scoped grant must name.',
  };
}

/**
 * The server's own sentence about a refusal, or nothing.
 *
 * Deliberately returns `undefined` rather than a placeholder when the body
 * carries no reason, so a caller can tell "the server said nothing" from "the
 * server said something unhelpful" — those warrant different advice, and
 * collapsing them is how a probe ends up asserting a gate it never saw.
 *
 * Both shapes, for the same reason `refusalDetail` reads both: the gateway
 * refuses with `error`, and anything Apex refuses is forwarded with `detail`.
 */
function refusalSentence(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string } | string;
      detail?: unknown;
    };
    if (typeof parsed.error === 'string') {
      return parsed.error.trim() === '' ? undefined : parsed.error.trim();
    }
    const message = parsed.error?.message;
    if (typeof message === 'string' && message.trim() !== '') return message.trim();
    if (typeof parsed.detail === 'string' && parsed.detail.trim() !== '') return parsed.detail.trim();
    return undefined;
  } catch {
    return undefined;
  }
}

async function checkRemoteRecovery(
  context: Context,
  credential: Awaited<ReturnType<Context['credential']>>,
): Promise<CheckResult> {
  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  // A syntactically valid UUID that addresses nothing. The routes take UUIDs,
  // and a malformed one would be refused by path validation before the route
  // itself was reached — which would look exactly like "not served".
  const NIL = '00000000-0000-4000-8000-000000000000';
  const routes: readonly { label: string; url: string }[] = [
    { label: 'approvals', url: `${context.endpoint.baseUrl}/v1/approvals?session_id=${NIL}` },
    { label: 'event replay', url: `${context.endpoint.baseUrl}/v1/sessions/${NIL}/events` },
  ];

  const started = Date.now();
  const headers = apiKey ? { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' } : { Accept: 'application/json' };

  const seen: { label: string; status: number; body: string; url: string; requestId?: string }[] = [];
  for (const route of routes) {
    const probe = await probe_(route.url, headers);
    seen.push({
      label: route.label,
      status: probe.status,
      body: probe.body,
      url: route.url,
      ...(probe.headers?.get('x-request-id')
        ? { requestId: probe.headers.get('x-request-id')! }
        : {}),
    });
  }

  const elapsedMs = Date.now() - started;
  // 🔴 PER-FAMILY, and these are `/v1` routes. `isNotRegistered` used to be
  // family-blind (404 || 405), which on `/v1` reads a REGISTERED route that
  // refused the method as an absent one -- and this check then reports
  // "not served ... retrying will not change that" about a route that is
  // there. The url is passed so the reading matches the family it came from.
  const absent = seen.filter((entry) => routeNotServed(entry.status, entry.url));
  const methodRefused = seen.filter((entry) => methodNotAllowed(entry.status, entry.url));
  const unreached = seen.filter((entry) => entry.status === 0);
  const describe = seen.map((entry) => `${entry.label} ${entry.status || 'no answer'}`).join(', ');

  if (unreached.length === seen.length) {
    return {
      name: 'remote recovery',
      status: 'warn',
      detail: 'no answer from either route',
      elapsedMs,
      note: 'The endpoint did not answer. This says nothing about the routes; retry before concluding.',
    };
  }

  if (absent.length > 0) {
    return {
      name: 'remote recovery',
      status: 'fail',
      detail: `not served: ${absent.map((entry) => entry.label).join(', ')} (${describe})`,
      elapsedMs,
      note:
        'A 404 or 405 means this deployment does not serve the route, so the matching command ' +
        'cannot work here and retrying will not change that. The other commands are unaffected.',
    };
  }

  if (!apiKey) {
    // Informative WITHOUT a credential, unlike most checks here — a 401
    // against a 404 genuinely separates registered from absent. But it
    // separates nothing else, and saying so is the point.
    return {
      name: 'remote recovery',
      status: 'warn',
      detail: `registered at the edge, availability unmeasured (${describe})`,
      elapsedMs,
      note:
        'Both routes are registered: they refuse rather than 404. That is REGISTRATION, not ' +
        'availability — the gateway refuses before forwarding, so this cannot tell whether the ' +
        'upstream serves them. Sign in and re-run to measure the rest.',
    };
  }

  const refused = seen.filter((entry) => entry.status === 401 || entry.status === 403);
  if (refused.length > 0) {
    // NAME THE GATE, do not guess at it. This said "a 403 here is more likely
    // an account entitlement than a key scope" -- a reasonable prior, and a
    // prior where the server had already supplied the answer in the body.
    // Measured on 2026-11-28 the gate replies `Atlas access required`, and a
    // developer reading "more likely" has to go and find that out for
    // themselves. "A refusal is not evidence of the control you were testing"
    // cuts both ways: name which gate refused, from what it said.
    const spoken = refused
      .map((entry) => refusalSentence(entry.body))
      .filter((line): line is string => line !== undefined);
    const gate = spoken.length > 0 ? spoken[0] : undefined;
    const entitlement =
      gate !== undefined && /atlas_entitlement_absent|entitlement|atlas access required/i.test(gate);

    // The correlation id from the first refusing route, so the refusal is
    // quotable in the gateway logs. First refused entry: the detail already
    // lists both routes, and one id finds the request that carried this gate.
    const refusedRequestId = refused.map((entry) => entry.requestId).find((id) => id !== undefined);
    return {
      name: 'remote recovery',
      status: 'fail',
      detail: `credential refused (${describe})${gate === undefined ? '' : `: ${gate}`}`,
      elapsedMs,
      ...(refusedRequestId ? { requestId: refusedRequestId } : {}),
      note: entitlement
        ? 'The routes are registered and this credential was REFUSED BY THE ENTITLEMENT GATE, ' +
          'which the server named itself. Signing in again will not help: the remedy is an ' +
          'entitlement on the ACCOUNT, and another key will be refused identically.'
        : gate === undefined
          ? 'The routes are registered but this credential was not accepted, and the server gave ' +
            'no reason. A 403 here is often an account entitlement rather than a key scope, but ' +
            'that is not established by this probe.'
          : 'The routes are registered but this credential was not accepted for them. The ' +
            'sentence above is the server\'s own, and it does not name the entitlement gate.',
    };
  }

  return {
    name: 'remote recovery',
    status: 'ok',
    // 422 is the STRONGEST signal short of real data: the request reached the
    // handler's validation, which means the route is served and the
    // credential was accepted. Reported as reachable, not as working.
    detail: `reachable (${describe})`,
    elapsedMs,
    note:
      'Reachable with this credential. `eventium cancel` uses a third route that is not probed ' +
      'here, because a diagnostic does not send writes.',
  };
}

async function probe_(url: string, headers: Record<string, string>): Promise<ProbeResult> {
  let last: ProbeResult = {
    ok: false,
    status: 0,
    body: '',
    summary: 'not attempted',
    attempts: 0,
    headers: null,
  };

  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json', ...headers },
        signal: controller.signal,
      });
      const body = await response.text();
      last = {
        ok: response.ok,
        status: response.status,
        body,
        summary: response.ok ? 'ok' : `HTTP ${response.status}`,
        attempts: attempt + 1,
        headers: response.headers,
      };
      // A 4xx is the service's answer, not a flake; do not retry it.
      if (response.ok || (response.status >= 400 && response.status < 500)) return last;
    } catch (error) {
      const aborted = controller.signal.aborted;
      last = {
        ok: false,
        status: 0,
        body: '',
        // A timeout is reported as a timeout, not as "unreachable": a slow
        // host and a dead one need different responses from the reader.
        summary: aborted
          ? `no answer within ${PROBE_TIMEOUT_MS / 1000}s`
          : describe(error),
        attempts: attempt + 1,
        headers: null,
      };
    } finally {
      clearTimeout(timer);
    }

    if (attempt < PROBE_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt, 300, 3_000)));
    }
  }

  return last;
}

function toError(probe: ProbeResult): EventiumRuntimeError {
  let payload: unknown = null;
  try {
    payload = JSON.parse(probe.body);
  } catch {
    /* opaque */
  }
  return normaliseGatewayError({
    status: probe.status || undefined,
    payload,
    fallbackText: payload === null ? probe.body : undefined,
    ...(probe.headers?.get('x-request-id')
      ? { requestId: probe.headers.get('x-request-id')! }
      : {}),
  });
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const inner = cause instanceof Error ? ` (${cause.message})` : '';
    return `${error.message}${inner}`;
  }
  return String(error);
}

/**
 * Whether a status means "this endpoint is not registered here".
 *
 * The measurement and the 405-not-404 mechanism now live in the runtime, at
 * `runtime/src/route-presence.ts`, because this module is a CLI *command* and
 * the VS Code extension cannot import it. It could not, and so it kept its own
 * 404-only copy and could never report absence against the real API.
 *
 * Re-exported under the old name so the four call sites below and
 * `cli/test/absence.test.ts` keep reading the way they did.
 */
export function isNotRegistered(status: number, urlOrPath: string): boolean {
  return routeNotServed(status, urlOrPath);
}

