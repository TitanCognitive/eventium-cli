/**
 * The scope headers actually reach the wire.
 *
 * ## Why this did not exist before, and why that was a real gap
 *
 * `workspaceId` has been plumbed through CLI config, `EVENTIUM_WORKSPACE_ID`
 * and `--workspace-id` for some time, and **nothing asserted that it arrived**
 * — a search for `X-Eventium-Workspace-Id` across all three test suites
 * returned zero files. So the one line that puts it on the request
 * (`transport/gateway.ts`) was covered by a typecheck and by nothing else. A
 * refactor could have dropped it and every suite would still have been green,
 * while every turn silently went out unscoped.
 *
 * That matters here specifically because this header is not cosmetic: in a
 * measured differential on this platform the workspace scope decided which
 * scope the usage authority recorded.
 *
 * ## The omission half is the part worth testing
 *
 * A blank header is not an absent header. `X-Eventium-Project-Id: ""` is a
 * client asserting an empty scope, where sending nothing lets the service
 * resolve the account's own selected project — which is the behaviour both
 * clients had before they could carry one. The conditional spread is what
 * keeps "unset" and "blank" from collapsing, so both directions are pinned.
 *
 * ## On the project header being a selector, not a grant
 *
 * `X-Eventium-Project-Id` names a project; it does not authorise one. The
 * service resolves authorization from the caller's own workspace and project
 * memberships on every request (`unified_chat/capabilities.py:884`), so
 * sending an id the credential does not hold is refused rather than honoured.
 * These tests therefore assert what the client TRANSMITS and claim nothing
 * about what it is permitted — that distinction is the server's to enforce
 * and it does.
 */

import { describe, expect, it } from 'vitest';
import { EventiumGatewayTransport } from '../src/index.js';

/**
 * A COMPLETE turn, deliberately.
 *
 * The first version of this stub sent only `turn_start`, and the transport
 * threw: "The gateway closed the stream without ending the turn." That is the
 * transport being right — a truncated stream must not read as a finished
 * answer — so the stub was fixed rather than the error swallowed. Catching it
 * would have worked, since the headers are recorded before the throw, and it
 * would have left five tests passing through an error path for reasons
 * unrelated to what they assert.
 */
const SSE =
  'event: turn_start\ndata: {"type":"turn_start"}\n\n' +
  'event: turn_end\ndata: {"type":"turn_end","stop_reason":"end_turn","turn_id":"t-1"}\n\n';

/** Records the headers of every request, case-folded. */
function recorder() {
  const seen: Record<string, string>[] = [];
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const flat: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      flat[key.toLowerCase()] = value;
    }
    seen.push(flat);
    return new Response(SSE, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

function turnRequest() {
  return {
    model: 'gemini-2.5-flash-lite',
    client: { name: 'scope-test', version: '0.0.0', surface: 'test' },
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
  };
}

async function drain(transport: EventiumGatewayTransport) {
  for await (const _event of transport.turn(turnRequest() as never)) {
    // The response body is irrelevant here; only the request headers are.
  }
}

describe('scope headers on a turn', () => {
  it('sends both scope headers when both are configured', async () => {
    const { fetchImpl, seen } = recorder();
    await drain(
      new EventiumGatewayTransport({
        baseUrl: 'https://api.eventium.ai',
        apiKey: 'ev_test_not_a_real_key',
        workspaceId: 'ws-123',
        projectId: 'proj-456',
        fetchImpl,
      }),
    );

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.['x-eventium-workspace-id']).toBe('ws-123');
    expect(seen[0]?.['x-eventium-project-id']).toBe('proj-456');
  });

  it('OMITS each header when unset, rather than sending it blank', async () => {
    // The default configuration, and the behaviour both clients have always
    // had. An empty-string header would be a different request: it asserts an
    // empty scope instead of declining to name one.
    const { fetchImpl, seen } = recorder();
    await drain(
      new EventiumGatewayTransport({
        baseUrl: 'https://api.eventium.ai',
        apiKey: 'ev_test_not_a_real_key',
        fetchImpl,
      }),
    );

    expect(seen.length).toBeGreaterThan(0);
    expect('x-eventium-workspace-id' in (seen[0] ?? {})) .toBe(false);
    expect('x-eventium-project-id' in (seen[0] ?? {})).toBe(false);
  });

  it('omits an empty-string id instead of transmitting an empty scope', async () => {
    // `''` is what a VS Code setting and an unset config key both produce, and
    // it must behave as "no scope" rather than as "the empty scope".
    const { fetchImpl, seen } = recorder();
    await drain(
      new EventiumGatewayTransport({
        baseUrl: 'https://api.eventium.ai',
        apiKey: 'ev_test_not_a_real_key',
        workspaceId: '',
        projectId: '',
        fetchImpl,
      }),
    );

    expect('x-eventium-workspace-id' in (seen[0] ?? {})).toBe(false);
    expect('x-eventium-project-id' in (seen[0] ?? {})).toBe(false);
  });

  it('sends one scope independently of the other', async () => {
    // The two are separate choices. Ownership context and execution scope are
    // independent in the onboarding model, so a project without a workspace
    // and a workspace without a project both have to go out intact.
    const { fetchImpl, seen } = recorder();
    await drain(
      new EventiumGatewayTransport({
        baseUrl: 'https://api.eventium.ai',
        apiKey: 'ev_test_not_a_real_key',
        projectId: 'proj-only',
        fetchImpl,
      }),
    );

    expect(seen[0]?.['x-eventium-project-id']).toBe('proj-only');
    expect('x-eventium-workspace-id' in (seen[0] ?? {})).toBe(false);
  });

  it('still sends exactly one credential header alongside them', async () => {
    // The scope headers are spread into the same object as the credential, so
    // this pins that adding them did not disturb the credential census: a
    // valid key plus an unrelated Authorization header is a request the
    // gateway resolves differently.
    const { fetchImpl, seen } = recorder();
    await drain(
      new EventiumGatewayTransport({
        baseUrl: 'https://api.eventium.ai',
        apiKey: 'ev_test_not_a_real_key',
        workspaceId: 'ws-1',
        projectId: 'p-1',
        fetchImpl,
      }),
    );

    const credentials = Object.keys(seen[0] ?? {}).filter(
      (name) => name === 'authorization' || name === 'x-api-key',
    );
    expect(credentials).toEqual(['x-api-key']);
  });
});
