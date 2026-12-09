/**
 * A 422 `INVALID_MESSAGES` on the turn route is answered ONCE, and the
 * server's sentence reaches the user.
 *
 * WHY THIS FILE EXISTS. Phase 2 is tightening `_validate_message` so a
 * malformed `tool_result.content` is refused with 422 `INVALID_MESSAGES`
 * instead of being walked by the provider adapter and reported as
 * `PROVIDER_UNAVAILABLE retryable=true`. They asked this side to confirm the
 * retry and display path handles 422 on the turn route.
 *
 * The before/after they measured is the whole reason this matters:
 *
 *   BEFORE  200 + SSE, then `error PROVIDER_UNAVAILABLE retryable=true`
 *   AFTER   422 + JSON, `INVALID_MESSAGES retryable=false`
 *
 * Under BEFORE this client retried a client-side mistake to its ceiling
 * against a service that was never unhealthy. Under AFTER it must stop at
 * one attempt. Reading `isRetryable` -- which defers to the server's stated
 * `retryable` -- SUGGESTS that happens. This file COUNTS the requests
 * instead, because a classifier returning the right verdict and a transport
 * acting on it are two claims, and only the second is the behaviour.
 */

import { describe, expect, it } from 'vitest';

import { EventiumGatewayTransport } from '../src/transport/gateway.js';
import { normaliseGatewayError } from '../src/errors.js';

/** The body Phase 2 measured, verbatim from their AFTER arm. */
const INVALID_MESSAGES_422 = {
  error: {
    code: 'INVALID_MESSAGES',
    retryable: false,
    message:
      'messages[0].content[0] tool_result content must be an array of blocks, not str. ' +
      'Send [{"type": "text", "text": "..."}].',
  },
};

function countingTransport(status: number, body: unknown) {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const transport = new EventiumGatewayTransport({
    baseUrl: 'https://api.eventium.ai',
    apiKey: 'ev_test_not_a_real_key',
    fetchImpl,
    maxRetries: 3,
  });

  return { transport, calls: () => calls };
}

async function drain(transport: EventiumGatewayTransport): Promise<unknown> {
  try {
    for await (const _event of transport.turn({
      model: 'gemini-2.5-flash-lite',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      tools: [],
      client: { name: 'census', version: '0.0.0', surface: 'test' },
    })) {
      // Events are irrelevant; the request count is the measurement.
    }
    return null;
  } catch (error) {
    return error;
  }
}

describe('a 422 INVALID_MESSAGES turn', () => {
  it('is attempted exactly once, not retried to the ceiling', async () => {
    const { transport, calls } = countingTransport(422, INVALID_MESSAGES_422);

    const error = await drain(transport);

    expect(error).not.toBeNull();
    // THE MEASUREMENT. `maxRetries: 3` is set above, so a transport that
    // treated this as transient would show 4.
    expect(calls()).toBe(1);
  });

  it('retries a 502 under the SAME configuration, so the count means something', async () => {
    // THE NEGATIVE CONTROL. Without it, `calls() === 1` above could mean
    // "not retried" or "this transport never retries anything" -- and the
    // second reading would make the first assertion vacuous. The edge proxy
    // in front of this platform really does return intermittent 502s, so
    // this arm is also the behaviour we depend on.
    const { transport, calls } = countingTransport(502, { error: 'Bad Gateway' });

    await drain(transport);

    expect(calls()).toBeGreaterThan(1);
  });

  it('shows the user the field and the shape the server named', () => {
    const error = normaliseGatewayError({ status: 422, payload: INVALID_MESSAGES_422 });

    expect(error.code).toBe('INVALID_MESSAGES');
    expect(error.retryable).toBe(false);
    // The actionable facts are WHICH part was wrong and WHAT shape to send.
    // Advice keyed on the code alone cannot carry either, so the server's
    // sentence has to survive -- the same property measured for the shared
    // `INVALID_MESSAGES` count bound in `live-401-envelope.test.ts`.
    const shown = error.describeForUser();
    expect(shown).toContain('messages[0].content[0]');
    expect(shown).toContain('must be an array of blocks');
  });
});
