/**
 * `eventium` — the CLI entry point.
 *
 * Dispatch only. Each command lives in its own module so that adding one does
 * not mean editing a switch that everything else also depends on, and so that
 * each can be tested without spawning a process.
 */

import { EventiumRuntimeError, quotaAdvice, refusalClass } from '@eventium/agent-runtime';

import { authorizationAdvice } from './advice.js';
import { flagBoolean, parseArgs, type ParsedArgs } from './args.js';
import { PERMISSION_MODES, isPermissionMode } from './config.js';
import { createContext, type Context } from './context.js';
import { exitCodeForRefusal } from './exit-codes.js';
import { BUILD_ID } from './identity.js';
import { Style, detectColour } from './ui/terminal.js';

import { runAgents } from './commands/agents.js';
import { runApprovals } from './commands/approvals.js';
import { runCancel } from './commands/cancel.js';
import { runEvents } from './commands/events.js';
import { runReattach } from './commands/reattach.js';
import { runProjects } from './commands/projects.js';
import { runWorkspaces } from './commands/workspaces.js';
import { runChat } from './commands/chat.js';
import { runConfig } from './commands/config.js';
import { runDoctor } from './commands/doctor.js';
import { runExec } from './commands/exec.js';
import { runInit } from './commands/init.js';
import { runLogin } from './commands/login.js';
import { runLogout } from './commands/logout.js';
import { runMcp } from './commands/mcp.js';
import { runMemory } from './commands/memory.js';
import { runRegenerate } from './commands/regenerate.js';
import { runResume } from './commands/resume.js';
import { runReview } from './commands/review.js';
import { runSessions } from './commands/sessions.js';
import { runCompact } from './commands/compact.js';
import { runFeedback } from './commands/feedback.js';
import { runUndo } from './commands/undo.js';
import { helpText } from './commands/help.js';
import { memoryActionWords, resolveMemoryAction } from './commands/memory-actions.js';

/**
 * The published bundle is built with whitespace minification, which is the only
 * esbuild option that strips comments and so the only one that keeps
 * development notes out of a published package. It costs newlines, which is
 * what raw stack traces count, so enable the source map the package ships.
 *
 * The map carries mappings and no source text, so this restores `file:line`
 * without re-exposing the TypeScript that `sourcesContent = false` removed.
 */
process.setSourceMapsEnabled(true);

export type CommandHandler = (context: Context, args: ParsedArgs) => Promise<number>;

const COMMANDS: Record<string, CommandHandler> = {
  agents: runAgents,
  config: runConfig,
  doctor: runDoctor,
  exec: runExec,
  init: runInit,
  login: runLogin,
  logout: runLogout,
  mcp: runMcp,
  memory: runMemory,
  resume: runResume,
  regenerate: runRegenerate,
  review: runReview,
  sessions: runSessions,
  undo: runUndo,
  compact: runCompact,
  feedback: runFeedback,
  projects: runProjects,
  approvals: runApprovals,
  cancel: runCancel,
  events: runEvents,
  reattach: runReattach,
  workspaces: runWorkspaces,
};

export async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);

  // `--version` and `--help` answer before anything else is loaded, so they
  // work even when the config or the credential store is broken.
  if (flagBoolean(args, 'version', 'v') && args.command === '') {
    process.stdout.write(`${BUILD_ID}\n`);
    return 0;
  }

  const wantsHelp = flagBoolean(args, 'help', 'h') === true;
  if (args.command === 'help' || (wantsHelp && args.command === '')) {
    const style = new Style(detectColour());
    process.stdout.write(helpText(style, args.positionals[0]));
    return 0;
  }

  // A PERMISSION MODE IS NOT GUESSED AT. The flag had no validation, so
  // `--permission-mode bogus` passed straight through and became the active
  // mode -- measured, exit 0, with `permission mode  bogus` in the output.
  //
  // The engine fails safe (an unrecognised mode asks rather than allows, so
  // this was never an escalation), but a stated intent was being discarded
  // in silence: `--permission-mode deney` in CI turns deny-everything into
  // ask-everything, and an unanswerable prompt is not the same policy as a
  // refusal.
  //
  // Refused here rather than warned, because the user is right there and a
  // typo on a security control should stop rather than proceed under
  // something else. Checked before the context is built so it reports even
  // when the endpoint or credential store is broken.
  const declaredMode = args.flags.get('permission-mode');
  if (typeof declaredMode === 'string' && !isPermissionMode(declaredMode)) {
    process.stderr.write(
      `eventium: unknown permission mode ‘${declaredMode}’.\n` +
        `  Expected one of: ${PERMISSION_MODES.join(', ')}\n`,
    );
    return 2;
  }

  // A COST BOUND IS NOT GUESSED AT EITHER. `--max-steps` bounds how many
  // paid model calls one command may make. Any finite number used to pass:
  // `--max-steps=0` and `--max-steps=` ran no call and recorded "complete",
  // `2.5` ran three, and `-1` (which parses as the flag with no value) or
  // `lots` were dropped in silence, so the default of 40 applied: more than
  // the developer asked for, which is the direction that costs money.
  const declaredSteps = args.flags.get('max-steps');
  if (declaredSteps !== undefined && !isStepCount(declaredSteps)) {
    const given = typeof declaredSteps === 'string' ? `, not \u2018${declaredSteps}\u2019` : ', and none was given';
    process.stderr.write(
      `eventium: --max-steps expects a whole number of at least 1${given}.\n` +
        '  Each step is one model call, so this bounds how many model calls one command can make.\n',
    );
    return 2;
  }

  let context: Context;
  try {
    context = await createContext({ overrides: overridesFrom(args) });
  } catch (error) {
    return reportStartupFailure(error);
  }

  if (wantsHelp && args.command !== '') {
    // `--help` used to answer identically for a real action and a made-up one:
    // `memory store --help` printed the same text as `memory remember --help`,
    // and `store` does not exist. So help could not tell anyone whether an
    // action was real. An unknown memory action is refused here as it is
    // without `--help`.
    const word = args.positionals[0];
    if (args.command === 'memory' && word !== undefined && resolveMemoryAction(word) === undefined) {
      context.write(
        `${context.style.danger(`Unknown action ‘${word}’.`)} ${context.style.dim(
          `Try ${memoryActionWords().join(', ')}.`,
        )}\n`,
      );
      return 2;
    }
    context.write(helpText(context.style, args.command));
    return 0;
  }

  // No command means the interactive agent, which is what a developer typing
  // `eventium` in a repository almost always wants.
  const handler = args.command === '' ? runChat : COMMANDS[args.command];

  if (!handler) {
    context.write(
      `${context.style.danger('Unknown command')} ${context.style.bold(args.command)}\n\n`,
    );
    context.write(helpText(context.style));
    return 2;
  }

  try {
    return await handler(context, args);
  } catch (error) {
    return reportFailure(context, error);
  }
}

