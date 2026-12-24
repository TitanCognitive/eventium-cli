/**
 * `eventium exec --remote "<task>"` — run a task ON Apex, not the local runtime.
 *
 * The local `exec` runs the agent loop with tools over a worktree on this machine. `--remote`
 * instead hands the whole turn to Apex (`POST /v1/chat/stream`) and streams the result back: the
 * execution, its tools and its workspace all live server-side. Same stdout/stderr contract as the
 * local command — the answer to stdout, progress to stderr — so it composes in a script.
 *
 * Key path only: remote execution authenticates with the API key (X-Api-Key) and is gated on the
 * key's PLAN capability (`apex_workspace`), not on an OAuth scope. The caller mints the
 * `client_request_id` before the call, so if the stream drops the run is recovered with
 * `eventium approvals`/`reattach` on that id rather than relaunched.
 *
 * Non-interactive, like local exec: `approval_policy` is "ask", and on `approval.required` this
 * aborts with the id and the reattach command rather than hanging for a decision nobody is there
 * to give.
 */

import { clearExecutionId, mintExecutionId, persistExecutionId } from '../execution-store.js';

import { flagBoolean, flagString, type ParsedArgs } from '../args.js';
import { requireApiKey, type Context } from '../context.js';
import {
  createSession,
  listProjects,
  refusalClass,
  startRemoteExecution,
  type CreateSessionOutcome,
  type ListProjectsOutcome,
  type RefusalClass,
  type RemoteTurnEvent,
  type RemoteTurnStart,
} from '@eventium/agent-runtime';
import { exitCodeForRefusal } from '../exit-codes.js';

/** `EX_TEMPFAIL` — a transient failure worth retrying, so CI can tell it from a hard failure. */
const EX_TEMPFAIL = 75;

const err = (text: string): void => void process.stderr.write(text);
const out = (text: string): void => void process.stdout.write(text);

/**
 * The exit-code policy — pure and separate from the printing, because an exit code interleaved
 * with `write` calls is unreachable by a test while looking finished (cli/test/remote-sessions.test.ts
 * records exactly how that shipped a defect). Fed the terminal state the stream collected.
 */
export interface RemoteExecState {
  readonly answer: string;
  readonly sawDone: boolean;
  /** present iff an `error` event arrived; the server's own flag, never derived from the code. */
  readonly errorRetryable?: boolean;
  /** the refusal class of that error's code, when it is one of the three (see `exit-codes.ts`). */
  readonly errorRefusal?: RefusalClass;
  readonly approvalRequired: boolean;
}

export type RemoteExecOutcome = 'answered' | 'no-answer' | 'approval-required' | 'error' | 'dropped';

export function remoteExecVerdict(state: RemoteExecState): { exitCode: number; outcome: RemoteExecOutcome } {
  // Approval blocks the turn and a retry hits the same gate: actionable, not retryable.
  if (state.approvalRequired) return { exitCode: 2, outcome: 'approval-required' };
  // A refusal a script must act on differently gets its own number, ahead of
  // retryability: an allowance that resets tonight is not "retry now".
  const refused = exitCodeForRefusal(state.errorRefusal);
  if (refused !== undefined) return { exitCode: refused, outcome: 'error' };
  // The server's `retryable` decides; never derived from the code (EMPTY_AGENT_RESPONSE is emitted
  // both retryable and not by different producers).
  if (state.errorRetryable !== undefined) {
    return { exitCode: state.errorRetryable ? EX_TEMPFAIL : 1, outcome: 'error' };
  }
  // No `done` means the TRANSPORT dropped, not the run failing — the run may still complete, so
  // this is retryable and recoverable on the id, never a hard failure.
  if (!state.sawDone) return { exitCode: EX_TEMPFAIL, outcome: 'dropped' };
  return state.answer.trim() !== '' ? { exitCode: 0, outcome: 'answered' } : { exitCode: EX_TEMPFAIL, outcome: 'no-answer' };
}

