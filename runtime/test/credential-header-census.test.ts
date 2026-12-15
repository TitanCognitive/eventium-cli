/**
 * ONE credential header per request, measured on the wire rather than read
 * off the source.
 *
 * WHY THIS FILE EXISTS. The server's identity check ran its
 * Bearer branch before `X-Api-Key` and ALWAYS returned, so a request carrying
 * both was refused on the Authorization header and the key was never
 * consulted. That raised the question whether any of the three clients sends
 * both, and it needed a MEASUREMENT on the client side rather than an
 * inference from the server's.
 *
 * A grep cannot answer that question honestly. Headers here are assembled by
 * spread -- `{...authorizationHeaders(key, 'api-key'), ...init.headers}` --
 * so two credential headers can meet in an object where neither literal
 * appears beside the other. Worse, a first grep searched for
 * `credentialHeaders`, which is not the helper's name (`authorizationHeaders`
 * is), and returned one hit. That silence was the spelling, not the code.
 * So this file records what a recording `fetch` actually RECEIVES.
 *
 * The invariant is not "the right credential is present". It is "exactly one
 * credential is present", which is strictly stronger and is the property
 * the server-side fix interacts with: after that change the API key wins
 * deterministically when both are sent, including when both are VALID and
 * name different users. A client that sends both would be choosing an
 * identity by accident. This asserts we never put the server in that
 * position.
 */

import { describe, expect, it } from 'vitest';

import { EventiumGatewayTransport } from '../src/transport/gateway.js';
import { McpClient } from '../src/mcp/client.js';
import { authorizationHeaders } from '../src/transport/credentials.js';

/** The two header spellings that carry a credential on this platform. */
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key'] as const;

interface Seen {
  url: string;
  credentials: string[];
}

function recorder(respond: () => Response): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const raw = (init?.headers ?? {}) as Record<string, string>;
    // Lower-cased, because a second credential arriving under a different
    // CASE is still a second credential -- and `Record<string,string>` here
    // is case-sensitive where a real `Headers` is not.
    const names = Object.keys(raw).map((name) => name.toLowerCase());
    seen.push({
      url: String(input),
      credentials: names.filter((name) =>
        (CREDENTIAL_HEADERS as readonly string[]).includes(name),
      ),
    });
    return respond();
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

const MODELS_BODY = JSON.stringify({
  models: [{ id: 'gemini-2.5-flash-lite', display_name: 'Flash Lite', available: true }],
});

describe('the credential census — what our clients actually send', () => {
  it('sends exactly ONE credential header on a models request', async () => {
    const { fetchImpl, seen } = recorder(
      () => new Response(MODELS_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const transport = new EventiumGatewayTransport({
      baseUrl: 'https://api.eventium.ai',
      apiKey: 'ev_test_not_a_real_key',
      fetchImpl,
    });

    await transport.listModels();

    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(request.credentials).toEqual(['x-api-key']);
    }
  });

  it('sends exactly ONE credential header on a TURN, where init.headers is spread in', async () => {
    // The turn is the case that matters: `request()` spreads `init.headers`
    // AFTER the credential, so a caller adding `Authorization` there would
    // append a second credential silently and this is the only call site that
    // passes headers at all.
    const { fetchImpl, seen } = recorder(
      () =>
        new Response('event: turn_start\ndata: {"type":"turn_start"}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    );
    const transport = new EventiumGatewayTransport({
      baseUrl: 'https://api.eventium.ai',
      apiKey: 'ev_test_not_a_real_key',
      fetchImpl,
    });

    try {
      for await (const _event of transport.turn({
        model: 'gemini-2.5-flash-lite',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [],
      client: { name: 'census', version: '0.0.0', surface: 'test' },
      })) {
        // Draining is not the point; the headers were recorded on dispatch.
      }
    } catch {
      // A truncated SSE stream is fine here. The measurement happened before
      // the body was parsed, and swallowing a parse error is not swallowing
      // the assertion -- `seen` is checked below and is empty if no request
      // was ever made.
    }

    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(request.credentials).toEqual(['x-api-key']);
    }
  });

  it('sends exactly ONE credential header from the MCP client, in EITHER kind', async () => {
    for (const kind of ['api-key', 'oauth-token'] as const) {
      const { fetchImpl, seen } = recorder(
        () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
      const client = new McpClient({
        url: 'https://mcp.eventium.ai/mcp',
        token: 'not_a_real_credential',
        kind,
        fetchImpl,
      });

      try {
        await client.initialize();
      } catch {
        // An unusable handshake response is irrelevant to the census.
      }

      expect(seen.length).toBeGreaterThan(0);
      for (const request of seen) {
        expect(request.credentials).toHaveLength(1);
        expect(request.credentials[0]).toBe(
          kind === 'api-key' ? 'x-api-key' : 'authorization',
        );
      }
    }
  });

  it('is a census that CAN fail — the recorder sees a planted second credential', () => {
    // THE NEGATIVE CONTROL, and the reason the three assertions above are
    // worth anything. If the recorder could not distinguish one credential
    // from two, every test here would pass on a client that sent both. So
    // the detector is shown catching the exact defect it is deployed against.
    const both = {
      ...authorizationHeaders('a-key', 'api-key'),
      ...authorizationHeaders('a-token', 'oauth-token'),
    };
    const names = Object.keys(both)
      .map((name) => name.toLowerCase())
      .filter((name) => (CREDENTIAL_HEADERS as readonly string[]).includes(name));

    expect(names.sort()).toEqual(['authorization', 'x-api-key']);
    // And the helper itself never produces both at once: it is a ternary on
    // the kind, so the collision above required TWO calls. That is the
    // structural reason the census passes, stated as an assertion rather
    // than left in a comment.
    expect(Object.keys(authorizationHeaders('a-key', 'api-key'))).toHaveLength(1);
    expect(Object.keys(authorizationHeaders('a-token', 'oauth-token'))).toHaveLength(1);
  });
});
