/**
 * Core wire and domain types for the Eventium developer agent runtime.
 *
 * These types are shared by the CLI and the VS Code extension. Nothing here may
 * import a UI, TTY or editor module — see `test/no-ui-imports.test.ts`, which
 * fails the build if anything under `src/` reaches for one.
 */

import type { RefusalClass } from './errors.js';

// ---------------------------------------------------------------------------
// Conversation content
// ---------------------------------------------------------------------------

/** Assistant or user prose. */
export interface TextBlock {
  type: 'text';
  text: string;
}

/** The model asking the client to run a tool. */
export interface ToolUseBlock {
  type: 'tool_use';
  /** Correlates the result back to the request. Server-assigned. */
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** The client's answer to a {@link ToolUseBlock}. */
export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: TextBlock[];
  /**
   * True when the tool failed or was denied. The model is told *that* it
   * failed and why, so it can adapt — a denial is information, not a crash.
   */
  is_error?: boolean;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

export type MessageRole = 'user' | 'assistant';

export interface AgentMessage {
  role: MessageRole;
  content: ContentBlock[];
}

// ---------------------------------------------------------------------------
// Tool declarations
// ---------------------------------------------------------------------------

/**
 * A JSON Schema object, in the dialect the hosted Eventium MCP tools publish as
 * `inputSchema`. Kept deliberately loose: the gateway sanitises it per provider.
 */
export interface JSONSchema {
  type?: string;
  properties?: Record<string, JSONSchema>;
  items?: JSONSchema;
  required?: string[];
  enum?: unknown[];
  description?: string;
  default?: unknown;
  [key: string]: unknown;
}

/** What the gateway is told a tool looks like. */
export interface ToolSpec {
  name: string;
  description: string;
  input_schema: JSONSchema;
}

export type ToolChoice =
  | { type: 'auto' }
  | { type: 'none' }
  | { type: 'tool'; name: string };

// ---------------------------------------------------------------------------
// Model transport
// ---------------------------------------------------------------------------

export interface ClientIdentity {
  name: string;
  version: string;
  surface: 'cli' | 'vscode' | 'test';
}

export interface TurnRequest {
  model: string;
  system?: string;
  messages: AgentMessage[];
  tools: ToolSpec[];
  tool_choice?: ToolChoice;
  max_output_tokens?: number;
  workspaceId?: string;
  idempotencyKey?: string;
  client: ClientIdentity;
  /**
   * The recalled memory texts placed in the request, sent again as a field so
   * the server can check the final answer against them. Each `text` is
   * exactly as it appears in the inline memory block, so the server can tell
   * the inline copy apart from what the person asked. Omitted when nothing
   * was recalled.
   */
  untrusted_context?: readonly UntrustedContextEntry[];
}

/** One entry of {@link TurnRequest.untrusted_context}. Only `memory` exists so far. */
export interface UntrustedContextEntry {
  readonly kind: 'memory';
  readonly text: string;
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence';

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
}

/** Events a {@link ModelTransport} yields. Mirrors EV-GW-1's SSE types. */
export type TransportEvent =
  | { type: 'turn_start'; turn_id: string; model: string; provider?: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_use_start'; id: string; name: string }
  | { type: 'tool_use_delta'; id: string; partial_json: string }
  | { type: 'tool_use_end'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'turn_end'; stop_reason: StopReason; turn_id?: string }
  /**
   * The transport is about to retry a turn that failed before delivering any
   * content. Surfaced so the UI can say "retrying" rather than appear hung —
   * the shared edge proxy returns intermittent 502s and a silent retry looks
   * identical to a stall.
   */
  | {
      type: 'retry';
      attempt: number;
      delayMs: number;
      reason: string;
      /** The refusal's code, when the service sent one. */
      code?: string;
      /** The named window that refused, e.g. `concurrency`, when sent. */
      window?: string;
    }
  | {
      type: 'error';
      code: string;
      message: string;
      retryable: boolean;
      requestId?: string;
      reason?: string;
    };

export interface ModelDescriptor {
  id: string;
  provider: string;
  available: boolean;
  unavailable_reason?: string;
  supports_tools: boolean;
  context_window?: number;
  default?: boolean;
  /**
   * Optional catalogue fields agreed for the next catalogue version. Absent
   * from today's server; every reader must treat absent and null alike.
   */
  display_name?: string | null;
  /** `fast` | `balanced` | `advanced`, or null when not classified. */
  workload_class?: string | null;
  funding_mode?: string | null;
  certification?: string | null;
}

/**
 * The caller's own allowance, as the model list reports it. Every field is
 * optional, and the whole block is ABSENT when the service cannot read it;
 * `tokens_limit_today: null` means no daily limit applies.
 */
export interface CallerAllowance {
  /** Charged plus currently reserved, against today's account window. */
  tokens_used_today?: number;
  tokens_limit_today?: number | null;
  window_resets_at?: string;
  /** Model calls this account may have in flight at once, on every surface. */
  concurrency_limit?: number;
  /** Calls holding a slot right now, on every surface. */
  concurrency_in_flight?: number;
}

/** What a client may offer for an unavailable model. A closed set. */
export type ModelReasonAction =
  | 'none'
  | 'sign_in'
  | 'choose_project'
  | 'configure_provider_key'
  | 'contact_admin';

/** A plain-language reason for an `unavailable_reason` code. */
export interface ModelReason {
  message: string;
  action: ModelReasonAction;
}

export interface ModelTransport {
  /** Stable identifier, used in audit records and diagnostics. */
  readonly id: string;
  /** Human-readable description of where inference happens. */
  readonly description: string;
  listModels(signal?: AbortSignal): Promise<ModelDescriptor[]>;
  turn(request: TurnRequest, signal?: AbortSignal): AsyncIterable<TransportEvent>;
  /**
   * The caller's allowance, or null when the service does not report one or
   * it could not be read. Optional: a transport without it reports nothing.
   */
  allowance?(signal?: AbortSignal): Promise<CallerAllowance | null>;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * How dangerous a tool call is. Drives the permission tier, not the tool's
 * identity — `shell` reading `git status` is still `exec`, because the runtime
 * cannot prove what an arbitrary command does.
 *
 * `memory_write` is the tier above `write`, for a tool that writes the shared,
 * durable project memory (Atlas). A memory entry is read back into later turns
 * and other people's sessions, so text that reaches it unread is how a planted
 * instruction becomes policy. So this tier ALWAYS asks, in every mode
 * except `deny` (which denies it), an allow rule cannot grant it, and an answer
 * is NEVER remembered: each write is read by a person, in full. It is a class
 * rather than a list of names, so a new memory-writing tool inherits it (security
 * review, 2026-12-23).
 */
export type ToolRisk = 'read' | 'write' | 'exec' | 'network' | 'memory_write';

export interface ToolResult {
  /** Text handed back to the model. */
  output: string;
  /** True when the call failed; the model is told so. */
  isError?: boolean;
  /**
   * Structured detail for the UI only — never sent to the model, so it can
   * carry large payloads (full diffs, file lists) without burning context.
   */
  detail?: Record<string, unknown>;
}

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JSONSchema;
  readonly risk: ToolRisk;
  /**
   * Describe the concrete action for a permission prompt, e.g.
   * `write src/index.ts (+12 −3)`. Must not throw on malformed input.
   */
  describe(input: Record<string, unknown>): string;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export interface ToolContext {
  /** Absolute, normalised workspace root. All paths resolve against it. */
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  readonly sessionId: string;
  /** Emit progress visible in the UI while a long tool runs. */
  progress(message: string): void;
  /** Structured log line for the audit trail. */
  audit(event: string, data: Record<string, unknown>): void;
}

// ---------------------------------------------------------------------------
// Permissions
// ---------------------------------------------------------------------------

export type PermissionMode =
  /** Ask before every write, exec and network action. */
  | 'strict'
  /** Reads are free; writes inside the workspace ask once per tool+target class. */
  | 'standard'
  /**
   * Reads and workspace writes are free; exec and network still ask, and so
   * does every `memory_write`, which asks in every mode but `deny`.
   */
  | 'trusted'
  /** Never ask; deny everything gated. Used for unattended runs. */
  | 'deny';

export type PermissionDecision = 'allow' | 'deny' | 'ask';

export interface PermissionRequest {
  tool: string;
  risk: ToolRisk;
  /** Human-readable action, from {@link Tool.describe}. */
  description: string;
  /** Workspace-relative paths the call touches, when known. */
  paths?: string[];
  /** The command line, for `exec` calls. */
  command?: string;
  /**
   * For a `memory_write`, exactly what would be stored, in full: the text
   * verbatim, then any other field (payload, index phrasings) as JSON. A prompt
   * shows this rather than a summary, because approving a memory write means
   * reading what it writes. `description` stays short and may be truncated.
   */
  content?: string;
  input: Record<string, unknown>;
}

/**
 * Which branch of the policy produced a decision.
 *
 * Separate from `reason`, which is a sentence for a human. A UI that wants to
 * label a tool call "allowed by rule" should read this rather than matching on
 * the prose -- the sentence is written to be read, and is one copy-edit away
 * from breaking a consumer that parses it.
 *
 * Only three of these ever prompt the user. `rule`, `remembered` and `mode`
 * permit an action with no interaction at all, which is exactly why they are
 * worth naming: in a panel they are indistinguishable from an approval unless
 * something says so.
 */
export type PermissionSource =
  /** An unconditional refusal: not overridable by rule, mode or the user. */
  | 'hard-deny'
  /** An explicit allow or deny rule from the workspace configuration. */
  | 'rule'
  /** The user answered this same request earlier in the session. */
  | 'remembered'
  /** The permission mode's baseline for this risk tier. */
  | 'mode'
  /** Confirmation was needed and there was no way to ask. */
  | 'non-interactive'
  /** Cancelled before the prompt was answered. */
  | 'cancelled'
  /** The user was asked and answered. */
  | 'prompt';

export interface PermissionOutcome {
  decision: 'allow' | 'deny';
  /** Why — shown to the user and recorded in the audit log. */
  reason: string;
  /** Remember this answer for the rest of the session. */
  remember?: boolean;
  /**
   * Which branch decided. Optional here because a PROMPTER returns this same
   * shape and does not know the policy branch it was reached through; the
   * engine always sets one, and its own return type requires it.
   */
  source?: PermissionSource;
}

/**
 * Supplied by the UI. Absent means non-interactive, which denies rather than
 * allows: the runtime never escalates its own privileges.
 */
export type PermissionPrompter = (
  request: PermissionRequest,
  signal: AbortSignal,
) => Promise<PermissionOutcome>;

// ---------------------------------------------------------------------------
// Agent events (what the UI renders)
// ---------------------------------------------------------------------------

export interface PlanStep {
  id: string;
  title: string;
  status: 'pending' | 'active' | 'done' | 'failed' | 'skipped';
  detail?: string;
}

export type AgentEvent =
  | { type: 'session_start'; sessionId: string; model: string; workspaceRoot: string }
  | { type: 'turn_start'; turn: number; model: string; provider?: string }
  | { type: 'assistant_delta'; text: string }
  | { type: 'assistant_message'; text: string }
  | { type: 'plan'; steps: PlanStep[] }
  | { type: 'tool_start'; id: string; tool: string; description: string; risk: ToolRisk }
  | { type: 'tool_progress'; id: string; message: string }
  | {
      type: 'tool_end';
      id: string;
      tool: string;
      ok: boolean;
      summary: string;
      detail?: Record<string, unknown>;
      durationMs: number;
    }
  | { type: 'permission_request'; id: string; request: PermissionRequest }
  | {
      type: 'permission_decision';
      id: string;
      decision: 'allow' | 'deny';
      reason: string;
      /** Which branch decided. See {@link PermissionSource}. */
      source?: PermissionSource;
    }
  | { type: 'usage'; usage: TokenUsage; cumulative: TokenUsage }
  | { type: 'checkpoint'; sessionId: string; turn: number }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string }
  | {
      type: 'turn_end';
      turn: number;
      stopReason: StopReason;
      /**
       * Wall-clock for the turn, so a surface can say "Worked for 25s".
       *
       * Measured in the loop rather than by the UI: a webview only learns of
       * a turn when the first delta arrives, which is after the model has
       * already been thinking, and a client that is backgrounded or
       * throttled measures its own scheduling instead of the work.
       */
      durationMs: number;
      /** ISO 8601, when the turn finished. */
      at: string;
    }
  | { type: 'session_end'; sessionId: string; reason: 'complete' | 'cancelled' | 'error' | 'max_steps' }
  | {
      type: 'error';
      code: string;
      message: string;
      retryable: boolean;
      /**
       * The gateway's own `X-Request-Id`, when it gave one.
       *
       * Carried all the way to the UI because it is the only thing that
       * correlates a developer's failure with the service's logs, and an
       * error raised mid-run never passes through a command's catch block
       * where it would otherwise be printed.
       */
      requestId?: string;
      /** The authorization gate's `reason`, when it refused. */
      reason?: string;
      /**
       * What a caller must DO about the refusal, when it is one of the three
       * actionable kinds (see `refusalClass`). Absent for every other error,
       * including rate limits, which waiting seconds resolves.
       */
      refusal?: RefusalClass;
    };

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionMeta {
  id: string;
  workspaceRoot: string;
  model: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turns: number;
  usage: TokenUsage;
  status: 'active' | 'complete' | 'cancelled' | 'error';
  surface: ClientIdentity['surface'];
  /**
   * The session this one was branched from, if any.
   *
   * Adopted from Apex's `CheckpointManifest`, which carries
   * `parent_checkpoint_id` for exactly this reason: without a parent link a
   * checkpoint can be resumed but never branched, so "go back three turns and
   * try something else" means losing the original.
   *
   * Optional, and deliberately so: every checkpoint written before this field
   * existed must still load. A fork is a new session with a parent, not a
   * mutation of the parent.
   */
  forkedFrom?: string;
  /** The turn index in {@link forkedFrom} that this session continues from. */
  forkedAtTurn?: number;
  /**
   * When the early history was folded into a summary, if it ever was.
   *
   * Recorded so a resumed session can say that part of its history is a
   * summary rather than a transcript -- a conversation that quietly got
   * shorter is the thing a developer notices and cannot explain.
   */
  compactedAt?: string;
  /** How many messages have been folded away, cumulatively. */
  compactedTurns?: number;
}

export interface SessionCheckpoint {
  meta: SessionMeta;
  messages: AgentMessage[];
  plan: PlanStep[];
  /** Permission answers the user asked to remember. */
  rememberedPermissions: string[];
}
