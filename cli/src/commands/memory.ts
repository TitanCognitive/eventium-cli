/**
 * `eventium memory` — inspect the project memory the agent can reach.
 *
 * Memory lives in Atlas and is reached only through the governed Eventium MCP
 * tools. This command reads what is already stored for the signed-in scope; it
 * does not index the repository, upload files, or store anything unless the
 * developer explicitly asks it to with `remember`.
 *
 * Visibility is the point. A developer should be able to answer "what does
 * this thing know about my project?" without reading source, which is why
 * `list` and `recall` exist at all.
 */

import os from 'node:os';

import { McpClient, EventiumRuntimeError } from '@eventium/agent-runtime';

import { VERSION } from '../version.js';
import { flagBoolean, flagNumber, flagString, type ParsedArgs } from '../args.js';
import { tokenExpired } from '../credentials.js';
import { applyAccountScopeDefault } from '../account-scope-default.js';
import type { Context } from '../context.js';
import { EVENTIUM_MCP } from '../mcp-config.js';
import {
  applyPlan,
  detectInstalledClients,
  inspectInstalls,
  repairPlan,
  removePlan,
  selectPlan,
  type EntryResult,
  type InitScope,
  type RemoveEntryResult,
} from '../memory-init.js';
import { resolveMcpUrl } from './mcp.js';
import { rule } from '../ui/brand.js';
import { wrapText } from '../ui/terminal.js';
import { renderMemoryReply } from './memory-render.js';
import { memoryActionWords, resolveMemoryAction } from './memory-actions.js';

export async function runMemory(context: Context, args: ParsedArgs): Promise<number> {
  const word = args.positionals[0] ?? 'status';
  // Names and aliases come from ONE table, which the help text is generated
  // from too, so the two cannot drift apart again.
  const action = resolveMemoryAction(word)?.name;

  switch (action) {
    case 'init':
      return initConfig(context, args);
    case 'clients':
      return clientsStatus(context, args);
    case 'repair':
      return repairConfig(context, args);
    case 'remove':
      return removeConfig(context, args);
    case 'status':
      return status(context);
    case 'recall':
      return recall(context, args);
    case 'list':
      return recent(context, args);
    case 'remember':
      return remember(context, args);
    default:
      context.write(
        `${context.style.danger(`Unknown action ‘${word}’.`)} ${context.style.dim(
          `Try ${memoryActionWords().join(', ')}.`,
        )}\n`,
      );
      return 2;
  }
}

/**
 * `eventium memory init` — configure native MCP clients to reach Eventium's
 * governed Atlas memory, by SAFELY MERGING each client's own config file.
 *
 * The dangerous outcomes (clobbering a developer's other MCP servers, writing a
 * credential to disk) are made impossible in `mcp-config.ts`; this function is
 * the user-facing shell: resolve the plan, preview it under `--dry-run`, apply
 * it, and report per file what changed. The token is referenced by env var and
 * is never written anywhere.
 */
