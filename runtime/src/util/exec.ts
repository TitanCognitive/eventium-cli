/**
 * Bounded child-process execution.
 *
 * Properties that matter for an agent runtime:
 *
 *  - **no shell by default.** `spawn` with an argv array, so a path containing
 *    a space or a `;` is an argument rather than a second command. The `shell`
 *    tool opts in deliberately, and the permission engine gates it.
 *  - **a timeout is not a verdict.** On timeout we kill the tree and report
 *    `timedOut: true` with whatever output arrived, instead of reporting
 *    "failed" and letting the caller conclude the command is broken.
 *  - **bounded output.** A runaway build log cannot exhaust memory or the
 *    model's context; output is capped and the truncation is stated.
 */

import { spawn } from 'node:child_process';

export interface ExecOptions {
  cwd: string;
  signal: AbortSignal;
  timeoutMs?: number;
  /** Run through the platform shell. Only the `shell` tool sets this. */
  useShell?: boolean;
  env?: Record<string, string | undefined>;
  maxOutputBytes?: number;
}

export interface ExecResult {
  code: number | null;
  signalName: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  durationMs: number;
  /**
   * The command could not be started at all -- no such executable.
   *
   * Distinct from a non-zero exit, and the distinction is load-bearing: a
   * command that FAILED TO EXECUTE and a command that EXECUTED AND REPORTED
   * FAILURE are indistinguishable from the exit code alone, and treating them
   * alike makes a missing tool look like a failing one.
   */
  notExecutable: boolean;
  /**
   * The command was refused BEFORE spawning for a reason the environment
   * guarantees, so nothing ran — distinct from {@link notExecutable} (the
   * executable was missing) and from a non-zero exit (it ran and failed).
   * Currently the one case is a shell command whose working directory is a
   * Windows UNC path, which cmd.exe silently relocates to the Windows
   * directory (see {@link shellCwdWouldRelocate}); the command was never
   * attempted, on purpose, because running it would have run it in the wrong
   * directory and still exited 0.
   */
  preflightRefusedReason?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 200_000;

/**
 * Whether running a command THROUGH THE SHELL with this working directory
 * would silently land in the wrong place.
 *
 * Measured, both directions, on `\\wsl$\...`:
 *  - `spawn(cmd, { shell: true, cwd: <UNC> })` on Windows → cmd.exe prints
 *    "UNC paths are not supported. Defaulting to Windows directory", runs in
 *    `C:\Windows`, and **still exits 0**. The relocation is not an error, so
 *    the runtime gets no signal; a build or test invoked there runs against
 *    the wrong tree with relative paths resolving under `C:\Windows`.
 *  - `spawn(exe, args, { shell: false, cwd: <UNC> })` honours the UNC cwd
 *    exactly, so the git/test/file tools (direct argv spawn) are unaffected.
 *
 * So the hazard is exactly `win32 + shell + UNC cwd`. A UNC path on Windows
 * begins with two path separators (`\\wsl$\...`, `\\server\share`, or the
 * `//` form). Pure and platform-parameterised so it unit-tests on any OS.
 *
 * Future enhancement (deliberately not taken here): cmd.exe's own `pushd`
 * maps a UNC path to a temporary drive letter, so the shell COULD be made to
 * work by wrapping the command in `pushd <UNC> && (<cmd>) & popd`. That means
 * rewriting the user's command string around `&`/quoting and unmapping the
 * drive on timeout/kill — more surface than a refusal is worth for now.
 */
export function shellCwdWouldRelocate(
  platform: NodeJS.Platform,
  useShell: boolean,
  cwd: string,
): boolean {
  if (platform !== 'win32') return false;
  if (!useShell) return false;
  return /^[\\/]{2}/.test(cwd);
}

/** The honest refusal text when {@link shellCwdWouldRelocate} is true. */
export const UNC_SHELL_CWD_MESSAGE =
  'This command was not run. Its working directory is a Windows UNC path ' +
  '(e.g. \\\\wsl$\\... or \\\\server\\share), and a command run through the ' +
  'shell goes through cmd.exe, which cannot use a UNC path as its working ' +
  'directory: it silently relocates to the Windows directory (typically ' +
  'C:\\Windows) and still exits 0. Running the command there would execute it ' +
  'in the wrong place, with relative paths resolving against C:\\Windows, so ' +
  'it was refused rather than run silently. Workarounds: run the Eventium CLI ' +
  'inside WSL (no cmd.exe relocation there), or map the share to a drive ' +
  'letter (net use / pushd) and open the project from that drive. The file, ' +
  'git, search and test tools are unaffected and work normally here.';

/**
 * Environment variables stripped from every child process.
 *
 * The agent's own credentials have no business reaching a build script, and a
 * leaked token in a CI log is the sort of failure that is discovered much later
 * by someone else.
 */
const STRIPPED_ENV_KEYS = [
  'EVENTIUM_API_KEY',
  'EVENTIUM_ACCESS_TOKEN',
  'EVENTIUM_REFRESH_TOKEN',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
];

export function childEnvironment(extra?: Record<string, string | undefined>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_KEYS.includes(key)) continue;
    base[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return base;
}

export async function execute(
  command: string,
  args: readonly string[],
  options: ExecOptions,
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const startedAt = Date.now();

  // CHECKED BEFORE SPAWNING, and that placement is the point.
  //
  // An already-aborted signal emits no further `abort` event, so the listener
  // added below never fires: the child would spawn, run to completion and
  // never be killed. The other two sites with this hole could be fixed by
  // firing the handler late, but not this one -- `killTree` cannot un-run a
  // destructive command that has already started, so a cancelled command must
  // never be spawned at all.
  //
  // `cancelled: true` with a null code, matching what the abort path produces,
  // so a caller cannot tell "cancelled before starting" from "cancelled while
  // running" by accident -- both are cancellations and neither is a failure.
  if (options.signal.aborted) {
    return {
      code: null,
      signalName: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      cancelled: true,
      truncated: false,
      notExecutable: false,
      durationMs: Date.now() - startedAt,
    };
  }

  // REFUSED BEFORE SPAWNING, for the same reason the aborted check is here: a
  // shell command on a Windows UNC working directory would silently run in
  // C:\Windows (measured, exit 0 and all), so there is no safe way to "just
  // try it" -- the only honest move is to not spawn and say why.
  if (shellCwdWouldRelocate(process.platform, options.useShell === true, options.cwd)) {
    return {
      code: null,
      signalName: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      cancelled: false,
      truncated: false,
      notExecutable: false,
      preflightRefusedReason: UNC_SHELL_CWD_MESSAGE,
      durationMs: Date.now() - startedAt,
    };
  }

  return new Promise<ExecResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let notExecutable = false;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: childEnvironment(options.env),
      shell: options.useShell === true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const append = (target: 'out' | 'err', chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      if (target === 'out') {
        if (stdout.length >= maxOutputBytes) {
          truncated = true;
          return;
        }
        stdout += text.slice(0, maxOutputBytes - stdout.length);
        if (stdout.length >= maxOutputBytes) truncated = true;
      } else {
        if (stderr.length >= maxOutputBytes) {
          truncated = true;
          return;
        }
        stderr += text.slice(0, maxOutputBytes - stderr.length);
        if (stderr.length >= maxOutputBytes) truncated = true;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => append('out', chunk));
    child.stderr?.on('data', (chunk: Buffer) => append('err', chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    const onAbort = (): void => {
      cancelled = true;
      killTree(child.pid);
    };
    options.signal.addEventListener('abort', onAbort, { once: true });

    const settle = (code: number | null, signalName: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      resolve({
        code,
        signalName,
        stdout,
        stderr,
        timedOut,
        cancelled,
        truncated,
        notExecutable,
        durationMs: Date.now() - startedAt,
      });
    };

    child.on('error', (error: NodeJS.ErrnoException) => {
      // ENOENT here means the executable itself was never found, so nothing
      // ran. That is a different fact from any exit code the caller might
      // otherwise infer from, and it is recorded rather than inferred.
      if (error.code === 'ENOENT') notExecutable = true;
      stderr += `${stderr === '' ? '' : '\n'}${error.code === 'ENOENT' ? `${command}: command not found` : error.message}`;
      settle(error.code === 'ENOENT' ? 127 : 1, null);
    });

    child.on('close', (code, signalName) => settle(code, signalName));
  });
}

/**
 * Kill a process and its descendants.
 *
 * On Windows a plain `kill` leaves grandchildren running — a `npm test` that
 * spawned a test runner keeps the port bound and the next run fails
 * mysteriously. `taskkill /T` is the only reliable tree kill there.
 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      /* best effort */
    }
    return;
  }
  try {
    // Negative pid targets the process group when the child leads one;
    // fall back to the pid itself.
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Format an {@link ExecResult} for the model: honest about why it ended. */
export function formatExecResult(result: ExecResult, label: string, command?: string): string {
  const parts: string[] = [];
  if (result.preflightRefusedReason) {
    // Self-contained and already names the cause and the fix; nothing ran, so
    // there is no exit code or output to add below.
    return `${label}: ${result.preflightRefusedReason}`;
  }
  if (result.notExecutable || isShellNotFound(result, command)) {
    parts.push(
      `${label} could not be run: the command does not exist on this system. ` +
        'Nothing was executed, so this says nothing about whether the code works.',
    );
  } else if (result.cancelled) {
    parts.push(`${label} was cancelled after ${result.durationMs} ms.`);
  } else if (result.timedOut) {
    parts.push(
      `${label} did not finish within the timeout and was killed after ${result.durationMs} ms. ` +
        'The output below is partial; this is not evidence that the command fails.',
    );
  } else {
    parts.push(`${label} exited ${result.code} after ${result.durationMs} ms.`);
  }

  if (result.stdout.trim() !== '') parts.push(`stdout:\n${result.stdout.trimEnd()}`);
  if (result.stderr.trim() !== '') parts.push(`stderr:\n${result.stderr.trimEnd()}`);
  if (result.stdout.trim() === '' && result.stderr.trim() === '') parts.push('(no output)');
  if (result.truncated) parts.push('[output truncated]');

  return parts.join('\n\n');
}


/**
 * Whether a shell reported "the program does not exist" rather than the
 * program running and failing.
 *
 * When a command runs through a shell, Node spawns the *shell* successfully,
 * so `notExecutable` is false and the shell's own message is the only
 * evidence. The exit code is not usable on its own: POSIX shells use 127, but
 * **cmd.exe returns 1** — measured, not assumed — which is also the most
 * common exit code for an ordinary test failure.
 *
 * So the message is matched, and it must name the command. Matching bare
 * "not found" anywhere in stderr would misread a suite whose own output says
 * "expected file not found" as a missing runner, turning a real failure into
 * "nothing ran" — the more dangerous direction of the two.
 */
export function isShellNotFound(result: ExecResult, command?: string): boolean {
  if (result.code === 0) return false;

  const program = (command ?? '').trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, '') ?? '';
  if (program === '') return false;

  const escaped = program.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    // cmd.exe: 'foo' is not recognized as an internal or external command
    new RegExp(`['"\`]?${escaped}['"\`]?\\s+is not recognized`, 'i'),
    // bash: foo: command not found
    new RegExp(`${escaped}:\\s*command not found`, 'i'),
    // dash/sh: sh: 1: foo: not found
    new RegExp(`${escaped}:\\s*not found`, 'i'),
    // Node's own ENOENT wording, from the direct-spawn path.
    new RegExp(`${escaped}:\\s*command not found`, 'i'),
  ];

  return patterns.some((pattern) => pattern.test(result.stderr));
}
