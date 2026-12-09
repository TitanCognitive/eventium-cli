/**
 * Requirement 6: explicit cancellation distinguished from transport disconnection.
 *
 * ## Why this file exists when the behaviour is already correct
 *
 * The code is right. `AgentLoop`'s catch block reads:
 *
 * ```ts
 * if (signal.aborted || error instanceof CancelledError) { endReason = 'cancelled'; break; }
 * ```
 *
 * and anything else becomes `endReason = 'error'`. What was missing is a guard
 * on the direction that matters. `loop.test.ts` already covers an explicit
 * abort ending as `cancelled`, and a PROVIDER refusal ending as `error` -- but
 * a provider refusal arrives as a yielded error EVENT, which takes the
 * `transportError` branch, **not the catch block**. Nothing exercised a THROWN
 * transport failure with the signal still live.
 *
 * That is the asymmetric one. `signal.aborted` is tested FIRST, so if a
 * disconnect ever reached this path with an aborted signal it would be
 * reported as a user cancellation -- exit 130, "Cancelled", and a resume hint
 * -- for work the user never stopped. The owner's requirement is precisely that
 * these not be confused, and under execution survival the difference is whether
 * remote work is still running.
 *
 * ## What makes the distinction safe today, asserted rather than assumed
 *
 * The idle timeout REJECTS with an `EventiumRuntimeError` (`UPSTREAM_TIMEOUT`,
 * retryable) instead of aborting the caller's signal, and nothing in the
 * transport aborts that signal. So a stall cannot masquerade as a cancel. Both
 * halves are load-bearing and neither is self-evident from reading the catch
 * block, which is why they are pinned here.
 *
 * ## Scope, stated honestly
 *
 * This is the **EV-GW-1** path (`/api/dev/agent/turn`) -- the only turn surface
 * this client has, and the only one deployed. It is NOT the `/v1` execution
 * survival path: this client has no `/v1` execution transport, so requirement 6
 * is satisfied here for local runs and remains unimplemented for remote ones.
 * Covering one and reporting the requirement as met would be the error this
 * whole suite keeps catching.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { EventiumRuntimeError } from '../src/errors.js';
import { execute } from '../src/util/exec.js';
import { McpClient } from '../src/mcp/client.js';
import type {
  AgentEvent,
  ClientIdentity,
  ModelDescriptor,
  ModelTransport,
  TransportEvent,
  TurnRequest,
} from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

let root: string;
let sessionRoot: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-cancel-'));
  root = path.join(base, 'repo');
  sessionRoot = path.join(base, 'sessions');
  await fs.mkdir(root, { recursive: true });
});

afterEach(async () => {
  await fs.rm(path.dirname(root), { recursive: true, force: true }).catch(() => undefined);
});

const MODEL: ModelDescriptor = {
  id: 'm',
  name: 'm',
  provider: 'test',
  context_window: 100_000,
} as unknown as ModelDescriptor;

/**
 * A transport that THROWS mid-stream, which is the catch-block path.
 *
 * Deliberately not `ScriptedTransport`'s `error` field: that YIELDS an error
 * event and takes the `transportError` branch. A dropped connection throws.
 */
class ThrowingTransport implements ModelTransport {
  readonly id = 'throwing';
  readonly description = 'throws mid-stream, like a dropped connection';

  constructor(private readonly error: unknown) {}

  async listModels(): Promise<ModelDescriptor[]> {
    return [MODEL];
  }

  async *turn(_request: TurnRequest): AsyncIterable<TransportEvent> {
    // One event first, so the failure is a DISCONNECT mid-stream rather than a
    // refusal to start -- which is the case a retry must not replay blindly.
    yield { type: 'turn_start', turn_id: 't1', model: 'm' };
    throw this.error;
  }
}

async function run(transport: ModelTransport, signal?: AbortSignal): Promise<AgentEvent[]> {
  const runtime = await createRuntime({
    workspaceRoot: root,
    transport,
    model: 'm',
    client,
    permissionMode: 'trusted',
    sessionRoot,
    auditToFile: false,
  });
  const events: AgentEvent[] = [];
  try {
    for await (const event of runtime.loop.run({
      instruction: 'go',
      ...(signal === undefined ? {} : { signal }),
    })) {
      events.push(event);
    }
  } finally {
    await runtime.close();
  }
  return events;
}

describe('a transport disconnect is NOT a cancellation', () => {
  it('ends as `error`, not `cancelled`, when the stream throws and the signal is live', async () => {
    // THE GUARD. `signal.aborted` is checked first in the catch block, so this
    // pins the branch that must NOT be taken when the user stopped nothing.
    const events = await run(
      new ThrowingTransport(
        new EventiumRuntimeError('connection reset', { code: 'TRANSPORT_FAILED', retryable: true }),
      ),
    );

    const end = events.at(-1);
    expect(end).toMatchObject({ type: 'session_end', reason: 'error' });
    expect(end).not.toMatchObject({ reason: 'cancelled' });
  });

  it('surfaces the error event with its code, so the cause is nameable', async () => {
    // Without this a developer sees only "error" and cannot tell a dropped
    // connection from a refused request -- and on this platform, whose shared
    // edge proxy returns intermittent 502s, that is the difference between
    // retrying and investigating.
    const events = await run(
      new ThrowingTransport(
        new EventiumRuntimeError('connection reset', { code: 'TRANSPORT_FAILED', retryable: true }),
      ),
    );
    const error = events.find((event) => event.type === 'error');
    expect(error).toMatchObject({ code: 'TRANSPORT_FAILED', retryable: true });
  });

  it('keeps a STALL distinct too, and marks it retryable', async () => {
    // The idle timeout rejects with UPSTREAM_TIMEOUT rather than aborting the
    // caller's signal. That choice is what stops a stalled connection reading
    // as a user cancellation, and it is not self-evident from the catch block.
    const events = await run(
      new ThrowingTransport(
        new EventiumRuntimeError('the gateway sent nothing', {
          code: 'UPSTREAM_TIMEOUT',
          retryable: true,
        }),
      ),
    );
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'error' });
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'UPSTREAM_TIMEOUT',
      retryable: true,
    });
  });

  it('treats a PLAIN thrown value as an error rather than a cancellation', async () => {
    // A non-EventiumRuntimeError throw -- a TypeError from a bad response body,
    // say -- must not fall through to `cancelled`. It is wrapped as
    // TRANSPORT_FAILED, which is honest: the transport failed and this client
    // cannot say more.
    const events = await run(new ThrowingTransport(new TypeError('terminated')));
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'error' });
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      code: 'TRANSPORT_FAILED',
    });
  });
});