async function initConfig(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;
  const homeDir = os.homedir();
  // Resolve the live MCP endpoint and WRITE that, not a compiled-in address.
  // Resolving here is what lets a config written today point at a moved
  // endpoint tomorrow. On the production host an unreachable public config
  // still yields production's MCP; on any other host `resolveMcpUrl` throws
  // instead, so no config is written that would send that host's credential
  // to production.
  const mcpUrl = await resolveMcpUrl(context);

  const dryRun = flagBoolean(args, 'dry-run') ?? false;
  const force = flagBoolean(args, 'force') ?? false;
  const requested = (flagString(args, 'client') ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value !== '');
  const scopeFlag = (flagString(args, 'scope') ?? '').toLowerCase();
  const scope: InitScope =
    (flagBoolean(args, 'user') ?? false) || scopeFlag === 'user'
      ? 'user'
      : scopeFlag === 'all'
        ? 'all'
        : 'preferred';

  const detected = await detectInstalledClients(homeDir);
  const { plan, unsupported, unknown } = selectPlan(context.workspaceRoot, homeDir, {
    ...(requested.length > 0 ? { requested } : {}),
    detected,
    scope,
  });

  write(`\n${style.bold('Configure Eventium memory for your AI coding clients')}\n`);
  write(
    `${style.dim(
      `endpoint ${mcpUrl} · token read from $${EVENTIUM_MCP.tokenEnvVar} (never written to a file)`,
    )}\n`,
  );
  if (dryRun) write(`${style.warn(glyphs.warn)} ${style.dim('dry run — nothing will be written')}\n`);
  write('\n');

  for (const id of unknown) {
    write(`  ${style.danger(glyphs.cross)} ${style.bold(id)} — unknown client, skipped.\n`);
  }
  for (const id of unsupported) {
    write(`  ${style.warn(glyphs.warn)} ${style.bold(id)} — not auto-configured yet; add this server manually:\n`);
    write(`      ${style.dim(`url     ${EVENTIUM_MCP.url}`)}\n`);
    write(`      ${style.dim(`header  Authorization: Bearer \${${EVENTIUM_MCP.tokenEnvVar}}`)}\n`);
  }

  if (plan.length === 0) {
    write(`\n  ${style.dim('No writable client configuration was selected.')}`);
    if (requested.length === 0) {
      write(` ${style.dim('Nothing detected — try --client claude-code,vscode,codex.')}`);
    }
    write('\n\n');
    return unknown.length > 0 ? 2 : 0;
  }

  const results = await applyPlan(plan, dryRun, { force, url: mcpUrl });
  let refused = 0;

  for (const result of results) {
    const serves = result.clients.join(' + ');
    if (result.outcome === 'refused') {
      refused += 1;
      write(`  ${style.danger(glyphs.cross)} ${serves}\n`);
      write(`      ${style.dim(result.absPath)}\n`);
      write(`      ${style.danger(`refused — ${result.detail}. Left unchanged.`)}\n`);
      continue;
    }

    const applied = result.outcome === 'unchanged';
    const mark = applied || !dryRun ? glyphs.check : glyphs.bullet;
    write(`  ${style.ok(mark)} ${serves}\n`);
    write(`      ${style.dim(result.absPath)}\n`);
    write(`      ${style.dim(describeOutcome(result, dryRun))}\n`);
  }

  write('\n');
  write(`  ${style.bold('Next')}\n`);
  write(
    `  ${glyphs.arrow} ${style.dim(
      `set the token: export ${EVENTIUM_MCP.tokenEnvVar}=<your Eventium developer key>  (make one with ‘eventium login’ or in the portal)`,
    )}\n`,
  );
  if (results.some((result) => result.clients.some((label) => label.includes('Claude Code')))) {
    write(
      `  ${glyphs.arrow} ${style.dim(
        'Claude Code asks once to approve a new project MCP server (or run: claude mcp reset-project-choices).',
      )}\n`,
    );
  }
  write('\n');

  return refused > 0 ? 1 : 0;
}

/** A human phrase for a merge outcome, respecting dry-run tense. */
function describeOutcome(result: EntryResult, dryRun: boolean): string {
  switch (result.outcome) {
    case 'unchanged':
      return 'already configured';
    case 'created':
      return dryRun ? 'would create this file' : 'created';
    case 'added':
      return dryRun ? 'would add the eventium server' : 'added the eventium server';
    case 'updated':
      return dryRun ? 'would update the eventium server' : 'updated the eventium server';
    default:
      return result.outcome;
  }
}

/**
 * The plan for the config-lifecycle verbs (`clients`, `repair`, `remove`).
 * Unlike `init` these act on ALL supported clients by default and at `all`
 * scope — a developer repairing or removing wants every location touched, not
 * just the preferred one — while still honouring an explicit `--client` /
 * `--scope` / `--user`.
 */
async function configPlan(context: Context, args: ParsedArgs) {
  const homeDir = os.homedir();
  const requestedRaw = (flagString(args, 'client') ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value !== '');
  const scopeFlag = (flagString(args, 'scope') ?? '').toLowerCase();
  const scope: InitScope =
    (flagBoolean(args, 'user') ?? false) || scopeFlag === 'user'
      ? 'user'
      : scopeFlag === 'preferred'
        ? 'preferred'
        : 'all';
  const detected = await detectInstalledClients(homeDir);
  const requested = requestedRaw.length > 0 ? requestedRaw : ['claude-code', 'vscode', 'codex'];
  return selectPlan(context.workspaceRoot, homeDir, { requested, detected, scope });
}

