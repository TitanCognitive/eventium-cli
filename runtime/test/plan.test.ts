/**
 * The plan tool, and the gap it closed.
 *
 * `plan` was in the `AgentEvent` union and written into session checkpoints,
 * and NOTHING EVER EMITTED ONE. The type, the persistence and — after I had
 * just added it — the panel's renderer all existed for an event that could not
 * occur. Found by checking whether the UI work I had done would ever run.
 *
 * A plan inferred from the model's prose would be a guess that looks like a
 * fact: it changes whenever the wording does, and it cannot express that step
 * three has failed. A tool call is the model stating its plan.
 */

import { describe, expect, it } from 'vitest';

import { PLAN_TOOL_NAME, parsePlan, planTool } from '../src/tools/plan.js';
import type { ToolContext } from '../src/types.js';

function context(): ToolContext {
  return {
    workspaceRoot: process.cwd(),
    signal: new AbortController().signal,
    sessionId: 'plan-test',
    progress: () => undefined,
    audit: () => undefined,
  };
}

const step = (title: string, status: string) => ({ title, status });

describe('parsePlan', () => {
  it('accepts a well-formed plan and assigns stable ids', () => {
    const parsed = parsePlan({
      steps: [step('read the failing test', 'done'), step('fix it', 'active')],
    });
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toEqual([
      { id: 'step-1', title: 'read the failing test', status: 'done' },
      { id: 'step-2', title: 'fix it', status: 'active' },
    ]);
  });

  it('keeps a detail when given one, and omits the key when not', () => {
    const parsed = parsePlan({ steps: [{ title: 'x', status: 'pending', detail: 'note' }] });
    expect((parsed as { detail?: string }[])[0]!.detail).toBe('note');
    const bare = parsePlan({ steps: [step('x', 'pending')] });
    expect('detail' in (bare as object[])[0]!).toBe(false);
  });

  it('refuses more than one active step', () => {
    // Two active steps describe parallel work the agent is not doing.
    // Reported rather than silently corrected: quietly demoting one would make
    // the panel disagree with what the model believes.
    const result = parsePlan({ steps: [step('a', 'active'), step('b', 'active')] });
    expect(result).toBe('2 steps are marked active. Exactly one step runs at a time.');
  });

  it('refuses malformed input with a message the model can act on', () => {
    expect(parsePlan({})).toMatch(/must be an array/);
    expect(parsePlan({ steps: [] })).toMatch(/must not be empty/);
    expect(parsePlan({ steps: [{ status: 'done' }] })).toMatch(/title is required/);
    expect(parsePlan({ steps: [step('x', 'finished')] })).toMatch(/status must be one of/);
    expect(parsePlan({ steps: ['nope'] })).toMatch(/is not an object/);
    expect(parsePlan({ steps: Array.from({ length: 51 }, () => step('x', 'pending')) })).toMatch(
      /not a plan/,
    );
  });

  it('accepts every status the type defines', () => {
    for (const status of ['pending', 'active', 'done', 'failed', 'skipped']) {
      const parsed = parsePlan({ steps: [step('x', status)] });
      expect(Array.isArray(parsed), status).toBe(true);
    }
  });
});

describe('planTool', () => {
  it('is a read-risk tool, so it does not prompt', async () => {
    // Gating it would mean the agent asks permission to say what it intends to
    // do, which trains people to stop reading prompts. It touches no file, no
    // process and no network.
    expect(planTool.risk).toBe('read');
    expect(planTool.name).toBe(PLAN_TOOL_NAME);
  });

  it('hands the parsed steps back for the loop to own', async () => {
    const result = await planTool.run(
      { steps: [step('a', 'done'), step('b', 'active')] },
      context(),
    );
    expect(result.isError).not.toBe(true);
    expect(result.detail?.plan).toHaveLength(2);
    expect(result.output).toContain('1/2');
  });

  it('returns a tool ERROR for bad input rather than throwing', async () => {
    // A throw would end the run. A tool error is told to the model, which can
    // correct it.
    const result = await planTool.run({ steps: [] }, context());
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/must not be empty/);
  });

  it('describes itself without throwing on malformed input', () => {
    // `describe` feeds a permission prompt and must never throw.
    expect(planTool.describe({ steps: [step('a', 'done')] })).toContain('1/1');
    expect(() => planTool.describe({})).not.toThrow();
    expect(() => planTool.describe({ steps: 'nonsense' })).not.toThrow();
  });
});
