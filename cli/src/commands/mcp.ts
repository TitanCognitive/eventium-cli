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
  McpClient,
} from '@eventium/agent-runtime';

import { VERSION } from '../version.js';
import { runMcpAccess } from './mcp-access.js';
import { flagString, type ParsedArgs } from '../args.js';
import { requireApiKey, type Context } from '../context.js';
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

/** Ask the API where MCP lives, rather than assuming. */
export async function resolveMcpUrl(context: Context): Promise<string> {
  try {
    const response = await fetch(`${context.endpoint.baseUrl}/api/public-config`, {
      headers: { Accept: 'application/json' },
    });
    if (response.ok) {
      const body = (await response.json()) as { mcp_url?: string };
      if (body.mcp_url) return body.mcp_url;
    }
  } catch {
    /* fall through to the default */
  }
  return 'https://mcp.eventium.ai/mcp';
}

export interface McpCredential {
  token: string;
  /** Which credential this is, so a refusal can be explained accurately. */
  kind: 'memory-token' | 'api-key';
}

async function credentialFor(context: Context): Promise<McpCredential> {
  // The OAuth memory token is the right credential for the memory tools; an
  // API key is accepted because that is what CI has. Both are `api_keys` rows
  // and both authenticate through the same registered-credential lane, so the
  // kind is carried for the message rather than because it changes the
  // outcome -- see `explainMcpRefusal` for why a refusal cannot be attributed
  // to one cause from the status alone.
  const stored = await context.credential();
  if (stored?.accessToken) return { token: stored.accessToken, kind: 'memory-token' };
  return { token: await requireApiKey(context), kind: 'api-key' };
}

/**
 * Explain an MCP refusal.
 *
 * "Unauthorised" is true and useless, but a confident wrong cause is worse —
 * it sends a developer to fix something that was never the problem. An
 * earlier version of this function did exactly that, so the reasoning is
 * written out here against the server's actual lane routing
 * (`Eventium_MCP/src/atlas_mcp/http_server.py`, read rather than inferred):
 *
 * 1. **Registered-credential lane** — `_verify_registered_mcp_key` hashes the
 *    bearer and looks it up in `api_keys`. It runs for *any* credential,
 *    before the `evt_mcp_` prefix check, so **both** a developer API key and
 *    the OAuth memory token go through it. The memory token is minted as
 *    `"evt_mcp_" + sha256(...)` and is itself an `api_keys` row.
 * 2. **JWT lane** — only reached when the credential does *not* start with
 *    `evt_mcp_`, so a memory token never reaches it.
 * 3. **Static `MCP_API_KEY` lane** — a shared server-side secret, and the only
 *    lane `atlas_only` refuses. No developer holds it, so `atlas_only:true`
 *    is **not** a plausible cause of a refusal seen from this CLI.
 *
 * Lane 1 returns "no" for three different reasons, and only one of them is
 * fixed by signing in again:
 *
 * - no active `api_keys` row — revoked, deleted, or never existed;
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
 * The three `atlas_entitlement_*` reasons come from `_enforce_paid_key_limits`,
 * which is the entitlement gate — **not** the MCP lane gate. Derived from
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
  // ruled out here" — and that was FALSE. Measured by the owner on Windows
  // and relayed by Phase 2, the server answers that a narrow product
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
  // `unified_chat/developer_sandbox_http.py` states both lanes: the developer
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
      '    grant, and the two are deliberately written together. Ask your Eventium owner\n' +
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
  const token = await credentialFor(context);

  const client = new McpClient({
    url,
    token: token.token,
    clientVersion: VERSION,
    // Sent when configured so this listing uses the same scope a later
    // `mcp call` will; tools/list itself does not require it.
    ...(context.config.projectId ? { projectId: context.config.projectId } : {}),
  });

  write(`\n${style.bold('MCP')} ${style.dim(url)}\n`);

  let tools;
  try {
    tools = await client.listTools();
  } catch (error) {
    const status = (error as { status?: number }).status;
    const explanation =
      status === undefined ? null : explainMcpRefusal(status, token.kind, refusalEvidence(error));
    if (explanation) {
      write(`${style.warn(explanation)}\n`);
      return 1;
    }
    throw error;
  }
  if (client.serverInfo?.name) {
    write(`${style.dim(`server: ${client.serverInfo.name} ${client.serverInfo.version ?? ''}`)}\n`);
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
  const token = await credentialFor(context);
  const client = new McpClient({
    url,
    token: token.token,
    // A memory tool call needs the project scope; absent, the server raises the
    // canonical-headers tool error, which the catch below translates.
    ...(context.config.projectId ? { projectId: context.config.projectId } : {}),
  });

  write(`${style.dim(`${name} → ${url}`)}\n\n`);

  let result;
  try {
    result = await client.callTool(name, toolArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The header defect, named at source by Phase 1/2: a memory call with no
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
    const explanation =
      status === undefined ? null : explainMcpRefusal(status, token.kind, refusalEvidence(error));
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
