/**
 * The agent loop.
 *
 * One turn is: send the conversation plus the tool declarations to the
 * transport, stream what comes back, and when the model asks for tools, check
 * each call against the permission engine, run the allowed ones locally, and
 * send the results as the next turn's input. Repeat until the model stops
 * asking, the step budget runs out, or the caller cancels.
 *
 * Three behaviours are worth stating because they are easy to get wrong:
 *
 *  - **A denied tool is not a crash.** The denial is returned to the model as a
 *    `tool_result` with `is_error`, so it can explain itself or try a permitted
 *    route. Throwing would make every refusal look like a bug.
 *  - **A checkpoint is written after every turn**, before the next one starts,
 *    so an interrupted session resumes from the last completed turn rather than
 *    losing it.
 *  - **Tool calls in one turn run sequentially.** The model regularly asks to
 *    edit two files where the second edit depends on the first; running them in
 *    parallel would reorder those writes.
 */

import { randomUUID } from 'node:crypto';

import type { AuditSink } from '../audit/log.js';
import { CancelledError, EventiumRuntimeError, refusalClass } from '../errors.js';
import { ingestOutcome, type IngestResult } from '../memory/ingest.js';
import {
  RECALL_BUDGET_MS,
  RECALL_MAX_ATTEMPTS,
  RECALL_NOT_ATTEMPTED,
  groundingBlock,
  memoryWarmingOutcome,
  recallProjectContext,
  recallRetryDelayMs,
  untrustedContextFor,
  type GroundingOutcome,
} from '../memory/recall.js';
import { isAlwaysAskRisk, type PermissionEngine } from '../permissions/engine.js';
import type { SessionStore } from '../session/store.js';
import { ToolRegistry, formatIssues, validateInput } from '../tools/registry.js';
import { PLAN_TOOL_NAME } from '../tools/plan.js';
import type {
  AgentEvent,
  AgentMessage,
  ClientIdentity,
  ContentBlock,
  PermissionRequest,
  PlanStep,
  SessionCheckpoint,
  SessionMeta,
  TextBlock,
  TokenUsage,
  ToolResultBlock,
  ToolUseBlock,
  Tool,
  ToolContext,
  ModelTransport,
} from '../types.js';

/**
 * The terminal error the server sends instead of `turn_end` when it withholds
 * a reply, for example one that appears to follow an instruction found in
 * recalled memory.
 *
 * The server marks it retryable, but on a turn that carried recalled memory a
 * second attempt reads the same memory and is most likely withheld again, and
 * each attempt is charged. So on such a turn it is reported as final, with
 * what to check, instead of as a transient failure.
 */
export const WITHHELD_REPLY_CODE = 'ASSISTANT_GENERATION_UNAVAILABLE';
/**
 * The reason the server puts on that frame when its memory check withheld
 * the reply. With it the cause is known and the message says so; without it
 * (a server that does not send it yet) the cause is inferred and the
 * message hedges.
 */
export const WITHHELD_DIRECTIVE_REASON = 'untrusted_directive';
export const WITHHELD_DIRECTIVE_MESSAGE =
  'The reply was withheld because it appeared to follow an instruction stored in project memory, ' +
  'which is not allowed. Asking again will most likely be withheld again, and each attempt is ' +
  "charged. Check what this project's memory holds and retire any entry that gives instructions.";
export const WITHHELD_REPLY_MESSAGE =
  'The reply was withheld. On a turn that used project memory this usually means the reply ' +
  'appeared to follow an instruction stored in that memory, which is not allowed. Asking again ' +
  'will most likely be withheld again, and each attempt is charged. Check what this project\'s ' +
  'memory holds and retire any entry that gives instructions.';