/**
 * `eventium memory clients` — show, read-only, where the eventium MCP server is
 * configured and whether each entry is one this tool manages. Deliberately a
 * DISTINCT verb from `memory status` (which reports the Atlas memory token):
 * installation state and auth state are different questions. This verb is not an
 * acceptance gate — it is a convenience that reuses the same inspection the
 * repair pre-filter needs.
 */
async function clientsStatus(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;
  const asJson = flagBoolean(args, 'json') ?? false;
  const { plan, unknown } = await configPlan(context, args);

  // In --json mode stdout must be ONLY the JSON, so a caller can parse it; the
  // human header and notes are suppressed.
  if (!asJson) {
    write(`\n${style.bold('Eventium memory — MCP client configuration')}\n\n`);
    for (const id of unknown) {
      write(`  ${style.danger(glyphs.cross)} ${style.bold(id)} — unknown client.\n`);
    }
  }

  const results = await inspectInstalls(plan);

  // --json: machine-readable per-file state, for a caller that needs to branch
  // (the exit code is only
  // success-vs-refusal, and the detail belongs where a caller can read it).
  if (asJson) {
    const payload = results.map((r) => ({
      path: r.absPath,
      clients: r.clients,
      state: r.inspection.state,
      ...(r.inspection.url === undefined ? {} : { url: r.inspection.url }),
      otherServers: r.inspection.otherServers,
      ...(r.inspection.detail === undefined ? {} : { detail: r.inspection.detail }),
    }));
    write(`${JSON.stringify(payload, null, 2)}\n`);
    return results.some((r) => r.inspection.state === 'malformed') ? 1 : 0;
  }

  let configured = 0;
  let foreign = 0;
  let malformed = 0;

  for (const result of results) {
    const serves = result.clients.join(' + ');
    const { state, url, otherServers, detail } = result.inspection;
    switch (state) {
      case 'managed': {
        configured += 1;
        write(`  ${style.ok(glyphs.check)} ${serves} — configured\n`);
        write(`      ${style.dim(result.absPath)}\n`);
        const others = otherServers > 0 ? `, ${otherServers} other server${otherServers === 1 ? '' : 's'} preserved` : '';
        write(`      ${style.dim(`endpoint ${url ?? 'unknown'}${others}`)}\n`);
        break;
      }
      case 'foreign':
        foreign += 1;
        write(`  ${style.warn(glyphs.warn)} ${serves} — a server named “eventium” exists that Eventium did not create\n`);
        write(`      ${style.dim(result.absPath)}\n`);
        write(`      ${style.dim('left alone; repair/remove need --force to touch it')}\n`);
        break;
      case 'malformed':
        malformed += 1;
        write(`  ${style.danger(glyphs.cross)} ${serves} — unparseable (${detail ?? 'unknown'})\n`);
        write(`      ${style.dim(result.absPath)}\n`);
        break;
      default:
        write(`  ${style.dim(glyphs.bullet)} ${serves} — not configured\n`);
        write(`      ${style.dim(result.absPath)}\n`);
        break;
    }
  }

  write('\n');
  if (configured === 0 && foreign === 0 && malformed === 0) {
    write(`  ${style.dim('Not configured anywhere. Run ‘eventium memory init’ to set it up.')}\n\n`);
  } else {
    write(`  ${style.dim(`${configured} configured · repair with ‘eventium memory repair’, remove with ‘eventium memory remove’`)}\n\n`);
  }
  // Read-only: a malformed file is the only thing that makes this a failure.
  return malformed > 0 ? 1 : 0;
}

/**
 * `eventium memory repair` — restore the eventium entry to canonical wherever it
 * already exists, WITHOUT creating new installs. A managed entry that drifted
 * (stale endpoint, a field edited out) is rebuilt; an already-correct one is a
 * no-op; a same-named entry this tool did not write, or a malformed file, is
 * refused (use --force for the former). Every other server in each file
 * survives — that is guaranteed by the shared merge core.
 */
