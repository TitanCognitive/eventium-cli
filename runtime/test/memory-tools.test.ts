/**
 * The agent gets memory, and gets it with the right risk tiers.
 *
 * `wrapMcpTool` had been in the runtime since the MCP client landed and
 * **nothing called it**. The CLI passed `memoryAvailable: false` with a
 * comment saying the wiring would set it — there was no wiring — and the
 * extension passed `true` while registering nothing. A capability with no
 * caller looks exactly like one that works.
 *
 * Driven against a stub MCP server rather than the live endpoint, so this
 * needs no credential. What it cannot cover is whether `mcp.eventium.ai`
 * accepts a developer key for these tools: it was measured that the scope
 * requirement is `memory.read`/`memory.write` unprefixed, and that a valid
 * key with the right scope but no resolved lane is refused anyway. That is a
 * live round trip, and it is recorded as unverified rather than assumed.
 */

import { describe, expect, it } from 'vitest';

import { memoryTools, MEMORY_TOOL_NAMES, REGISTERED_MEMORY_TOOL_NAMES } from '../src/memory/tools.js';

/** An MCP server that answers initialize/tools-list over JSON-RPC. */
function stubServer(tools: { name: string; description?: string }[]) {
  const calls: string[] = [];
  const impl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    calls.push(body.method ?? '');

    const result =
      body.method === 'tools/list'
        ? { tools: tools.map((tool) => ({ ...tool, inputSchema: { type: 'object' } })) }
        : { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stub' } };

    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  return { impl, calls };
}

const ALL = [
  { name: 'memory_recall' },
  { name: 'memory_recent' },
  { name: 'memory_store' },
  { name: 'memory_consolidate' },
  { name: 'memory_persist' },
];

describe('Atlas memory tools', () => {
  it('registers the memory tools the server offers', async () => {
    const { impl, calls } = stubServer(ALL);
    const result = await memoryTools({ token: 'tok', url: 'https://stub/mcp', fetchImpl: impl });

    // Registers the OFFERED memory tools MINUS the ones an OAuth credential
    // cannot invoke: memory_persist is advertised (it is in ALL) but excluded,
    // because the OAuth issuer refuses the rule.write scope it needs, so the
    // model would only 403 on it (tools/list is scope-blind).
    expect(result.tools.map((tool) => tool.name).sort()).toEqual([...REGISTERED_MEMORY_TOOL_NAMES].sort());
    expect(result.tools.map((tool) => tool.name)).not.toContain('memory_persist');
    expect(MEMORY_TOOL_NAMES).toContain('memory_persist'); // still known/documented, just not registered
    expect(result.unavailableReason).toBeUndefined();
    // It really spoke the protocol rather than fabricating a list.
    // One request: the listing. No handshake unless the server asks for one.
    expect(calls).toEqual(['tools/list']);
  });

  it('classifies recall as a read and every memory write in the always-ask tier', async () => {
    // The asymmetry is the feature. `wrapMcpTool` defaults everything to
    // `network`, which asks under every mode but `trusted` — and a
    // confirmation dialog on every recall makes memory worse than useless,
    // because the prompt instructs the model to recall BEFORE asking the
    // user anything.
    const { impl } = stubServer(ALL);
    const { tools } = await memoryTools({ token: 'tok', url: 'https://stub/mcp', fetchImpl: impl });
    const risk = Object.fromEntries(tools.map((tool) => [tool.name, tool.risk]));

    expect(risk.memory_recall).toBe('read');
    expect(risk.memory_recent).toBe('read');
    // Durable, shared, cross-session, and the one a model reaches for too
    // eagerly. It ALWAYS asks, is never remembered, and an allow rule cannot
    // grant it: the `memory_write` tier (security review, 2026-12-23). Read here
    // from tools DISCOVERED from the server, not from a local declaration.
    expect(risk.memory_store).toBe('memory_write');
    expect(risk.memory_consolidate).toBe('memory_write');
  });

  it('registers nothing the server did not offer', async () => {
    // Half a server. A client that registered its own expected list would
    // hand the model a tool that does not exist on the other end.
    const { impl } = stubServer([{ name: 'memory_recall' }]);
    const { tools } = await memoryTools({ token: 'tok', url: 'https://stub/mcp', fetchImpl: impl });

    expect(tools.map((tool) => tool.name)).toEqual(['memory_recall']);
  });

  it('ignores tools outside the memory set, whatever they are named', async () => {
    // The same endpoint exposes structure tools belonging to the product
    // lane, which a developer credential is not entitled to call. Registering
    // them hands the model tools whose every call is refused — and a model
    // given a failing tool retries it.
    //
    // `memory_purge` is the case the closed list exists for: a prefix rule
    // would have granted it whatever `memory_` meant, and for a destructive
    // operation that is the wrong default.
    const { impl } = stubServer([
      { name: 'memory_recall' },
      { name: 'structure_query' },
      { name: 'memory_purge' },
    ]);
    const { tools } = await memoryTools({ token: 'tok', url: 'https://stub/mcp', fetchImpl: impl });

    expect(tools.map((tool) => tool.name)).toEqual(['memory_recall']);
  });

  it('returns no tools and a reason when the server is unreachable', async () => {
    // Memory is an enhancement. An unreachable MCP endpoint must not stop
    // someone editing a file, and the reason must survive so a developer is
    // not left wondering why the agent never remembers anything.
    const impl = (async () => {
      throw new Error('getaddrinfo ENOTFOUND stub');
    }) as unknown as typeof fetch;

    const result = await memoryTools({ token: 'tok', url: 'https://stub/mcp', fetchImpl: impl });

    expect(result.tools).toEqual([]);
    expect(result.client).toBeNull();
    expect(result.unavailableReason).toContain('ENOTFOUND');
  });

  it('does not connect at all without a token', async () => {
    // No credential means no request, rather than an anonymous one that will
    // be refused — and this host returns a byte-identical refusal for every
    // credential kind, so the failure would teach nobody anything.
    const { impl, calls } = stubServer(ALL);
    const result = await memoryTools({ token: '   ', url: 'https://stub/mcp', fetchImpl: impl });

    expect(result.tools).toEqual([]);
    expect(result.unavailableReason).toBe('no memory token');
    expect(calls).toEqual([]);
  });

  it('says so when the server offers no memory tools at all', async () => {
    // Distinct from unreachable. The connection worked and the answer was
    // "nothing here" — which for a developer lane is the shape a scope or
    // entitlement narrowing would take, and it should not read as an outage.
    const { impl } = stubServer([{ name: 'structure_query' }]);
    const result = await memoryTools({ token: 'tok', url: 'https://stub/mcp', fetchImpl: impl });

    expect(result.tools).toEqual([]);
    expect(result.unavailableReason).toBe('the server offered no memory tools');
  });
});
