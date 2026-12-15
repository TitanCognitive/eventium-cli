/**
 * A minimal MCP client over Streamable HTTP.
 *
 * Enough of the protocol to do what the developer tools need — `initialize`,
 * `tools/list`, `tools/call` — and no more. `mcp.eventium.ai` is the only
 * server this client is pointed at by default.
 *
 * **It exposes 23 tools, not seven.** This docblock said "exactly seven
 * identity-scoped memory and rules tools" until 2026-12-02, which was wrong
 * and had already been corrected elsewhere: the server's tool allowlist holds
 * **23** — the 7 memory/rule tools plus **16** governed Orion structure tools
 * gated on `atlas.structure.read/write`, which are **capability-gated, not
 * denied**.
 *
 * Worth recording HOW this one survived. A sweep for that claim on
 * 2026-11-29 found one site, fixed it, and reported "only this line".
 * The sweep searched `\b7 tools\b` and `\bseven tools\b`; this
 * sentence says "seven identity-scoped memory and rules tools", so the words
 * `seven` and `tools` are four words apart and neither pattern matched.
 * **The search was shaped for the expected phrasing rather than for the
 * claim**, and it turned up only by accident while grepping for something
 * else. A census is only as wide as its pattern, and "only this line" was a
 * claim about the pattern, not about the codebase.
 *
 * Note this client does not depend on the count: it registers whatever
 * `tools/list` returns, filtered by name in `memory/tools.ts`. The number was
 * documentation, which is exactly why nothing failed when it went stale.
 *
 * Two protocol details that are easy to get wrong, and are handled here:
 *
 *  - a Streamable HTTP endpoint may answer a POST with **either** JSON or an
 *    SSE stream, chosen by the server, so both are read;
 *  - the server assigns a session via the `Mcp-Session-Id` response header on
 *    `initialize`, and every later request must carry it back. Dropping it
 *    makes each call look like a new unauthenticated client.
 *
 * Atlas is never reached directly. The runtime speaks only these governed
 * tools; it does not mock them, substitute them, or hold Atlas credentials.
 */

import { randomUUID } from 'node:crypto';

import { authorizationHeaders, type CredentialKind } from '../transport/credentials.js';
import { VERSION } from '../version.js';
import {
  CancelledError,
  EventiumRuntimeError,
  isRetryableStatus,
  normaliseGatewayError,
} from '../errors.js';
import { readSSE } from '../transport/sse.js';
import type { ToolRisk } from '../types.js';
import type { JSONSchema, Tool, ToolContext, ToolResult } from '../types.js';

export const PROTOCOL_VERSION = '2025-06-18';

