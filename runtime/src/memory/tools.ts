/**
 * Give the agent Atlas project memory.
 *
 * ## Why this file exists
 *
 * `wrapMcpTool` has been in the runtime since the MCP client landed, and
 * **nothing called it.** Neither the CLI nor the VS Code extension ever gave
 * the agent `memory_recall` or `memory_store` — the CLI passed
 * `memoryAvailable: false` with a comment saying the wiring would set it, and
 * the wiring did not exist; the extension passed `true` and registered
 * nothing, so its system prompt advertised two tools that were not in the
 * request.
 *
 * A capability implemented end to end with no caller looks identical to a
 * capability that works, right up until someone uses it.
 *
 * ## Risk is per tool, not per transport
 *
 * `wrapMcpTool` defaults every MCP tool to `network`, which is correct for an
 * arbitrary tool from an unknown server: it asks before running under every
 * mode except `trusted`. For memory that default makes the feature unusable —
 * the prompt tells the model to *recall before asking the user something the
 * project may already have recorded*, and a confirmation dialog on every
 * recall is worse than no memory at all.
 *
 * So recall is a `read` and store is a `write`, which is what they are:
 *
 *  - **recall** sends a query and changes nothing. Under `standard` it runs
 *    freely, which is the same treatment `read_file` gets, and the developer
 *    opted into it by turning memory on.
 *  - **store** writes to a shared, durable, cross-session record. Under
 *    `standard` it asks, and under `deny` it is refused.
 *
 * The asymmetry is the point. Reading your own project's memory is cheap and
 * reversible; writing to it is neither, and `store` is the one a model will
 * reach for too eagerly.
 *
 * ## Failure is not fatal
 *
 * If the server cannot be reached, the agent runs without memory rather than
 * refusing to start. Paired with the prompt now being ANDed against the
 * registry, that degrades honestly: no tools, and no paragraph claiming there
 * are any.
 */

import { McpClient, wrapMcpTool, type McpToolDescriptor } from '../mcp/client.js';
import type { CredentialKind } from '../transport/credentials.js';
import type { Tool, ToolRisk } from '../types.js';

/**
 * Which MCP lane this client should be presenting a credential to.
 *
 * The server has two lanes. Recorded here because the answer decides what
 * `memoryTools` is called with and this is where that is decided.
 *
 * ```
 * developer lane   X-Api-Key + an `mcp_user_roles` row for that key's account
 * product lane     X-Eventium-MCP-Assertion, server-minted, identity ONLY
 *                  from signed claims (how the browser playgrounds work)
 * ```
 *
 * **The DEVELOPER lane is the one to use, and it needs NO API change.** Both
 * surfaces already hold an API key, `McpClient` already supports `X-Api-Key`,
 * and the grant path already exists:
 *
 * ```
 * POST   /api/developer/sandbox/external-access   enables
 * GET    /api/developer/sandbox/external-access   reads, writes nothing
 * DELETE /api/developer/sandbox/external-access   revokes
 *
 * schema_version: eventium.developer.external-access.v1
 * ```
 *
 * ## The grant path is not browser-only
 *
 * This note previously called the grant path session-authenticated, which
 * implied a browser was required. The server's identity check also accepts
 * an `X-Api-Key` -- so a CLI holding an API key authenticates this route.
 * Measured by running it: the refusal was a 403 from the Atlas ENTITLEMENT
 * gate, not a 401, which is only reachable past authentication.
 *
 * So an entitled account can self-serve this from the CLI and an unentitled
 * one cannot. Enabling writes the grant unconditionally; no further flag is
 * consulted.
 *
 * The product lane, by contrast, would need an endpoint minting an assertion
 * for a non-browser caller, which does not exist.
 *
 * ## A search shaped for a flag does not describe the system
 *
 * An earlier reading concluded that no production path grants the row,
 * because a search for the grant flag found only test call sites. **That
 * search was shaped for the flag; the live path calls the writer directly**
 * and never passes it. A pattern shaped for the expected phrasing must not be
 * reported as a statement about the system.
 *
 * And *"no code path creates that row"* is a weaker claim than *"no account
 * can obtain that row"*, which was never measured — rows can be provisioned
 * administratively, and absence from the tracked schema is not absence in
 * production. **A received measurement must not gain strength when it is
 * passed on.**
 *
 * **SETTLED 2026-12-11: the lane is the DEVELOPER lane, and the callers now
 * choose it.** The open question above was whether a refusal distinguished "wrong
 * header" from "missing grant" — the grant landing settled it. Measured against
 * production with a registered developer key: `eventium mcp access status` reads
 * `enabled`, a dev-lane `memory_recall` returns real memories, and the OAuth
 * memory token is refused 401 on the same host in the same minute. So the PRODUCT
 * lane (the memory token) is unsatisfiable from these clients — it wants a signed
 * `X-Eventium-MCP-Assertion` no browser-less client can mint — and the DEVELOPER
 * lane (API key) is the one that works. The default `kind` below stays
 * `oauth-token` (a conservative default for a hypothetical caller that passes
 * none), but the real callers now pass the API key explicitly via
 * `memoryCredential()` below. Acceptance of the agent-loop memory path end to end
 * is still UNMEASURED — it needs `/api/dev/agent/turn` deployed to run a turn —
 * but the transport and the lane choice are measured.
 */
