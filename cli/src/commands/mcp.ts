/**
 * `eventium mcp` — inspect and exercise MCP integrations.
 *
 * The endpoint is taken from `GET /api/public-config` rather than hard-coded,
 * so a different deployment is followed rather than assumed. Nothing here
 * talks to Atlas directly; the hosted MCP server is the boundary.
 */

import {
  ATLAS_ENTITLEMENT_UNSPECIFIED,
  AUTHORIZATION_REASON_CODES,
  EventiumRuntimeError,
  McpClient,
} from '@eventium/agent-runtime';

import { VERSION } from '../version.js';
import { runMcpAccess } from './mcp-access.js';
import { flagString, type ParsedArgs } from '../args.js';
import { type Context } from '../context.js';
import { wrapText } from '../ui/terminal.js';

export async function runMcp(context: Context, args: ParsedArgs): Promise<number> {
  const action = args.positionals[0] ?? 'tools';

  switch (action) {
    case 'tools':
    case 'list':
      return listTools(context);
    case 'call':
      return callTool(context, args);
    case 'endpoint':
      return showEndpoint(context);
    case 'access':
      return runMcpAccess(context, args);
    default:
      context.write(
        `${context.style.danger(`Unknown action ‘${action}’.`)} ${context.style.dim(
          'Try tools, call, endpoint or access.',
        )}\n`,
      );
      return 2;
  }
}

const PRODUCTION_MCP_URL = 'https://mcp.eventium.ai/mcp';
const PUBLIC_CONFIG_TIMEOUT_MS = 10_000;

/**
 * Ask the API where MCP lives, rather than assuming.
 *
 * Falls back to the production MCP ONLY when the configured API host is
 * production. For any other host a silent public-config is an error: the
 * fallback used to send that host's credential to the production MCP, and a
 * credential issued for one host must never leave for another.
 *
 * An address the host names is used only if a credential may travel to it:
 * https, or plain http to this machine. Otherwise this refuses, whichever
 * host named it, and sends nothing there.
 */
export async function resolveMcpUrl(context: Context): Promise<string> {
  let advertised: string | undefined;
  try {
    // Bounded: a host that never answers must not hang the command that asked
    // (it is called at the very end of `login`).
    const response = await fetch(`${context.endpoint.baseUrl}/api/public-config`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PUBLIC_CONFIG_TIMEOUT_MS),
    });
    if (response.ok) {
      const body = (await response.json()) as { mcp_url?: unknown };
      if (typeof body.mcp_url === 'string' && body.mcp_url.trim() !== '') advertised = body.mcp_url.trim();
    }
  } catch {
    /* answered below */
  }
  // Outside the try: its catch would swallow this refusal.
  if (advertised !== undefined) {
    if (mcpUrlMayCarryCredential(advertised)) return advertised;
    throw new EventiumRuntimeError(
      `${context.endpoint.origin} says its MCP is at ${advertised}, which is not an https ` +
        'address, so no credential was sent to it. Its operator has to publish an https address.',
      { code: 'MCP_URL_NOT_HTTPS' },
    );
  }
  if (context.endpoint.isProduction) return PRODUCTION_MCP_URL;
  throw new EventiumRuntimeError(
    `Could not find this host's MCP: ${context.endpoint.origin} did not say where its MCP is ` +
      'in its public configuration (or could not be reached), and only the production host\'s ' +
      'MCP is assumed. No credential was sent anywhere. ' +
      `Check that ${context.endpoint.origin} answers with 'eventium doctor'; if it does, its operator ` +
      'has to publish its MCP address. To use hosted memory on production instead, run ' +
      "'eventium config set baseUrl https://api.eventium.ai' and sign in there.",
    { code: 'MCP_URL_UNKNOWN' },
  );
}

/**
 * Whether a credential may be sent to this MCP address: https anywhere, or
 * plain http only to this machine (localhost, ::1, 127.0.0.0/8). Anything
 * else, including an unparseable value, is no.
 */
