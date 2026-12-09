/**
 * Pre-turn Atlas recall, and an honest statement of whether it happened.
 *
 * ## Why this exists
 *
 * ATLAS-FIRST §5 item 1 requires the agent to "retrieve relevant Atlas
 * knowledge BEFORE applicable reasoning and execution". Before this module,
 * neither the CLI nor the extension did: `memory_recall` was registered as an
 * MCP tool and the system prompt told the model to *"recall before asking the
 * user"*. That is **an instruction to a model, not a lifecycle step**, and
 * model-discretionary mid-turn invocation is not retrieval before reasoning.
 *
 * Measured at the time: `recalledMemory` — the one field that would have
 * carried pre-turn context into the prompt — had **zero callers**.
 *
 * ## Why groundedness is three-valued and not a boolean
 *
 * §11 forbids presenting ungrounded execution as Atlas-grounded. It does NOT
 * say block the turn, and blocking would break the memory-independent
 * operations §11 explicitly permits. So the rule is **fail-visible**: proceed,
 * and say plainly that nothing was retrieved.
 *
 * That needs three states, because an absence must not render as either of
 * the other two:
 *
 *  - `grounded`    Atlas was consulted and answered.
 *  - `ungrounded`  Atlas was not consulted, or refused. **Declared.**
 *  - `unknown`     not attempted yet. Makes no claim in either direction.
 *
 * This is the same discipline as typing `memoryAvailable` as
 * `boolean | undefined`, where collapsing "no runtime built yet" into
 * "measured absent" produced a panel that claimed a capability the agent did
 * not have.
 *
 * ## `grounded` with no facts is still GROUNDED
 *
 * Atlas answering "I have nothing about this" is a successful retrieval. It is
 * materially different from Atlas being unreachable, and conflating them would
 * report an outage as an empty project. Hence {@link GroundedOutcome.empty}
 * rather than an empty array meaning failure.
 *
 * ## Distinct reasons, because the remedies differ completely
 *
 * One collapsed "ungrounded" would tell a developer whose workspace is simply
 * unconfigured to go ask for an access grant. That is the defect this codebase
 * shipped in the MCP refusal explainer — one message for several gates — and
 * it is not worth making twice.
 */

/** Why no Atlas context was retrieved. Each maps to a different remedy. */
export type UngroundedReason =
  | 'memory_disabled'
  | 'no_scope_configured'
  | 'memory_unavailable'
  | 'recall_failed';

/** What the developer should actually do, per reason. */
export const UNGROUNDED_REMEDIES: Readonly<Record<UngroundedReason, string>> = {
  memory_disabled: 'project memory is turned off for this workspace',
  no_scope_configured:
    'no workspace or project is configured, so there is no Atlas scope to recall from',
  memory_unavailable: 'the Atlas memory server did not provide a recall tool for this credential',
  recall_failed: 'the recall attempt failed',
};

export interface GroundedOutcome {
  readonly state: 'grounded';
  readonly facts: readonly string[];
  /**
   * Atlas answered and had nothing to offer.
   *
   * A successful retrieval that returned no rows — NOT a failure. Kept as its
   * own flag so a caller cannot infer failure from `facts.length === 0`.
   */
  readonly empty: boolean;
}

export interface UngroundedOutcome {
  readonly state: 'ungrounded';
  readonly reason: UngroundedReason;
  /** Phrased for a developer, naming the remedy rather than the mechanism. */
  readonly detail: string;
}

export interface UnknownOutcome {
  readonly state: 'unknown';
}

export type GroundingOutcome = GroundedOutcome | UngroundedOutcome | UnknownOutcome;

/**
 * The state before recall is attempted.
 *
 * Not a dead variant: the loop holds this until it runs recall, and
 * {@link groundingBlock} renders nothing for it — making no claim is the
 * correct output when nothing has been measured.
 */
export const RECALL_NOT_ATTEMPTED: UnknownOutcome = Object.freeze({ state: 'unknown' });

/** How many recalled facts are worth carrying into a prompt. */
export const RECALL_LIMIT = 8;

/** A single recall invocation, supplied by the caller. */
export type RecallInvoker = (input: {
  readonly query: string;
  readonly limit: number;
}) => Promise<{ readonly text: string; readonly isError?: boolean }>;

