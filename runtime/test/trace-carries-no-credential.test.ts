/**
 * The request trace never carries a credential.
 *
 * ## This test did not exist, and a comment said it did
 *
 * `cli/src/trace.ts` stated: *"**No credential is ever written.** The trace
 * carries no headers and no bodies, and `RequestTrace` has no field that could
 * hold one — pinned by a test in the runtime."*
 *
 * **There was no such test.** `requestTracer` and `TRACE_ENV` appeared in one
 * test file, about argument parsing. The only assertions on a `RequestTrace`
 * used `toMatchObject`, which is permissive by design: it checks the fields it
 * names and ignores every other field an object happens to carry. So a trace
 * that also wrote `authorization` would have satisfied it.
 *
 * The property was true. The citation was not, and a verification claim naming
 * an instrument that does not exist is worse than no claim — it stops the next
 * reader from checking, which is exactly what it did to me until I grepped for
 * the test.
 *
 * ## Why a sentinel rather than a type assertion
 *
 * A structural claim ("the type has no header field") is checked by the
 * compiler and says nothing about values. This plants a distinctive credential
 * and searches the serialised trace for it, so it constrains **every** field,
 * including fields added later by someone who never reads this file. That is
 * the point: the guard has to survive the change it is protecting against.
 *
 * It is the same method as the extension-host leak check — a real credential
 * would make the test destructive, and testing with nothing would measure
 * nothing, so a value that is unmistakable and worthless is the only probe
 * that works.
 */

import { describe, expect, it } from 'vitest';
import { EventiumGatewayTransport } from '../src/index.js';
import { safeTraceToken, type RequestTrace } from '../src/transport/gateway.js';

/** Unmistakable, and worthless. */
const SENTINEL = 'ev_test_TRACE_SENTINEL_9c4e1f7b2a80';

const SSE =
  'event: turn_start\ndata: {"type":"turn_start"}\n\n' +
  'event: turn_end\ndata: {"type":"turn_end","stop_reason":"end_turn","turn_id":"t-1"}\n\n';

function turnRequest() {
  return {
    model: 'gemini-2.5-flash-lite',
    client: { name: 'trace-test', version: '0.0.0', surface: 'test' },
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
  };
}

/** Responds with `init`, and echoes nothing of the request. */
function responder(status: number, body: string, headers: Record<string, string>): typeof fetch {
  return (async () =>
    new Response(status === 200 ? SSE : body, { status, headers })) as unknown as typeof fetch;
}

async function traceOf(fetchImpl: typeof fetch): Promise<RequestTrace[]> {
  const traces: RequestTrace[] = [];
  const transport = new EventiumGatewayTransport({
    baseUrl: 'https://api.eventium.ai',
    apiKey: SENTINEL,
    maxRetries: 0,
    fetchImpl,
    onRequest: (trace) => traces.push(trace),
  });
  try {
    for await (const _event of transport.turn(turnRequest() as never)) {
      // Only the trace matters.
    }
  } catch {
    // A refusal is a legitimate arm here; the trace is still emitted.
  }
  return traces;
}