/** Canonical UUID form, the shape the keys console and `/api/developer/sandbox` emit. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: JSONSchema;
}

export interface McpClientOptions {
  /** Full endpoint, e.g. `https://mcp.eventium.ai/mcp`. */
  url: string;
  /** Bearer credential: an OAuth memory token, or a developer API key. */
  token: string;
  /**
   * The project this client scopes memory to, sent as `X-Eventium-Project-Id`.
   *
   * REQUIRED for any memory operation on the developer lane — which is every
   * lane this client uses. The server builds identity from headers and resolves
   * NO project from the credential (confirmed against the server implementation,
   * 2026-12-05: tenant/user come from the credential, project/session
   * come only from headers), so an absent project id makes the first
   * `tools/call` to a memory tool raise
   *   "Canonical tenant, user, project, and session headers are required"
   * — a fastmcp tool error with NO HTTP status, which authenticates and lists
   * tools first and only fails at the memory call. A client that only calls
   * `initialize`/`tools/list` (a reachability probe like `eventium doctor`) may
   * omit it; those paths never reach the memory identity check. Must be a UUID.
   */
  projectId?: string;
  /**
   * The canonical session id, sent as `X-Eventium-Session-Id`. Distinct from the
   * server-assigned `Mcp-Session-Id`. Must be present and a UUID, but its VALUE
   * is discarded when memory is scoped (memory is project + user scoped) — so a
   * fixed UUID per client process is correct and varying it isolates nothing.
   * Defaults to one generated UUID reused for this client's lifetime.
   */
  sessionId?: string;
  /**
   * Optional `X-Eventium-Request-Id` for tracing. The contract makes it
   * optional and reuse harmless; when omitted a fresh UUID is generated per
   * request (the canonical per-request form). Sent alongside the project and
   * session headers. Must be a UUID if supplied.
   */
  requestId?: string;
  clientName?: string;
  clientVersion?: string;
  /**
   * Which KIND of credential `token` is, so it is sent in the right header.
   *
   * Defaults to `memory-token`, which is Bearer and is what every existing
   * caller relied on. An API key sent as Bearer is accepted by
   * `mcp.eventium.ai` (measured) and refused by `api.eventium.ai`, where
   * Bearer compatibility has expired — so the kind has to travel with the
   * credential rather than be assumed from the host.
   */
  kind?: CredentialKind;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class McpClient {
  private readonly url: string;
  private readonly token: string;
  /** `X-Eventium-Project-Id`; undefined on a discovery-only probe. */
  private readonly projectId: string | undefined;
  /** `X-Eventium-Session-Id`; generated once and reused (its value scopes nothing). */
  private readonly eventiumSessionId: string;
  /** Optional fixed `X-Eventium-Request-Id`; when undefined a fresh one is sent per request. */
  private readonly fixedRequestId: string | undefined;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly kind: CredentialKind;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  /** The server-assigned `Mcp-Session-Id`, distinct from `eventiumSessionId`. */
  private sessionId: string | null = null;
  private nextId = 1;
  private initialised = false;
  /** What the server said it is, from `initialize`. */
  serverInfo: { name?: string; version?: string } | null = null;

  constructor(options: McpClientOptions) {
    // Validate the ids as UUIDs at construction, so a non-UUID fails HERE with a
    // clear message instead of as the server's misleading transport 403 "The
    // selected project is not available to this credential" (which it returns
    // even when the offending value is the session id and the project is fine).
    if (options.projectId !== undefined && !isUuid(options.projectId)) {
      throw new EventiumRuntimeError(
        `X-Eventium-Project-Id must be a UUID; got ${JSON.stringify(options.projectId)}. ` +
          'The server would otherwise refuse with a misleading "project not available" 403.',
        { code: 'MCP_PROJECT_ID_NOT_UUID' },
      );
    }
    if (options.sessionId !== undefined && !isUuid(options.sessionId)) {
      throw new EventiumRuntimeError(
        `X-Eventium-Session-Id must be a UUID; got ${JSON.stringify(options.sessionId)}.`,
        { code: 'MCP_SESSION_ID_NOT_UUID' },
      );
    }
    if (options.requestId !== undefined && !isUuid(options.requestId)) {
      throw new EventiumRuntimeError(
        `X-Eventium-Request-Id must be a UUID; got ${JSON.stringify(options.requestId)}.`,
        { code: 'MCP_REQUEST_ID_NOT_UUID' },
      );
    }

    this.url = options.url;
    this.token = options.token;
    this.projectId = options.projectId;
    this.eventiumSessionId = options.sessionId ?? randomUUID();
    this.fixedRequestId = options.requestId;
    this.clientName = options.clientName ?? 'eventium-cli';
    // Falls back to THIS package's version rather than to a literal.
    // A hardcoded default does not merely state the version, it supplies
    // one when a caller forgets -- so two sources come to agree by
    // coincidence, and the agreement then reads as corroboration.
    this.clientVersion = options.clientVersion ?? VERSION;
    this.kind = options.kind ?? 'oauth-token';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    if (this.initialised) return;

    const result = (await this.call(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: this.clientName, version: this.clientVersion },
      },
      signal,
    )) as { serverInfo?: { name?: string; version?: string } };

    this.serverInfo = result?.serverInfo ?? null;
    this.initialised = true;

    // `notifications/initialized` has no response; a server that does not
    // implement it must not break the session.
    try {
      await this.notify('notifications/initialized', {}, signal);
    } catch {
      /* optional */
    }
  }

  /**
   * Send a request WITHOUT a handshake first, and make one only if the server
   * asks for it.
   *
   * The hosted Eventium MCP is stateless: every POST stands alone, it issues no
   * `Mcp-Session-Id`, and it answers `tools/call` with no `initialize` before
   * it. Handshaking anyway cost two extra HTTP requests per client -- and each
   * is a COUNTED request against the developer's allowance. Measured on
   * production 2026-12-16 with the published CLI 0.3.5: one `eventium memory`
   * command moved the usage counter by 3 and wrote three rows (200, 202, 200).
   *
   * A stateful server refuses an un-initialised request with 400 or 404. Then,
   * and only then, one real handshake is made and the request is retried once.
   * If that handshake returns no session id the server is stateless after all
   * and the handshake is forgotten, so the next request is handshake-free
   * again. The same rule the API's own bridge to the hosted MCP follows.
   *
   * A genuine 400 or 404 (a bad argument, a wrong URL) therefore costs one
   * handshake and one retry before it is raised -- bounded, and the error the
   * caller sees is the server's answer to the retried request.
   */
  private async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.initialised) return this.call(method, params, signal);
    try {
      return await this.call(method, params, signal);
    } catch (error) {
      const status = error instanceof EventiumRuntimeError ? error.status : undefined;
      if (status !== 400 && status !== 404) throw error;
      await this.initialize(signal);
      if (this.sessionId === null) this.initialised = false;
      return this.call(method, params, signal);
    }
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    const result = (await this.request('tools/list', {}, signal)) as { tools?: McpToolDescriptor[] };
    return result?.tools ?? [];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean; raw: unknown }> {
    const result = (await this.request('tools/call', { name, arguments: args }, signal)) as {
      content?: { type?: string; text?: string }[];
      isError?: boolean;
    };

    const text = (result?.content ?? [])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text!)
      .join('\n');

    return { text, isError: Boolean(result?.isError), raw: result };
  }

  private async notify(method: string, params: unknown, signal?: AbortSignal): Promise<void> {
    await this.send({ jsonrpc: '2.0', method, params }, signal, true);
  }

  private async call(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const response = await this.send({ jsonrpc: '2.0', id, method, params }, signal, false);

    if (response?.error) {
      throw new EventiumRuntimeError(
        response.error.message ?? `MCP ${method} failed.`,
        {
          code: `MCP_${response.error.code ?? 'ERROR'}`,
          details: response.error.data,
        },
      );
    }
    return response?.result;
  }

  private async send(
    payload: Record<string, unknown>,
    signal: AbortSignal | undefined,
    isNotification: boolean,
  ): Promise<JsonRpcResponse | null> {
    // REFUSED BEFORE ANYTHING IS DISPATCHED, which is stronger than aborting
    // the controller below.
    //
    // Same already-aborted hole as `agent/loop.ts`: a signal aborted before
    // this call emits no `abort` event, so a listener added here never fires.
    // But aborting the internal controller is not sufficient either, because
    // it only works if the transport HONOURS the signal -- and `fetchImpl` is
    // injectable, so a caller may supply one that ignores it. Measured with
    // such a transport: a cancelled `listTools` still sent all THREE handshake
    // requests (initialize, initialized, tools/list).
    //
    // So the check throws here rather than relying on fetch to reject.
    if (signal?.aborted) throw new CancelledError('Cancelled before the MCP request was sent.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = (): void => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          // Through the shared kind -> header mapping, not a literal. Five of
          // six call sites once built this by hand and chose wrong; the table
          // exists so a seventh cannot.
          ...authorizationHeaders(this.token, this.kind),
          'Content-Type': 'application/json',
          // Both are advertised because the server chooses which to send.
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': PROTOCOL_VERSION,
          // Canonical scope headers for the DEVELOPER lane. The server resolves
          // NO project from the credential, so every memory operation needs
          // these two, non-empty, or the server's identity check raises on the
          // first `tools/call`. Sent only when a project id was supplied,
          // because `initialize`/`tools/list` never reach that check and a
          // discovery-only probe legitimately omits the project. The session id
          // is always a UUID; its value is discarded for scope.
          ...(this.projectId
            ? {
                'X-Eventium-Project-Id': this.projectId,
                'X-Eventium-Session-Id': this.eventiumSessionId,
                'X-Eventium-Request-Id': this.fixedRequestId ?? randomUUID(),
              }
            : {}),
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      // Captured on every response, not only `initialize`: a server may issue
      // or rotate the session at any point.
      const session = response.headers.get('mcp-session-id');
      if (session) this.sessionId = session;

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          /* opaque */
        }
        throw normaliseGatewayError({
          status: response.status,
          payload: parsed,
          fallbackText: parsed === null ? text : undefined,
          ...(response.headers.get('x-request-id')
            ? { requestId: response.headers.get('x-request-id')! }
            : {}),
        });
      }

      if (isNotification || response.status === 202) return null;

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream') && response.body) {
        for await (const message of readSSE(response.body, controller.signal)) {
          if (message.data === '') continue;
          try {
            const parsed = JSON.parse(message.data) as JsonRpcResponse;
            // A stream may carry notifications before the answer; the answer
            // is the frame carrying an id.
            if (parsed.id !== undefined || parsed.result !== undefined || parsed.error) {
              return parsed;
            }
          } catch {
            continue;
          }
        }
        return null;
      }

      const text = await response.text();
      if (text.trim() === '') return null;
      return JSON.parse(text) as JsonRpcResponse;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Wrap MCP tools so the agent can call them like any other tool.
 *
 * They are marked `network` rather than `read`, because a remote call leaves
 * the machine and the permission engine should treat it as such — even a
 * memory read is a disclosure of what the developer is asking about.
 */