export const MEMORY_LANE_NOTE =
  'MCP lane for the CLI/extension is SETTLED (2026-12-11): the DEVELOPER lane ' +
  '(API key in X-Api-Key + the account mcp_user_roles grant). Measured on ' +
  'production — a registered dev key reaches Atlas memory while the OAuth memory ' +
  'token is refused 401, because the product lane needs a signed assertion a ' +
  'browser-less client cannot mint. Callers choose the credential via ' +
  'memoryCredential(), which prefers the API key and falls back to the memory ' +
  'token only so a refusal still names what was tried.';

/**
 * Which credential the CLI/extension should present to the memory lane, and in
 * which header.
 *
 * Prefers the API key (the DEVELOPER lane, `X-Api-Key`) — see `MEMORY_LANE_NOTE`
 * for why the product lane is unsatisfiable here. The OAuth memory token is the
 * fallback ONLY so a refusal still names a credential that was tried, rather than
 * silently reporting "no memory". Returns null when neither exists — the ordinary
 * unauthenticated state, distinct from "tried and refused".
 */
export function memoryCredential(opts: {
  apiKey?: string | undefined;
  memoryToken?: string | undefined;
}): { token: string; kind: CredentialKind } | null {
  const apiKey = opts.apiKey?.trim();
  if (apiKey) return { token: apiKey, kind: 'api-key' };
  // An ACCOUNT sign-in token is presented on the DEVELOPER lane (X-Api-Key),
  // like a key (2026-12-23). It is minted by the API's own authorization server
  // into the same credential table as an API key, and the product lane refuses
  // it as a Bearer (401, MEMORY_LANE_NOTE). So the developer lane is the only
  // one it can work on. UNVERIFIED on production until an owner-interactive
  // sign-in produces one: the Bearer lane is known to fail, so this cannot make
  // memory worse, and it is the lane the same token uses for execution.
  const memoryToken = opts.memoryToken?.trim();
  if (memoryToken) return { token: memoryToken, kind: 'api-key' };
  return null;
}

/**
 * Where a developer actually obtains the MCP developer-lane grant.
 *
 * Exported so the CLI and the extension can point at it rather than each
 * hardcoding a URL, and so there is one place to change if it moves.
 *
 * **The gap is DISCOVERY, not capability.** The console frontend was
 * measured referencing `external-access` in **zero** files, against a control
 * of three files referencing `developer/sandbox` — so the endpoint is
 * reachable today only by someone who already knows the URL. The bar is
 * that a developer needs no undocumented internal intervention.
 */
export const DEVELOPER_EXTERNAL_ACCESS_PATH = '/api/developer/sandbox/external-access';

/** Production Atlas memory over MCP. */
export const MEMORY_MCP_URL = 'https://mcp.eventium.ai/mcp';

/**
 * What each memory tool actually does, and therefore what it may do unasked.
 *
 * A closed list rather than a prefix rule. `memory_` is a naming convention,
 * and a server that later exposes `memory_purge` would inherit whatever a
 * prefix rule granted — which for a destructive operation is exactly the
 * wrong default. A tool not named here keeps `wrapMcpTool`'s `network`
 * classification and asks.
 */
export const MEMORY_RISK: Readonly<Record<string, ToolRisk>> = {
  memory_recall: 'read',
  memory_recent: 'read',
  // The three WRITES are `memory_write`, the always-ask tier (types.ts): each one
  // is read in full by a person before it is stored, in every mode but `deny`.
  memory_store: 'memory_write',
  memory_consolidate: 'memory_write',
  // ADDED 2026-12-08: the server's FIFTH memory tool. This map filters which
  // discovered tools are registered as memory tools (below), so its absence was
  // silently dropping memory_persist from the agent. A write — it forces a
  // durable save (atlas.memory.write + atlas.rule.write); no arguments.
  memory_persist: 'memory_write',
};

/** Tools this client will register, if the server offers them. */
export const MEMORY_TOOL_NAMES: readonly string[] = Object.keys(MEMORY_RISK);

/**
 * Memory tools the server ADVERTISES but an OAuth-login credential can never
 * invoke, so they are NOT registered for the model. `memory_persist` is gated
 * on `atlas.rule.write`, which the server maps to the unprefixed
 * `rule.write` scope; the OAuth issuer refuses `rule.write` as
 * invalid_scope. It is grantable only administratively,
 * a lane this client never uses. `tools/list` is scope-blind and offers it to
 * every authenticated caller regardless, so without this exclusion the model
 * would pick it and 403. CLIENT WORKAROUND; the real fix is server-side
 * scope-aware `tools/list` filtering.
 */
export const UNREGISTERED_OAUTH_MEMORY_TOOLS: ReadonlySet<string> = new Set(['memory_persist']);

