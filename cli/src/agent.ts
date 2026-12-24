/**
 * Assembling and running the agent.
 *
 * `chat`, `exec`, `resume` and `review` all need the same wiring, and four
 * copies of it would drift — most dangerously in the permission setup, where
 * a divergence means one command asks and another does not.
 *
 * The one rule worth stating here: the permission prompter is installed only
 * when there is a real TTY on both ends. With no TTY there is nobody to ask,
 * so the runtime denies every gated action rather than assuming consent. A
 * prompter reading from a pipe would "answer" with whatever the agent's own
 * output happened to contain.
 */

import {
  memoryTools,
  memoryCredential,
  reconstructBefore,
  resolveDefaultModel,
  saveBaseline,
  type MultiFilePatch,
  accountDefaultScope,
  resolveExecutionCredential,
} from '@eventium/agent-runtime';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  AgentLoop,
  EventiumGatewayTransport,
  EventiumRuntimeError,
  SessionStore,
  createRuntime,
  type AgentEvent,
  type ClientIdentity,
  type ModelTransport,
  type PermissionPrompter,
  type Runtime,
  type SessionCheckpoint,
  type TokenUsage,
} from '@eventium/agent-runtime';

import { requireApiKey, type Context } from './context.js';
import { resolveMcpUrl } from './commands/mcp.js';
import { requestTracer } from './trace.js';
import { installCancellation } from './ui/prompt.js';
import { BUILD_ID, VERSION } from './identity.js';

export interface BuildOptions {
  surface: ClientIdentity['surface'];
  /** Override the transport, for tests. */
  transport?: ModelTransport;
  resume?: SessionCheckpoint;
  /** Force non-interactive, even on a TTY. `exec` uses this. */
  nonInteractive?: boolean;
  maxSteps?: number;
  /**
   * Build a runtime that will never run a turn, and so needs no model.
   *
   * `agents` builds one purely to enumerate the tool set, against an
   * inspection transport that serves no models BY DESIGN. Resolving a
   * default model there asked a question nobody needed answered, and the
   * empty list then failed the whole command with `NO_MODEL_AVAILABLE`
   * and the sentence "The gateway reported no models at all" -- a claim
   * about a gateway that was never contacted. The command advertises the
   * tool list and delivered an error about someone else's
   * configuration.
   *
   * Safe because the only use of the resolved model is the turn path, and
   * a transport passed with this flag refuses turns of its own accord.
   */
  withoutModel?: boolean;
}