describe('an explicit cancellation still reads as one', () => {
  it('ends as `cancelled` when the caller aborts before the run', async () => {
    // The inverse control. Without it, a rule that reported EVERY ending as
    // `error` would satisfy every assertion above while destroying the
    // distinction the requirement is about.
    const controller = new AbortController();
    controller.abort();
    const events = await run(
      new ThrowingTransport(new EventiumRuntimeError('irrelevant', { code: 'TRANSPORT_FAILED' })),
      controller.signal,
    );
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'cancelled' });
  });

  it('prefers `cancelled` when the user aborted AND the transport then failed', async () => {
    // Precedence asserted deliberately rather than left to fall out of the
    // code. If the user stopped it, "cancelled" is the true account even though
    // a transport error also arrived -- the abort is why the transport failed.
    // This is the one case where `signal.aborted` winning is CORRECT, and
    // pinning it is what makes the earlier tests a distinction rather than a
    // blanket rule.
    const controller = new AbortController();
    controller.abort();
    const events = await run(new ThrowingTransport(new TypeError('terminated')), controller.signal);
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'cancelled' });
  });
});

/**
 * The same hole existed at THREE sites, so it is guarded at three.
 *
 * Fixing one file and testing one file is how a pattern defect survives in its
 * other two copies -- the `addEventListener('abort', ...)` idiom was identical
 * in `agent/loop.ts`, `mcp/client.ts` and `util/exec.ts`, and every one of them
 * dropped an abort that had already happened.
 */
describe('an ALREADY-aborted signal, at every site that subscribes to one', () => {
  it('exec: does NOT SPAWN the process, proven by its side effect being absent', async () => {
    // THE STRONGEST FORM OF THIS ASSERTION. Reporting `cancelled: true` would
    // be satisfied by spawning and then killing, and `killTree` cannot un-run
    // a destructive command that already started. So the command here WRITES A
    // FILE, and the test asserts the file does not exist: that is the
    // difference between "cancelled" and "never ran".
    const marker = path.join(root, 'side-effect.txt');
    const controller = new AbortController();
    controller.abort();

    const result = await execute(
      process.execPath,
      ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      { cwd: root, signal: controller.signal },
    );

    expect(result.cancelled, 'must report the cancellation').toBe(true);
    expect(result.code, 'nothing ran, so there is no exit code').toBeNull();
    await expect(fs.access(marker)).rejects.toThrow();
  });

  it('exec: the positive control -- the SAME command DOES run without an abort', async () => {
    // Without this the test above passes if the command were simply broken,
    // and "never spawned" would be indistinguishable from "spawned and
    // failed".
    const marker = path.join(root, 'control.txt');
    const result = await execute(
      process.execPath,
      ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      { cwd: root, signal: new AbortController().signal },
    );
    expect(result.cancelled).toBe(false);
    expect(result.code).toBe(0);
    await expect(fs.access(marker)).resolves.toBeUndefined();
  });

  it('mcp: does NOT SEND the request', async () => {
    // Observable as the transport never being called. Before the fix the
    // cancelled request was sent and ran until the client's own timeout.
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
        json: async () => ({ jsonrpc: '2.0', id: 1, result: {} }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = new McpClient({
      url: 'https://mcp.example.test/mcp',
      token: 't',
      fetchImpl,
      timeoutMs: 50,
    });

    const controller = new AbortController();
    controller.abort();
    await client.listTools(controller.signal).catch(() => undefined);

    expect(calls, 'a cancelled request must not reach the transport').toBe(0);
  });

  it('mcp: the positive control -- the same call DOES reach the transport', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
        json: async () => ({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = new McpClient({
      url: 'https://mcp.example.test/mcp',
      token: 't',
      fetchImpl,
      timeoutMs: 1000,
    });
    await client.listTools(new AbortController().signal).catch(() => undefined);
    expect(calls).toBeGreaterThan(0);
  });

  it('loop: discards NOTHING -- the run reports cancelled rather than complete', async () => {
    // The measured symptom before the fix, pinned as the regression guard:
    // `session_end` reason was **`complete`**, not merely the wrong kind of
    // failure. The cancellation was discarded and the turn executed.
    const controller = new AbortController();
    controller.abort();
    const events = await run(
      new ThrowingTransport(new EventiumRuntimeError('x', { code: 'TRANSPORT_FAILED' })),
      controller.signal,
    );
    const end = events.at(-1);
    expect(end).toMatchObject({ type: 'session_end', reason: 'cancelled' });
    expect(end).not.toMatchObject({ reason: 'complete' });
  });
});
