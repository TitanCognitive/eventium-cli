/**
 * A shell command on a Windows UNC working directory is refused, not run.
 *
 * Measured hazard (reproduced on `\\wsl$\...`): `spawn(cmd, { shell: true,
 * cwd: <UNC> })` on Windows relocates to `C:\Windows` and STILL EXITS 0 — so a
 * build or test invoked from a `\\wsl$\` project (a plain Windows editor opening
 * a WSL folder without Remote-WSL) silently runs against the wrong tree. A
 * direct argv spawn (`shell: false`, how the git/test/file tools run) honours
 * the UNC cwd, so the hazard is exactly `win32 + shell + UNC cwd`.
 *
 * The decision is a pure, platform-parameterised function so this is
 * deterministic on any CI OS; the `execute()` integration is gated to run
 * where it can actually spawn cmd.exe and skipped (not failed) elsewhere.
 */
import { describe, expect, it } from 'vitest';

import {
  execute,
  formatExecResult,
  shellCwdWouldRelocate,
  UNC_SHELL_CWD_MESSAGE,
  type ExecResult,
} from '../src/util/exec.js';

describe('shellCwdWouldRelocate', () => {
  it('is true only for win32 + shell + a UNC cwd', () => {
    expect(shellCwdWouldRelocate('win32', true, '\\\\wsl$\\Ubuntu\\home\\me\\proj')).toBe(true);
    expect(shellCwdWouldRelocate('win32', true, '\\\\server\\share\\proj')).toBe(true);
    // The `//` spelling is still a UNC path.
    expect(shellCwdWouldRelocate('win32', true, '//wsl$/Ubuntu/home/me/proj')).toBe(true);
  });

  it('is false for the direct-spawn path, which honours a UNC cwd (measured)', () => {
    expect(shellCwdWouldRelocate('win32', false, '\\\\wsl$\\Ubuntu\\home\\me\\proj')).toBe(false);
  });

  it('is false off Windows — only cmd.exe relocates', () => {
    expect(shellCwdWouldRelocate('linux', true, '//wsl$/Ubuntu/home/me/proj')).toBe(false);
    expect(shellCwdWouldRelocate('darwin', true, '//server/share/proj')).toBe(false);
  });

  it('is false for an ordinary drive path, and for a single-separator path', () => {
    expect(shellCwdWouldRelocate('win32', true, 'C:\\Users\\me\\proj')).toBe(false);
    expect(shellCwdWouldRelocate('win32', true, 'C:/Users/me/proj')).toBe(false);
    // One leading separator is drive-relative, not UNC.
    expect(shellCwdWouldRelocate('win32', true, '\\proj')).toBe(false);
  });
});

describe('formatExecResult renders a preflight refusal honestly', () => {
  const refused: ExecResult = {
    code: null,
    signalName: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    cancelled: false,
    truncated: false,
    notExecutable: false,
    preflightRefusedReason: UNC_SHELL_CWD_MESSAGE,
    durationMs: 0,
  };

  it('shows the reason and never claims an exit code or success', () => {
    const text = formatExecResult(refused, 'Command', 'npm run build');
    expect(text).toContain(UNC_SHELL_CWD_MESSAGE);
    expect(text).toContain('was not run');
    // It must not read as a run that happened: no "exited", no exit code.
    expect(text).not.toContain('exited');
  });
});

describe('execute() refuses a shell command on a UNC cwd', () => {
  // Runs where it can actually spawn cmd.exe; skipped (not failed) elsewhere.
  it.runIf(process.platform === 'win32')(
    'returns a preflight refusal and spawns nothing',
    async () => {
      const result = await execute('echo should-not-run', [], {
        cwd: '\\\\server\\share\\project-that-need-not-exist',
        signal: new AbortController().signal,
        useShell: true,
      });

      expect(result.preflightRefusedReason).toBe(UNC_SHELL_CWD_MESSAGE);
      expect(result.code).toBeNull();
      expect(result.notExecutable).toBe(false);
      expect(result.cancelled).toBe(false);
      // Nothing ran: no stdout from the echo, no C:\Windows relocation warning.
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
    },
  );
});