export async function buildRuntime(context: Context, options: BuildOptions): Promise<Runtime> {
  // Before the transport and the memory lane read it: with no workspace or
  // project configured, bind Atlas to the ACCOUNT's own selected scope.
  if (options.transport === undefined) await applyAccountScopeDefault(context);
  const transport = options.transport ?? (await defaultTransport(context));

  // A prompter only where someone can actually answer.
  const canPrompt = context.interactive && options.nonInteractive !== true;
  const prompter: PermissionPrompter | undefined = canPrompt
    ? context.prompter.permissionPrompter
    : undefined;

  const gitBranch = await currentBranch(context.workspaceRoot);

  // Nothing configured: ask the gateway, which is what the config's own
  // documentation has always promised. The CLI used to substitute
  // `claude-opus-5` here -- a client picking a vendor for a platform that had
  // configured a different one. A failure to resolve propagates rather than
  // falling back, because the fallback WAS the defect.
  const model =
    options.withoutModel === true
      ? ''
      : context.model || (await resolveDefaultModel(transport)).id;

  // The memory wiring the comment below used to promise. `memoryTools` never
  // throws: no token, an unreachable endpoint or a server offering nothing
  // all yield an empty list, and the agent runs without memory rather than
  // refusing to start.
  const credential = await context.credential();
  // Prefer the developer lane (API key): the product lane (the OAuth memory
  // token) is unsatisfiable from this client — see memoryCredential /
  // MEMORY_LANE_NOTE. Resolved the same way requireApiKey does, but non-throwing
  // so a missing key leaves memory unavailable rather than aborting the run.
  const apiKey = process.env.EVENTIUM_API_KEY?.trim() || credential?.apiKey;
  const memoryCred = memoryCredential({ apiKey, memoryToken: credential?.accessToken });
  // The MCP this API host names. Without it the runtime's default is the
  // PRODUCTION MCP, which would receive a credential issued for another host.
  let mcpUrl: string | undefined;
  let mcpUrlProblem: string | undefined;
  if (memoryCred) {
    try {
      mcpUrl = await resolveMcpUrl(context);
    } catch (error) {
      mcpUrlProblem = error instanceof Error ? error.message : String(error);
    }
  }
  const memory = memoryCred && mcpUrl
    ? await memoryTools({
        url: mcpUrl,
        token: memoryCred.token,
        kind: memoryCred.kind,
        clientVersion: VERSION,
        // The recall/store scope selector (`X-Eventium-Project-Id`). Without it the
        // registered memory tools would fail every call on the memory path (the
        // server resolves no project from the credential); omitted when unset so
        // the agent still starts and memory reports unavailable instead.
        ...(context.config.projectId ? { projectId: context.config.projectId } : {}),
      })
    : { tools: [], client: null, unavailableReason: mcpUrlProblem as string | undefined };

  if (memory.unavailableReason && memoryCred) {
    // Said only when a token EXISTED and memory still did not work. Without
    // one, "no memory token" is the expected state for most developers and
    // announcing it every run is noise.
    process.stderr.write(
      `${context.style.dim(`Project memory is unavailable: ${memory.unavailableReason}`)}\n`,
    );
  }

  return createRuntime({
    workspaceRoot: context.workspaceRoot,
    transport,
    model,
    client: { name: 'eventium-cli', version: VERSION, surface: options.surface },
    permissionMode: context.permissionMode,
    ...(prompter === undefined ? {} : { prompter }),
    ...(context.config.permissionRules === undefined
      ? {}
      : { permissionRules: context.config.permissionRules }),
    ...(context.config.workspaceId === undefined
      ? {}
      : { workspaceId: context.config.workspaceId }),
    // NOW passed to `createRuntime` as well as to the transport, and the
    // earlier comment saying "the TRANSPORT only, deliberately" needs its
    // distinction kept rather than overridden.
    //
    // That decision forbids `projectId` in the CONTINUITY EVIDENCE PATH, and
    // `session/observation.ts` gives the reason: it is optional, so a
    // sometimes-present identifier there would make the comparison succeed
    // for whoever happened to configure one and stay `unverifiable` for
    // everyone else — reading as a difference between surfaces rather than a
    // difference in configuration.
    //
    // This use is the OTHER thing: a recall SCOPE SELECTOR, which is what the
    // transport already sends it as (`X-Eventium-Project-Id`). "A scope
    // selector is not a tenancy claim." It reaches the recall call and
    // nothing else; `SessionMeta` has no `projectId` field, so it cannot
    // enter session identity even by accident, and a test pins that.
    ...(context.config.projectId === undefined
      ? {}
      : { projectId: context.config.projectId }),
    // The developer's preferences. `customInstructions` is omitted when
    // blank so the prompt carries no empty fence, and the style is omitted
    // when unset rather than defaulted here: the prompt builder already
    // says nothing when it has nothing to say.
    ...(context.config.responseStyle === undefined
      ? {}
      : { responseStyle: context.config.responseStyle }),
    ...((context.config.customInstructions ?? '').trim() === ''
      ? {}
      : { customInstructions: context.config.customInstructions }),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    maxSteps: options.maxSteps ?? context.config.maxSteps ?? 40,
    // Both halves: the tools, and the prompt paragraph that names them. The
    // runtime ANDs this with the registry, so passing true without the tools
    // would still not claim memory -- but passing the tools is what makes it
    // true, which is the honest direction.
    additionalTools: memory.tools,
    ...(context.config.subtasks === true ? { subtasks: true } : {}),
    memoryAvailable: memory.tools.length > 0,
    ...(gitBranch === null ? {} : { gitBranch }),
  });
}

