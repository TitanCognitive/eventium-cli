/**
 * The "this session is filling up" warning.
 *
 * Found by comparing against Theia's agent widget (§4), which carries 56
 * references to compaction and a thread type with `compactedAt` /
 * `compactedContext`. This runtime has none: `this.messages` grows unbounded
 * and `errors.ts` has no notion of a context-length refusal, so a long
 * session hits a wall with no runway.
 *
 * This is not compaction. It is the warning that makes the wall visible while
 * there is still room to act, built from two numbers that already exist: the
 * SERVER's `usage.input_tokens` for the turn it just served, and the model's
 * context window. No tokenizer, no heuristic, nothing that can be wrong in
 * the unsafe direction.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type { AgentEvent, ClientIdentity } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

let root: string;
let sessionRoot: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-ctx-'));
  root = path.join(base, 'repo');
  sessionRoot = path.join(base, 'sessions');
  await fs.mkdir(root, { recursive: true });
});

afterEach(async () => {
  await fs.rm(path.dirname(root), { recursive: true, force: true });
});

/**
 * One turn that reports `inputTokens` and then stops.
 *
 * No tool calls, so the loop finishes in a single turn and the only variable
 * is the usage the transport reported.
 */
async function runWith(options: {
  inputTokens: number;
  contextWindow?: number;
}): Promise<AgentEvent[]> {
  const transport = new ScriptedTransport({ turns: [
    {
      text: 'done',
      usage: { input_tokens: options.inputTokens, output_tokens: 10 },
    },
  ] });

  const runtime = await createRuntime({
    workspaceRoot: root,
    transport,
    model: 'claude-opus-5',
    client,
    permissionMode: 'standard',
    sessionRoot,
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
  });

  const events: AgentEvent[] = [];
  for await (const event of runtime.loop.run({ instruction: 'go' })) events.push(event);
  return events;
}

function warnings(events: AgentEvent[]): string[] {
  return events
    .filter(
      (event): event is Extract<AgentEvent, { type: 'notice' }> =>
        event.type === 'notice' && event.level === 'warn',
    )
    .map((event) => event.message);
}

describe('context pressure', () => {
  it('warns when the served turn fills most of the window', async () => {
    const found = warnings(await runWith({ inputTokens: 160_000, contextWindow: 200_000 }));
    const warning = found.find((message) => message.includes('context tokens'));

    expect(warning, `no context warning among: ${JSON.stringify(found)}`).toBeDefined();
    // The server's own numbers, both of them, so a developer can judge how
    // much room is left rather than being told only that there is a problem.
    expect(warning).toContain('160,000');
    expect(warning).toContain('200,000');
    // And the remedy, which is the only part they can act on.
    expect(warning).toMatch(/fork/i);
  });

  it('stays quiet well below the threshold', async () => {
    const found = warnings(await runWith({ inputTokens: 20_000, contextWindow: 200_000 }));
    expect(found.filter((message) => message.includes('context tokens'))).toHaveLength(0);
  });

  it('stays quiet when the window is unknown, rather than guessing one', async () => {
    // The same input size that warned above. With no denominator there is no
    // fraction, and inventing a default window would make the warning fire on
    // the wrong models — the failure mode of every heuristic this avoids.
    const found = warnings(await runWith({ inputTokens: 160_000 }));
    expect(found.filter((message) => message.includes('context tokens'))).toHaveLength(0);
  });

  it('measures the LAST turn, not the running total', async () => {
    // THE TRAP THAT WOULD HAVE MADE THIS USELESS.
    //
    // Every turn re-sends the whole conversation, so `cumulativeUsage` is a
    // sum over turns and crosses any threshold within a few turns while
    // saying nothing about how full the window is. Summed, this run would
    // warn: 3 x 40,000 = 120,000 against a 100,000 window. Measured per
    // turn, 40,000 of 100,000 is 40% and must stay quiet.
    const transport = new ScriptedTransport({ turns: [
      { text: 'one', usage: { input_tokens: 40_000, output_tokens: 1 } },
      { text: 'two', usage: { input_tokens: 40_000, output_tokens: 1 } },
      { text: 'three', usage: { input_tokens: 40_000, output_tokens: 1 } },
    ] });
    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'claude-opus-5',
      client,
      permissionMode: 'standard',
      sessionRoot,
      contextWindow: 100_000,
    });

    const events: AgentEvent[] = [];
    for await (const event of runtime.loop.run({ instruction: 'go' })) events.push(event);

    // The denominator: the run really did report usage, so a quiet result is
    // a measurement and not a transport that produced nothing.
    expect(events.filter((event) => event.type === 'usage').length).toBeGreaterThanOrEqual(1);
    expect(warnings(events).filter((message) => message.includes('context tokens'))).toHaveLength(
      0,
    );
  });

  it('warns once per session, not once per turn', async () => {
    const transport = new ScriptedTransport({ turns: [
      { text: 'one', usage: { input_tokens: 90_000, output_tokens: 1 } },
      { text: 'two', usage: { input_tokens: 95_000, output_tokens: 1 } },
    ] });
    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'claude-opus-5',
      client,
      permissionMode: 'standard',
      sessionRoot,
      contextWindow: 100_000,
    });

    const events: AgentEvent[] = [];
    for await (const event of runtime.loop.run({ instruction: 'go' })) events.push(event);

    // A warning repeated every turn from 75% onward is noise, and noise is
    // how a real warning gets ignored.
    expect(warnings(events).filter((message) => message.includes('context tokens'))).toHaveLength(
      1,
    );
  });
});