/**
 * Turn an MCP tool descriptor into a runtime tool.
 *
 * `risk` defaults to `network`, which is the right default for an arbitrary
 * tool from a server this client does not vouch for: under every mode except
 * `trusted` it asks first. A caller that KNOWS what a particular tool does may
 * classify it more precisely -- see `memory/tools.ts`, where recall is a read
 * and store is a write, because prompting on every recall makes memory
 * unusable while writing to a durable shared record genuinely warrants a
 * question.
 *
 * Deliberately a parameter rather than a lookup inside this function: the
 * knowledge of what a tool does belongs to whoever chose to register it, not
 * to the generic wrapper.
 */
export function wrapMcpTool(
  client: McpClient,
  descriptor: McpToolDescriptor,
  risk: ToolRisk = 'network',
): Tool {
  const name = descriptor.name;
  return {
    name,
    description: descriptor.description ?? `MCP tool ${name}.`,
    inputSchema: descriptor.inputSchema ?? { type: 'object', properties: {} },
    risk,
    describe(input) {
      const summary = JSON.stringify(input);
      return `${name}(${summary.length > 120 ? `${summary.slice(0, 117)}…` : summary})`;
    },
    async run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      ctx.progress(`calling ${name}`);
      try {
        const result = await client.callTool(name, input, ctx.signal);
        ctx.audit('mcp.call', { tool: name, isError: result.isError });
        return {
          output: result.text || (result.isError ? `${name} failed.` : `${name} returned no content.`),
          ...(result.isError ? { isError: true } : {}),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.audit('mcp.error', { tool: name, message });
        return { output: `${name} failed: ${message}`, isError: true };
      }
    },
  };
}

export { isRetryableStatus };
