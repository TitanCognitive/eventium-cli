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
import type { Context } from '../context.js';
import { EVENTIUM_MCP } from '../mcp-config.js';
import {
  applyPlan,
  detectInstalledClients,
  selectPlan,
  type EntryResult,
  type InitScope,
} from '../memory-init.js';
import { resolveMcpUrl } from './mcp.js';
import { rule } from '../ui/brand.js';
import { wrapText } from '../ui/terminal.js';

export async function runMemory(context: Context, args: ParsedArgs): Promise<number> {
  const action = args.positionals[0] ?? 'status';

  switch (action) {
    case 'init':
      return initConfig(context, args);
    case 'status':
      return status(context);
    case 'recall':
      return recall(context, args);
    case 'list':
    case 'recent':
      return recent(context, args);
    case 'remember':
      return remember(context, args);
    default:
      context.write(
        `${context.style.danger(`Unknown action ‘${action}’.`)} ${context.style.dim(
          'Try init, status, recall, list or remember.',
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
  // Resolve the live MCP endpoint and WRITE that, not the compiled-in fallback
  // (AD-038). `resolveMcpUrl` falls back to EVENTIUM_MCP.url on any failure, so
  // a config is still written when the gateway is unreachable — it just uses
  // the default. Resolving here is what lets a config written today point at a
  // moved endpoint tomorrow.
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

/** The memory token, or a refusal that says exactly what is missing. */
async function memoryClient(context: Context): Promise<McpClient> {
  const credential = await context.credential();

  if (!credential?.accessToken) {
    throw new EventiumRuntimeError(
      'No memory token. Run ‘eventium login’ — this CLI reaches memory with the browser credential, never with the API key.',
      { code: 'NO_MEMORY_TOKEN' },
    );
  }
  if (tokenExpired(credential)) {
    throw new EventiumRuntimeError(
      'The memory token has expired. There is no refresh token, so run ‘eventium login’ again.',
      { code: 'MEMORY_TOKEN_EXPIRED' },
    );
  }

  // Memory is project + user scoped, and the server resolves NO project from
  // the credential (confirmed from source, Phase 1 + Phase 2, 2026-12-05): it
  // comes only from `X-Eventium-Project-Id`. Without a configured project every
  // memory call would fail on the memory path with "Canonical … headers are
  // required" — so fail here, clearly and early, rather than on the first call.
  const projectId = (context.config.projectId ?? '').trim();
  if (projectId === '') {
    throw new EventiumRuntimeError(
      'Project memory is scoped to a project, and none is configured. Set one with ' +
        '‘eventium config set projectId <id>’ (or pass --project-id / EVENTIUM_PROJECT_ID). ' +
        'Find it with ‘eventium projects’. Without it the server refuses every memory call.',
      { code: 'NO_PROJECT_ID' },
    );
  }

  return new McpClient({
    url: await resolveMcpUrl(context),
    token: credential.accessToken,
    clientVersion: VERSION,
    projectId,
  });
}

async function status(context: Context): Promise<number> {
  const { style, glyphs, write } = context;
  const credential = await context.credential();

  write(`\n${style.bold('Project memory')}\n\n`);

  if (context.config.memory === 'off') {
    write(`  ${style.warn(glyphs.cross)} Disabled for this workspace (memory = off in config).\n\n`);
    return 0;
  }

  if (!credential?.accessToken) {
    write(`  ${style.warn(glyphs.cross)} No memory token.\n`);
    write(
      `    ${style.dim(
        'Run ‘eventium login’. This CLI passes the browser credential to memory and never '
          + 'the API key, so an API key alone will not reach it here.',
      )}\n\n`,
    );
    return 1;
  }

  const expired = tokenExpired(credential);
  // "valid" was an over-claim. `tokenExpired` returns false when NO expiry
  // was stated (`credentials.ts:362`), and Phase 7 measured that this platform
  // never records one: `api_keys.expires_at` is null on all 22 rows of the
  // account, including three issued through the OAuth path a note claimed
  // persists it. So in practice this line can only take the not-expired
  // branch, and "valid" reads as "checked and good" rather than "there was
  // nothing to check". Three states, distinguished.
  const expiryStated = credential.expiresAt !== undefined;
  const expiryLabel = expired ? 'expired' : expiryStated ? 'unexpired' : 'no expiry stated';
  write(
    `  ${expired ? style.warn(glyphs.warn) : style.ok(glyphs.check)} Token ${expiryLabel}\n`,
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

  if (expired) {
    write('\n');
    return 1;
  }

  try {
    const client = await memoryClient(context);
    const tools = await client.listTools();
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

  const client = await memoryClient(context);
  write(`\n${style.dim(`recalling: ${query}`)}\n`);
  write(`${rule(style, context.width)}\n\n`);

  const result = await client.callTool('memory_recall', { query });

  if (result.isError) {
    write(`${style.danger(result.text || 'The recall failed.')}\n`);
    return 1;
  }
  if (result.text.trim() === '') {
    // A genuine absence, reported as one rather than dressed up.
    write(`${style.dim('Nothing stored matches that.')}\n\n`);
    return 0;
  }

  write(`${wrapText(result.text, context.width)}\n\n`);
  return 0;
}

async function recent(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  // The server parameter is `count`, not `limit`, and its ceiling is 50
  // (atlas_mcp/server.py). `--limit` is the CLI-facing flag; map it to `count`
  // and clamp, so a larger request is neither silently ignored nor refused.
  const requested = flagNumber(args, 'limit') ?? 20;
  const count = Math.max(1, Math.min(requested, 50));
  const client = await memoryClient(context);

  const result = await client.callTool('memory_recent', { count });

  if (result.isError) {
    write(`${style.danger(result.text || 'The request failed.')}\n`);
    return 1;
  }

  write(`\n${wrapText(result.text || style.dim('Nothing stored.'), context.width)}\n\n`);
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

  const client = await memoryClient(context);
  // The server parameter is `text` (required, min_length 1), NOT `content`
  // (atlas_mcp/server.py); sending `content` is refused with "text Field
  // required" and nothing is stored.
  const result = await client.callTool('memory_store', { text });

  if (result.isError) {
    write(`${style.danger(result.text || 'The write failed.')}\n`);
    return 1;
  }

  write(`${style.ok(glyphs.check)} Stored.\n`);
  return 0;
}