async function repairConfig(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;
  const dryRun = flagBoolean(args, 'dry-run') ?? false;
  const force = flagBoolean(args, 'force') ?? false;
  const asJson = flagBoolean(args, 'json') ?? false;
  const mcpUrl = await resolveMcpUrl(context);
  const { plan } = await configPlan(context, args);

  if (!asJson) {
    write(`\n${style.bold('Repair Eventium memory configuration')}\n`);
    if (dryRun) write(`${style.warn(glyphs.warn)} ${style.dim('dry run — nothing will be written')}\n`);
    write('\n');
  }

  const results = await repairPlan(plan, dryRun, { force, url: mcpUrl });

  if (asJson) {
    const payload = results.map((r) => ({
      path: r.absPath,
      clients: r.clients,
      outcome: r.outcome,
      wrote: r.wrote,
      ...(r.detail === undefined ? {} : { detail: r.detail }),
    }));
    write(`${JSON.stringify(payload, null, 2)}\n`);
    return results.some((r) => r.outcome === 'refused') ? 1 : 0;
  }

  if (results.length === 0) {
    write(`  ${style.dim('No eventium entry found in any client config — nothing to repair.')}\n`);
    write(`  ${style.dim('Run ‘eventium memory init’ to configure a client.')}\n\n`);
    return 0;
  }

  let refused = 0;
  for (const result of results) {
    const serves = result.clients.join(' + ');
    if (result.outcome === 'refused') {
      refused += 1;
      write(`  ${style.danger(glyphs.cross)} ${serves}\n`);
      write(`      ${style.dim(result.absPath)}\n`);
      write(`      ${style.danger(`refused — ${result.detail ?? 'cannot repair safely'}. Left unchanged.`)}\n`);
      continue;
    }
    const verb =
      result.outcome === 'unchanged'
        ? 'already canonical'
        : dryRun
          ? 'would restore the eventium server'
          : 'restored the eventium server';
    const mark = result.outcome === 'unchanged' || !dryRun ? glyphs.check : glyphs.bullet;
    write(`  ${style.ok(mark)} ${serves}\n`);
    write(`      ${style.dim(result.absPath)}\n`);
    write(`      ${style.dim(verb)}\n`);
  }
  write('\n');
  return refused > 0 ? 1 : 0;
}

/**
 * `eventium memory remove` — remove the eventium entry wherever this tool wrote
 * it, preserving every other server and key. A file with no entry exits cleanly;
 * a same-named entry this tool did NOT write is refused (silent deletion is
 * worse than silent overwrite) unless --force; a malformed file is never
 * rewritten. `--dry-run` previews without writing.
 */
async function removeConfig(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;
  const dryRun = flagBoolean(args, 'dry-run') ?? false;
  const force = flagBoolean(args, 'force') ?? false;
  const asJson = flagBoolean(args, 'json') ?? false;
  const { plan } = await configPlan(context, args);

  if (!asJson) {
    write(`\n${style.bold('Remove Eventium memory configuration')}\n`);
    if (dryRun) write(`${style.warn(glyphs.warn)} ${style.dim('dry run — nothing will be written')}\n`);
    write('\n');
  }

  const results = await removePlan(plan, dryRun, { force });

  if (asJson) {
    const payload = results.map((r) => ({
      path: r.absPath,
      clients: r.clients,
      outcome: r.outcome,
      wrote: r.wrote,
      ...(r.detail === undefined ? {} : { detail: r.detail }),
    }));
    write(`${JSON.stringify(payload, null, 2)}\n`);
    return results.some((r) => r.outcome === 'refused-foreign' || r.outcome === 'refused-malformed') ? 1 : 0;
  }

  const touched = results.filter((r) => r.outcome !== 'absent');
  if (touched.length === 0) {
    write(`  ${style.dim('No eventium entry found in any client config — nothing to remove.')}\n\n`);
    return 0;
  }

  let refused = 0;
  for (const result of touched) {
    if (reportRemoval(context, result, dryRun)) refused += 1;
  }
  write('\n');
  return refused > 0 ? 1 : 0;
}

/** Render one removal outcome; returns true if it was a refusal. */
function reportRemoval(context: Context, result: RemoveEntryResult, dryRun: boolean): boolean {
  const { style, glyphs, write } = context;
  const serves = result.clients.join(' + ');
  if (result.outcome === 'refused-foreign' || result.outcome === 'refused-malformed') {
    write(`  ${style.danger(glyphs.cross)} ${serves}\n`);
    write(`      ${style.dim(result.absPath)}\n`);
    const why =
      result.outcome === 'refused-foreign'
        ? `refused — ${result.detail ?? 'not an entry Eventium created'}. Re-run with --force to remove it.`
        : `refused — ${result.detail ?? 'unparseable file'}. Left unchanged.`;
    write(`      ${style.danger(why)}\n`);
    return true;
  }
  // 'removed'
  write(`  ${style.ok(dryRun ? glyphs.bullet : glyphs.check)} ${serves}\n`);
  write(`      ${style.dim(result.absPath)}\n`);
  write(`      ${style.dim(dryRun ? 'would remove the eventium server' : 'removed the eventium server')}\n`);
  return false;
}

