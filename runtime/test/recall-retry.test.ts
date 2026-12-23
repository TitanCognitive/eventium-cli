/**
 * Recall retries while the memory server is still preparing a scope.
 *
 * The first recall for a project after the memory server restarts has been
 * measured at about 100 s, longer than one request should wait. The server
 * answers that with a refusal marked `retryable` and finishes on a later call,
 * so the loop tries a few times inside a fixed budget and says so, instead of
 * starting the turn ungrounded.
 *
 * The refusal fixtures are the server's own framing, captured from production
 * on 2026-12-23: `isError: true`, and the text is the refusal object as JSON.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  RECALL_BUDGET_MS,
  RECALL_MAX_ATTEMPTS,
  UNGROUNDED_REMEDIES,
  readMemoryRefusal,
  recallProjectContext,
  recallRetryDelayMs,
} from '../src/memory/recall.js';
import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type { AgentEvent, ClientIdentity, Tool, ToolResult } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

/** Captured live: a refusal that must NOT be retried. */
const NOT_FOUND = JSON.stringify(
  {
    ok: false,
    error: {
      code: 'MEMORY_NOT_FOUND',
      message: 'No memory in this project matches that memory_id.',
      retryable: false,
    },
  },
  null,
  2,
);
/** The same framing, for the scope that is still being prepared. */
const WARMING = JSON.stringify(
  {
    ok: false,
    error: {
      code: 'MEMORY_RETIREMENT_STATE_UNAVAILABLE',
      message: 'Project memory is still being prepared.',
      retryable: true,
    },
  },
  null,
  2,
);
/** The one code that still spells it `retriable`, with a wait hint. */
const BUSY = JSON.stringify({
  ok: false,
  error: { code: 'MEMORY_SESSION_BUSY', message: 'busy', retriable: true },
  retry_after_seconds: 3,
});

describe('readMemoryRefusal reads the server framing, and nothing else', () => {
  it('a non-retryable refusal is read as one', () => {
    expect(readMemoryRefusal(NOT_FOUND)).toEqual({ code: 'MEMORY_NOT_FOUND', retryable: false });
  });

  it('a retryable refusal is read as retryable', () => {
    expect(readMemoryRefusal(WARMING)).toEqual({
      code: 'MEMORY_RETIREMENT_STATE_UNAVAILABLE',
      retryable: true,
    });
  });

  it('accepts the older spelling for the session-busy code only, with its hint', () => {
    expect(readMemoryRefusal(BUSY)).toEqual({
      code: 'MEMORY_SESSION_BUSY',
      retryable: true,
      retryAfterMs: 3000,
    });
    const otherCode = JSON.stringify({ ok: false, error: { code: 'MEMORY_X', retriable: true } });
    expect(readMemoryRefusal(otherCode)?.retryable).toBe(false);
  });

  it('prose and odd shapes are not refusals, so they are never retried', () => {
    expect(readMemoryRefusal('memory_recall failed: The operation was aborted.')).toBeNull();
    expect(readMemoryRefusal('{"ok": false}')).toBeNull();
    expect(readMemoryRefusal('{"error": {"retryable": true}}')).toBeNull();
    expect(readMemoryRefusal('null')).toBeNull();
  });
});

describe('recallRetryDelayMs', () => {
  it('waits 1 s, then 2 s, without a hint', () => {
    expect(recallRetryDelayMs(0)).toBe(1000);
    expect(recallRetryDelayMs(1)).toBe(2000);
    expect(recallRetryDelayMs(5)).toBe(2000);
  });

  it('honours a hint, held between half a second and ten seconds', () => {
    expect(recallRetryDelayMs(0, 3000)).toBe(3000);
    expect(recallRetryDelayMs(0, 0)).toBe(500);
    expect(recallRetryDelayMs(0, 60_000)).toBe(10_000);
  });

  it('the budget covers three server slices of 40 s plus the waits', () => {
    expect(RECALL_MAX_ATTEMPTS).toBe(3);
    expect(RECALL_BUDGET_MS).toBeGreaterThanOrEqual(3 * 40_000 + 1000 + 2000);
  });
});

