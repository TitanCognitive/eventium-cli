/**
 * Stopping a response part-way says what it costs.
 *
 * Measured on production 2026-12-23: a turn the client aborted after its
 * first text delta was charged its FULL reservation (973 tokens reserved,
 * 973 consumed), while turns that finished were reconciled to actual usage
 * and a refused turn cost nothing. A developer who presses Stop expects to pay
 * for what was produced, so the notice says otherwise, and only when a
 * response had actually begun.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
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
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-cancel-charge-'));
  root = path.join(base, 'repo');
  sessionRoot = path.join(base, 'sessions');
  await fs.mkdir(root, { recursive: true });
});

afterEach(async () => {
  await fs.rm(path.dirname(root), { recursive: true, force: true }).catch(() => undefined);
});

/** Streams `deltas` text deltas, then waits until the run is cancelled. */
class StallingTransport implements ModelTransport {
  readonly id = 'stalling';
  readonly description = 'streams, then waits for a cancel';

  constructor(private readonly deltas: number) {}

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async *turn(_request: TurnRequest, signal?: AbortSignal): AsyncIterable<TransportEvent> {
    yield { type: 'turn_start', turn_id: 't1', model: 'm' };
    for (let i = 0; i < this.deltas; i += 1) yield { type: 'text_delta', text: 'partial ' };
    await new Promise<void>((_resolve, reject) => {
      const fail = () => reject(new Error('aborted'));
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail, { once: true });
    });
  }
}

async function runAndStop(deltas: number): Promise<AgentEvent[]> {
  const runtime = await createRuntime({
    workspaceRoot: root,
    transport: new StallingTransport(deltas),
    model: 'm',
    client,
    permissionMode: 'trusted',
    sessionRoot,
    auditToFile: false,
  });
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  try {
    for await (const event of runtime.loop.run({ instruction: 'go', signal: controller.signal })) {
      events.push(event);
      // Stop at the first streamed text, or right after the turn starts when
      // nothing streams, the way a developer presses Stop.
      if (event.type === 'assistant_delta' || (deltas === 0 && event.type === 'turn_start')) {
        controller.abort();
      }
    }
  } finally {
    await runtime.close();
  }
  return events;
}

const chargeNotice = (events: AgentEvent[]) =>
  events.filter(
    (event): event is Extract<AgentEvent, { type: 'notice' }> =>
      event.type === 'notice' && event.message.includes('charged the full allowance reserved'),
  );

describe('stopping a response part-way', () => {
  it('says it is charged the full reserved allowance once the response had begun', async () => {
    const events = await runAndStop(1);
    const notices = chargeNotice(events);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.level).toBe('info');
  });

  it('says nothing about a charge when nothing had streamed yet', async () => {
    const events = await runAndStop(0);
    expect(chargeNotice(events)).toHaveLength(0);
  });
});

/** Reports one transport retry, then finishes the turn. */
class RetryingTransport implements ModelTransport {
  readonly id = 'retrying';
  readonly description = 'reports a retry, then ends';

  constructor(private readonly window?: string) {}

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async *turn(_request: TurnRequest): AsyncIterable<TransportEvent> {
    yield {
      type: 'retry',
      attempt: 1,
      delayMs: 3000,
      reason: 'refused',
      ...(this.window === undefined ? {} : { window: this.window, code: 'PROVIDER_ALLOWANCE_EXHAUSTED' }),
    };
    yield { type: 'turn_start', turn_id: 't1', model: 'm' };
    yield { type: 'turn_end', stop_reason: 'end_turn' };
  }
}

async function retryNotices(window?: string): Promise<string[]> {
  const runtime = await createRuntime({
    workspaceRoot: root,
    transport: new RetryingTransport(window),
    model: 'm',
    client,
    permissionMode: 'trusted',
    sessionRoot,
    auditToFile: false,
  });
  const messages: string[] = [];
  try {
    for await (const event of runtime.loop.run({ instruction: 'go' })) {
      if (event.type === 'notice' && /tries again|retrying/.test(event.message)) messages.push(event.message);
    }
  } finally {
    await runtime.close();
  }
  return messages;
}

describe('a concurrency retry is not reported as an outage', () => {
  it('says another call is still running, not that the gateway did not answer', async () => {
    const [message] = await retryNotices('concurrency');
    expect(message).toContain('Another model call on this account is still running');
    expect(message).toContain('waits 3s');
    expect(message).not.toContain('502');
  });

  it('keeps the outage wording for other retries', async () => {
    const [message] = await retryNotices();
    expect(message).toContain('did not answer');
  });
});