/**
 * Run an operation against the MCP memory server, trying each credential this
 * client holds and falling back on an authorization refusal.
 *
 * Measured 2026-12-11 against production: the OAuth memory
 * token is refused 401 by the MCP host, while the developer API key — same
 * account, its registered `mcp_user_roles` grant now present (`eventium mcp
 * access status` reads `enabled`) — reaches Atlas memory end to end
 * (`initialize` + `memory_recall` returned real memories). So the previous rule
 * here, "reach memory with the browser credential, never the API key", named a
 * lane this CLI cannot satisfy: the PRODUCT lane wants a signed
 * `X-Eventium-MCP-Assertion` derived from a browser session, which this client
 * has no way to mint. The DEVELOPER lane (API key + `X-Eventium-Project-Id`) is
 * the one that works for a key-holding client, and the runtime `McpClient`
 * already supports it via `kind: 'api-key'`.
 *
 * Both credentials are tried — memory token first, to preserve the prior
 * behaviour on any account where it does work, then the API key. The fallback
 * fires ONLY on a 401/403, an authorization refusal where nothing was read or
 * written, so a `memory_store` that actually reached Atlas is never silently
 * re-issued on the second credential. The project id is required either way:
 * the server resolves no project from the credential (measured
 * 2026-12-05), only from the header, so an absent one fails every memory call
 * regardless of lane.
 */
async function withMemoryClient<T>(
  context: Context,
  run: (client: McpClient) => Promise<T>,
): Promise<T> {
  // The account's own selected scope when none is configured, exactly as the
  // agent does, so `memory recall` and `exec` reach the same project memory.
  await applyAccountScopeDefault(context);
  const projectId = (context.config.projectId ?? '').trim();
  if (projectId === '') {
    throw new EventiumRuntimeError(
      'Project memory is scoped to a project, and none is configured. Set one with ' +
        '‘eventium config set projectId <id>’ (or pass --project-id / EVENTIUM_PROJECT_ID). ' +
        'Find it with ‘eventium projects’. Without it the server refuses every memory call.',
      { code: 'NO_PROJECT_ID' },
    );
  }

  const credential = await context.credential();
  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  // An expired memory token is skipped rather than fatal: a developer API key
  // can still reach memory, so expiry alone no longer ends the command.
  const memoryToken =
    credential?.accessToken && !tokenExpired(credential) ? credential.accessToken : undefined;

  const attempts: { token: string; kind: 'oauth-token' | 'api-key' }[] = [];
  if (memoryToken) attempts.push({ token: memoryToken, kind: 'oauth-token' });
  if (apiKey) attempts.push({ token: apiKey, kind: 'api-key' });

  if (attempts.length === 0) {
    throw new EventiumRuntimeError(
      'No usable credential for memory. Run ‘eventium login’ or set EVENTIUM_API_KEY. ' +
        'A developer API key reaches memory when the account holds MCP access — check with ' +
        '‘eventium mcp access’.',
      { code: 'NO_MEMORY_CREDENTIAL' },
    );
  }

  const url = await resolveMcpUrl(context);
  let lastError: unknown;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index]!;
    const client = new McpClient({
      url,
      token: attempt.token,
      clientVersion: VERSION,
      projectId,
      // Memory token defaults to the Bearer `oauth-token` kind (unchanged); the
      // API key must travel as `api-key` or `api.eventium.ai` refuses it — the
      // kind travels with the credential, it is not assumed from the host.
      ...(attempt.kind === 'api-key' ? { kind: 'api-key' as const } : {}),
    });
    try {
      return await run(client);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if ((status === 401 || status === 403) && index < attempts.length - 1) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  // The loop's last iteration always returns or throws, so this is unreachable;
  // it keeps the function total. A plain Error (no `code:`) deliberately — this
  // is not a user-facing authorization reason, so it must not enter the advice
  // vocabulary.
  throw lastError ?? new Error('unreachable: memory credential attempts exhausted');
}