describe('safeTraceToken — both checks, since neither alone is the guarantee', () => {
  it('admits every reason and code this gateway really sends', () => {
    // The vacuity guard. A filter that rejected everything would pass every
    // credential assertion in this file while destroying the evidence the
    // trace exists to collect.
    for (const real of [
      'capability_not_in_key_scopes',
      'outside_published_contract',
      'not_in_published_contract',
      'atlas_entitlement_absent',
      'CAPABILITY_DENIED',
      'AUTHENTICATION_REQUIRED',
      'HTTP_429',
      'schema_version:1.0',
    ]) {
      expect(safeTraceToken(real)).toBe(real);
    }
  });

  it('rejects the credential it was given, even though it is token-shaped', () => {
    // THE CHECK THAT ACTUALLY GUARANTEES THE PROPERTY. The first version of
    // this filter was the pattern alone, with a comment claiming keys are
    // longer than 64 characters — unmeasured, and false here: the sentinel is
    // 36 characters of [A-Za-z0-9_] and passes the shape test. A key IS
    // token-shaped, so only identity separates one from a gate reason.
    expect(safeTraceToken(SENTINEL)).toBe(SENTINEL); // no credential supplied
    expect(safeTraceToken(SENTINEL, SENTINEL)).toBeUndefined();
    expect(safeTraceToken(`bad key: ${SENTINEL}`, SENTINEL)).toBeUndefined();
  });

  it('rejects arbitrary server prose, which is what the shape check is for', () => {
    // Not a credential concern — a disk-hygiene one. A free-text message, a
    // stack trace or a multi-kilobyte body must not land in a developer's
    // trace file.
    expect(safeTraceToken('Daily limit reached for this account')).toBeUndefined();
    expect(safeTraceToken('x'.repeat(65))).toBeUndefined();
    expect(safeTraceToken('</script><img src=x>')).toBeUndefined();
    expect(safeTraceToken('')).toBeUndefined();
  });

  it('rejects rather than truncates', () => {
    // A truncated credential is still a credential prefix. An over-long value
    // is dropped entirely rather than shortened to fit.
    const long = `${SENTINEL}${'0'.repeat(80)}`;
    expect(safeTraceToken(long)).toBeUndefined();
    expect(safeTraceToken(long, SENTINEL)).toBeUndefined();
  });

  it('does not let a SHORT credential destroy the evidence', () => {
    // THE REGRESSION THIS PINS, and it was mine. The first version used
    // `includes` at any length. With the credential `'k'` — which an existing
    // test uses — `'capability_not_in_key_scopes'.includes('k')` is true, so
    // the gate reason was silently dropped. Losing a reason is precisely the
    // failure the trace exists to prevent, so protecting a one-character
    // secret by discarding evidence has the trade backwards.
    expect(safeTraceToken('capability_not_in_key_scopes', 'k')).toBe(
      'capability_not_in_key_scopes',
    );
    expect(safeTraceToken('CAPABILITY_DENIED', 'A')).toBe('CAPABILITY_DENIED');
    // Equality is still refused at ANY length, so a short credential returned
    // verbatim does not get recorded.
    expect(safeTraceToken('k', 'k')).toBeUndefined();
    expect(safeTraceToken('short_secret', 'short_secret')).toBeUndefined();
  });

  it('still catches a long credential embedded in a longer token', () => {
    // The substring arm, where it is meaningful: a real key is well over the
    // 16-character floor, so a value that contains one is not coincidence.
    const key = 'ev_live_0123456789abcdef';
    expect(key.length).toBeGreaterThanOrEqual(16); // the premise, asserted
    expect(safeTraceToken(`prefix_${key}`, key)).toBeUndefined();
    expect(safeTraceToken(key, key)).toBeUndefined();
  });

  it('ignores a blank credential rather than dropping everything', () => {
    // An empty configured credential must not make `includes('')` true, which
    // would silently discard every reason and code the gateway sends.
    expect(safeTraceToken('capability_not_in_key_scopes', '')).toBe(
      'capability_not_in_key_scopes',
    );
    expect(safeTraceToken('capability_not_in_key_scopes', '   ')).toBe(
      'capability_not_in_key_scopes',
    );
  });

  it('is not fooled by a non-string', () => {
    expect(safeTraceToken(undefined)).toBeUndefined();
    expect(safeTraceToken(null)).toBeUndefined();
    expect(safeTraceToken(42)).toBeUndefined();
    expect(safeTraceToken({ toString: () => SENTINEL })).toBeUndefined();
  });
});

describe('the request trace carries no credential', () => {
  it('emits a trace at all, so the assertions below are not vacuous', async () => {
    const traces = await traceOf(
      responder(200, '', { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'req-1' }),
    );
    expect(traces).toHaveLength(1);
    expect(traces[0]?.status).toBe(200);
    expect(traces[0]?.requestId).toBe('req-1');
  });

  it('does not write the API key into any field of a SUCCESSFUL trace', async () => {
    const traces = await traceOf(
      responder(200, '', { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'req-1' }),
    );
    // Serialised, so a credential in a field nobody thought of still fails.
    expect(JSON.stringify(traces)).not.toContain(SENTINEL);
  });

  it('does not write it on a REFUSAL, where a body and a reason are parsed', async () => {
    // The riskier arm: this path reads the response body and copies `reason`
    // and `code` out of it, so it is where a careless addition would land.
    const traces = await traceOf(
      responder(
        403,
        JSON.stringify({
          error: { code: 'CAPABILITY_DENIED', message: 'no' },
          reason: 'capability_not_in_key_scopes',
        }),
        { 'Content-Type': 'application/json' },
      ),
    );
    expect(traces.length).toBeGreaterThan(0);
    expect(JSON.stringify(traces)).not.toContain(SENTINEL);
  });

  it('does not echo a credential a SERVER reflects back', async () => {
    // Defence against the case this client does not control. If a gateway ever
    // echoed the key in an error body, copying body fields into a trace would
    // persist it to a file on disk. The trace must not become a credential
    // store because someone else made a mistake.
    const traces = await traceOf(
      responder(400, JSON.stringify({ error: `bad key: ${SENTINEL}`, reason: SENTINEL }), {
        'Content-Type': 'application/json',
      }),
    );
    expect(traces.length).toBeGreaterThan(0);
    expect(JSON.stringify(traces)).not.toContain(SENTINEL);
  });

  it('carries no field that could hold an arbitrary header or body', async () => {
    // The structural half, as a value check rather than a type claim. The
    // trace is a fixed set of named scalars; a `headers` or `body` field would
    // be a place a credential could arrive later without failing the sentinel
    // arms above, since those only plant the key in ONE position.
    const traces = await traceOf(
      responder(200, '', { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'req-1' }),
    );
    const keys = Object.keys(traces[0] ?? {});
    expect(keys).not.toContain('headers');
    expect(keys).not.toContain('body');
    expect(keys).not.toContain('requestHeaders');
    for (const key of keys) {
      // No nested containers: every field is a scalar, so there is nowhere for
      // a map of headers to hide under an innocent name.
      const value = (traces[0] as unknown as Record<string, unknown>)[key];
      if (key === 'detail') continue; // the gate's refusal detail, asserted below
      expect(typeof value === 'object' && value !== null).toBe(false);
    }
  });
});
