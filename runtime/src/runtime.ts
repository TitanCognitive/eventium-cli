/**
 * Runtime assembly.
 *
 * One function that wires a transport, the tool set, the permission engine, the
 * audit sink and the session store into a ready {@link AgentLoop}. Both
 * surfaces call it, so neither can accidentally assemble a runtime with, say,
 * the permission engine left out.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgentLoop, PLACEHOLDER_TITLE } from './agent/loop.js';
import { createSubtaskTool } from './agent/subtask.js';
import { PROJECT_INSTRUCTION_FILES, buildSystemPrompt, type ResponseStyle } from './agent/prompt.js';
import {
  CompositeAuditSink,
  FileAuditSink,
  MemoryAuditSink,
  NullAuditSink,
  type AuditSink,
} from './audit/log.js';
import { PermissionEngine, type PermissionRule } from './permissions/engine.js';
import { SessionStore } from './session/store.js';
import { ToolRegistry } from './tools/registry.js';
import { fileTools } from './tools/fs.js';
import { gitTools } from './tools/git.js';
import { searchTools } from './tools/search.js';
import { shellTool } from './tools/shell.js';
import { planTool } from './tools/plan.js';
import { utilityTools } from './tools/utility.js';
import { detectProjects, testTools, type ProjectKind } from './tools/tests.js';
import type {
  ClientIdentity,
  ModelTransport,
  PermissionMode,
  PermissionPrompter,
  SessionCheckpoint,
  Tool,
} from './types.js';
import { normaliseRoot } from './workspace/paths.js';

export interface CreateRuntimeOptions {
  workspaceRoot: string;
  transport: ModelTransport;
  model: string;
  client: ClientIdentity;
  permissionMode: PermissionMode;
  prompter?: PermissionPrompter;
  permissionRules?: readonly PermissionRule[];
  /** Extra tools — MCP-discovered tools and the memory tools arrive this way. */
  additionalTools?: readonly Tool[];
  /** Facts recalled from Atlas, injected into the system prompt. */
  recalledMemory?: readonly string[];
  /**
   * Let the agent delegate independent work to child agents.
   *
   * Default OFF. It multiplies token spend, and the MODEL decides when to use
   * it rather than the developer — so enabling it should be a decision
   * somebody made, not one they inherited from a default.
   */
  subtasks?: boolean;
  /**
   * Whether the caller INTENDS memory to be available.
   *
   * ANDed with whether the memory tools are actually registered, because the
   * prompt paragraph this drives names `memory_recall` and `memory_store`
   * explicitly. Passing `true` without registering them does not enable
   * anything -- it tells the model to call tools that are not in its list.
   *
   * ALSO the intent input to pre-turn Atlas recall (ATLAS-FIRST §5 item 1).
   * One flag rather than two, so intent cannot be on for the prompt and off
   * for the lifecycle step.
   *
   * (These two docblocks were previously the other way round, which attached
   * this description to `subtasks` — a comment documenting the wrong field.)
   */
  memoryAvailable?: boolean;
  /**
   * The Atlas-resolvable project scope, alongside {@link workspaceId}.
   *
   * The server resolves the Atlas (domain, zone, bank) triple from the
   * authenticated identity plus these. **Never a filesystem path**: a path
   * differs per device, so path-keyed recall would silently partition memory
   * per machine and would pass every single-machine test anyone could write.
   */
  projectId?: string;
  /** Write an audit file under the session directory. Defaults to true. */
  auditToFile?: boolean;
  sessionRoot?: string;
  maxSteps?: number;
  /** Replaces the wait between recall attempts; for tests of the retry policy. */
  recallBackoff?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  maxOutputTokens?: number;
  /**
   * The model's context window, when the caller already knows it.
   *
   * Only drives the "this session is filling up" warning. Deliberately NOT
   * fetched here: `createRuntime` takes a model name, and resolving a
   * catalogue to find a window would add a network round trip to every run.
   * Absent means the warning does not fire.
   */
  contextWindow?: number;
  /** How long an answer the developer wants: concise | balanced | detailed. */
  responseStyle?: ResponseStyle;
  /**
   * Standing instructions from the developer.
   *
   * Fenced and length-bounded in the prompt, and structurally unable to
   * widen permissions: `permissions/engine.ts` never reads the prompt.
   */
  customInstructions?: string;
  workspaceId?: string;
  /** Resume this checkpoint instead of starting a new session. */
  resume?: SessionCheckpoint;
  gitBranch?: string;
}

export interface Runtime {
  loop: AgentLoop;
  tools: ToolRegistry;
  permissions: PermissionEngine;
  sessions: SessionStore;
  audit: AuditSink;
  /** In-memory audit records, for a UI that shows the trail live. */
  auditRecords: MemoryAuditSink;
  projects: ProjectKind[];
  systemPrompt: string;
  workspaceRoot: string;
  close(): Promise<void>;
}