export interface RecallOptions {
  /** The developer's intent. `false` short-circuits to `memory_disabled`. */
  readonly memoryRequested: boolean;
  /** Whether a recall tool is actually registered. Intent is not availability. */
  readonly recallAvailable: boolean;
  /**
   * The Atlas-resolvable scope — **a PRECONDITION, not a key.**
   *
   * ## 🔴 Read this before describing recall as project-scoped
   *
   * These values decide **whether** recall runs. They are **not sent
   * anywhere.** {@link recallProjectContext} passes only `query` and `limit`
   * to the tool, and the MCP client sends no workspace or project header —
   * measured 2026-11-29, `mcp/client.ts` sends authorization, content type,
   * accept, protocol version and session id, and nothing else.
   *
   * So the server scopes the answer **by credential alone**. Consequences,
   * stated because the first version of this comment implied the opposite and
   * the claim travelled into a release register:
   *
   *  - ATLAS-FIRST item 2 (project-specific context) is **weaker than
   *    "project-scoped"**: nothing the client sends selects a project.
   *  - ATLAS-FIRST item 6 (project and tenant isolation) is **untouched** by
   *    this code. One credential covering two workspaces would recall the
   *    same memory for both.
   *
   * What IS true, and is worth keeping: recall **never uses a filesystem
   * path**. A path differs per device, so path-keyed recall would silently
   * partition memory per machine — the per-device silo the directive forbids
   * — and would pass every single-machine test anyone could write. Requiring
   * a configured scope before recalling is also real: it is what makes an
   * unscoped workspace report `no_scope_configured` instead of recalling
   * something arbitrary.
   *
   * **Do not invent the wire format to close this.** Whether `memory_recall`
   * accepts a scope argument is advertised by the server in that tool's
   * `inputSchema` via `tools/list`, which is the contract rather than a
   * guess; adding an argument or a header the server has not published would
   * encode an unmeasured contract. The MCP lane currently refuses this
   * credential class, so the schema cannot be read yet. Open question, needs
   * the credential.
   */
  readonly scope: { readonly workspaceId?: string; readonly projectId?: string };
  /** The instruction this turn is about. Recall is relevant TO something. */
  readonly instruction: string;
  readonly invoke: RecallInvoker;
  readonly limit?: number;
}

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/**
 * Split a recall response into individual facts.
 *
 * Deliberately forgiving: the MCP tool returns prose whose exact shape is the
 * server's to change, and a parser that demands a format would turn a
 * rewording into an outage. Lines, trimmed, bullets stripped, blanks dropped.
 */
export function parseRecalledFacts(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*•]\s*/, '').trim())
    .filter((line) => line !== '');
}

/**
 * Retrieve project context for this turn, or say why not.
 *
 * Never throws. Memory is an enhancement: an unreachable Atlas must not stop
 * a developer from editing a file, and a thrown error here would turn a
 * degraded turn into no turn at all.
 */
export async function recallProjectContext(options: RecallOptions): Promise<GroundingOutcome> {
  if (!options.memoryRequested) {
    return {
      state: 'ungrounded',
      reason: 'memory_disabled',
      detail: UNGROUNDED_REMEDIES.memory_disabled,
    };
  }

  // Checked BEFORE availability, because an unconfigured scope is the
  // developer's own one-command fix and should not be reported as a server
  // problem. Order here is the difference between useful and misleading.
  if (blank(options.scope.workspaceId) && blank(options.scope.projectId)) {
    return {
      state: 'ungrounded',
      reason: 'no_scope_configured',
      detail: UNGROUNDED_REMEDIES.no_scope_configured,
    };
  }

  if (!options.recallAvailable) {
    return {
      state: 'ungrounded',
      reason: 'memory_unavailable',
      detail: UNGROUNDED_REMEDIES.memory_unavailable,
    };
  }

  let response: { text: string; isError?: boolean };
  try {
    response = await options.invoke({
      query: options.instruction,
      limit: options.limit ?? RECALL_LIMIT,
    });
  } catch (error) {
    return {
      state: 'ungrounded',
      reason: 'recall_failed',
      detail: `${UNGROUNDED_REMEDIES.recall_failed}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  if (response.isError === true) {
    return {
      state: 'ungrounded',
      reason: 'recall_failed',
      detail: `${UNGROUNDED_REMEDIES.recall_failed}: ${response.text || 'no detail given'}`,
    };
  }

  const facts = parseRecalledFacts(response.text);
  return { state: 'grounded', facts, empty: facts.length === 0 };
}

/**
 * The block placed ahead of the instruction, stating what was retrieved.
 *
 * `null` for `unknown`, because before recall is attempted the honest output
 * is no statement at all — not a claim of absence.
 *
 * The ungrounded text instructs the model **not to describe its answer as
 * grounded in project memory**. That sentence is the whole of §11's
 * requirement: the directive forbids ungrounded execution being *presented*
 * as grounded, not ungrounded execution happening.
 */
export function groundingBlock(outcome: GroundingOutcome): string | null {
  if (outcome.state === 'unknown') return null;

  if (outcome.state === 'ungrounded') {
    return [
      '<project-memory state="ungrounded" reason="' + outcome.reason + '">',
      `No Atlas project memory was retrieved for this turn — ${outcome.detail}.`,
      'Answer from the workspace and the conversation alone, and do NOT describe',
      'your answer as grounded in project memory or prior decisions.',
      '</project-memory>',
    ].join('\n');
  }

  if (outcome.empty) {
    return [
      '<project-memory state="grounded" facts="0">',
      'Atlas project memory was consulted for this turn and had nothing recorded',
      'about it. That is an answer, not a failure: treat this as a project with no',
      'prior decision on the matter rather than as memory being unavailable.',
      '</project-memory>',
    ].join('\n');
  }

  return [
    `<project-memory state="grounded" facts="${outcome.facts.length}">`,
    "Recalled from this project's Atlas memory before reasoning:",
    ...outcome.facts.map((fact) => `- ${fact}`),
    '</project-memory>',
  ].join('\n');
}