export async function runRemoteExec(context: Context, args: ParsedArgs): Promise<number> {
  const { style } = context;
  const instruction = args.positionals.join(' ').trim();
  if (instruction === '') {
    err(`${style.danger('A task is required.')} ` +
      `${style.dim('eventium exec --remote "fix the failing test" --project my-app')}\n`);
    return 2;
  }

  const quiet = flagBoolean(args, 'quiet', 'q') === true;
  const asJson = flagBoolean(args, 'json') === true;
  const engineer = flagBoolean(args, 'engineer') === true;
  const projectArg = flagString(args, 'project');
  const createProjectArg = flagString(args, 'create-project');

  if (projectArg !== undefined && createProjectArg !== undefined) {
    err(`${style.danger('Pass either --project or --create-project, not both.')}\n`);
    return 2;
  }
  if (projectArg === undefined && createProjectArg === undefined) {
    err(`${style.danger('A project is required.')} ` +
      `${style.dim('--project <id-or-name> for an existing project, or --create-project <name> to make one.')}\n`);
    return 2;
  }

  let apiKey: string;
  try {
    apiKey = await requireApiKey(context);
  } catch (error) {
    err(`${style.danger('Not signed in.')} ${style.dim(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  const baseUrl = context.endpoint.baseUrl;

  // Resolve the project, or arrange inline creation.
  let sessionSpec: { projectId: string } | { createProject: { name: string } };
  if (createProjectArg !== undefined) {
    sessionSpec = { createProject: { name: createProjectArg.trim() } };
  } else {
    const resolved = await resolveProject(context, apiKey, baseUrl, projectArg!.trim());
    if (typeof resolved !== 'string') return resolved; // an exit code
    sessionSpec = { projectId: resolved };
  }

  const session = await createSession(baseUrl, apiKey, sessionSpec);
  if (session.kind !== 'created') return reportSetupRefusal(context, 'create a session', session);
  const { sessionId, projectId } = session.session;
  if (!quiet && !asJson) {
    err(style.dim(`Session ${sessionId.slice(0, 8)} in project ${projectId.slice(0, 8)} (sandbox deferred).\n`));
  }

  const clientRequestId = mintExecutionId();
  // Persist the reattach handle BEFORE the POST. Apex adopts this id verbatim
  // and an unknown id on a reconnect dispatches a FRESH run rather than tailing
  // (that is how the service treats it), so the case to protect is the client dying between this send
  // and the first event — which means the id must be recoverable now, not after
  // a response. Kept on a dropped stream or approval pause; cleared only on a
  // terminal the client actually saw (below).
  await persistExecutionId({ clientRequestId, sessionId, projectId });
  const start = await startRemoteExecution(baseUrl, apiKey, {
    projectId,
    sessionId,
    message: instruction,
    clientRequestId,
    workflowMode: engineer ? 'engineer' : 'chat',
    approvalPolicy: 'ask',
  });
  if (start.kind !== 'streaming') return reportStartRefusal(context, start, engineer, clientRequestId);

  return consumeRemoteStream(context, start.events, {
    quiet,
    asJson,
    clientRequestId,
    sessionId,
    // Recoverable = the run is still the recovery target (dropped transport, or
    // paused on an approval). Only a SEEN terminal clears the handle, so a
    // leftover entry always means "may be incomplete".
    onTerminal: async (recoverable) => {
      if (!recoverable) await clearExecutionId(clientRequestId);
    },
  });
}

export interface ConsumeOptions {
  readonly quiet: boolean;
  readonly asJson: boolean;
  readonly clientRequestId: string;
  readonly sessionId: string;
  /**
   * Called once with the terminal disposition: `recoverable` is true when the
   * run is still the recovery target (the stream dropped, or it paused on an
   * approval) and false when a terminal was SEEN (answered / errored /
   * completed-empty). Optional and side-effect-free here — the orchestrator
   * decides what to do (clear the persisted handle on a seen terminal), so this
   * consumer stays isolated to stdout/stderr for its exit-code tests.
   */
  readonly onTerminal?: (recoverable: boolean) => void | Promise<void>;
}

/**
 * Consume the event stream and return the exit code. Exported and side-effect-isolated to
 * process.stdout/stderr so the exit-code logic — the novel part — is unit-testable by feeding an
 * event sequence, without a socket.
 *
 * The service's terminal grammar: `agent-terminal` (pi.agent.invalid/failed) is a PRECURSOR, so on
 * it we stop rendering deltas but keep reading; the authoritative disposition (code, message,
 * retryable) comes from the `error` event that follows; `done` ends the turn and is always emitted
 * after an error. So "no `done`" means the TRANSPORT dropped, not that the run failed — that is
 * retryable and recoverable on the id, never reported as a hard failure.
 */
export async function consumeRemoteStream(
  context: Context,
  events: AsyncIterable<RemoteTurnEvent>,
  opts: ConsumeOptions,
): Promise<number> {
  const { style } = context;
  const progress = (text: string): void => {
    if (!opts.quiet && !opts.asJson) err(text);
  };

  let answer = '';
  let sawDone = false;
  let terminalComing = false;
  let errorEvent: Extract<RemoteTurnEvent, { type: 'error' }> | undefined;
  let approval: Extract<RemoteTurnEvent, { type: 'approval-required' }> | undefined;

  for await (const ev of events) {
    switch (ev.type) {
      case 'request-accepted':
        progress(style.dim(`Accepted (request ${opts.clientRequestId.slice(0, 8)}).\n`));
        break;
      case 'atlas-evidence':
        progress(style.dim(`Atlas: ${ev.evidence.length} grounding item(s).\n`));
        break;
      case 'atlas-no-evidence':
        progress(style.dim('Atlas: no grounding evidence for this turn.\n'));
        break;
      case 'agent-started':
        break;
      case 'response-delta':
        // Stop appending once a terminal is coming; the tail after it is not answer text.
        if (!terminalComing) {
          answer += ev.delta;
          if (!opts.asJson) out(ev.delta);
        }
        break;
      case 'approval-required':
        approval = ev;
        break;
      case 'agent-terminal':
        terminalComing = true;
        break;
      case 'agent-completed':
        break;
      case 'error':
        errorEvent = ev;
        break;
      case 'done':
        sawDone = true;
        break;
      case 'unknown':
        break;
    }
    // A non-interactive client cannot answer an approval, and the server waits for one, so stop.
    if (approval !== undefined) break;
  }

  const verdict = remoteExecVerdict({
    answer,
    sawDone,
    ...(errorEvent === undefined ? {} : { errorRetryable: errorEvent.retryable === true }),
    ...(errorEvent?.code === undefined
      ? {}
      : (() => {
          const refusal = refusalClass({ code: errorEvent.code });
          return refusal ? { errorRefusal: refusal } : {};
        })()),
    approvalRequired: approval !== undefined,
  });

  if (!opts.asJson && answer !== '' && !answer.endsWith('\n')) out('\n');

  switch (verdict.outcome) {
    case 'approval-required':
      err(`\n${style.danger('Approval required to continue.')} ` +
        `${style.dim(`${approval?.kind ?? ''} ${approval?.title ?? ''}`.trim())}\n`);
      err(style.dim('This non-interactive client cannot decide it. Decide in Apex or the web console, then:\n'));
      err(style.dim(`  eventium approvals --session ${opts.sessionId}\n`));
      err(style.dim(`  (request ${opts.clientRequestId})\n`));
      if (opts.asJson) {
        out(`${JSON.stringify({ ok: false, blocked: 'approval_required', request_id: opts.clientRequestId, session_id: opts.sessionId, kind: approval?.kind, title: approval?.title }, null, 2)}\n`);
      }
      break;
    case 'error':
      err(`\n${style.danger('Remote execution failed.')} ` +
        `${style.dim(`${errorEvent?.code ?? ''} ${errorEvent?.message ?? ''}`.trim())}\n`);
      if (opts.asJson) {
        out(`${JSON.stringify({ ok: false, request_id: opts.clientRequestId, session_id: opts.sessionId, error: { code: errorEvent?.code, message: errorEvent?.message, retryable: errorEvent?.retryable === true }, answer }, null, 2)}\n`);
      }
      break;
    case 'dropped':
      // No `done`: the transport dropped, not the run failing. Reattach on the id, don't relaunch.
      err(`\n${style.warn('The stream dropped before completion.')} ` +
        `${style.dim(`The run may still be completing on Apex — this is not a failure. Reattach on request ${opts.clientRequestId}:\n`)}`);
      err(style.dim(`  eventium approvals --session ${opts.sessionId}\n`));
      if (opts.asJson) {
        out(`${JSON.stringify({ ok: false, dropped: true, request_id: opts.clientRequestId, session_id: opts.sessionId, answer }, null, 2)}\n`);
      }
      break;
    case 'no-answer':
      err(`${style.danger('No answer')} — the turn completed but returned no text. ` +
        `${style.dim(`Exit ${EX_TEMPFAIL}: retryable.`)}\n`);
      if (opts.asJson) {
        out(`${JSON.stringify({ ok: false, request_id: opts.clientRequestId, session_id: opts.sessionId, answer }, null, 2)}\n`);
      }
      break;
    case 'answered':
      if (opts.asJson) {
        out(`${JSON.stringify({ ok: true, request_id: opts.clientRequestId, session_id: opts.sessionId, answer }, null, 2)}\n`);
      }
      break;
  }

  // A dropped stream or an approval pause leaves the run as the recovery target;
  // any other terminal was seen and is final. The orchestrator uses this to
  // decide whether to clear the persisted reattach handle.
  const recoverable = verdict.outcome === 'dropped' || verdict.outcome === 'approval-required';
  await opts.onTerminal?.(recoverable);

  return verdict.exitCode;
}

/** Resolve a `--project` id-or-name to a project id, or return an exit code on failure. */
async function resolveProject(
  context: Context,
  apiKey: string,
  baseUrl: string,
  query: string,
): Promise<string | number> {
  const { style } = context;
  const outcome: ListProjectsOutcome = await listProjects(baseUrl, apiKey);
  if (outcome.kind === 'listed') {
    const byId = outcome.projects.find((p) => p.projectId === query);
    if (byId) return byId.projectId;
    const byName = outcome.projects.filter((p) => p.name === query);
    if (byName.length === 1) return byName[0]!.projectId;
    if (byName.length > 1) {
      err(`${style.danger(`Project name "${query}" is ambiguous`)} ${style.dim(`(${byName.length} match); use the id.`)}\n`);
      return 2;
    }
    const names = outcome.projects.map((p) => p.name ?? p.projectId).join(', ');
    err(`${style.danger(`No project "${query}".`)} ${style.dim(`You have: ${names || '(none)'}.`)}\n`);
    return 2;
  }
  if (outcome.kind === 'none') {
    err(`${style.danger(`No project "${query}" — you have none.`)} ${style.dim('Use --create-project <name>.')}\n`);
    return 2;
  }
  return reportSetupRefusal(context, 'list projects', outcome);
}

/** A shared refusal reporter for the setup calls (createSession / listProjects). */
function reportSetupRefusal(
  context: Context,
  action: string,
  outcome: Exclude<CreateSessionOutcome | ListProjectsOutcome, { kind: 'created' } | { kind: 'listed' } | { kind: 'none' }>,
): number {
  const { style } = context;
  switch (outcome.kind) {
    case 'unauthenticated':
      err(`${style.danger('That credential was not accepted.')} ${style.dim(outcome.detail)}\n`);
      return 1;
    case 'entitlement':
      err(`${style.danger(`Refused: your plan does not grant remote execution (needed to ${action}).`)} ${style.dim(outcome.detail)}\n`);
      return 1;
    case 'forbidden':
      err(`${style.danger(`Refused (${action}).`)} ${style.dim(outcome.detail)}\n`);
      return 1;
    case 'invalid-request':
      err(`${style.danger(`The request to ${action} was rejected.`)} ${style.dim(outcome.detail)}\n`);
      return 2;
    case 'unreadable':
      err(`${style.danger(`The server answered but this client could not read the ${action} response.`)} ${style.dim(outcome.detail)}\n`);
      return 1;
    case 'not-served':
      err(`${style.danger(`This deployment does not serve ${action}.`)} ${style.dim(`HTTP ${outcome.status}.`)}\n`);
      return 1;
    case 'method-not-allowed':
      err(`${style.danger(`${action}: the route refused this method.`)} ${style.dim(`HTTP ${outcome.status}; a client/contract mismatch.`)}\n`);
      return 1;
    case 'unreachable':
      err(`${style.danger(`Could not reach the API to ${action}.`)} ${style.dim(outcome.detail)}\n`);
      return EX_TEMPFAIL;
  }
}

/** Report a start refusal, distinguishing the two 403 remedies (apex_workspace vs engineer-mode). */
function reportStartRefusal(
  context: Context,
  start: Exclude<RemoteTurnStart, { kind: 'streaming' }>,
  engineer: boolean,
  clientRequestId: string,
): number {
  const { style } = context;
  switch (start.kind) {
    case 'unauthenticated':
      err(`${style.danger('That credential was not accepted.')} ${style.dim(start.detail)}\n`);
      return 1;
    case 'entitlement':
    case 'forbidden': {
      err(`${style.danger('Refused: your plan was not admitted to remote execution.')} ${style.dim(start.detail)}\n`);
      // Point the operator at the right gate. This 403 is the API's entitlement check at the
      // assertion mint, reading the PLAN's capability — NOT Apex, even though Apex is where a 403
      // on the run would appear. A key scope (apex:execute) is permission to ASK; the plan decides,
      // and it is not consulted from the token on this path today.
      err(style.dim('This is the API\'s entitlement gate reading your PLAN\'s `apex_workspace` capability, not Apex — ' +
        'so if Apex logs a 401/403 for this run the cause is upstream here. Check the plan\'s capabilities; a key ' +
        'scope does not grant it.\n'));
      // The two 403s have different remedies and the second reads as the first: apex_workspace
      // missing means no Apex at all; artifact_execution missing means engineer mode specifically.
      if (engineer) {
        err(style.dim('In --engineer mode a SECOND capability also gates it — `artifact_execution` (write/engineer ' +
          'mode specifically), separate from `apex_workspace`. If a plain run would be admitted, your plan has the ' +
          'first and lacks the second — retry without --engineer to confirm.\n'));
      }
      return 1;
    }
    case 'invalid-request':
      err(`${style.danger('The request was rejected.')} ${style.dim(start.detail)}\n`);
      return 2;
    case 'not-served':
      err(`${style.danger('This deployment does not serve remote execution.')} ${style.dim(`HTTP ${start.status}.`)}\n`);
      return 1;
    case 'method-not-allowed':
      err(`${style.danger('Remote execution exists here but refused this method.')} ${style.dim(`HTTP ${start.status}; a client/contract mismatch, not a missing feature.`)}\n`);
      return 1;
    case 'stream-unavailable':
      err(`${style.danger('The server accepted the request but returned no stream.')} ${style.dim(start.detail)}\n`);
      return 1;
    case 'unreachable':
      err(`${style.danger('Could not reach the API.')} ${style.dim(`${start.detail} — request ${clientRequestId}; safe to reattach if it started.`)}\n`);
      return EX_TEMPFAIL;
  }
}
