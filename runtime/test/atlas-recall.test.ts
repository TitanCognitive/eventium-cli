/**
 * Pre-turn Atlas recall — ATLAS-FIRST §5 item 1.
 *
 * ## Why the integration tests here matter more than the unit tests
 *
 * The defect this work repairs was **a capability with no caller**:
 * `recalledMemory` existed, was typed, was threaded into the prompt builder,
 * and **nothing ever passed it**. A unit-tested module wired to nothing looks
 * identical to a working feature.
 *
 * So the suite below is deliberately two-part, and the second part is the
 * point: it drives the REAL loop through `createRuntime` with a scripted
 * transport and asserts that recall actually ran and actually reached the
 * model's input. A test that only exercised `recallProjectContext` directly
 * would have passed just as happily against the broken state.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  RECALL_NOT_ATTEMPTED,
  UNGROUNDED_REMEDIES,
  groundingBlock,
  parseRecalledFacts,
  recallProjectContext,
  type GroundingOutcome,
} from '../src/memory/recall.js';
import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type { AgentEvent, ClientIdentity, Tool } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

const ok = async (): Promise<{ text: string }> => ({ text: '- a recalled fact' });

describe('recallProjectContext: the three states, and which reason', () => {
  it('memory off short-circuits, without touching the server', async () => {
    let called = false;
    const outcome = await recallProjectContext({
      memoryRequested: false,
      recallAvailable: true,
      scope: { workspaceId: 'ws_1' },
      instruction: 'anything',
      invoke: async () => {
        called = true;
        return { text: '' };
      },
    });
    expect(outcome).toEqual({
      state: 'ungrounded',
      reason: 'memory_disabled',
      detail: UNGROUNDED_REMEDIES.memory_disabled,
    });
    expect(called, 'memory off must not reach the network at all').toBe(false);
  });

  it('an unconfigured scope is reported BEFORE an unavailable server', async () => {
    // Order matters and is not cosmetic: an unconfigured workspace is the
    // developer's own one-command fix, and reporting it as a server problem
    // sends them to ask for an access grant they do not need.
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: false, // BOTH are wrong; the scope must win.
      scope: {},
      instruction: 'anything',
      invoke: ok,
    });
    expect(outcome.state).toBe('ungrounded');
    expect(outcome.state === 'ungrounded' && outcome.reason).toBe('no_scope_configured');
  });

  it('treats whitespace-only ids as unset', async () => {
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: '   ', projectId: '' },
      instruction: 'anything',
      invoke: ok,
    });
    expect(outcome.state === 'ungrounded' && outcome.reason).toBe('no_scope_configured');
  });

  it('a projectId alone is enough of a scope', async () => {
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { projectId: 'proj_1' },
      instruction: 'anything',
      invoke: ok,
    });
    expect(outcome.state).toBe('grounded');
  });

  it('no recall tool is memory_unavailable, not a failure', async () => {
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: false,
      scope: { workspaceId: 'ws_1' },
      instruction: 'anything',
      invoke: ok,
    });
    expect(outcome.state === 'ungrounded' && outcome.reason).toBe('memory_unavailable');
  });

  it('a thrown invoke degrades rather than propagating', async () => {
    // Memory is an enhancement. A throw here would turn a degraded turn into
    // no turn at all, which is worse than no memory.
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: 'ws_1' },
      instruction: 'anything',
      invoke: async () => {
        throw new Error('socket hang up');
      },
    });
    expect(outcome.state === 'ungrounded' && outcome.reason).toBe('recall_failed');
    expect(outcome.state === 'ungrounded' && outcome.detail).toContain('socket hang up');
  });

  it('an isError response is recall_failed and carries the server text', async () => {
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: 'ws_1' },
      instruction: 'anything',
      invoke: async () => ({ text: 'Atlas access required', isError: true }),
    });
    expect(outcome.state === 'ungrounded' && outcome.reason).toBe('recall_failed');
    expect(outcome.state === 'ungrounded' && outcome.detail).toContain('Atlas access required');
  });

  it('🔴 an EMPTY recall is GROUNDED, not ungrounded', async () => {
    // The distinction the whole design turns on. Atlas answering "I have
    // nothing about this" is a successful retrieval; conflating it with an
    // outage would report an unreachable server as an empty project, and a
    // caller inferring failure from `facts.length === 0` would get it wrong.
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: 'ws_1' },
      instruction: 'anything',
      invoke: async () => ({ text: '   \n  \n' }),
    });
    expect(outcome).toEqual({ state: 'grounded', facts: [], empty: true });
  });

  it('passes the INSTRUCTION as the query — recall is relevant TO something', async () => {
    let seen: { query: string; limit: number } | null = null;
    await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: 'ws_1' },
      instruction: 'why did we drop the bearer token?',
      invoke: async (input) => {
        seen = input;
        return { text: 'because it was sunset' };
      },
    });
    expect(seen).not.toBeNull();
    expect(seen!.query).toBe('why did we drop the bearer token?');
    expect(seen!.limit).toBeGreaterThan(0);
  });

  it('🔴 the scope is a PRECONDITION and is NOT sent — pins the real behaviour', async () => {
    // WRITTEN AFTER OVERCLAIMING THIS. Recall was once described as
    // "keys on workspaceId/projectId", and that was recorded in release
    // notes as the property making recall a governed lookup. It
    // is not: the scope decides WHETHER recall runs and is never transmitted.
    // The server scopes by credential alone.
    //
    // This test exists so the next reader cannot take the stronger reading
    // from a comment. If scope selection is ever implemented, this test
    // SHOULD fail — and that failure is the signal to re-measure item 6,
    // which this code does not address at all.
    let seen: Record<string, unknown> | null = null;
    await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: 'ws_distinctive', projectId: 'proj_distinctive' },
      instruction: 'what did we decide?',
      invoke: async (input) => {
        seen = input as unknown as Record<string, unknown>;
        return { text: '- a fact' };
      },
    });

    expect(seen).not.toBeNull();
    expect(Object.keys(seen!).sort(), 'only query and limit are sent today').toEqual([
      'limit',
      'query',
    ]);
    const payload = JSON.stringify(seen);
    expect(payload, 'the workspace id is not transmitted').not.toContain('ws_distinctive');
    expect(payload, 'the project id is not transmitted').not.toContain('proj_distinctive');
  });

  it('every reason has a remedy, and they are all distinct', () => {
    // One collapsed "ungrounded" would tell a developer whose workspace is
    // simply unconfigured to go ask for an access grant.
    const remedies = Object.values(UNGROUNDED_REMEDIES);
    // Five since memory_warming: a scope still being prepared is told to ask
    // again shortly, which is not the remedy for a recall that failed.
    expect(remedies).toHaveLength(5);
    expect(new Set(remedies).size, 'two reasons sharing a sentence is a collapsed distinction')
      .toBe(5);
    for (const remedy of remedies) expect(remedy.trim()).not.toBe('');
  });
});

describe('parseRecalledFacts tolerates the server rewording', () => {
  it('strips bullets and blanks without demanding a format', () => {
    expect(parseRecalledFacts('- one\n* two\n• three\n\n   \nfour')).toEqual([
      'one',
      'two',
      'three',
      'four',
    ]);
  });

  it('returns nothing for nothing, rather than one empty fact', () => {
    expect(parseRecalledFacts('')).toEqual([]);
    expect(parseRecalledFacts('\n \n')).toEqual([]);
  });
});

describe('parseRecalledFacts reads the JSON the server actually sends', () => {
  // memory_recall answers with a JSON document, pretty-printed, inside the
  // tool's text content. The row fields below are the ones production served
  // on 2026-12-15 (recall rows: agent, bank, bin, content, payload, score,
  // sentence, user). The parser must take `content` and nothing else.
  const served = JSON.stringify(
    {
      ok: true,
      query: 'how do we deploy',
      memories: [
        {
          agent: 'a-1',
          bank: 'project_x_7',
          bin: 12,
          content: 'We deploy from main only.',
          payload: '{}',
          score: 0.81,
          sentence: 3,
          user: 'u-1',
        },
        {
          agent: 'a-1',
          bank: 'project_x_7',
          bin: 13,
          content: '  Releases are tagged before they ship.  ',
          payload: '{}',
          score: 0.64,
          sentence: 4,
          user: 'u-1',
        },
      ],
      answer_absent: false,
      top_score: 0.81,
    },
    null,
    2,
  );

  it('🔴 takes the content of each memory, not the lines of the document', () => {
    expect(parseRecalledFacts(served)).toEqual([
      'We deploy from main only.',
      'Releases are tagged before they ship.',
    ]);
  });

  it('🔴 the old line split would have produced JSON syntax as facts — the control', () => {
    // What this function did before: every line of the document, engine
    // fields included. Kept as an assertion so the test proves the fixture
    // really is the multi-line shape that triggered the bug.
    const lines = served.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    expect(lines.length).toBeGreaterThan(20);
    expect(lines).toContain('"ok": true,');
    expect(lines.some((line) => line.startsWith('"bank":'))).toBe(true);
    const facts = parseRecalledFacts(served);
    expect(facts.some((fact) => fact.includes('"ok"') || fact.includes('bank') || fact === '{')).toBe(false);
  });

  it('🔴 a recall that found NOTHING has no facts — it is not grounded on braces', () => {
    const nothing = JSON.stringify({ ok: true, query: 'x', memories: [], answer_absent: true }, null, 2);
    expect(parseRecalledFacts(nothing)).toEqual([]);
  });

  it('reads the closed row shape too: content, payload, rule, score, ids', () => {
    const closed = JSON.stringify({
      ok: true,
      query: 'x',
      memories: [
        { content: 'Fact A', payload: '{}', rule: 'r', score: 0.5, memory_id: 'opaque', memory_ref: 'ref' },
        { content: 'Fact B', stored_at: '2026-12-15T04:35:25Z' },
      ],
    });
    expect(parseRecalledFacts(closed)).toEqual(['Fact A', 'Fact B']);
  });

  it('ignores an entry with no usable content, and an unknown field is never a fact', () => {
    const odd = JSON.stringify({
      memories: [{ content: '' }, { content: 7 }, null, 'text', { payload: 'p' }, { content: 'kept', surprise: 'x' }],
      something_new: ['not', 'a', 'fact'],
    });
    expect(parseRecalledFacts(odd)).toEqual(['kept']);
  });

  it('JSON with no memories array carries no facts — it is never line-split', () => {
    expect(parseRecalledFacts(JSON.stringify({ ok: false, error: 'x' }, null, 2))).toEqual([]);
  });

  it('prose that merely starts with a brace still falls back to the line split', () => {
    expect(parseRecalledFacts('{not json\n- one')).toEqual(['{not json', 'one']);
  });
});

describe('recallProjectContext on the served JSON shape', () => {
  it('🔴 an empty JSON recall is grounded AND empty, not grounded on four lines of syntax', async () => {
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: 'ws_1' },
      instruction: 'anything',
      invoke: async () => ({
        text: JSON.stringify({ ok: true, query: 'anything', memories: [], answer_absent: true }, null, 2),
      }),
    });
    expect(outcome).toEqual({ state: 'grounded', facts: [], empty: true });
  });

  it('counts memories, not lines', async () => {
    const outcome = await recallProjectContext({
      memoryRequested: true,
      recallAvailable: true,
      scope: { workspaceId: 'ws_1' },
      instruction: 'anything',
      invoke: async () => ({
        text: JSON.stringify({ ok: true, memories: [{ content: 'one', bank: 'b', bin: 1 }] }, null, 2),
      }),
    });
    expect(outcome).toEqual({ state: 'grounded', facts: ['one'], empty: false });
  });
});

describe('groundingBlock states what happened, and never overclaims', () => {
  it('says NOTHING for unknown — no claim in either direction', () => {
    expect(groundingBlock(RECALL_NOT_ATTEMPTED)).toBeNull();
  });

  it('tells the model NOT to claim grounding when ungrounded', () => {
    // This sentence IS §11's requirement. The directive forbids ungrounded
    // execution being PRESENTED as grounded, not ungrounded execution
    // happening — so the block must carry the instruction, not just the fact.
    for (const reason of Object.keys(UNGROUNDED_REMEDIES) as (keyof typeof UNGROUNDED_REMEDIES)[]) {
      const block = groundingBlock({
        state: 'ungrounded',
        reason,
        detail: UNGROUNDED_REMEDIES[reason],
      })!;
      expect(block, reason).toContain('state="ungrounded"');
      expect(block, reason).toContain(`reason="${reason}"`);
      expect(block, reason).toMatch(/do NOT describe/);
      expect(block, reason).toContain(UNGROUNDED_REMEDIES[reason]);
    }
  });

  it('distinguishes a consulted-and-empty Atlas from an unavailable one', () => {
    const empty = groundingBlock({ state: 'grounded', facts: [], empty: true })!;
    expect(empty).toContain('state="grounded"');
    expect(empty).toMatch(/had nothing recorded/);
    expect(empty, 'an empty recall must not read as an outage').not.toMatch(/unavailable\b.*—/);
  });

  it('lists the facts and counts them', () => {
    const block = groundingBlock({
      state: 'grounded',
      facts: ['bearer is sunset', 'keys go in X-Api-Key'],
      empty: false,
    })!;
    expect(block).toContain('facts="2"');
    expect(block).toContain('- bearer is sunset');
    expect(block).toContain('- keys go in X-Api-Key');
  });
});

// ---------------------------------------------------------------------------
// The part that would have caught the original defect.
// ---------------------------------------------------------------------------

describe('the LOOP actually performs recall before reasoning', () => {
  let root: string;
  let sessionRoot: string;

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-recall-'));
    root = path.join(base, 'repo');
    sessionRoot = path.join(base, 'sessions');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'README.md'), '# fixture\n');
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  /** A stand-in for the MCP-backed `memory_recall`, so no network is needed. */
  function recallTool(onCall: (input: Record<string, unknown>) => string): Tool {
    return {
      name: 'memory_recall',
      description: 'Recall project facts.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      risk: 'read',
      describe: () => 'recall project memory',
      run: async (input) => ({ output: onCall(input) }),
    };
  }

  async function runOnce(options: {
    memoryAvailable: boolean;
    workspaceId?: string;
    tools?: readonly Tool[];
    onRecall?: (input: Record<string, unknown>) => string;
  }): Promise<{ events: AgentEvent[]; messages: readonly unknown[] }> {
    const transport = new ScriptedTransport({ turns: [{ text: 'Done.' }] });
    const runtime = await createRuntime({
      workspaceRoot: root,
      sessionRoot,
      transport,
      model: 'test-model',
      client,
      permissionMode: 'standard',
      auditToFile: false,
      memoryAvailable: options.memoryAvailable,
      ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
      ...(options.tools === undefined ? {} : { additionalTools: options.tools }),
    });

    const events: AgentEvent[] = [];
    for await (const event of runtime.loop.run({ instruction: 'fix the adder' })) {
      events.push(event);
    }
    return { events, messages: runtime.loop.conversation() };
  }

  function firstUserText(messages: readonly unknown[]): string {
    const first = messages[0] as { role: string; content: { type: string; text?: string }[] };
    expect(first.role).toBe('user');
    return first.content.map((block) => block.text ?? '').join('\n');
  }

  it('🔴 invokes the recall tool, with the instruction, before the model runs', async () => {
    // THE TEST THAT WOULD HAVE FAILED AGAINST THE OLD CODE. Everything else
    // in this file passes whether or not the loop is wired.
    const seen: Record<string, unknown>[] = [];
    const { messages } = await runOnce({
      memoryAvailable: true,
      workspaceId: 'ws_1',
      tools: [
        recallTool((input) => {
          seen.push(input);
          return '- the adder subtracts, and that is the known bug';
        }),
      ],
    });

    expect(seen, 'recall must actually be invoked').toHaveLength(1);
    expect(seen[0]!.query).toBe('fix the adder');

    const text = firstUserText(messages);
    expect(text).toContain('state="grounded"');
    expect(text).toContain('the adder subtracts');
    // ORDER IS THE REQUIREMENT: context before the instruction, so the model
    // reads what the project knows before what it is asked.
    expect(text.indexOf('project-memory')).toBeLessThan(text.indexOf('fix the adder'));
  });

  it('declares UNGROUNDED in the model’s input when no scope is configured', async () => {
    const { messages } = await runOnce({
      memoryAvailable: true,
      tools: [recallTool(() => 'should not be called')],
    });
    const text = firstUserText(messages);
    expect(text).toContain('reason="no_scope_configured"');
    expect(text).toMatch(/do NOT describe/);
  });

  it('warns the DEVELOPER once, not only the model', async () => {
    // Fail-visible means visible to the person. §11 requires affected
    // capabilities to be communicated clearly.
    const { events } = await runOnce({ memoryAvailable: false });
    const notices = events.filter(
      (event): event is AgentEvent & { message: string } =>
        event.type === 'notice' && /Atlas project memory was not retrieved/.test(
          (event as { message?: string }).message ?? '',
        ),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.message).toContain(UNGROUNDED_REMEDIES.memory_disabled);
  });

  it('reports memory_unavailable when memory is wanted but no tool registered', async () => {
    // The exact state both products are in today: the MCP server refuses this
    // credential class, so `listTools` yields nothing.
    const { messages } = await runOnce({ memoryAvailable: true, workspaceId: 'ws_1' });
    expect(firstUserText(messages)).toContain('reason="memory_unavailable"');
  });

  it('🔴 a recall scope NEVER becomes session identity', async () => {
    // PINS A PRIOR DECISION THIS CHANGE COULD HAVE SILENTLY WEAKENED.
    //
    // `projectId` used to go to the transport only, deliberately:
    // `session/observation.ts` forbids it in the CONTINUITY EVIDENCE PATH
    // because it is optional, and a sometimes-present identifier there makes
    // the comparison succeed for whoever configured one and stay
    // `unverifiable` for everyone else — reading as a difference between
    // surfaces rather than a difference in configuration.
    //
    // Passing it to `createRuntime` for recall is the OTHER use: a scope
    // selector, not a tenancy claim. This test is what keeps the two apart,
    // so a later edit cannot quietly promote it into session metadata.
    const transport = new ScriptedTransport({ turns: [{ text: 'Done.' }] });
    const runtime = await createRuntime({
      workspaceRoot: root,
      sessionRoot,
      transport,
      model: 'test-model',
      client,
      permissionMode: 'standard',
      auditToFile: false,
      memoryAvailable: true,
      workspaceId: 'ws_1',
      projectId: 'proj_secret_scope',
      additionalTools: [recallTool(() => '- a fact')],
    });

    for await (const _event of runtime.loop.run({ instruction: 'go' })) {
      /* drain */
    }

    const meta = runtime.loop.sessionMeta!;
    expect(
      JSON.stringify(meta),
      'the recall scope must not appear anywhere in session metadata',
    ).not.toContain('proj_secret_scope');
    // And the positive control: it genuinely WAS configured, so the absence
    // above is a real exclusion rather than an unset value.
    expect(runtime.loop.groundingState.state).toBe('grounded');
  });

  it('exposes this turn’s grounding state to the caller', async () => {
    const transport = new ScriptedTransport({ turns: [{ text: 'Done.' }] });
    const runtime = await createRuntime({
      workspaceRoot: root,
      sessionRoot,
      transport,
      model: 'test-model',
      client,
      permissionMode: 'standard',
      auditToFile: false,
      memoryAvailable: true,
      workspaceId: 'ws_1',
      additionalTools: [recallTool(() => '- one fact')],
    });

    // Before the run, nothing has been measured.
    const before: GroundingOutcome = runtime.loop.groundingState;
    expect(before.state).toBe('unknown');

    for await (const _event of runtime.loop.run({ instruction: 'go' })) {
      /* drain */
    }
    expect(runtime.loop.groundingState.state).toBe('grounded');
  });
});