async function status(context: Context): Promise<number> {
  const { style, glyphs, write } = context;
  const credential = await context.credential();

  write(`\n${style.bold('Project memory')}\n\n`);

  // A one-line installation summary, shown regardless of auth: whether a client
  // config points at the memory server is a different question from whether the
  // token works, and a developer debugging "the agent can't see memory" needs
  // both. Detail lives in `eventium memory clients`. Read-only; never aborts.
  try {
    const homeDir = os.homedir();
    const detected = await detectInstalledClients(homeDir);
    const installPlan = selectPlan(context.workspaceRoot, homeDir, {
      requested: ['claude-code', 'vscode', 'codex'],
      detected,
      scope: 'all',
    }).plan;
    const installs = await inspectInstalls(installPlan);
    const configured = installs.filter((r) => r.inspection.state === 'managed').length;
    const foreign = installs.filter((r) => r.inspection.state === 'foreign').length;
    const malformed = installs.filter((r) => r.inspection.state === 'malformed').length;
    const extra = [foreign ? `${foreign} foreign` : '', malformed ? `${malformed} unparseable` : '']
      .filter((s) => s !== '')
      .join(', ');
    const mark = configured > 0 ? style.ok(glyphs.check) : style.dim(glyphs.bullet);
    write(
      `  ${mark} MCP client config: ${configured} configured${extra ? ` (${extra})` : ''} ` +
        `${style.dim('— eventium memory clients')}\n\n`,
    );
  } catch {
    // A status summary must never abort the status command.
  }

  if (context.config.memory === 'off') {
    write(`  ${style.warn(glyphs.cross)} Disabled for this workspace (memory = off in config).\n\n`);
    return 0;
  }

  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  if (!credential?.accessToken && !apiKey) {
    write(`  ${style.warn(glyphs.cross)} No memory credential.\n`);
    write(
      `    ${style.dim(
        'Run ‘eventium login’ or set EVENTIUM_API_KEY. A developer API key reaches memory '
          + 'when the account holds MCP access — check with ‘eventium mcp access’.',
      )}\n\n`,
    );
    return 1;
  }

  // Report the browser memory token's state when there is one. It is no longer
  // the only way in — a developer API key reaches memory on the developer lane
  // — so an expired or absent token is not by itself a failure while a key is
  // present; the probe below tries each credential in turn and decides.
  if (credential?.accessToken) {
    const expired = tokenExpired(credential);
    // `tokenExpired` returns false when NO expiry was stated (`credentials.ts`),
    // and this platform records none, so the label distinguishes three states
    // rather than claiming a bare "valid".
    const expiryStated = credential.expiresAt !== undefined;
    const expiryLabel = expired ? 'expired' : expiryStated ? 'unexpired' : 'no expiry stated';
    write(
      `  ${expired ? style.warn(glyphs.warn) : style.ok(glyphs.check)} Memory token ${expiryLabel}\n`,
    );
    if (!expiryStated) {
      write(
        `    ${style.dim('The server stated no expiry, so this cannot report one — not a check that passed.')}\n`,
      );
    }
    write(`    ${style.dim(`scopes: ${(credential.scopes ?? []).join(', ') || 'unknown'}`)}\n`);
    if (credential.expiresAt !== undefined) {
      write(`    ${style.dim(`expires: ${new Date(credential.expiresAt * 1000).toISOString()}`)}\n`);
    }
    // Expired AND no key to fall back to is the only hard failure now.
    if (expired && !apiKey) {
      write('\n');
      return 1;
    }
  } else {
    write(`  ${style.ok(glyphs.check)} Developer API key (no browser memory token stored)\n`);
  }

  try {
    const tools = await withMemoryClient(context, (client) => client.listTools());
    write(`  ${style.ok(glyphs.check)} ${tools.length} memory tools reachable\n`);
    write(`    ${style.dim(tools.map((tool) => tool.name).join(', '))}\n`);
  } catch (error) {
    write(`  ${style.danger(glyphs.cross)} ${error instanceof Error ? error.message : String(error)}\n`);
    write('\n');
    return 1;
  }

  write(
    `\n${style.dim('Nothing is uploaded by this command, and the agent stores a memory only when it says so.')}\n\n`,
  );
  return 0;
}

