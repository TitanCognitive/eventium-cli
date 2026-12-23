/**
 * Delegation: parallel children, no recursion, no widening of permission.
 *
 * The properties worth testing are not "it returns an answer" —
 * they are the ones whose failure is invisible:
 *
 *  - a child **cannot** delegate. Enforced by building its registry without
 *    the tool, so this asserts the absence rather than a depth counter, which
 *    is a number someone can get wrong.
 *  - a child **cannot** be more permissive than its parent. It is handed the
 *    parent's own engine instance, so a remembered answer is shared and an
 *    approval is still a question put to a person.
 *  - children run **concurrently**, with a cap. Four simultaneous permission
 *    dialogs are four questions nobody can attribute to a task.
 *  - one child failing does **not** lose the others' work.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import { SUBTASK_TOOL_NAME } from '../src/agent/subtask.js';
import type { AgentEvent, ClientIdentity, ModelTransport, ToolContext } from '../src/types.js';

const client: ClientIdentity = { name: 'test', version: '0.1.0', surface: 'test' };

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-subtask-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function collect(iterable: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe('delegating to child agents', () => {
  it('is absent unless the caller asks for it', async () => {
    // Default OFF. It multiplies token spend and the MODEL decides when to
    // use it, so enabling it must be a decision rather than an inheritance.
    const runtime = await createRuntime({
      workspaceRoot: root,
      transport: new ScriptedTransport({ turns: [{ text: 'hi', stopReason: 'end_turn' }] }),
      model: 'scripted-model',
      client,
      permissionMode: 'standard',
      sessionRoot: path.join(root, '.sessions'),
      auditToFile: false,
    });

    expect(runtime.tools.has(SUBTASK_TOOL_NAME)).toBe(false);
    await runtime.close();
  });

  it('is present when it is, and is classified as a write', async () => {
    // A child inherits the full tool set, so this can do anything the parent
    // could. Classifying it by what it IS -- a loop -- rather than by what it
    // may DO would put a destructive action behind a read-tier gate.
    const runtime = await createRuntime({
      workspaceRoot: root,
      transport: new ScriptedTransport({ turns: [{ text: 'hi', stopReason: 'end_turn' }] }),
      model: 'scripted-model',
      client,
      permissionMode: 'standard',
      sessionRoot: path.join(root, '.sessions'),
      auditToFile: false,
      subtasks: true,
    });

    expect(runtime.tools.get(SUBTASK_TOOL_NAME)?.risk).toBe('write');
    await runtime.close();
  });

  it('runs every task and reports each one', async () => {
    const runtime = await createRuntime({
      workspaceRoot: root,
      // Each child gets its own fresh loop against the same scripted
      // transport, which replays its turn list per run.
      // One per child: the cursor is shared, so two children need two turns.
      transport: new ScriptedTransport({
        turns: [
          { text: 'child done', stopReason: 'end_turn' },
          { text: 'child done', stopReason: 'end_turn' },
        ],
      }),
      model: 'scripted-model',
      client,
      permissionMode: 'trusted',
      sessionRoot: path.join(root, '.sessions'),
      auditToFile: false,
      subtasks: true,
    });

    const tool = runtime.tools.get(SUBTASK_TOOL_NAME)!;
    const result = await tool.run(
      { tasks: ['audit package a', 'audit package b'] },
      context(runtime.workspaceRoot),
    );

    expect(result.output).toContain('Subtask 1');
    expect(result.output).toContain('Subtask 2');
    expect(result.output).toContain('audit package a');
    expect(result.output).toContain('child done');
    expect(result.isError).toBeUndefined();

    const detail = result.detail as { subtasks: { ok: boolean }[] };
    expect(detail.subtasks).toHaveLength(2);
    expect(detail.subtasks.every((subtask) => subtask.ok)).toBe(true);

    await runtime.close();
  });

  it('refuses an empty list rather than reporting success over nothing', async () => {
    // `all()` over an empty sequence is true, and a delegation call that
    // delegated nothing must not read as a completed one.
    const runtime = await withSubtasks(root);
    const tool = runtime.tools.get(SUBTASK_TOOL_NAME)!;

    const empty = await tool.run({ tasks: [] }, context(runtime.workspaceRoot));
    expect(empty.isError).toBe(true);

    // Whitespace-only entries are not tasks either.
    const blank = await tool.run({ tasks: ['  ', ''] }, context(runtime.workspaceRoot));
    expect(blank.isError).toBe(true);

    await runtime.close();
  });

  it('caps the number of children in one call', async () => {
    const runtime = await withSubtasks(root);
    const tool = runtime.tools.get(SUBTASK_TOOL_NAME)!;

    const result = await tool.run(
      { tasks: Array.from({ length: 9 }, (_, index) => `task ${index}`) },
      context(runtime.workspaceRoot),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/more than the limit/);

    await runtime.close();
  });
});

describe('a child cannot delegate', () => {
  it('builds the child registry without the delegation tool', async () => {
    // The structural guarantee. A depth counter is a number someone can get
    // wrong; an absent tool cannot be called.
    //
    // Asserted through the real path rather than by reading the private
    // helper: the child is asked to list its own tools, and the transport
    // records what tool set it was given.
    const transport = new ScriptedTransport({
      turns: [{ text: 'child done', stopReason: 'end_turn' }],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'scripted-model',
      client,
      permissionMode: 'trusted',
      sessionRoot: path.join(root, '.sessions'),
      auditToFile: false,
      subtasks: true,
    });

    const tool = runtime.tools.get(SUBTASK_TOOL_NAME)!;
    await tool.run({ tasks: ['do a thing'] }, context(runtime.workspaceRoot));

    // `ScriptedTransport` records every request the loop made, so the child's
    // declared tool set is readable without a bespoke double.
    const seen = transport.requests.map((request) => request.tools.map((tool) => tool.name));

    expect(seen.length).toBeGreaterThan(0);
    // The child saw a REAL tool set -- not an empty one, which would satisfy
    // the assertion below while meaning the child could do nothing at all.
    expect(seen[0]!.length).toBeGreaterThan(3);
    expect(seen[0]).not.toContain(SUBTASK_TOOL_NAME);
    expect(seen[0]).toContain('read_file');

    await runtime.close();
  });
});

async function withSubtasks(workspaceRoot: string) {
  return createRuntime({
    workspaceRoot,
    transport: new ScriptedTransport({ turns: [{ text: 'done', stopReason: 'end_turn' }] }),
    model: 'scripted-model',
    client,
    permissionMode: 'trusted',
    sessionRoot: path.join(workspaceRoot, '.sessions'),
    auditToFile: false,
    subtasks: true,
  });
}

function context(workspaceRoot: string): ToolContext {
  return {
    workspaceRoot,
    signal: new AbortController().signal,
    sessionId: 'test-session',
    progress: () => {},
    audit: () => {},
  };
}

describe('children in flight', () => {
  it('never has more than two model calls in flight, and does run two at once', async () => {
    // The platform admits two model calls in flight per account; a third is
    // refused. Peak 2 shows the pool is bounded AND still parallel: a peak
    // of 1 would pass a "no more than two" check while running serially.
    const scripted = new ScriptedTransport({
      turns: Array.from({ length: 5 }, () => ({ text: 'child done', stopReason: 'end_turn' as const })),
    });
    let inFlight = 0;
    let peak = 0;
    const counting: ModelTransport = {
      id: 'counting',
      description: 'counts concurrent turns',
      listModels: () => scripted.listModels(),
      async *turn(request) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 25));
          yield* scripted.turn(request);
        } finally {
          inFlight -= 1;
        }
      },
    };
    const runtime = await createRuntime({
      workspaceRoot: root,
      transport: counting,
      model: 'scripted-model',
      client,
      permissionMode: 'trusted',
      sessionRoot: path.join(root, '.sessions'),
      auditToFile: false,
      subtasks: true,
    });

    const tool = runtime.tools.get(SUBTASK_TOOL_NAME)!;
    const result = await tool.run(
      { tasks: ['task 1', 'task 2', 'task 3', 'task 4', 'task 5'] },
      context(runtime.workspaceRoot),
    );

    expect((result.detail as { subtasks: unknown[] }).subtasks).toHaveLength(5);
    expect(peak).toBe(2);
    await runtime.close();
  });
});

describe('children sized from the service', () => {
  async function peakWith(allowance: Record<string, number> | null | 'throws'): Promise<number> {
    const scripted = new ScriptedTransport({
      turns: Array.from({ length: 4 }, () => ({ text: 'child done', stopReason: 'end_turn' as const })),
    });
    let inFlight = 0;
    let peak = 0;
    const counting: ModelTransport = {
      id: 'counting',
      description: 'counts concurrent turns and reports an allowance',
      listModels: () => scripted.listModels(),
      async *turn(request) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 25));
          yield* scripted.turn(request);
        } finally {
          inFlight -= 1;
        }
      },
      allowance: async () => {
        if (allowance === 'throws') throw new Error('read failed');
        return allowance;
      },
    };
    const runtime = await createRuntime({
      workspaceRoot: root,
      transport: counting,
      model: 'scripted-model',
      client,
      permissionMode: 'trusted',
      sessionRoot: path.join(root, '.sessions'),
      auditToFile: false,
      subtasks: true,
    });
    const tool = runtime.tools.get(SUBTASK_TOOL_NAME)!;
    await tool.run({ tasks: ['a', 'b', 'c', 'd'] }, context(runtime.workspaceRoot));
    await runtime.close();
    return peak;
  }

  it('runs one at a time when another surface holds one of two slots', async () => {
    expect(await peakWith({ concurrency_limit: 2, concurrency_in_flight: 1 })).toBe(1);
  });

  it('still runs, one at a time, when no slot is free', async () => {
    expect(await peakWith({ concurrency_limit: 2, concurrency_in_flight: 2 })).toBe(1);
  });

  it('uses the client cap when the service reports nothing, or the read fails', async () => {
    expect(await peakWith(null)).toBe(2);
    expect(await peakWith('throws')).toBe(2);
  });

  it('never exceeds the client cap, whatever the service allows', async () => {
    expect(await peakWith({ concurrency_limit: 8, concurrency_in_flight: 0 })).toBe(2);
  });
});