/** The memory tools actually registered for the model: offered AND invokable. */
export const REGISTERED_MEMORY_TOOL_NAMES: readonly string[] = MEMORY_TOOL_NAMES.filter(
  (name) => !UNREGISTERED_OAUTH_MEMORY_TOOLS.has(name),
);

export interface MemoryToolsResult {
  /** Registerable tools. Empty when memory is unavailable for any reason. */
  tools: Tool[];
  /** The connected client, so a caller can close or reuse it. */
  client: McpClient | null;
  /**
   * Why there are no tools, when there are none.
   *
   * Present only on failure, and phrased for a developer rather than a log.
   * A caller that silently swallows this leaves someone wondering why the
   * agent never remembers anything.
   */
  unavailableReason?: string;
}

/**
 * Connect to Atlas memory and return the tools the agent may use.
 *
 * Never throws. Memory is an enhancement, and an unreachable MCP endpoint
 * must not stop a developer from editing a file.
 */
export async function memoryTools(options: {
  token: string;
  /**
   * Which header to present `token` in.
   *
   * ## 🔴 Why this parameter had to exist
   *
   * It did not, and the consequence was that **this function could only ever
   * send `Authorization: Bearer`** — `McpClient`'s `kind` defaults to the
   * OAuth header when omitted, and every caller omitted it.
   *
   * The two MCP lanes were measured on 2026-11-29: the developer lane
   * takes an API key in `X-Api-Key` plus an `mcp_user_roles` row, and the
   * product lane takes a server-minted `X-Eventium-MCP-Assertion` whose
   * identity comes only from signed claims. **An OAuth bearer is neither
   * header.** So the product path presented a credential no lane consumes,
   * and would have kept failing even after the missing grant landed.
   *
   * `eventium doctor` had this right all along — it passes `kind` and even
   * retries the other kind in the other header, with a comment noting that
   * sending it as Bearer too "would make this a second measurement sharing
   * the first one's defect". **The diagnostic was more capable than the
   * thing it diagnoses**, which is how the gap stayed invisible: doctor
   * reported a truthful 401 for each kind while the product path could only
   * present one of them.
   *
   * Defaults to `oauth-token` to preserve existing behaviour exactly. The
   * default is NOT a recommendation — see `MEMORY_LANE_NOTE`.
   */
  kind?: CredentialKind;
  /**
   * The project memory is scoped to, sent as `X-Eventium-Project-Id`.
   *
   * `initialize`/`tools/list` here do NOT need it, so discovery still works
   * without one — but every tool CALL the agent later makes (recall/store) is a
   * memory operation, and the server resolves no project from the credential,
   * so a call with no project configured fails with "Canonical … headers are
   * required" (confirmed against the server implementation, 2026-12-05). Pass it
   * so the registered tools actually work. Must be a UUID.
   */
  projectId?: string;
  url?: string;
  clientVersion?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<MemoryToolsResult> {
  if (options.token.trim() === '') {
    return { tools: [], client: null, unavailableReason: 'no memory token' };
  }

  const client = new McpClient({
    url: options.url ?? MEMORY_MCP_URL,
    token: options.token,
    kind: options.kind ?? 'oauth-token',
    clientName: 'eventium-agent-runtime',
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.clientVersion === undefined ? {} : { clientVersion: options.clientVersion }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

  let discovered: McpToolDescriptor[];
  try {
    // No explicit handshake: listTools() makes one only if the server asks.
    discovered = await client.listTools(options.signal);
  } catch (error) {
    return {
      tools: [],
      client: null,
      // WHICH HEADER WAS PRESENTED, named in the failure. A refusal that does
      // not say which credential kind it refused cannot distinguish a wrong
      // header from a missing grant -- and those have completely different
      // remedies (change the lane, versus ask for an account grant). Without
      // the header named, the two cannot be told apart.
      unavailableReason: `${error instanceof Error ? error.message : String(error)} (presented as ${
        (options.kind ?? 'oauth-token') === 'api-key' ? 'X-Api-Key' : 'Authorization: Bearer'
      })`,
    };
  }

  // Only the memory tools, by name — and not the ones an OAuth credential can
  // never invoke (UNREGISTERED_OAUTH_MEMORY_TOOLS, e.g. memory_persist). The
  // same endpoint also exposes product-lane structure tools a developer
  // credential is not entitled to; registering any unreachable tool hands the
  // model one whose every call is refused, and a model given a failing tool
  // retries it. tools/list is scope-blind, so this client-side filter is the
  // workaround (the real fix is server-side scope-aware listing).
  const tools = discovered
    .filter((d) => d.name in MEMORY_RISK && !UNREGISTERED_OAUTH_MEMORY_TOOLS.has(d.name))
    .map((descriptor) => wrapMcpTool(client, descriptor, MEMORY_RISK[descriptor.name]));

  if (tools.length === 0) {
    return {
      tools: [],
      client: null,
      unavailableReason: 'the server offered no memory tools',
    };
  }

  return { tools, client };
}