export function mcpUrlMayCarryCredential(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  // IPv6 literals arrive bracketed from URL.hostname (e.g. "[::1]").
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export interface McpCredential {
  token: string;
  /** Which credential this is, so a refusal can be explained accurately. */
  kind: 'memory-token' | 'api-key';
}

/**
 * The credentials to try against the MCP server, in order.
 *
 * Both a developer API key and the OAuth memory token are registered credentials that
 * authenticate through the same registered-credential lane — but measured
 * 2026-12-11 against production, the KIND does change the
 * outcome: the memory token was refused 401 while the developer API key reached
 * Atlas memory end to end. The product lane the memory token targets wants a
 * signed `X-Eventium-MCP-Assertion` derived from a browser session this CLI
 * cannot mint. So the memory token is tried first (unchanged where it works)
 * and the developer API key is the fallback. The kind travels with each
 * credential so a refusal names the right lane — see `explainMcpRefusal`.
 */
async function credentialsFor(context: Context): Promise<McpCredential[]> {
  const stored = await context.credential();
  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || stored?.apiKey;
  const creds: McpCredential[] = [];
  if (stored?.accessToken) creds.push({ token: stored.accessToken, kind: 'memory-token' });
  if (apiKey) creds.push({ token: apiKey, kind: 'api-key' });
  if (creds.length === 0) {
    throw new EventiumRuntimeError(
      `Not signed in for ${context.endpoint.origin}. Run ‘eventium login’, or set EVENTIUM_API_KEY.`,
      { code: 'NOT_AUTHENTICATED' },
    );
  }
  return creds;
}

/**
 * Run an MCP operation across the available credentials, falling back on a
 * 401/403 ONLY — an authorization refusal where nothing was read or written, so
 * a `memory_store` that actually reached Atlas is never re-issued on the second
 * credential. On the final failure the error carries `.mcpKind` (the last
 * credential tried) so the caller can explain which lane refused.
 */
async function runWithFallback<T>(
  context: Context,
  url: string,
  projectId: string | undefined,
  run: (client: McpClient) => Promise<T>,
): Promise<T> {
  const creds = await credentialsFor(context);
  let lastError: unknown;
  for (let index = 0; index < creds.length; index += 1) {
    const cred = creds[index]!;
    const client = new McpClient({
      url,
      token: cred.token,
      clientVersion: VERSION,
      // Memory token → Bearer `oauth-token`; API key → `api-key`. The kind is
      // carried on the credential, not assumed from the host.
      kind: cred.kind === 'api-key' ? 'api-key' : 'oauth-token',
      ...(projectId ? { projectId } : {}),
    });
    try {
      return await run(client);
    } catch (error) {
      lastError = error;
      if (error && typeof error === 'object') {
        (error as { mcpKind?: McpCredential['kind'] }).mcpKind = cred.kind;
      }
      const status = (error as { status?: number }).status;
      if ((status === 401 || status === 403) && index < creds.length - 1) continue;
      throw error;
    }
  }
  // Unreachable: creds is non-empty and the last iteration returns or throws.
  throw lastError;
}

/**
 * Explain an MCP refusal.
 *
 * "Unauthorised" is true and useless, but a confident wrong cause is worse —
 * it sends a developer to fix something that was never the problem. An
 * earlier version of this function did exactly that, so the reasoning is
 * written out here against the server's actual lane routing
 * (verified rather than inferred):
 *
 * 1. **Registered-credential lane** — the server looks the bearer up among
 *    its registered credentials. It runs for *any* credential,
 *    before the `evt_mcp_` prefix check, so **both** a developer API key and
 *    the OAuth memory token go through it. The memory token carries the
 *    `evt_mcp_` prefix and is itself a registered credential.
 * 2. **JWT lane** — only reached when the credential does *not* start with
 *    `evt_mcp_`, so a memory token never reaches it.
 * 3. **Static server-key lane** — a server-side secret, and the only
 *    lane `atlas_only` refuses. No developer holds it, so `atlas_only:true`
 *    is **not** a plausible cause of a refusal seen from this CLI.
 *
 * Lane 1 returns "no" for three different reasons, and only one of them is
 * fixed by signing in again:
 *
 * - no active registered credential — revoked, deleted, or never existed;
 * - the key carries no scope inside the server's developer tool scopes;
 * - the *account* fails the Atlas chain (`atlas_active`, `mcp_role_active`,
 *   `mcp_role` in developer/admin, `authority_valid`).
 *
 * The third is the one worth calling out: a new credential for the same
 * account changes nothing, so telling someone to re-authenticate would have
 * them repeat a step that cannot help while the real cause stays unexamined.
 */
/**
 * The codes that mean **a different gate refused**, derived rather than copied.
 *
 * The three `atlas_entitlement_*` reasons come from the server's
 * entitlement gate — **not** the MCP lane gate. Derived from
 * `AUTHORIZATION_REASON_CODES` by reason prefix so a fourth entitlement reason
 * added upstream is classified correctly here without an edit, and so this is
 * not a fourth copy of a constant.
 */
const ENTITLEMENT_CODES: ReadonlySet<string> = new Set([
  ...Object.entries(AUTHORIZATION_REASON_CODES)
    .filter(([reason]) => reason.startsWith('atlas_entitlement_'))
    .map(([, code]) => code),
  // Client-synthesised, for the bare `{"error": "Atlas access required"}` that
  // carries no `reason` at all. Same gate, so the same branch.
  ATLAS_ENTITLEMENT_UNSPECIFIED,
]);

/**
 * Whether the server's sentence actually names **both** MCP lanes.
 *
 * ## Why this predicate exists at all
 *
 * The measured sentence is *"A valid narrow product assertion or registered
 * developer credential is required."* The two-lane explanation below is a
 * detailed claim about the server's authorization architecture, and it was
 * previously emitted for **every** 401/403 — including refusals from gates
 * that have nothing to do with MCP lanes. That is an assertion about the
 * server written in the client and corroborated by nothing, which is exactly
 * the failure this codebase has already paid for once in the flat-dialect
 * `retryable` read.
 *
 * ## Why the match is loose, and why that is the right direction
 *
 * It requires two independent markers rather than the whole sentence, because
 * a server rewording *"narrow product assertion"* to *"product assertion"*
 * must not silently demote a corroborated explanation to a hedged one. A
 * sentence is prose the server may reword; this is a corroboration check, not
 * a protocol. The structured `code` is what actually routes, below.
 */
export function namesBothLanes(said: string | undefined): boolean {
  const value = said?.trim();
  if (value === undefined || value === '') return false;
  return [/product\s+assertion/i, /developer\s+credential/i].every((marker) =>
    marker.test(value),
  );
}

/**
 * Pull the display sentence and the ROUTING code off a thrown refusal.
 *
 * The server's sentence travels with the error: the MCP client throws through
 * `normaliseGatewayError`, whose message carries what the server actually
 * said, and whose `details` carries the authorization `reason` as a sibling.
 * Passing both is the whole point — the client used to compose a paraphrase
 * and then claim the server had said nothing.
 *
 * One helper rather than a copy at each call site, because the two sites were
 * byte-identical and the next edit would have changed only one of them.
 */
function refusalEvidence(error: unknown): McpRefusalEvidence {
  const code = (error as { code?: unknown }).code;
  const reason = (error as { details?: { reason?: unknown } }).details?.reason;
  return {
    said: error instanceof Error ? error.message : undefined,
    code: typeof code === 'string' ? code : undefined,
    reason: typeof reason === 'string' ? reason : undefined,
  };
}

/** What a refusal actually came with, kept separate so each piece can be absent. */
export interface McpRefusalEvidence {
  /** The server's own sentence, verbatim. Display only — never parsed for routing. */
  said?: string;
  /** The normalised code from `normaliseGatewayError`. This is what routes. */
  code?: string;
  /** The raw authorization `reason`, when the envelope carried one. */
  reason?: string;
}

export function explainMcpRefusal(
  status: number,
  kind: McpCredential['kind'],
  evidence: McpRefusalEvidence = {},
): string | null {
  if (status !== 401 && status !== 403) return null;

  const credential = kind === 'memory-token' ? 'memory token' : 'developer API key';

  // THE SERVER'S OWN SENTENCE, FIRST.
  //
  // This used to end with "The server does not say which, so none of these is
  // ruled out here" — and that was FALSE. Measured from a
  // Windows client, the server answers that a narrow product
  // assertion or registered developer credential is required, naming both
  // lanes precisely. The client was asserting silence where the server had
  // spoken.
  const said = evidence.said?.trim();
  const opening =
    said === undefined || said === ''
      ? `The MCP server refused this ${credential} and gave no reason.`
      : `The MCP server refused this ${credential}:\n    “${said}”`;

  // ── 1. A DIFFERENT GATE SAID NO ─────────────────────────────────────────
  //
  // Naming the MCP lanes for an entitlement refusal names the WRONG GATE. The
  // old code did exactly that for every 401/403, so someone whose entitlement
  // had lapsed was told to ask for MCP access — advice for a problem they did
  // not have, while the one they did have went unmentioned.
  if (evidence.code !== undefined && ENTITLEMENT_CODES.has(evidence.code)) {
    return (
      `${opening}\n` +
      '    That refusal came from the Atlas ENTITLEMENT gate, not from MCP’s lane\n' +
      '    check — so this says nothing about whether your account is registered for\n' +
      '    MCP. The entitlement is the thing to resolve first; MCP registration is a\n' +
      '    separate grant and may also be missing underneath it.'
    );
  }

  // The scope gate. The lane explanation below asserts "scope is not the
  // missing part", which for THIS code is plainly false — so it must not run.
  if (evidence.code === 'KEY_SCOPE_INSUFFICIENT') {
    return (
      `${opening}\n` +
      '    Here scope IS the missing part: the key is recognised and the operation is\n' +
      '    outside the scopes it holds. A key with the right scopes may still be\n' +
      '    refused for MCP separately, so clearing this may reveal a second refusal.'
    );
  }

  // ── 2. THE LANE REFUSAL, CORROBORATED ───────────────────────────────────
  //
  // The server states both lanes: the developer
  // lane takes an API key AND requires an `mcp_user_roles` row; the product
  // lane takes a signed assertion and derives identity only from the claims.
  // Emitted only when the server's own sentence names both, so the client is
  // repeating the server rather than lecturing it.
  if (namesBothLanes(said)) {
    return (
      `${opening}\n` +
      '    Eventium MCP has two authenticated lanes, and this credential is on neither:\n' +
      '    • the PRODUCT lane wants a signed assertion, derived from a browser session —\n' +
      '      which the CLI does not have;\n' +
      '    • the DEVELOPER lane takes an API key AND needs that key’s account registered\n' +
      '      for MCP. Scope is not the missing part: a key can hold every memory scope and\n' +
      '      still be refused, because registration is a different object.\n' +
      '    So ‘eventium login’ will NOT help — it mints another credential of the same\n' +
      '    unregistered kind. Nor will the Atlas entitlement on its own: that is a separate\n' +
      '    grant, and the two are deliberately written together. Ask your account administrator\n' +
      '    for MCP access rather than attempting either half.'
    );
  }

  // ── 3. NOT ESTABLISHED ──────────────────────────────────────────────────
  //
  // The honest residue. The lane story is this build's understanding and THIS
  // response does not confirm it, so it is offered as a likelihood and not as
  // a fact — and the simple cause is explicitly left open, because the old
  // text's flat "‘eventium login’ will NOT help" is wrong for an expired or
  // mistyped credential, where re-authenticating is precisely the fix.
  return (
    `${opening}\n` +
    '    This response does not say which gate refused, so the cause is not\n' +
    '    established here. Two things worth checking, in order:\n' +
    '    • whether the credential is simply invalid or expired — if so, ‘eventium\n' +
    '      login’ is the fix;\n' +
    '    • otherwise, that the account is registered for MCP. Registration is a\n' +
    '      separate object from scope and from the Atlas entitlement, so a key can\n' +
    '      hold every memory scope and still be refused.\n' +
    '    Run ‘eventium doctor’ to narrow it before asking for access.'
  );
}

async function showEndpoint(context: Context): Promise<number> {
  const url = await resolveMcpUrl(context);
  context.write(`${url}\n`);
  return 0;
}

async function listTools(context: Context): Promise<number> {
  const { style, write } = context;
  const url = await resolveMcpUrl(context);

  write(`\n${style.bold('MCP')} ${style.dim(url)}\n`);

  let tools: Awaited<ReturnType<McpClient['listTools']>>;
  try {
    const listing = await runWithFallback(
      context,
      url,
      // tools/list does not require a project; send it when configured so the
      // listing matches the scope a later `mcp call` will use.
      context.config.projectId,
      async (client) => ({ tools: await client.listTools(), serverInfo: client.serverInfo }),
    );
    tools = listing.tools;
    if (listing.serverInfo?.name) {
      write(
        `${style.dim(`server: ${listing.serverInfo.name} ${listing.serverInfo.version ?? ''}`)}\n`,
      );
    }
  } catch (error) {
    const status = (error as { status?: number }).status;
    const kind = (error as { mcpKind?: McpCredential['kind'] }).mcpKind ?? 'api-key';
    const explanation =
      status === undefined ? null : explainMcpRefusal(status, kind, refusalEvidence(error));
    if (explanation) {
      write(`${style.warn(explanation)}\n`);
      return 1;
    }
    throw error;
  }
  write('\n');

  if (tools.length === 0) {
    write(`${style.warn('The server listed no tools for this credential.')}\n`);
    write(
      style.dim(
        '  A memory token grants the memory tools; an API key may not. Try ‘eventium login’.\n',
      ),
    );
    return 1;
  }

  for (const tool of tools) {
    write(`  ${style.bold(tool.name)}\n`);
    if (tool.description) {
      write(`    ${style.dim(wrapText(tool.description.split('\n')[0] ?? '', context.width - 6, '    '))}\n`);
    }
    const required = tool.inputSchema?.required;
    if (Array.isArray(required) && required.length > 0) {
      write(`    ${style.dim(`required: ${required.join(', ')}`)}\n`);
    }
  }
  write('\n');
  return 0;
}

async function callTool(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const name = flagString(args, 'tool') ?? args.positionals[1];

  if (!name) {
    write(`${style.danger('A tool name is required.')} eventium mcp call memory_recall --tool memory_recall\n`);
    return 2;
  }

  // Arguments as JSON, so a tool taking structured input is callable without
  // inventing a flag grammar that would not match every tool anyway.
  const raw = args.positionals.slice(2).join(' ').trim() || '{}';
  let toolArgs: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('arguments must be a JSON object');
    }
    toolArgs = parsed as Record<string, unknown>;
  } catch (error) {
    write(
      `${style.danger('Arguments must be a JSON object.')} ${style.dim(
        error instanceof Error ? error.message : String(error),
      )}\n`,
    );
    write(style.dim(`  eventium mcp call memory_recall '{"query":"deployment"}'\n`));
    return 2;
  }

  const url = await resolveMcpUrl(context);

  write(`${style.dim(`${name} → ${url}`)}\n\n`);

  let result;
  try {
    result = await runWithFallback(context, url, context.config.projectId, (client) =>
      // A memory tool call needs the project scope; absent, the server raises
      // the canonical-headers tool error, which the catch below translates.
      client.callTool(name, toolArgs),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The header defect, named at source: a memory call with no
    // project id fails on the memory path as a TOOL error (no HTTP status) with
    // this exact sentence. Translate it to the one fix the developer can act on
    // rather than letting the raw server sentence surface as an unexplained
    // throw. Distinct from the transport 403 "project not available" (a bad
    // UUID) and from a genuine "project-memory binding is invalid".
    if (/Canonical tenant, user, project, and session headers are required/i.test(message)) {
      write(
        `${style.danger('This memory call needs a project id.')} ${style.dim(
          'Set one with ‘eventium config set projectId <id>’, or pass --project-id / EVENTIUM_PROJECT_ID. ' +
            'Find it with ‘eventium projects’ or in the keys console.',
        )}\n`,
      );
      return 1;
    }
    const status = (error as { status?: number }).status;
    const kind = (error as { mcpKind?: McpCredential['kind'] }).mcpKind ?? 'api-key';
    const explanation =
      status === undefined ? null : explainMcpRefusal(status, kind, refusalEvidence(error));
    if (explanation) {
      write(`${style.warn(explanation)}\n`);
      return 1;
    }
    throw error;
  }

  if (result.isError) {
    write(`${style.danger(result.text || 'The tool reported an error.')}\n`);
    return 1;
  }
  write(`${result.text || style.dim('(no content)')}\n`);
  return 0;
}