/**
 * Global flags that override configured values.
 *
 * Exported because `--max-steps` is a COST bound, not a preference: it decides
 * how many gateway requests one `exec` may issue, and the default is 40. Its
 * parsing was pinned; that the parsed number reached the loop was not, so the
 * claim "this command costs N requests" rested on reading two files rather
 * than on a test. See `cli/test/step-bound.test.ts`.
 */
export function overridesFrom(args: ParsedArgs): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  const model = args.flags.get('model');
  if (typeof model === 'string') overrides.model = model;
  const baseUrl = args.flags.get('base-url');
  if (typeof baseUrl === 'string') overrides.baseUrl = baseUrl;
  const mode = args.flags.get('permission-mode');
  if (typeof mode === 'string') overrides.permissionMode = mode;
  // NOTE: validated in `main`, before the context is built, so the error can
  // be reported without a configured endpoint or credential store.
  const workspaceId = args.flags.get('workspace-id');
  if (typeof workspaceId === 'string') overrides.workspaceId = workspaceId;
  const projectId = args.flags.get('project-id');
  if (typeof projectId === 'string') overrides.projectId = projectId;
  if (args.flags.get('allow-insecure-loopback') === true) overrides.allowInsecureLoopback = true;
  if (args.flags.get('diff') === true) overrides.showDiffs = true;
  if (args.flags.get('ascii') === true) overrides.ascii = true;
  const maxSteps = args.flags.get('max-steps');
  if (isStepCount(maxSteps)) overrides.maxSteps = Number(maxSteps);
  return overrides;
}

/** A `--max-steps` value the CLI accepts: a whole number of at least one. */
export function isStepCount(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value.trim());
}

/**
 * A failure before the context exists — a malformed base URL, usually. There
 * is no renderer yet, so this writes plainly.
 */
function reportStartupFailure(error: unknown): number {
  const style = new Style(detectColour(process.stderr));
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${style.danger('Error')} ${message}\n`);
  if (error instanceof EventiumRuntimeError && error.code === 'INSECURE_BASE_URL') {
    process.stderr.write(
      style.dim('Set EVENTIUM_BASE_URL to an https endpoint, or pass --allow-insecure-loopback.\n'),
    );
  }
  return 1;
}

function reportFailure(context: Context, error: unknown): number {
  const { style } = context;

  if (error instanceof EventiumRuntimeError) {
    process.stderr.write(`${style.danger('Error')} ${error.describeForUser()}\n`);

    const advice = quotaAdvice(error);
    if (advice) process.stderr.write(`${style.dim(advice)}\n`);

    // The sign-in hints live in `advice.ts` with the rest, keyed on the codes
    // the runtime actually produces, and are printed by the single
    // authorizationAdvice call below. They were here, keyed on a code this
    // path alone produces, which is how the server's 401 came to have no
    // advice at all: this block never sees an error raised inside a run.
    if (error.code === 'ENTITLEMENT_REQUIRED' || error.code === 'SCOPE_DENIED') {
      process.stderr.write(
        style.dim('This account is not entitled to that. Check your plan in the Developer Portal.\n'),
      );
    }

    const authzAdvice = authorizationAdvice(error.code);
    if (authzAdvice) process.stderr.write(style.dim(authzAdvice));

    // 77, 80 or 81 for a refusal a script must act on differently (exit-codes.ts).
    const refused = exitCodeForRefusal(refusalClass(error));
    if (refused !== undefined) return refused;
    return error.retryable ? 75 : 1; // 75 = EX_TEMPFAIL, so CI can tell them apart
  }

  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${style.danger('Error')} ${message}\n`);
  if (process.env.EVENTIUM_DEBUG === '1' && error instanceof Error && error.stack) {
    process.stderr.write(style.dim(`${error.stack}\n`));
  } else {
    process.stderr.write(style.dim('Set EVENTIUM_DEBUG=1 for a stack trace.\n'));
  }
  return 1;
}

// Only run when invoked as a program, so the module can be imported by tests.
const invokedDirectly =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('main.js') ||
    process.argv[1].endsWith('main.ts') ||
    process.argv[1].endsWith('eventium'));

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