describe('recallProjectContext marks only a retryable refusal as retryable', () => {
  const base = {
    memoryRequested: true,
    recallAvailable: true,
    scope: { projectId: 'p1' },
    instruction: 'what do we know',
  };

  it('a retryable refusal carries retry', async () => {
    const outcome = await recallProjectContext({
      ...base,
      invoke: async () => ({ text: WARMING, isError: true }),
    });
    expect(outcome).toMatchObject({
      state: 'ungrounded',
      reason: 'recall_failed',
      retry: { code: 'MEMORY_RETIREMENT_STATE_UNAVAILABLE' },
    });
  });

  it('control: a non-retryable refusal does not', async () => {
    const outcome = await recallProjectContext({
      ...base,
      invoke: async () => ({ text: NOT_FOUND, isError: true }),
    });
    expect(outcome.state).toBe('ungrounded');
    expect('retry' in outcome).toBe(false);
  });
});

describe('the loop retries a retryable recall, inside its budget, and says so', () => {
  let root: string;
  let sessionRoot: string;
  let answers: ToolResult[];
  let calls: number;
  let waits: number[];

  beforeEach(async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-recall-retry-'));
    root = path.join(tmp, 'repo');
    sessionRoot = path.join(tmp, 'sessions');
    await fs.mkdir(root, { recursive: true });
    calls = 0;
    waits = [];
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  function recallTool(): Tool {
    return {
      name: 'memory_recall',
      description: 'Recall project facts.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      risk: 'read',
      describe: () => 'recall project memory',
      run: async () => {
        const answer = answers[Math.min(calls, answers.length - 1)]!;
        calls += 1;
        return answer;
      },
    };
  }

  async function run(
    backoff: (ms: number, signal: AbortSignal) => Promise<boolean> = async (ms) => {
      waits.push(ms);
      return true;
    },
  ): Promise<{ events: AgentEvent[]; grounding: unknown }> {
    const runtime = await createRuntime({
      workspaceRoot: root,
      sessionRoot,
      transport: new ScriptedTransport({ turns: [{ text: 'Done.' }] }),
      model: 'model-alpha',
      client,
      permissionMode: 'standard',
      auditToFile: false,
      memoryAvailable: true,
      projectId: 'p1',
      additionalTools: [recallTool()],
      recallBackoff: backoff,
    });
    const events: AgentEvent[] = [];
    for await (const event of runtime.loop.run({ instruction: 'what do we know' })) {
      events.push(event);
    }
    return { events, grounding: runtime.loop.groundingState };
  }

  const infoNotices = (events: AgentEvent[]) =>
    events.filter(
      (event) =>
        event.type === 'notice' && event.level === 'info' && event.message.includes('Trying again'),
    );

  it('grounds on the third attempt after two retryable refusals', async () => {
    answers = [
      { output: WARMING, isError: true },
      { output: WARMING, isError: true },
      { output: '- the adder subtracts' },
    ];
    const { events, grounding } = await run();
    expect(calls).toBe(3);
    expect(waits).toEqual([1000, 2000]);
    expect(infoNotices(events).map((event) => (event as { message: string }).message)).toEqual([
      expect.stringContaining('attempt 2 of 3'),
      expect.stringContaining('attempt 3 of 3'),
    ]);
    expect(grounding).toMatchObject({ state: 'grounded', facts: ['the adder subtracts'] });
  });

  it('reports memory_warming, not recall_failed, after the last attempt', async () => {
    answers = [{ output: WARMING, isError: true }];
    const { grounding } = await run();
    expect(calls).toBe(RECALL_MAX_ATTEMPTS);
    expect(grounding).toMatchObject({ state: 'ungrounded', reason: 'memory_warming' });
    expect((grounding as { detail: string }).detail).toContain(UNGROUNDED_REMEDIES.memory_warming);
  });

  it('control: a non-retryable refusal is final on the first answer', async () => {
    answers = [{ output: NOT_FOUND, isError: true }];
    const { events, grounding } = await run();
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(infoNotices(events)).toHaveLength(0);
    expect(grounding).toMatchObject({ state: 'ungrounded', reason: 'recall_failed' });
  });

  it('control: a transport failure reported as prose is not retried', async () => {
    answers = [{ output: 'memory_recall failed: The operation was aborted.', isError: true }];
    await run();
    expect(calls).toBe(1);
  });

  it('honours the server hint for the session-busy refusal', async () => {
    answers = [{ output: BUSY, isError: true }, { output: '- ok' }];
    await run();
    expect(waits).toEqual([3000]);
  });

  it('stops retrying when the run is cancelled during the wait', async () => {
    answers = [{ output: WARMING, isError: true }];
    await run(async () => false);
    expect(calls).toBe(1);
  });
});