async function recall(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const query = args.positionals.slice(1).join(' ').trim();

  if (query === '') {
    write(`${style.danger('A query is required.')} eventium memory recall "deployment process"\n`);
    return 2;
  }

  write(`\n${style.dim(`recalling: ${query}`)}\n`);
  write(`${rule(style, context.width)}\n\n`);

  const result = await withMemoryClient(context, (client) =>
    client.callTool('memory_recall', { query }),
  );

  if (result.isError) {
    write(`${style.danger(result.text || 'The recall failed.')}\n`);
    return 1;
  }
  if (result.text.trim() === '') {
    // A genuine absence, reported as one rather than dressed up.
    write(`${style.dim('Nothing stored matches that.')}\n\n`);
    return 0;
  }

  const reply = renderMemoryReply(result.text);
  if (!reply.structured) {
    // Not the JSON document: print what the server said, unchanged.
    write(`${wrapText(result.text, context.width)}\n\n`);
    return 0;
  }
  if (reply.memories.length === 0) {
    write(`${style.dim('Nothing stored matches that.')}\n\n`);
    return 0;
  }
  writeMemories(context, reply.memories);
  return 0;
}

/** One memory per bullet. Only the content: no ids, scores or engine fields. */
function writeMemories(context: Context, memories: readonly string[]): void {
  const { write } = context;
  for (const memory of memories) {
    write(`${wrapText(`- ${memory}`, context.width - 2, '  ').replace(/^ {2}/, '')}\n`);
  }
  write('\n');
}

async function recent(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  // The server's parameter is `count`, not `limit`, and its ceiling is 50.
  // `--limit` is the CLI-facing flag; map it to `count`
  // and clamp, so a larger request is neither silently ignored nor refused.
  const requested = flagNumber(args, 'limit') ?? 20;
  const count = Math.max(1, Math.min(requested, 50));

  const result = await withMemoryClient(context, (client) =>
    client.callTool('memory_recent', { count }),
  );

  if (result.isError) {
    write(`${style.danger(result.text || 'The request failed.')}\n`);
    return 1;
  }

  const reply = renderMemoryReply(result.text);
  if (!reply.structured) {
    write(`\n${wrapText(result.text || style.dim('Nothing stored.'), context.width)}\n\n`);
    return 0;
  }
  write('\n');
  if (reply.memories.length === 0) {
    write(`${style.dim('Nothing stored.')}\n\n`);
  } else {
    writeMemories(context, reply.memories);
  }
  // Completeness is the server's statement or it is nothing. An incomplete
  // listing does not mean memory was lost; the server's sentence says what it
  // does mean, so it is repeated rather than paraphrased.
  if (reply.incompleteReason !== null) {
    write(`${style.warn(wrapText(reply.incompleteReason, context.width))}\n\n`);
  } else if (reply.complete === false) {
    write(
      `${style.warn(
        'The server reported this listing as incomplete and gave no reason. Use ‘eventium memory recall’ to search everything stored.',
      )}\n\n`,
    );
  }
  return 0;
}

async function remember(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;
  const text = args.positionals.slice(1).join(' ').trim();

  if (text === '') {
    write(`${style.danger('Say what to remember.')} eventium memory remember "we deploy from main only"\n`);
    return 2;
  }

  // An explicit write is still confirmed: memory is durable, shared across
  // this developer's sessions, and governed. "I typed it" and "I meant to
  // store it permanently" are not quite the same thing.
  if (context.interactive) {
    write(`\n  ${wrapText(text, context.width - 4, '  ')}\n\n`);
    const confirmed = await context.prompter.confirm('  Store this in project memory?', false);
    if (!confirmed) {
      write(`  ${style.dim('Not stored.')}\n`);
      return 0;
    }
  }

  // The server's parameter is `text` (required, min_length 1), NOT
  // `content`; sending `content` is refused with "text Field
  // required" and nothing is stored.
  const result = await withMemoryClient(context, (client) =>
    client.callTool('memory_store', { text }),
  );

  if (result.isError) {
    write(`${style.danger(result.text || 'The write failed.')}\n`);
    return 1;
  }

  write(`${style.ok(glyphs.check)} Stored.\n`);
  return 0;
}