export async function createRuntime(options: CreateRuntimeOptions): Promise<Runtime> {
  const workspaceRoot = normaliseRoot(options.workspaceRoot);

  const tools = new ToolRegistry();
  tools.registerAll([
    ...fileTools,
    ...searchTools,
    ...gitTools,
    ...testTools,
    shellTool,
    planTool,
    // Deterministic answers -- the time in any zone, arithmetic -- so a model
    // neither estimates them nor declines them (CLI 0.3.15, 2026-12-24).
    ...utilityTools,
  ]);
  if (options.additionalTools) {
    for (const tool of options.additionalTools) tools.replace(tool);
  }

  const sessions = new SessionStore(
    options.sessionRoot === undefined ? {} : { root: options.sessionRoot },
  );

  // The audit sink needs the session id for its filename, and the session is
  // created by the loop on first run. Resolve it now when resuming, and
  // otherwise create the session here so the audit trail starts at turn one
  // rather than turn two.
  const meta =
    options.resume?.meta ??
    (await sessions.create({
      workspaceRoot,
      model: options.model,
      title: PLACEHOLDER_TITLE,
      surface: options.client.surface,
    }));

  const memorySink = new MemoryAuditSink(meta.id);
  const sinks: AuditSink[] = [memorySink];
  if (options.auditToFile !== false) {
    sinks.push(new FileAuditSink(meta.id, sessions.auditPath(workspaceRoot, meta.id)));
  } else {
    sinks.push(new NullAuditSink());
  }
  const audit = new CompositeAuditSink(sinks);

  const permissions = new PermissionEngine({
    mode: options.permissionMode,
    ...(options.permissionRules === undefined ? {} : { rules: options.permissionRules }),
    ...(options.prompter === undefined ? {} : { prompter: options.prompter }),
    ...(options.resume === undefined ? {} : { remembered: options.resume.rememberedPermissions }),
    onDecision: (request, outcome) => {
      audit.write('permission.decision', {
        tool: request.tool,
        risk: request.risk,
        description: request.description,
        decision: outcome.decision,
        reason: outcome.reason,
        ...(request.paths ? { paths: request.paths } : {}),
        ...(request.command ? { command: request.command } : {}),
      });
    },
  });

  const projects = await detectProjects(workspaceRoot);
  const projectInstructions = await readProjectInstructions(workspaceRoot);

  const systemPrompt = buildSystemPrompt({
    workspaceRoot,
    platform: os.platform(),
    surface: options.client.surface,
    permissionMode: options.permissionMode,
    projects,
    ...(options.responseStyle === undefined ? {} : { responseStyle: options.responseStyle }),
    ...(options.customInstructions === undefined
      ? {}
      : { customInstructions: options.customInstructions }),
    // Intent AND reality. `memoryAvailable` says the caller WANTS memory;
    // the registry says whether the tools are actually there. The prompt
    // paragraph names `memory_recall` and `memory_store` by name, so claiming
    // it without them tells the model to call something that does not exist
    // -- and the model's failure then looks like its own mistake.
    //
    // The VS Code extension shipped exactly that: memory on by default, no
    // memory tool registered anywhere in the package.
    memoryAvailable: options.memoryAvailable === true && tools.has('memory_recall'),
    subtasksAvailable: options.subtasks === true,
    ...(projectInstructions === null ? {} : { projectInstructions }),
    ...(options.recalledMemory === undefined ? {} : { memory: options.recalledMemory }),
    ...(options.gitBranch === undefined ? {} : { gitBranch: options.gitBranch }),
  });

  // Delegation, when the caller asked for it. Registered last, so it sees the
  // final tool set -- the child registry is derived from this one at call
  // time, minus this tool, which is what makes recursion structurally
  // impossible rather than merely counted.
  if (options.subtasks === true) {
    tools.register(
      createSubtaskTool({
        transport: options.transport,
        tools,
        permissions,
        audit,
        sessions,
        workspaceRoot,
        model: options.model,
        client: options.client,
        systemPrompt,
        // The parent loop's grounding for the turn in progress. `loop` is
        // declared below; this runs only when the tool is called, by which
        // time it exists.
        grounding: () => loop.groundingState,
      }),
    );
  }

  const loop = new AgentLoop({
    transport: options.transport,
    tools,
    permissions,
    audit,
    sessions,
    workspaceRoot,
    model: options.model,
    client: options.client,
    systemPrompt,
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
    ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    // ATLAS-FIRST §5 item 1. The loop performs recall BEFORE the first
    // transport call of each turn, so it needs the scope to recall within and
    // the developer's intent. `memoryAvailable` is reused as that intent
    // rather than adding a second flag the two could disagree about — the
    // loop ANDs it against the registry itself, so a caller asking for memory
    // without the tools still gets an honest `memory_unavailable`.
    memoryRequested: options.memoryAvailable === true,
    ...(options.recallBackoff === undefined ? {} : { recallBackoff: options.recallBackoff }),
    ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
  });

  loop.restore(
    options.resume ?? {
      meta,
      messages: [],
      plan: [],
      rememberedPermissions: [],
    },
  );

  return {
    loop,
    tools,
    permissions,
    sessions,
    audit,
    auditRecords: memorySink,
    projects,
    systemPrompt,
    workspaceRoot,
    async close() {
      await audit.close();
    },
  };
}

/**
 * Read the repository's own instruction file, if it has one.
 *
 * Capped at 32 KiB: a project that puts its whole handbook in `CONTRIBUTING.md`
 * would otherwise crowd out the conversation, and the truncation is stated in
 * the prompt rather than hidden.
 */
const MAX_INSTRUCTION_BYTES = 32_768;

async function readProjectInstructions(workspaceRoot: string): Promise<string | null> {
  for (const candidate of PROJECT_INSTRUCTION_FILES) {
    const absolute = path.join(workspaceRoot, candidate);
    try {
      const raw = await fs.readFile(absolute, 'utf8');
      if (raw.trim() === '') continue;
      const truncated = raw.length > MAX_INSTRUCTION_BYTES;
      const body = truncated ? raw.slice(0, MAX_INSTRUCTION_BYTES) : raw;
      return `(from ${candidate}${truncated ? ', truncated' : ''})\n\n${body}`;
    } catch {
      continue;
    }
  }
  return null;
}
