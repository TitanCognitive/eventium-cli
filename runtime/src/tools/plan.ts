/**
 * The agent's own plan, published as it changes.
 *
 * ## Why this tool exists
 *
 * `plan` was already in the `AgentEvent` union and already written into
 * session checkpoints — and **nothing ever emitted one**. The type, the
 * persistence and (after a recent change) the panel's renderer all existed for
 * an event that could not occur. Found by checking whether the UI work I had
 * just done would ever run.
 *
 * ## Why a tool rather than parsing prose
 *
 * A plan inferred from the model's text is a guess that looks like a fact: it
 * changes whenever the wording does, and it cannot express that step three is
 * now *failed*. A tool call is the model stating its plan, which is the thing
 * worth rendering.
 *
 * ## Risk tier
 *
 * `read`. It touches nothing outside the session — no file, no process, no
 * network. Gating it behind a permission prompt would mean the agent asks
 * permission to tell you what it intends to do, which trains people to stop
 * reading prompts.
 */

import type { JSONSchema, PlanStep, Tool, ToolContext, ToolResult } from '../types.js';

export const PLAN_TOOL_NAME = 'update_plan';

const STATUSES: readonly PlanStep['status'][] = [
  'pending',
  'active',
  'done',
  'failed',
  'skipped',
];

const inputSchema: JSONSchema = {
  type: 'object',
  required: ['steps'],
  properties: {
    steps: {
      type: 'array',
      description:
        'The full plan, every time. Send the complete list rather than a delta: a partial ' +
        'update cannot express a step being removed, and two clients would disagree about ' +
        'what the plan is.',
      items: {
        type: 'object',
        required: ['title', 'status'],
        properties: {
          title: { type: 'string', description: 'What this step does.' },
          status: { type: 'string', enum: [...STATUSES] },
          detail: { type: 'string', description: 'Optional one-line note.' },
        },
      },
    },
  },
};

/** Normalise model input into plan steps, or explain what is wrong with it. */
export function parsePlan(input: Record<string, unknown>): PlanStep[] | string {
  const raw = input.steps;
  if (!Array.isArray(raw)) return 'steps must be an array.';
  if (raw.length === 0) return 'steps must not be empty; send the whole plan.';
  if (raw.length > 50) return `A plan of ${raw.length} steps is not a plan. Send at most 50.`;

  const steps: PlanStep[] = [];
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object') return `steps[${index}] is not an object.`;
    const record = entry as Record<string, unknown>;
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    if (title === '') return `steps[${index}].title is required.`;

    const status = typeof record.status === 'string' ? record.status : '';
    if (!STATUSES.includes(status as PlanStep['status'])) {
      return `steps[${index}].status must be one of ${STATUSES.join(', ')}.`;
    }

    const detail = typeof record.detail === 'string' ? record.detail.trim() : '';
    steps.push({
      // Stable within a plan so a renderer can track a step across updates,
      // and derived from position because the model has no id to give.
      id: `step-${index + 1}`,
      title,
      status: status as PlanStep['status'],
      ...(detail === '' ? {} : { detail }),
    });
  }

  // More than one `active` step means the plan is describing parallel work it
  // is not doing. Reported rather than silently corrected: quietly demoting a
  // step would make the panel disagree with what the model believes.
  const active = steps.filter((step) => step.status === 'active').length;
  if (active > 1) return `${active} steps are marked active. Exactly one step runs at a time.`;

  return steps;
}

export const planTool: Tool = {
  name: PLAN_TOOL_NAME,
  description:
    'Publish or update your plan for this task. Send the complete list of steps every time, ' +
    'with exactly one marked active. Use it when the work has more than one step, and update ' +
    'it as steps finish or fail.',
  inputSchema,
  risk: 'read',

  describe(input: Record<string, unknown>): string {
    const parsed = parsePlan(input);
    if (typeof parsed === 'string') return 'update the plan';
    const done = parsed.filter((step) => step.status === 'done').length;
    return `update the plan (${done}/${parsed.length} done)`;
  },

  async run(input: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
    const parsed = parsePlan(input);
    if (typeof parsed === 'string') {
      // Returned as a tool error, so the model is told what was wrong and can
      // correct it, rather than the run failing.
      return { output: parsed, isError: true };
    }

    // The loop reads `detail.plan` and emits the event; this tool deliberately
    // owns no state of its own. The model's acknowledgement is short because
    // the plan is rendered, not read back.
    const done = parsed.filter((step) => step.status === 'done').length;
    return {
      output: `Plan updated: ${done}/${parsed.length} steps done.`,
      detail: { plan: parsed },
    };
  },
};