/**
 * Bind Atlas to the account's own selected scope when none is configured.
 *
 * Measured on production, 2026-12-23: with nothing configured, every turn
 * skipped Atlas recall AND writeback ("no workspace or project is
 * configured"), so nothing a developer did reached Atlas. The server already
 * names the account's selected scope in `/api/me/capabilities` for the same
 * credential, so this uses that, says so, and changes nothing when the
 * developer set a scope explicitly. Failure is silent here because the run
 * then reports memory as unavailable in its own words.
 */
async function applyAccountScopeDefault(context: Context): Promise<void> {
  if (context.config.projectId !== undefined || context.config.workspaceId !== undefined) return;
  const resolved = resolveExecutionCredential({
    environmentKey: process.env.EVENTIUM_API_KEY,
    stored: await context.credential(),
  });
  if (resolved.kind !== 'environment' && resolved.kind !== 'api-key' && resolved.kind !== 'account') return;
  const scope = await accountDefaultScope({
    baseUrl: context.endpoint.baseUrl,
    credential: resolved.value,
    userAgent: `eventium-cli/${BUILD_ID}`,
  });
  if (!scope) return;
  if (scope.projectId) context.config.projectId = scope.projectId;
  if (scope.workspaceId) context.config.workspaceId = scope.workspaceId;
  process.stderr.write(
    `${context.style.dim(
      `Atlas memory: using your account's selected ${scope.projectId ? `project ${scope.projectId}` : `workspace ${scope.workspaceId}`}` +
        ' (set another with ‘eventium config set projectId <id>’).',
    )}\n`,
  );
}

async function defaultTransport(context: Context): Promise<ModelTransport> {
  const apiKey = await requireApiKey(context);
  const tracer = requestTracer();
  return new EventiumGatewayTransport({
    apiKey,
    ...(tracer ? { onRequest: tracer } : {}),
    baseUrl: context.endpoint.baseUrl,
    allowInsecureLoopback: context.config.allowInsecureLoopback === true,
    ...(context.config.workspaceId === undefined
      ? {}
      : { workspaceId: context.config.workspaceId }),
    // The TRANSPORT only, deliberately -- not `createRuntime`. A project id
    // is a request scope selector, not session identity: feeding it into the
    // session metadata would put a sometimes-present field into the
    // continuity evidence path, which `session/observation.ts` explains is
    // how a fabricated identifier produces a vacuous pass.
    ...(context.config.projectId === undefined
      ? {}
      : { projectId: context.config.projectId }),
    // The BUILD, not just the release. This goes on the wire, so a
    // server-side log can tell two builds apart instead of seeing
    // `0.1.0` for every one ever shipped.
    userAgent: `eventium-cli/${BUILD_ID}`,
  });
}

export interface RunResult {
  exitCode: number;
  sessionId: string;
  turns: number;
  usage: TokenUsage;
  finalMessage: string;
  reason: string;
  /** Wall-clock time for the whole run. */
  elapsedMs: number;
}

/**
 * Drive one instruction to completion, rendering as it goes.
 *
 * Returns rather than exiting, so a caller can print a summary, write JSON, or
 * loop for another turn.
 */
/**
 * Persist the pre-change content of every file in a patch, once each.
 *
 * Reads the file as it stands now and reconstructs the "before" from the
 * patch. The read happens on every edit rather than the first, because
 * `lastSeen` is what lets `undo` tell "the agent wrote this" from "the
 * developer has touched it since" -- and a stale one is what gets somebody's
 * work deleted.
 */
async function captureBaselines(
  context: Context,
  runtime: Runtime,
  patch: MultiFilePatch,
): Promise<void> {
  const sessionId = runtime.loop.sessionMeta?.id;
  if (!sessionId) return;

  const directory = runtime.sessions.sessionDirectory(context.workspaceRoot, sessionId);

  for (const file of patch.files) {
    let after = '';
    try {
      after = await fs.readFile(path.join(context.workspaceRoot, file.path), 'utf8');
    } catch {
      // Deleted by the patch, or unreadable. An empty "after" is the right
      // reading for a deletion.
    }

    try {
      await saveBaseline(directory, {
        path: file.path,
        baseline: reconstructBefore(file, after),
        existedBefore: file.kind !== 'add',
        lastSeen: after,
      });
    } catch {
      // Best effort. Failing the turn because an undo record could not be
      // written would trade the thing the developer asked for against a
      // convenience they have not asked for yet.
    }
  }
}

export async function runInstruction(
  context: Context,
  runtime: Runtime,
  instruction: string,
  options: { quiet?: boolean; attachmentBlock?: string } = {},
): Promise<RunResult> {
  const controller = new AbortController();
  const removeHandler = installCancellation(controller, process.stdout, context.style);

  const started = Date.now();
  let usage: TokenUsage = { input_tokens: 0, output_tokens: 0 };
  let reason = 'complete';
  let sawError = false;

  try {
    for await (const event of runtime.loop.run({
      instruction,
      ...(options.attachmentBlock ? { attachmentBlock: options.attachmentBlock } : {}),
      signal: controller.signal,
    })) {
      if (!options.quiet) context.renderer.render(event);
      else if (event.type === 'assistant_message' || event.type === 'error') {
        context.renderer.render(event);
      }

      if (event.type === 'usage') usage = event.cumulative;
      if (event.type === 'session_end') reason = event.reason;
      if (event.type === 'error') sawError = true;

      // Record what each file looked like before this session first touched
      // it, so `eventium undo` can exist at all. Best-effort: a baseline that
      // cannot be written must not fail the turn the developer asked for, and
      // an unrecorded file is reported by `undo` as absent rather than
      // silently treated as already-clean.
      if (event.type === 'tool_end' && event.ok && event.detail?.patch) {
        await captureBaselines(
          context,
          runtime,
          event.detail.patch as MultiFilePatch,
        );
      }
    }
  } finally {
    removeHandler();
  }

  const meta = runtime.loop.sessionMeta;
  const exitCode = sawError ? 1 : reason === 'cancelled' ? 130 : 0;

  return {
    exitCode,
    sessionId: meta?.id ?? '',
    turns: meta?.turns ?? 0,
    usage,
    finalMessage: context.renderer.lastMessage,
    reason,
    elapsedMs: Date.now() - started,
  };
}

/** Load a checkpoint by id or prefix, or explain why not. */
export async function loadCheckpoint(
  context: Context,
  idOrPrefix?: string,
): Promise<SessionCheckpoint> {
  const store = new SessionStore();

  if (!idOrPrefix) {
    const latest = await store.latest(context.workspaceRoot);
    if (!latest) {
      throw new EventiumRuntimeError(
        'There are no sessions for this repository yet.',
        { code: 'NO_SESSION' },
      );
    }
    const checkpoint = await store.load(context.workspaceRoot, latest.id);
    if (!checkpoint) {
      throw new EventiumRuntimeError(
        `Session ${latest.id.slice(0, 8)} has no checkpoint to resume from.`,
        { code: 'NO_CHECKPOINT' },
      );
    }
    return checkpoint;
  }

  const resolved = await store.resolveId(context.workspaceRoot, idOrPrefix);
  if (!resolved) {
    throw new EventiumRuntimeError(
      `No session in this repository starts with ‘${idOrPrefix}’. Run ‘eventium sessions’.`,
      { code: 'NO_SESSION' },
    );
  }
  const checkpoint = await store.load(context.workspaceRoot, resolved);
  if (!checkpoint) {
    throw new EventiumRuntimeError(`Session ${resolved.slice(0, 8)} has no checkpoint.`, {
      code: 'NO_CHECKPOINT',
    });
  }
  return checkpoint;
}

async function currentBranch(workspaceRoot: string): Promise<string | null> {
  // Read HEAD directly rather than spawning git: it is faster, it works
  // without git on PATH, and this runs on every startup.
  try {
    const head = await fs.readFile(path.join(workspaceRoot, '.git', 'HEAD'), 'utf8');
    const match = /^ref:\s*refs\/heads\/(.+)$/m.exec(head.trim());
    if (match) return match[1]!.trim();
    return head.trim().slice(0, 7); // detached HEAD
  } catch {
    return null;
  }
}

export { AgentLoop };
export type { AgentEvent, Runtime };