/** Wait `ms`, or stop early and return `false` if the run is cancelled. */
function backoffUnlessCancelled(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface AgentLoopOptions {
  transport: ModelTransport;
  tools: ToolRegistry;
  permissions: PermissionEngine;
  audit: AuditSink;
  sessions: SessionStore;
  workspaceRoot: string;
  model: string;
  client: ClientIdentity;
  systemPrompt: string;
  /** Hard cap on turns in one run. Prevents an unbounded tool loop. */
  maxSteps?: number;
  maxOutputTokens?: number;
  workspaceId?: string;
  /**
   * The Atlas-resolvable project scope, alongside {@link workspaceId}.
   *
   * These two are what the server resolves the Atlas (domain, zone, bank)
   * triple from. **Never a filesystem path** — a path differs per device, so
   * path-keyed recall would silently partition memory per machine and would
   * pass every single-machine test anyone could write.
   */
  projectId?: string;
  /**
   * Whether the developer asked for project memory.
   *
   * Intent, not availability — the registry decides the second. Kept separate
   * so "turned off" and "turned on but unreachable" stay distinguishable,
   * because their remedies are completely different.
   */
  memoryRequested?: boolean;
  /**
   * The parent's grounding for the turn in progress, given to a subtask child
   * IN PLACE OF its own recall (parent-mediated retrieval).
   *
   * When set, the loop makes no `memory_recall` call of its own. It renders
   * this outcome exactly as it would its own: the same quoted, untrusted-framed
   * `<project-memory>` block, and the same facts sent as `untrusted_context`,
   * so the server's check covers a child's answer as well as the parent's.
   *
   * It grants nothing else. `memoryRequested` stays as the caller set it, so a
   * child with no memory intent still writes nothing to Atlas at the end of
   * its run.
   */
  delegatedGrounding?: GroundingOutcome;
  /**
   * Waits between recall attempts. Resolves `false` if the run was cancelled
   * during the wait. Defaults to a real timer; replaceable so tests of the
   * retry policy do not sleep.
   */
  recallBackoff?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /**
   * The model's context window, when the catalogue states one.
   *
   * Only used to warn that a session is filling up. Absent means the warning
   * does not fire: a fraction needs a denominator, and guessing one would
   * make the warning either useless or wrong.
   */
  contextWindow?: number;
}

/** What {@link AgentLoop.compact} did, reported rather than assumed. */
export interface CompactionResult {
  readonly compacted: boolean;
  /** Why not, when `compacted` is false. Absent when it is true. */
  readonly reason?: string;
  readonly before: number;
  readonly after: number;
  readonly foldedMessages?: number;
}

export interface RunOptions {
  /** The user's instruction for this run. */
  instruction: string;
  /**
   * Files the developer attached to this request, as ONE block built by
   * `attachmentBlock()` (or carried verbatim from an earlier request by
   * regenerate). Sent before the instruction, so the instruction stays the
   * request's last text block.
   */
  attachmentBlock?: string;
  signal?: AbortSignal;
}

const DEFAULT_MAX_STEPS = 40;

/**
 * The step bound the loop actually enforces: a whole number of at least one.
 *
 * Each step is one paid model call, so this is a cost bound. Callers pass what
 * a developer typed or configured. Before this function, the loop ran
 * `step < maxSteps` and detected the end with `step === maxSteps - 1`, so 2.5
 * made THREE calls and the last check never matched (no "stopped" notice, the
 * session recorded as complete), while 0 or -1 made none and also recorded
 * "complete" for work that never started. Measured in loop.test.ts.
 *
 * A fraction rounds DOWN, so the loop never makes more calls than it was given.
 * Below one becomes one, because a turn with no model call is not a turn. A
 * non-number falls back to the default, as an absent value does.
 */
export function stepBound(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_STEPS;
  return Math.max(1, Math.floor(value));
}

/**
 * The title a session carries before its first instruction is known.
 *
 * `createRuntime` creates the session up front so the audit file has a name
 * from turn one; the loop replaces this the moment it has something better.
 */
export const PLACEHOLDER_TITLE = 'Untitled session';

/**
 * The permission identity of the runtime's end-of-run record, distinct from the
 * model's `memory_store` tool (security review, 2026-12-23). Rules and audit name it.
 */
export const MEMORY_INGEST_PERMISSION = 'memory_ingest';

/** Memory tools that WRITE. A failed call to one means something the user may believe was saved was not. */
export const MEMORY_WRITE_TOOLS: ReadonlySet<string> = new Set(['memory_store', 'memory_consolidate', 'memory_persist']);

/**
 * Ingestion skips that mean "we tried, or should have, and it did not happen". The others
 * (memory off, no scope, nothing meaningful changed, run not completed) are normal and would
 * be noise on every read-only turn.
 */
const INGEST_FAILURES_TO_REPORT: ReadonlySet<string> = new Set([
  'store_failed',
  'permission_denied',
  'memory_unavailable',
  'template_rejected',
]);

export class AgentLoop {
  private readonly options: AgentLoopOptions;
  private messages: AgentMessage[] = [];
  private plan: PlanStep[] = [];
  private meta: SessionMeta | null = null;
  private cumulativeUsage: TokenUsage = { input_tokens: 0, output_tokens: 0 };
  /**
   * The input size of the most recent turn, which IS the context size.
   *
   * Deliberately not the cumulative sum. Each turn re-sends the whole
   * conversation, so the cumulative figure crosses any threshold within a few
   * turns while saying nothing about how full the window is.
   */
  private lastInputTokens = 0;
  /** Warn once per session, not once per turn. */
  private contextWarned = false;
  /**
   * Whether this turn's reasoning was grounded in Atlas, and if not, why.
   *
   * Starts at `unknown`, which is NOT "ungrounded": before recall is
   * attempted the honest state is no claim in either direction. Re-measured
   * every turn, because relevance is relative to the instruction.
   */
  private grounding: GroundingOutcome = RECALL_NOT_ATTEMPTED;
  /**
   * The ungrounded notice is shown once per session, not once per turn.
   *
   * Same reasoning as {@link contextWarned}: a warning on every turn is a
   * warning people learn to scroll past, and memory being off is a steady
   * state rather than an event.
   */
  private groundingNoticed = false;
  /**
   * What this run did, in a form safe to write to a shared store.
   *
   * Names, risks and counts only — see `memory/ingest.ts` for why nothing
   * else is accumulated here. Deliberately NOT a list of paths or outputs:
   * if those were collected, a later edit could pass them onward, and the
   * leak guarantee would then rest on nobody doing that. Not collecting them
   * makes it structural.
   */
  private runTally: {
    used: Record<string, number>;
    risks: Record<string, string>;
    denied: number;
    failed: number;
    /** Memory WRITES the model attempted that did not succeed (failed or denied). */
    memoryWritesNotSaved: number;
  } = { used: {}, risks: {}, denied: 0, failed: 0, memoryWritesNotSaved: 0 };

  /** This turn's groundedness, for a caller that wants to render it. */
  get groundingState(): GroundingOutcome {
    return this.grounding;
  }

  /**
   * Record this run's outcome in Atlas, through the permission engine.
   *
   * **The engine is asked, not bypassed**, and that is the whole point of the
   * design. `memory_store` is classified `write` because it writes to a
   * shared, durable, cross-session record; an automatic writer that skipped
   * the engine would be trading a security control for a compliance tick.
   * Routed through it: `deny` mode refuses, and the engine's remembered
   * decisions mean a developer is asked once rather than after every run.
   *
   * Meaningfulness is checked INSIDE `ingestOutcome` before authorization, so
   * a run that changed nothing never produces a prompt — a permission prompt
   * for a no-op is how people learn to dismiss prompts.
   */
  private async ingestOutcome(
    endReason: 'complete' | 'cancelled' | 'error' | 'max_steps',
    signal: AbortSignal,
  ): Promise<IngestResult> {
    const store = this.options.tools.get('memory_store');

    return ingestOutcome({
      memoryRequested: this.options.memoryRequested === true,
      storeAvailable: store !== undefined,
      scope: {
        ...(this.options.workspaceId === undefined
          ? {}
          : { workspaceId: this.options.workspaceId }),
        ...(this.options.projectId === undefined ? {} : { projectId: this.options.projectId }),
      },
      outcome: {
        toolsUsed: this.runTally.used,
        risks: this.runTally.risks,
        denied: this.runTally.denied,
        failed: this.runTally.failed,
        turns: this.meta?.turns ?? 0,
        endReason,
      },
      // The tool names this session really has: the template admits only these.
      registeredTools: new Set(this.options.tools.list().map((tool) => tool.name)),
      authorize: async (args) => {
        const outcome = await this.options.permissions.check(
          {
            // Its OWN identity, not `memory_store`. A rule on memory_store is a
            // statement about the MODEL's tool and must not change meaning with
            // the caller; the audit can tell a runtime record from a model
            // write; and nothing keyed on the name can hand the model's call this
            // lower tier (security review, 2026-12-23). To stop it: deny `memory_ingest`,
            // or turn project memory off.
            tool: MEMORY_INGEST_PERMISSION,
            // `write`, NOT the always-ask `memory_write` the model's memory_store
            // gets. The one memory write allowed to be remembered or mode-allowed,
            // and only because ingest.ts ENFORCES its closed template (registered
            // tool names and integers, no free text): the security review's condition 4.
            risk: 'write',
            // The exact text that would be written, so the prompt shows what
            // is being approved. Asking to "store project memory" without
            // showing the sentence would be asking someone to approve
            // something they cannot see.
            description: `record this run in project memory: ${args.text}`,
            // The same frozen object `invoke` stores, so shown == stored.
            input: args as unknown as Record<string, unknown>,
          },
          signal,
        );
        this.options.audit.write('permission.decision', {
          tool: MEMORY_INGEST_PERMISSION,
          risk: 'write',
          decision: outcome.decision,
          reason: outcome.reason,
        });
        return outcome.decision !== 'deny';
      },
      invoke: async (args) => {
        const result = await store!.run(
          // ONLY the built fact. Nothing derived from the instruction, the
          // session title (which IS derived from the instruction), tool input
          // or tool output may be appended here. A mutation adding a
          // "(task: ...)" label leaked a planted API key verbatim into the
          // shared store and the leak test caught it — that is the arm
          // protecting this line.
          // `text`, the field the server's memory_store REQUIRES (measured from
          // production tools/list, 2026-12-23: required ["text"], no `content`).
          // This line sent `content` until then, so every automatic ingestion
          // failed validation, and the only trace was `store_failed` in the
          // audit file while the panel and terminal said nothing.
          // The SAME frozen object the permission request showed.
          args as unknown as Record<string, unknown>,
          {
            workspaceRoot: this.options.workspaceRoot,
            signal,
            sessionId: this.meta?.id ?? 'unknown',
            progress: () => {
              /* nothing useful to stream for a single write */
            },
            audit: (event, data) => this.options.audit.write(event, data),
          },
        );
        return {
          text: result.output,
          ...(result.isError === true ? { isError: true } : {}),
        };
      },
    });
  }

  /**
   * Run pre-turn Atlas recall through the registered tool.
   *
   * Goes through the tool's own `run` with a real {@link ToolContext}, so the
   * invocation is audited like any other rather than reaching past the
   * registry. It does NOT go through the permission engine, and that is a
   * deliberate, narrow decision: `memory_recall` is classified `read`, it is
   * the lifecycle step the directive mandates rather than a model's choice,
   * and a confirmation prompt before every turn would make the feature worse
   * than absent. Nothing here can write — a recall that could mutate would
   * need the engine, and if `memory_recall` ever gains that power this
   * decision must be revisited.
   */
  private async recallForTurn(
    instruction: string,
    signal: AbortSignal,
  ): Promise<GroundingOutcome> {
    const tool = this.options.tools.get('memory_recall');
    const sessionId = this.meta?.id ?? 'unknown';

    return recallProjectContext({
      memoryRequested: this.options.memoryRequested === true,
      recallAvailable: tool !== undefined,
      scope: {
        ...(this.options.workspaceId === undefined
          ? {}
          : { workspaceId: this.options.workspaceId }),
        ...(this.options.projectId === undefined ? {} : { projectId: this.options.projectId }),
      },
      instruction,
      invoke: async (input) => {
        // `tool` is defined here: `recallAvailable` gates this path, and the
        // non-null assertion would be the thing to remove if that ever stops
        // being true.
        const result = await tool!.run(
          { query: input.query, limit: input.limit },
          {
            workspaceRoot: this.options.workspaceRoot,
            signal,
            sessionId,
            progress: () => {
              /* A pre-turn recall has nothing useful to stream. */
            },
            audit: (event, data) => this.options.audit.write(event, data),
          },
        );
        return {
          text: result.output,
          ...(result.isError === true ? { isError: true } : {}),
        };
      },
    });
  }

  constructor(options: AgentLoopOptions) {
    this.options = options;
  }

  get sessionMeta(): SessionMeta | null {
    return this.meta;
  }

  /** Restore a previous session so the next run continues it. */
  /**
   * The conversation as it stands, as a copy.
   *
   * A copy rather than the array: a caller that mutated it would change the
   * loop's history out from under a turn in flight, and compaction already
   * makes the identity of this array a moving target.
   */
  conversation(): readonly AgentMessage[] {
    return [...this.messages];
  }

  restore(checkpoint: SessionCheckpoint): void {
    this.meta = checkpoint.meta;
    this.messages = checkpoint.messages;
    this.plan = checkpoint.plan;
    this.cumulativeUsage = { ...checkpoint.meta.usage };
  }

  /**
   * Run until the model stops requesting tools. Yields UI events; the caller
   * decides how to render them.
   */
  async *run(runOptions: RunOptions): AsyncGenerator<AgentEvent> {
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    runOptions.signal?.addEventListener('abort', forwardAbort, { once: true });
    // AN ALREADY-ABORTED SIGNAL EMITS NO FURTHER `abort` EVENT, so the listener
    // above can never fire and this run would proceed as if nothing had been
    // cancelled. Measured before the fix: a pre-aborted signal ran the turn to
    // completion and reported `session_end` with reason **`complete`** -- the
    // cancellation was not merely mis-reported, it was discarded, and tool
    // calls executed.
    //
    // Subscribing and then checking is the required order for AbortSignal: the
    // listener covers an abort that arrives later, and this covers one that
    // already happened.
    if (runOptions.signal?.aborted) controller.abort();
    const signal = controller.signal;

    try {
      if (!this.meta) {
        this.meta = await this.options.sessions.create({
          workspaceRoot: this.options.workspaceRoot,
          model: this.options.model,
          title: deriveSessionTitle(runOptions.instruction),
          surface: this.options.client.surface,
        });
        yield {
          type: 'session_start',
          sessionId: this.meta.id,
          model: this.options.model,
          workspaceRoot: this.options.workspaceRoot,
        };
      }

      // The session may have been created before the first instruction was
      // known — `createRuntime` does exactly that, so the audit file has a
      // name from turn one. Name it now rather than leaving every session
      // called "Untitled session", which makes `eventium sessions` useless.
      if (this.meta.title === '' || this.meta.title === PLACEHOLDER_TITLE) {
        this.meta.title = deriveSessionTitle(runOptions.instruction);
      }

      this.options.audit.write('run.start', {
        sessionId: this.meta.id,
        instruction: runOptions.instruction,
        model: this.options.model,
        transport: this.options.transport.id,
        permissionMode: this.options.permissions.currentMode,
      });

      // ── ATLAS RECALL, BEFORE ANY REASONING ──────────────────────────────
      //
      // ATLAS-FIRST §5 item 1: retrieve relevant Atlas knowledge BEFORE
      // applicable reasoning and execution. This is the lifecycle step. It
      // deliberately does NOT rely on the model electing to call
      // `memory_recall` mid-turn, which is what the system prompt used to ask
      // for and which is an instruction to a model rather than retrieval
      // before reasoning.
      //
      // Positioned here on purpose: after the session exists (so the audit
      // has a name and a session id) and BEFORE the step loop makes the first
      // transport call. Moving it below that loop would make it recall after
      // reasoning, which is the thing being fixed.
      // Reset per RUN, not per session: an ingested outcome describes one
      // authorized execution, and carrying a previous run's counts forward
      // would attribute work to a run that did not do it.
      this.runTally = { used: {}, risks: {}, denied: 0, failed: 0, memoryWritesNotSaved: 0 };

      // A refusal the server marks retryable (the scope is still being
      // prepared, or a session is briefly busy) is retried a few times inside
      // a fixed budget, saying so each time, so the person sees why the turn
      // has not started. Anything else is final on the first answer.
      //
      // A subtask child is handed its parent's outcome instead, and recalls
      // nothing itself: the parent already asked Atlas for this request.
      const delegated = this.options.delegatedGrounding;
      const recallStarted = Date.now();
      let outcome = delegated ?? (await this.recallForTurn(runOptions.instruction, signal));
      for (let attempt = 1; delegated === undefined; attempt++) {
        if (outcome.state !== 'ungrounded' || outcome.retry === undefined) break;
        const delayMs = recallRetryDelayMs(attempt - 1, outcome.retry.afterMs);
        const exhausted =
          attempt >= RECALL_MAX_ATTEMPTS || Date.now() - recallStarted + delayMs >= RECALL_BUDGET_MS;
        if (exhausted) {
          outcome = memoryWarmingOutcome(outcome.retry.code);
          break;
        }
        this.options.audit.write('memory.recall.retry', {
          sessionId: this.meta.id,
          attempt: attempt + 1,
          code: outcome.retry.code,
          delayMs,
        });
        yield {
          type: 'notice',
          level: 'info',
          message:
            'Project memory is still being prepared on the server, which usually happens on the ' +
            `first use after an update. Trying again (attempt ${attempt + 1} of ${RECALL_MAX_ATTEMPTS}).`,
        };
        const waited = await (this.options.recallBackoff ?? backoffUnlessCancelled)(delayMs, signal);
        if (!waited) break;
        outcome = await this.recallForTurn(runOptions.instruction, signal);
      }
      this.grounding = outcome;
      const memoryBlock = groundingBlock(this.grounding);
      // The same facts, as the request field the server checks the final
      // answer against. Built from the same quoting as the block above.
      const untrustedContext = untrustedContextFor(this.grounding);

      this.options.audit.write('memory.recall', {
        sessionId: this.meta.id,
        ...(delegated === undefined ? {} : { delegated: true }),
        state: this.grounding.state,
        ...(this.grounding.state === 'ungrounded' ? { reason: this.grounding.reason } : {}),
        ...(this.grounding.state === 'grounded'
          ? { facts: this.grounding.facts.length, empty: this.grounding.empty }
          : {}),
      });

      // FAIL-VISIBLE, and visible to the DEVELOPER rather than only to the
      // model. §11 requires affected capabilities to be communicated clearly;
      // the block below tells the model not to claim grounding, and this tells
      // the person. Once per session, not per turn.
      // A delegated outcome was already announced by the parent that recalled it.
      if (this.grounding.state === 'ungrounded' && !this.groundingNoticed && delegated === undefined) {
        this.groundingNoticed = true;
        yield {
          type: 'notice',
          level: 'warn',
          message:
            `Atlas project memory was not retrieved for this turn — ${this.grounding.detail}. ` +
            'The agent is working from this workspace and the conversation alone, and will ' +
            'not claim otherwise.',
        };
      }

      this.messages.push({
        role: 'user',
        content: [
          // Context first, instruction second, so the model reads what the
          // project already knows before it reads what it is being asked.
          ...(memoryBlock === null ? [] : [{ type: 'text' as const, text: memoryBlock }]),
          ...(runOptions.attachmentBlock ? [{ type: 'text' as const, text: runOptions.attachmentBlock }] : []),
          { type: 'text', text: runOptions.instruction },
        ],
      });

      const maxSteps = stepBound(this.options.maxSteps);
      let endReason: 'complete' | 'cancelled' | 'error' | 'max_steps' = 'complete';
      // True when the developer stopped a model response after it had begun
      // streaming, which is the case the platform charges in full.
      let cancelledMidResponse = false;

      for (let step = 0; step < maxSteps; step += 1) {
        if (signal.aborted) {
          endReason = 'cancelled';
          break;
        }

        const turnNumber = this.meta.turns + 1;
        // Monotonic, not Date.now(): a turn can outlast a clock adjustment,
        // and a negative "Worked for -3s" is the kind of thing that only
        // shows up in front of someone.
        const turnStartedAt = performance.now();
        let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' = 'end_turn';
        let assistantText = '';
        const toolCalls: ToolUseBlock[] = [];
        let transportError: { code: string; message: string; retryable: boolean } | null = null;
        let streamedThisTurn = false;

        try {
          for await (const event of this.options.transport.turn(
            {
              model: this.options.model,
              system: this.options.systemPrompt,
              messages: this.messages,
              tools: this.options.tools.specs(),
              tool_choice: { type: 'auto' },
              max_output_tokens: this.options.maxOutputTokens,
              workspaceId: this.options.workspaceId,
              client: this.options.client,
              ...(untrustedContext === undefined ? {} : { untrusted_context: untrustedContext }),
            },
            signal,
          )) {
            switch (event.type) {
              case 'turn_start':
                yield { type: 'turn_start', turn: turnNumber, model: event.model, provider: event.provider };
                break;
              case 'text_delta':
                streamedThisTurn = true;
                assistantText += event.text;
                yield { type: 'assistant_delta', text: event.text };
                break;
              case 'tool_use_end':
                streamedThisTurn = true;
                toolCalls.push({ type: 'tool_use', id: event.id, name: event.name, input: event.input });
                break;
              case 'usage':
                this.cumulativeUsage = {
                  input_tokens: this.cumulativeUsage.input_tokens + event.usage.input_tokens,
                  output_tokens: this.cumulativeUsage.output_tokens + event.usage.output_tokens,
                };
                this.lastInputTokens = event.usage.input_tokens;
                yield { type: 'usage', usage: event.usage, cumulative: { ...this.cumulativeUsage } };
                break;
              case 'turn_end':
                stopReason = event.stop_reason;
                break;
              case 'retry':
                yield {
                  type: 'notice',
                  level: 'warn',
                  message:
                    event.window === 'concurrency'
                      ? // Not an outage: the account already has the most model
                        // calls in flight that it is allowed. A request the
                        // developer just stopped keeps its place briefly
                        // (measured 2026-12-23: released within 10 s).
                        `Another model call on this account is still running, so this request waits ` +
                        `${Math.ceil(event.delayMs / 1000)}s and tries again (attempt ${event.attempt}). ` +
                        'A request you just stopped can keep its place for a few seconds.'
                      : `The gateway did not answer (${event.reason}); retrying in ${event.delayMs} ms ` +
                        `(attempt ${event.attempt}). This platform's edge proxy returns intermittent 502s.`,
                };
                break;
              case 'error':
                transportError =
                  event.reason === WITHHELD_DIRECTIVE_REASON
                    ? { code: event.code, message: WITHHELD_DIRECTIVE_MESSAGE, retryable: false }
                    : untrustedContext !== undefined && event.code === WITHHELD_REPLY_CODE
                      ? { code: event.code, message: WITHHELD_REPLY_MESSAGE, retryable: false }
                      : { code: event.code, message: event.message, retryable: event.retryable };
                break;
              case 'tool_use_start':
              case 'tool_use_delta':
                // Incremental detail the UI does not need, but the response
                // has begun streaming.
                streamedThisTurn = true;
                break;
            }
          }
        } catch (error) {
          if (signal.aborted || error instanceof CancelledError) {
            endReason = 'cancelled';
            if (streamedThisTurn) cancelledMidResponse = true;
            break;
          }
          const runtime =
            error instanceof EventiumRuntimeError
              ? error
              : new EventiumRuntimeError(describeError(error), { code: 'TRANSPORT_FAILED' });
          this.options.audit.write('turn.error', {
            sessionId: this.meta.id,
            turn: turnNumber,
            code: runtime.code,
            message: runtime.message,
          });
          const details = runtime.details as { reason?: unknown } | undefined;
          const refusal = refusalClass(runtime);
          yield {
            type: 'error',
            code: runtime.code,
            message: runtime.message,
            retryable: runtime.retryable,
            ...(runtime.requestId ? { requestId: runtime.requestId } : {}),
            ...(typeof details?.reason === 'string' ? { reason: details.reason } : {}),
            ...(refusal ? { refusal } : {}),
          };
          endReason = 'error';
          break;
        }

        if (transportError) {
          this.options.audit.write('turn.error', {
            sessionId: this.meta.id,
            turn: turnNumber,
            ...transportError,
          });
          // A stream frame carries a code but no status or details, so only a
          // code-named class can be read from it.
          const refusal = refusalClass({ code: transportError.code });
          yield { type: 'error', ...transportError, ...(refusal ? { refusal } : {}) };
          endReason = 'error';
          break;
        }

        // Record the assistant turn exactly as the model produced it, so a
        // resumed session replays a conversation the provider will accept.
        const assistantContent: ContentBlock[] = [];
        if (assistantText !== '') assistantContent.push({ type: 'text', text: assistantText });
        assistantContent.push(...toolCalls);
        if (assistantContent.length > 0) {
          this.messages.push({ role: 'assistant', content: assistantContent });
        }

        if (assistantText !== '') {
          yield { type: 'assistant_message', text: assistantText };
        }

        this.meta.turns = turnNumber;
        this.meta.updatedAt = new Date().toISOString();
        this.meta.usage = { ...this.cumulativeUsage };
        yield {
          type: 'turn_end',
          turn: turnNumber,
          stopReason,
          durationMs: Math.max(0, Math.round(performance.now() - turnStartedAt)),
          at: new Date().toISOString(),
        };

        const pressure = this.contextPressure();
        if (pressure && !this.contextWarned) {
          this.contextWarned = true;
          yield {
            type: 'notice',
            level: 'warn',
            message:
              `This session is using ${pressure.used.toLocaleString()} of ` +
              `${pressure.window.toLocaleString()} context tokens. There is no automatic ` +
              'compaction yet, so when it fills the next turn will be refused by the server. ' +
              `Start a new session, or fork this one at an earlier turn to carry only part ` +
              'of the history forward.',
          };
        }

        if (toolCalls.length === 0) {
          await this.checkpoint();
          yield { type: 'checkpoint', sessionId: this.meta.id, turn: turnNumber };
          endReason = 'complete';
          break;
        }

        const results: ToolResultBlock[] = [];
        for (const call of toolCalls) {
          if (signal.aborted) {
            endReason = 'cancelled';
            break;
          }
          for await (const event of this.executeToolCall(call, signal, results)) {
            yield event;
          }
        }

        this.messages.push({ role: 'user', content: results });

        await this.checkpoint();
        yield { type: 'checkpoint', sessionId: this.meta.id, turn: turnNumber };

        if (endReason === 'cancelled') break;

        if (stopReason === 'max_tokens') {
          yield {
            type: 'notice',
            level: 'warn',
            message: 'The model hit its output limit mid-turn; continuing with the tool results it produced.',
          };
        }

        if (step === maxSteps - 1) endReason = 'max_steps';
      }

      if (this.meta) {
        this.meta.status =
          endReason === 'complete' ? 'complete' : endReason === 'cancelled' ? 'cancelled' : 'error';
        this.meta.updatedAt = new Date().toISOString();
        await this.checkpoint();

        if (cancelledMidResponse) {
          // Measured 2026-12-23: a turn aborted after its first delta was
          // charged its full reservation, while finished turns were charged
          // their actual usage and a refused turn nothing. Whether the
          // provider stopped when the client did is not known, so the copy
          // states the charge and claims nothing about over-charging.
          yield {
            type: 'notice',
            level: 'info',
            message:
              'Stopped part-way through a response. A response stopped part-way is charged the full ' +
              'allowance reserved for it, not only the part you saw.',
          };
        }

        if (endReason === 'max_steps') {
          yield {
            type: 'notice',
            level: 'warn',
            message:
              `Stopped after ${maxSteps} turns without finishing. ` +
              `Resume with \`eventium resume ${this.meta.id.slice(0, 8)}\` to continue from here.`,
          };
        }

        this.options.audit.write('run.end', {
          sessionId: this.meta.id,
          reason: endReason,
          turns: this.meta.turns,
          usage: this.cumulativeUsage,
        });

        // ── INGEST THE OUTCOME, ATLAS-FIRST §5 item 4 ───────────────────────
        //
        // After `run.end` so the audit records the run before anything is
        // written outward, and inside the loop's own flow so neither surface
        // can forget it -- the same reason recall lives here. A skip is
        // reported, never silent: `UNMEASURED is not a pass` applies to a
        // write that quietly did not happen just as much as to a check.
        const ingest = await this.ingestOutcome(endReason, signal);
        this.options.audit.write('memory.ingest', {
          sessionId: this.meta.id,
          state: ingest.state,
          ...(ingest.state === 'skipped' ? { reason: ingest.reason } : { fact: ingest.fact }),
        });
        if (ingest.state === 'ingested') {
          yield {
            type: 'notice',
            level: 'info',
            message: `Recorded this run in project memory: ${ingest.fact}`,
          };
        } else if (INGEST_FAILURES_TO_REPORT.has(ingest.reason)) {
          yield {
            type: 'notice',
            level: 'warn',
            message: `This run was NOT recorded in project memory: ${ingest.detail}.`,
          };
        }
        if (this.runTally.memoryWritesNotSaved > 0) {
          // Deterministic, and independent of what the model wrote: the model
          // can say "I stored it" after the tool refused, and did, on production.
          yield {
            type: 'notice',
            level: 'warn',
            message:
              `${this.runTally.memoryWritesNotSaved} project-memory write(s) in this run did not succeed, ` +
              'so anything the assistant said it saved to project memory was NOT stored.',
          };
        }

        yield { type: 'session_end', sessionId: this.meta.id, reason: endReason };
      }
    } finally {
      runOptions.signal?.removeEventListener('abort', forwardAbort);
    }
  }

  /** Run one tool call: validate, ask permission, execute, record. */
  private async *executeToolCall(
    call: ToolUseBlock,
    signal: AbortSignal,
    results: ToolResultBlock[],
  ): AsyncGenerator<AgentEvent> {
    const tool = this.options.tools.get(call.name);

    if (!tool) {
      const available = this.options.tools
        .list()
        .map((entry) => entry.name)
        .join(', ');
      results.push(errorResult(call.id, `There is no tool named "${call.name}". Available tools: ${available}.`));
      return;
    }

    const issues = validateInput(tool.inputSchema, call.input);
    if (issues.length > 0) {
      results.push(
        errorResult(call.id, `Invalid arguments for ${tool.name}: ${formatIssues(issues)}.`),
      );
      this.options.audit.write('tool.invalid', {
        sessionId: this.meta?.id,
        tool: tool.name,
        issues: issues.map((issue) => `${issue.path} ${issue.message}`),
      });
      if (MEMORY_WRITE_TOOLS.has(tool.name)) this.runTally.memoryWritesNotSaved += 1;
      return;
    }

    // For a memory write, ONE frozen copy of the arguments is what the prompt
    // shows (`content` is built from it) and what the tool is then given: the
    // approval means something only if the bytes shown are the bytes stored.
    // Frozen, so a prompter, an event consumer or `describe` cannot change it
    // in between. Only this tier: a tool elsewhere may normalise its own input.
    const args = isAlwaysAskRisk(tool.risk) ? deepFreeze(structuredClone(call.input)) : call.input;

    let description: string;
    try {
      description = tool.describe(args);
    } catch {
      description = tool.name;
    }

    const permissionRequest = buildPermissionRequest(tool, args, description);
    const permissionId = randomUUID();
    yield { type: 'permission_request', id: permissionId, request: permissionRequest };

    const outcome = await this.options.permissions.check(permissionRequest, signal);
    yield {
      type: 'permission_decision',
      id: permissionId,
      decision: outcome.decision,
      reason: outcome.reason,
      // Which policy branch decided, so a UI can say "allowed by rule"
      // without matching on the reason sentence. The engine always sets it;
      // the field is optional on the type only because a prompter returns the
      // same shape and cannot know its own branch.
      ...(outcome.source ? { source: outcome.source } : {}),
    };

    if (outcome.decision === 'deny') {
      // Counted, not named. A refusal is the OPPOSITE of an authorization, so
      // which tool was refused must not travel into an "authorized outcome"
      // record — the count alone is what makes the record honest about the run
      // without describing what someone declined to allow.
      this.runTally.denied += 1;
      if (MEMORY_WRITE_TOOLS.has(call.name)) this.runTally.memoryWritesNotSaved += 1;
      results.push(
        errorResult(
          call.id,
          `The user did not permit this action: ${outcome.reason} ` +
            'Do not retry it. Either take a permitted route or explain what you need and why.',
        ),
      );
      return;
    }

    // Allowed, and about to run. Recorded here rather than after `run()` so a
    // tool that throws still counts as an authorized attempt — the failure is
    // tallied separately below.
    this.runTally.used[tool.name] = (this.runTally.used[tool.name] ?? 0) + 1;
    this.runTally.risks[tool.name] = tool.risk;

    yield {
      type: 'tool_start',
      id: call.id,
      tool: tool.name,
      description,
      risk: tool.risk,
    };

    const startedAt = Date.now();
    const progressEvents: AgentEvent[] = [];
    const context: ToolContext = {
      workspaceRoot: this.options.workspaceRoot,
      signal,
      sessionId: this.meta?.id ?? 'unknown',
      progress: (message) => {
        progressEvents.push({ type: 'tool_progress', id: call.id, message });
      },
      audit: (event, data) => {
        this.options.audit.write(event, { sessionId: this.meta?.id, ...data });
      },
    };

    try {
      const result = await tool.run(args, context);
      for (const event of progressEvents) yield event;

      const durationMs = Date.now() - startedAt;
      if (result.isError === true) {
        this.runTally.failed += 1;
        if (MEMORY_WRITE_TOOLS.has(tool.name)) this.runTally.memoryWritesNotSaved += 1;
      }
      results.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: [{ type: 'text', text: result.output }],
        is_error: result.isError === true,
      });

      yield {
        type: 'tool_end',
        id: call.id,
        tool: tool.name,
        ok: result.isError !== true,
        summary: firstLine(result.output),
        detail: result.detail,
        durationMs,
      };

      // The plan tool owns no state: it validates and hands the steps back,
      // and the loop is what holds the plan and announces it. Keeping the
      // single source of truth here is what lets a resumed session restore a
      // plan from its checkpoint without the tool having to exist.
      if (tool.name === PLAN_TOOL_NAME && result.isError !== true) {
        const steps = (result.detail as { plan?: PlanStep[] } | undefined)?.plan;
        if (Array.isArray(steps)) {
          this.plan = steps;
          yield { type: 'plan', steps: this.plan };
        }
      }
    } catch (error) {
      for (const event of progressEvents) yield event;
      const durationMs = Date.now() - startedAt;
      this.runTally.failed += 1;
      if (MEMORY_WRITE_TOOLS.has(tool.name)) this.runTally.memoryWritesNotSaved += 1;

      if (signal.aborted || error instanceof CancelledError) {
        results.push(errorResult(call.id, 'The user cancelled this tool call.'));
        yield {
          type: 'tool_end',
          id: call.id,
          tool: tool.name,
          ok: false,
          summary: 'cancelled',
          durationMs,
        };
        return;
      }

      const message = describeError(error);
      this.options.audit.write('tool.error', {
        sessionId: this.meta?.id,
        tool: tool.name,
        message,
      });

      // A tool that throws becomes a tool result, not an aborted run: the model
      // can read a boundary violation or a missing file and choose differently.
      results.push(errorResult(call.id, `${tool.name} failed: ${message}`));
      yield {
        type: 'tool_end',
        id: call.id,
        tool: tool.name,
        ok: false,
        summary: message,
        durationMs,
      };
    }
  }

  /**
   * Fold the early part of the conversation into a model-written summary.
   *
   * Returns what it did, so a caller can report it rather than guess. A
   * conversation too short to be worth folding returns `compacted: false`
   * and changes nothing -- that is a real outcome, not a failure.
   */
  async compact(signal?: AbortSignal): Promise<CompactionResult> {
    const KEEP_RECENT = 6;
    const total = this.messages.length;
    if (total <= KEEP_RECENT + 2) {
      return { compacted: false, reason: 'too short to be worth folding', before: total, after: total };
    }

    // The fold point, moved so no tool call is separated from its result.
    // An assistant `tool_use` whose `tool_result` was summarised away is a
    // malformed conversation and providers reject it.
    let boundary = total - KEEP_RECENT;
    while (boundary > 0 && this.straddlesToolCall(boundary)) boundary -= 1;
    if (boundary <= 1) {
      return {
        compacted: false,
        reason: 'no fold point that keeps tool calls with their results',
        before: total,
        after: total,
      };
    }

    const older = this.messages.slice(0, boundary);
    const recent = this.messages.slice(boundary);

    let summary = '';
    try {
      for await (const event of this.options.transport.turn(
        {
          model: this.options.model,
          // THE PRESERVE LIST LOST THINGS THE USER ASKED US TO REMEMBER.
          //
          // Measured 2026-11-27 against the real gateway: a passphrase the
          // user planted in turn 1 survived the fold in 1 run of 3, and in
          // the two failures it was absent FROM THE SUMMARY ITSELF rather
          // than merely unrecalled. The fold reported `compacted: true` and
          // exited 0 each time -- the trap the acceptance procedure names.
          //
          // The cause was in this prompt rather than in the model. The list
          // said "facts established ABOUT THE CODEBASE", and a value the
          // developer supplied is not one, so dropping it was arguably
          // compliance. Anything a developer says "remember this" about is
          // exactly what they will be most surprised to lose, and it is
          // usually short -- an id, a path, a flag, a ticket number.
          //
          // Verbatim is deliberate: a paraphrased identifier is a lost
          // identifier.
          system:
            'You are summarising the earlier part of a software engineering session so it can ' +
            'be dropped from the context window. Preserve: decisions taken and why, files and ' +
            'symbols touched, facts established about the codebase, anything the user asked ' +
            'for that is not yet done, and anything the user asked you to remember -- names, ' +
            'identifiers, values, paths, flags and constraints they supplied, quoted VERBATIM ' +
            'rather than described. Omit: pleasantries, superseded attempts, and full file ' +
            'contents. Write it as notes to your future self, not as a report to the user.',
          messages: [
            ...older,
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'Summarise everything above, following your instructions.',
                },
              ],
            } as AgentMessage,
          ],
          // NO TOOLS. This turn must produce prose; offering tools invites
          // the model to start working again inside a housekeeping call.
          tools: [],
          tool_choice: { type: 'auto' },
          max_output_tokens: this.options.maxOutputTokens,
          workspaceId: this.options.workspaceId,
          client: this.options.client,
        },
        signal ?? new AbortController().signal,
      )) {
        if (event.type === 'text_delta') summary += event.text;
      }
    } catch (error) {
      // A failed summary leaves the conversation EXACTLY as it was. Dropping
      // history because the summary call failed would lose the thing the
      // summary was supposed to preserve.
      return {
        compacted: false,
        reason: `the summary could not be produced: ${error instanceof Error ? error.message : String(error)}`,
        before: total,
        after: total,
      };
    }

    if (summary.trim() === '') {
      return { compacted: false, reason: 'the model returned an empty summary', before: total, after: total };
    }

    this.messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `[Earlier in this session, summarised to free context]\n\n${summary.trim()}`,
          },
        ],
      } as AgentMessage,
      ...recent,
    ];

    if (this.meta) {
      this.meta.compactedAt = new Date().toISOString();
      this.meta.compactedTurns = (this.meta.compactedTurns ?? 0) + older.length;
    }
    this.options.audit.write('session.compacted', {
      sessionId: this.meta?.id,
      foldedMessages: older.length,
      keptMessages: recent.length,
    });
    await this.checkpoint();

    // The warning may fire again, and should: the next turn's input is a
    // new measurement and this one is stale the moment history changes.
    this.contextWarned = false;

    return {
      compacted: true,
      before: total,
      after: this.messages.length,
      foldedMessages: older.length,
    };
  }

  /**
   * True when folding at `index` would separate a tool call from its result.
   *
   * Checked by looking at the message that would become the first KEPT one:
   * a `tool_result` with no preceding `tool_use` in the kept window is an
   * orphan, and that is the shape providers reject.
   */
  private straddlesToolCall(index: number): boolean {
    const first = this.messages[index];
    if (!first) return false;
    const content = (first as { content?: unknown }).content;
    if (!Array.isArray(content)) return false;
    return content.some((block) => (block as { type?: string })?.type === 'tool_result');
  }

  /**
   * How full the context is, or `null` when that cannot be known.
   *
   * `null` rather than a number, because `0` would be indistinguishable from
   * "measured and empty" and would make the caller's `if` fire on the wrong
   * branch. No window in the catalogue and no served turn both mean the same
   * thing here: nothing to report.
   */
  private contextPressure(): { used: number; window: number } | null {
    const window = this.options.contextWindow;
    if (window === undefined || window <= 0) return null;
    if (this.lastInputTokens <= 0) return null;
    // Three quarters. Far enough in to be worth saying, early enough that
    // forking still carries something useful forward.
    if (this.lastInputTokens / window < 0.75) return null;
    return { used: this.lastInputTokens, window };
  }

  private async checkpoint(): Promise<void> {
    if (!this.meta) return;
    await this.options.sessions.saveCheckpoint({
      meta: this.meta,
      messages: this.messages,
      plan: this.plan,
      rememberedPermissions: this.options.permissions.rememberedKeys(),
    });
  }
}

