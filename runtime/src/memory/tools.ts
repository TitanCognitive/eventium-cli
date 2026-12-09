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
 * Which MCP lane this client should be presenting a credential to — OPEN.
 *
 * Phase 2 measured the two lanes and asked Phase 3 which one the CLI and the
 * extension should use. Recorded here rather than in a message, because the
 * answer decides what `memoryTools` is called with and this is where that is
 * decided.
 *
 * ```
 * developer lane   X-Api-Key + an `mcp_user_roles` row for that key's account
 * product lane     X-Eventium-MCP-Assertion, server-minted, identity ONLY
 *                  from signed claims (how the browser playgrounds work)
 * ```
 *
 * **Phase 3's recommendation: the DEVELOPER lane, and it needs NO API
 * change.** Both surfaces already hold an API key, `McpClient` already
 * supports `X-Api-Key`, and the grant path already exists — **verified
 * first-hand in `Eventium_API-combined` on 2026-12-02**, not relayed:
 *
 * ```
 * POST   /api/developer/sandbox/external-access   @require_user   enables
 * GET    /api/developer/sandbox/external-access   @require_user   reads, writes nothing
 * DELETE /api/developer/sandbox/external-access   @require_user   revokes
 *
 * ## 🔴 CORRECTED 2026-12-02: "session-authenticated" was too narrow
 *
 * This note previously called the grant path session-authenticated, which
 * implied a browser was required. `@require_user` resolves through
 * `_resolve_request_user`, which has an `X-Api-Key` branch -- so a CLI holding
 * an API key authenticates this route. Measured by running it: the refusal was
 * a 403 from the Atlas ENTITLEMENT gate, not a 401, which is only reachable
 * past authentication.
 *
 * The practical conclusion survives but the mechanism was wrong, and the
 * difference matters: `_enforce_paid_key_limits` and `_authorize_api_key_request`
 * run ONLY inside that API-key branch, while the cookie branch returns before
 * both. So an entitled account can self-serve this from the CLI, an unentitled
 * one cannot, and a browser session is subject to neither gate here. The last
 * of those three is read from `app.py` and NOT measured -- driving an
 * authenticated browser session is owner-exclusive on this stack.
 * schema_version: eventium.developer.external-access.v1
 * developer_sandbox.py:603  self._write_authority(user_id, self.issue_durable_grant())
 *                           -- UNCONDITIONAL, no flag consulted
 * tests/test_developer_external_access.py  incl.
 *   test_enabling_writes_durable_on_both_rows
 *   test_enabling_grants_the_narrow_role_never_admin
 *   test_revoking_deactivates_the_role_and_is_audited
 * ```
 *
 * The product lane, by contrast, would need an endpoint minting an assertion
 * for a non-browser caller, which does not exist.
 *
 * ## 🔴 Two corrections worth keeping, because I propagated one of them
 *
 * Phase 1 measured `grant_developer_key_authority=True` and found only test
 * call sites, concluding no production path grants the row. **That search was
 * shaped for the flag; the live path calls the writer directly** and never
 * passes it — `_write_authority` has two call sites, and `:603` is
 * unconditional. Same error class as my own seven-tool sweep: a pattern
 * shaped for the expected phrasing, reported as a statement about the system.
 *
 * And I made it worse in the retelling. Their claim was *"no code path
 * creates that row"*; I restated it to two phases as *"no account can obtain
 * that row"*, which is stronger and was never measured — rows could have been
 * provisioned administratively, and Phase 1 themselves later showed that
 * absence from `supabase/migrations/` is not absence in production
 * (`atlas_api_access` has CREATE=0 tracked and 185 live rows). **A received
 * measurement must not gain strength when it is passed on.**
 *
 * **What is NOT yet settled, and why the default here is unchanged.** That
 * an OAuth bearer reaches neither lane is Phase 2's source measurement,
 * relayed. This lane's own evidence is that `doctor` saw **both** credentials
 * refused 401 — which cannot separate *"Bearer matches no lane"* from
 * *"neither credential is granted"*. Flipping the preference on the stronger
 * reading would encode an unmeasured contract, so the capability is added
 * and the default is left alone until either the grant lands or the lane
 * choice is confirmed.
 */
export const MEMORY_LANE_NOTE =
  'MCP lane for the CLI/extension is unsettled; Phase 3 recommends the developer ' +
  'lane (X-Api-Key + mcp_user_roles), which needs NO API change: the grant path ' +
  'POST /api/developer/sandbox/external-access exists and is tested. It accepts an ' +
  'API KEY, not only a browser session -- but on an unentitled account the Atlas ' +
  'entitlement gate refuses first (403, measured on production 2026-12-02), so the ' +
  'CLI cannot self-serve the grant today. Default here stays oauth-token until the ' +
  'grant is held, because both credentials are currently refused and that cannot ' +
  'distinguish a wrong header from a missing grant.';

/**
 * Where a developer actually obtains the MCP developer-lane grant.
 *
 * Exported so the CLI and the extension can point at it rather than each
 * hardcoding a URL, and so there is one place to change if it moves.
 *
 * **The gap is DISCOVERY, not capability.** Phase 2 measured the console
 * frontend referencing `external-access` in **zero** files, against a control
 * of three files referencing `developer/sandbox` — so the endpoint is
 * reachable today only by someone who already knows the URL. That is exactly
 * the bar the owner set: no undocumented internal intervention.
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
const MEMORY_RISK: Readonly<Record<string, ToolRisk>> = {
  memory_recall: 'read',
  memory_recent: 'read',
  memory_store: 'write',
  memory_consolidate: 'write',
  // ADDED 2026-12-08: the server's FIFTH memory tool. This map filters which
  // discovered tools are registered as memory tools (below), so its absence was
  // silently dropping memory_persist from the agent. 'write' — it forces a
  // durable save (atlas.memory.write + atlas.rule.write); no arguments.
  memory_persist: 'write',
};

/** Tools this client will register, if the server offers them. */
export const MEMORY_TOOL_NAMES: readonly string[] = Object.keys(MEMORY_RISK);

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
   * Phase 2 measured the two MCP lanes on 2026-11-29: the developer lane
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
   * required" (confirmed from source, Phase 1 + Phase 2, 2026-12-05). Pass it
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
    await client.initialize(options.signal);
    discovered = await client.listTools(options.signal);
  } catch (error) {
    return {
      tools: [],
      client: null,
      // WHICH HEADER WAS PRESENTED, named in the failure. A refusal that does
      // not say which credential kind it refused cannot distinguish a wrong
      // header from a missing grant -- and those have completely different
      // remedies (change the lane, versus ask for an account grant). This
      // lane spent a session unable to tell them apart.
      unavailableReason: `${error instanceof Error ? error.message : String(error)} (presented as ${
        (options.kind ?? 'oauth-token') === 'api-key' ? 'X-Api-Key' : 'Authorization: Bearer'
      })`,
    };
  }

  // Only the memory tools, by name. The same endpoint exposes structure tools
  // that belong to the product lane and that a developer credential is not
  // entitled to — registering them would hand the model tools whose every
  // call is refused, and a model given a failing tool retries it.
  const tools = discovered
    .filter((descriptor) => descriptor.name in MEMORY_RISK)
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
