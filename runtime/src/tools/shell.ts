/**
 * Local terminal execution.
 *
 * This is the highest-risk tool in the runtime, so the conservative choices are
 * deliberate: the working directory is confined to the workspace, agent
 * credentials are stripped from the child environment, output is bounded, and
 * every call is `risk: 'exec'` — which no permission mode allows without either
 * an explicit rule or a human answer.
 */

import type { Tool, ToolResult } from '../types.js';
import { execute, formatExecResult, isShellNotFound } from '../util/exec.js';
import { resolveInWorkspace } from '../workspace/paths.js';

const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 120_000;

export const shellTool: Tool = {
  name: 'shell',
  description:
    'Run a shell command in the workspace. Use it for builds, package managers, linters and one-off ' +
    'inspection. Prefer the dedicated file, search, git and test tools where one fits: they are faster, ' +
    'structured, and do not need a permission prompt for reads. Interactive commands will hang and be ' +
    'killed — pass non-interactive flags.',
  risk: 'exec',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line to run.' },
      cwd: { type: 'string', description: 'Workspace-relative working directory. Defaults to the workspace root.' },
      timeout_ms: {
        type: 'integer',
        description: `Milliseconds before the command is killed. Defaults to ${DEFAULT_TIMEOUT_MS}, maximum ${MAX_TIMEOUT_MS}.`,
      },
    },
    required: ['command'],
  },
  describe(input) {
    const command = String(input.command ?? '');
    const cwd = input.cwd ? ` in ${String(input.cwd)}` : '';
    return `run \`${command.length > 160 ? `${command.slice(0, 157)}…` : command}\`${cwd}`;
  },
  async run(input, ctx): Promise<ToolResult> {
    const command = String(input.command ?? '').trim();
    if (command === '') {
      return { output: 'No command supplied.', isError: true };
    }

    const cwd = resolveInWorkspace(ctx.workspaceRoot, String(input.cwd ?? '.'));
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Number(input.timeout_ms ?? DEFAULT_TIMEOUT_MS)));

    ctx.progress(`running: ${command}`);
    const result = await execute(command, [], {
      cwd: cwd.absolute,
      signal: ctx.signal,
      timeoutMs,
      useShell: true,
    });

    ctx.audit('shell.run', {
      command,
      cwd: cwd.relative,
      exitCode: result.code,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
    });

    // "The command does not exist" and "the command ran and failed" are
    // different facts, and the exit code alone cannot tell them apart -- a
    // POSIX shell says 127, cmd.exe says 1, which is also the commonest exit
    // code for an ordinary failure. Reporting the first as the second sends
    // the model to debug a program that never ran.
    const couldNotRun =
      result.preflightRefusedReason !== undefined ||
      result.notExecutable ||
      isShellNotFound(result, command);

    return {
      output: formatExecResult(result, 'Command', command),
      // A timeout is reported as an error so the model does not treat partial
      // output as a successful run, but the text above says plainly that it is
      // not evidence the command fails.
      isError:
        couldNotRun ||
        result.cancelled ||
        result.timedOut ||
        (result.code !== 0 && result.code !== null),
      detail: {
        couldNotRun,
        exitCode: result.code,
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    };
  },
};