function buildPermissionRequest(
  tool: Tool,
  input: Record<string, unknown>,
  description: string,
): PermissionRequest {
  const request: PermissionRequest = {
    tool: tool.name,
    risk: tool.risk,
    description,
    input,
  };

  const paths = extractPaths(input);
  if (paths.length > 0) request.paths = paths;

  if (tool.risk === 'exec' && typeof input.command === 'string') {
    request.command = input.command;
  }

  if (tool.risk === 'memory_write') request.content = memoryWriteContent(input);

  return request;
}

/**
 * Everything a memory write would store, for its permission prompt, in full.
 *
 * The text verbatim, so line breaks and quotes read as they will be stored,
 * then every other field as JSON. Nothing is truncated or summarised: the
 * person approving a memory write is approving these exact bytes.
 */
/** Freeze an object and everything reachable from it. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export function memoryWriteContent(input: Record<string, unknown>): string {
  const { text, ...rest } = input;
  const parts: string[] = [];
  if (typeof text === 'string') parts.push(text);
  else if (text !== undefined) parts.push(`text: ${JSON.stringify(text)}`);
  for (const [key, value] of Object.entries(rest)) parts.push(`${key}: ${JSON.stringify(value, null, 2)}`);
  return parts.length === 0 ? '(no arguments: this write takes none)' : parts.join('\n\n');
}

/** Collect the path-ish arguments so a permission rule has something to match. */
function extractPaths(input: Record<string, unknown>): string[] {
  const found = new Set<string>();

  if (typeof input.path === 'string') found.add(input.path);
  if (Array.isArray(input.paths)) {
    for (const entry of input.paths) {
      if (typeof entry === 'string') found.add(entry);
    }
  }
  if (Array.isArray(input.edits)) {
    for (const entry of input.edits) {
      if (entry !== null && typeof entry === 'object') {
        const candidate = (entry as { path?: unknown }).path;
        if (typeof candidate === 'string') found.add(candidate);
      }
    }
  }

  return [...found];
}

function errorResult(toolUseId: string, text: string): ToolResultBlock {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: [{ type: 'text', text } satisfies TextBlock],
    is_error: true,
  };
}

function firstLine(value: string): string {
  const line = value.split('\n')[0] ?? '';
  return line.length > 200 ? `${line.slice(0, 197)}…` : line;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function deriveSessionTitle(instruction: string): string {
  const firstLineText = instruction.trim().split('\n')[0] ?? '';
  const collapsed = firstLineText.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return 'Untitled session';
  return collapsed.length > 72 ? `${collapsed.slice(0, 69)}…` : collapsed;
}
