/**
 * ATLAS-FIRST §5 item 7 — "continue to use Atlas when the underlying model
 * changes" — plus the part of items 3 and 5 that is honestly testable here.
 *
 * ## Why these three and not the other five
 *
 * Items 2 and 6 are NOT addressed by this file and cannot be, because the
 * recall scope is a precondition that is never transmitted: the server scopes
 * by credential alone, so nothing a client test does can demonstrate project
 * or tenant separation. An earlier version of this file claimed otherwise and
 * was corrected. A test here asserting isolation would be measuring its own stub.
 *
 * What IS testable without the live server is **coupling**: whether recall
 * depends on the model, the provider, or on state held in one process.
 * Coupling is a property of this code, so this code can answer it.
 *
 * ## The strongest form of item 7, and why it beats "run two models"
 *
 * Running the same workspace against two model identifiers shows recall
 * happened twice. It does not show recall is INDEPENDENT of the model — both
 * runs could consult the model first and recall afterwards, and the test
 * would pass.
 *
 * A transport that fails outright is the sharper instrument: if recall still
 * happened when the model could not be reached AT ALL, recall cannot be
 * downstream of it. That is a structural answer rather than two samples.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type {
  AgentEvent,
  ClientIdentity,
  ModelDescriptor,
  ModelTransport,
  Tool,
  TransportEvent,
} from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

/** A transport that cannot produce a turn at all. */
class BrokenTransport implements ModelTransport {
  readonly id = 'broken';
  readonly description = 'a provider that is unreachable';
  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }
  // eslint-disable-next-line require-yield
  async *turn(): AsyncIterable<TransportEvent> {
    throw new Error('no provider reachable');
  }
}

describe('Atlas recall does not depend on the model or the provider', () => {
  let root: string;
  let sessionRoot: string;
  let calls: string[];

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-model-indep-'));
    root = path.join(base, 'repo');
    sessionRoot = path.join(base, 'sessions');
    await fs.mkdir(root, { recursive: true });
    calls = [];
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  /** Records each recall, so "did it happen" is observable. */
  function recallTool(): Tool {
    return {
      name: 'memory_recall',
      description: 'Recall project facts.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      risk: 'read',
      describe: () => 'recall project memory',
      run: async (input) => {
        calls.push(String(input.query));
        return { output: '- the adder subtracts' };
      },
    };
  }

  async function run(transport: ModelTransport, model: string): Promise<AgentEvent[]> {
    const runtime = await createRuntime({
      workspaceRoot: root,
      sessionRoot,
      transport,
      model,
      client,
      permissionMode: 'standard',
      auditToFile: false,
      memoryAvailable: true,
      workspaceId: 'ws_1',
      additionalTools: [recallTool()],
    });
    const events: AgentEvent[] = [];
    try {
      for await (const event of runtime.loop.run({ instruction: 'fix the adder' })) {
        events.push(event);
      }
    } catch {
      // A broken transport is expected to surface an error; this test is
      // about what happened BEFORE that, not about the error itself.
    }
    return events;
  }

  it('recalls under two different model identifiers', async () => {
    await run(new ScriptedTransport({ turns: [{ text: 'Done.' }] }), 'model-alpha');
    await run(new ScriptedTransport({ turns: [{ text: 'Done.' }] }), 'model-beta');
    expect(calls).toHaveLength(2);
  });

  it('🔴 recalls even when the provider is unreachable — so it cannot be downstream of the model', async () => {
    // THE STRUCTURAL ARGUMENT. If the model cannot be reached at all and
    // recall still ran, recall is not downstream of inference. Two passing
    // model runs would not have shown that.
    await run(new BrokenTransport(), 'model-that-does-not-exist');
    expect(calls, 'recall must precede the model, not follow it').toHaveLength(1);
    expect(calls[0]).toBe('fix the adder');
  });

  it('does not pass the model or provider into the recall query', async () => {
    // A recall whose query carried the model name would silently become
    // model-specific: the same question would retrieve differently after a
    // model change, which is what item 7 forbids.
    await run(new ScriptedTransport({ turns: [{ text: 'Done.' }] }), 'claude-opus-5');
    expect(calls[0]).not.toContain('claude-opus-5');
    expect(calls[0]).not.toContain('scripted');
  });

  it('recalls FRESH in a second session — no in-process memo fakes continuity', async () => {
    // The honestly testable part of items 3 and 5. This does NOT show Atlas
    // persists; that is server-side and still unverified. It shows the client
    // does not hold recalled facts in process, which is the way a client
    // would FAKE cross-session continuity and pass a single-process test
    // while a real second device got nothing.
    await run(new ScriptedTransport({ turns: [{ text: 'Done.' }] }), 'model-alpha');
    expect(calls).toHaveLength(1);

    // A completely separate runtime, as a second session would be.
    await run(new ScriptedTransport({ turns: [{ text: 'Done.' }] }), 'model-alpha');
    expect(
      calls,
      'the second session must consult Atlas again rather than reuse a cached answer',
    ).toHaveLength(2);
  });

  it('recalls once per RUN, not once per session', async () => {
    // Relevance is relative to the instruction, so a second instruction in
    // the same session must recall again. A session-scoped recall would
    // answer the second question with the first question's context.
    const runtime = await createRuntime({
      workspaceRoot: root,
      sessionRoot,
      transport: new ScriptedTransport({ turns: [{ text: 'A.' }, { text: 'B.' }] }),
      model: 'model-alpha',
      client,
      permissionMode: 'standard',
      auditToFile: false,
      memoryAvailable: true,
      workspaceId: 'ws_1',
      additionalTools: [recallTool()],
    });

    for await (const _e of runtime.loop.run({ instruction: 'first question' })) {
      /* drain */
    }
    for await (const _e of runtime.loop.run({ instruction: 'second question' })) {
      /* drain */
    }

    expect(calls).toEqual(['first question', 'second question']);
  });
});
