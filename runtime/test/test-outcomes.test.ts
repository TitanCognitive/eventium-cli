/**
 * What a test run established, as opposed to what its exit code said.
 *
 * Two pairs of states are indistinguishable from an exit code alone, and
 * collapsing either one produces a confident, wrong answer:
 *
 *   failed to execute   vs  executed and reported failure
 *   every test passed   vs  no test ran
 *
 * Both collapses were live in `run_tests` until now. A missing test runner
 * reported as "Tests did not pass", which would send the agent to fix code
 * that was never tested; and a command that exits 0 having run nothing
 * reported as "Tests passed", which is how an unverified change gets called
 * verified.
 *
 * The general shape — an instrument that produced no output being read as
 * evidence about the thing it was pointed at — is the same one that cost me
 * an afternoon diagnosing a WSL "stall" that was really a command never
 * executing. Phase 7 has catalogued eight or nine instances of it across the
 * programme today.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { shellTool } from '../src/tools/shell.js';
import { classifyTestRun, runTestsTool } from '../src/tools/tests.js';
import { execute } from '../src/util/exec.js';
import type { ToolContext } from '../src/types.js';

function result(overrides: Partial<Parameters<typeof classifyTestRun>[0]> = {}) {
  return {
    code: 0,
    stdout: '1 passing',
    stderr: '',
    timedOut: false,
    cancelled: false,
    notExecutable: false,
    ...overrides,
  };
}

describe('classifyTestRun', () => {
  it('calls a genuine pass a pass', () => {
    expect(classifyTestRun(result())).toBe('passed');
    expect(classifyTestRun(result({ stdout: '', stderr: 'ok, 3 tests' }))).toBe('passed');
  });

  it('calls a real failure a failure', () => {
    expect(classifyTestRun(result({ code: 1, stdout: '1 failing' }))).toBe('failed');
  });

  // The direction that matters most: a missing runner must not look like
  // failing code.
  it('separates "the command does not exist" from "the tests failed"', () => {
    // Direct spawn: Node reports ENOENT and nothing ran.
    expect(classifyTestRun(result({ code: 127, notExecutable: true, stdout: '' }))).toBe('not_run');

    // Through a shell, the shell itself reports it, so the message is the
    // only evidence — and the command must be supplied to read it.
    expect(
      classifyTestRun(
        result({ code: 127, stdout: '', stderr: 'bash: pytest: command not found' }),
        'pytest -q',
      ),
    ).toBe('not_run');

    // cmd.exe returns 1 here, not 127 — measured, not assumed — which is also
    // the most common exit code for an ordinary test failure. So the exit
    // code alone cannot be the signal.
    expect(
      classifyTestRun(
        result({
          code: 1,
          stdout: '',
          stderr: "'vitest' is not recognized as an internal or external command,",
        }),
        'vitest run',
      ),
    ).toBe('not_run');
  });

  it('does not mistake a suite whose own output mentions "not found"', () => {
    // The dangerous direction: reading a real failure as "nothing ran" would
    // tell the agent its change is unverified when it is in fact broken.
    expect(
      classifyTestRun(
        result({ code: 1, stdout: '1 failing: expected file not found', stderr: '' }),
        'npm run test',
      ),
    ).toBe('failed');
    expect(
      classifyTestRun(
        result({ code: 1, stdout: '', stderr: 'Error: fixture.json: not found' }),
        'npm run test',
      ),
    ).toBe('failed');
  });

  it('does not mistake an ordinary failure that happens to exit 127', () => {
    expect(classifyTestRun(result({ code: 127, stdout: '5 failing', stderr: '' }), 'npm test')).toBe(
      'failed',
    );
  });

  it('will not guess without the command name', () => {
    // Without it there is no way to tell the shell naming a missing program
    // from a suite printing the same words, so it does not try.
    expect(
      classifyTestRun(result({ code: 127, stdout: '', stderr: 'bash: pytest: command not found' })),
    ).toBe('failed');
  });

  // The other direction: silence on success is not success.
  it('refuses to call a silent exit-0 a pass', () => {
    expect(classifyTestRun(result({ code: 0, stdout: '', stderr: '' }))).toBe('inconclusive');
    expect(classifyTestRun(result({ code: 0, stdout: '   \n', stderr: '  ' }))).toBe('inconclusive');
  });

  it('treats a timeout and a cancellation as not-passed', () => {
    expect(classifyTestRun(result({ timedOut: true }))).toBe('failed');
    expect(classifyTestRun(result({ cancelled: true }))).toBe('failed');
  });
});

describe('run_tests end to end', () => {
  let root: string;

  function context(): ToolContext {
    return {
      workspaceRoot: root,
      signal: new AbortController().signal,
      sessionId: 'outcomes',
      progress: () => undefined,
      audit: () => undefined,
    };
  }

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-outcomes-'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('says the command does not exist rather than that tests failed', async () => {
    const outcome = await runTestsTool.run(
      { command: 'eventium-no-such-test-runner-20261120 --run' },
      context(),
    );

    expect(outcome.detail?.outcome).toBe('not_run');
    expect(outcome.output).toContain('did NOT run');
    expect(outcome.output).toContain('says nothing about the code');
    // The old wording would have sent the agent to fix the code.
    expect(outcome.output).not.toContain('Tests did not pass.');
    // Still an error: it is not a pass.
    expect(outcome.isError).toBe(true);
  });

  it('refuses to report a silent command as a pass', async () => {
    const quiet = process.platform === 'win32' ? 'cmd /c exit 0' : 'true';
    const outcome = await runTestsTool.run({ command: quiet }, context());

    expect(outcome.detail?.outcome).toBe('inconclusive');
    expect(outcome.detail?.passed).toBe(false);
    expect(outcome.output).toContain('not clear that any test ran');
    expect(outcome.output).not.toContain('Tests passed.');
  });

  it('still reports a real pass as a pass', async () => {
    const outcome = await runTestsTool.run(
      { command: `node -e "console.log('2 passing')"` },
      context(),
    );
    expect(outcome.detail?.outcome).toBe('passed');
    expect(outcome.isError).toBeFalsy();
    expect(outcome.output).toContain('Tests passed.');
  });

  it('still reports a real failure as a failure', async () => {
    const outcome = await runTestsTool.run(
      { command: `node -e "console.error('1 failing'); process.exit(1)"` },
      context(),
    );
    expect(outcome.detail?.outcome).toBe('failed');
    expect(outcome.output).toContain('Tests did not pass.');
  });
});

describe('the shell helper underneath', () => {
  it('flags a command that could not start, separately from its exit code', async () => {
    const outcome = await execute('eventium-definitely-not-a-program-20261120', [], {
      cwd: os.tmpdir(),
      signal: new AbortController().signal,
      timeoutMs: 10_000,
    });

    expect(outcome.notExecutable).toBe(true);
    expect(outcome.code).toBe(127);
  });

  it('does not flag a program that started and failed', async () => {
    const outcome = await execute(process.execPath, ['-e', 'process.exit(3)'], {
      cwd: os.tmpdir(),
      signal: new AbortController().signal,
      timeoutMs: 10_000,
    });

    expect(outcome.notExecutable).toBe(false);
    expect(outcome.code).toBe(3);
  });
});

describe('the shell tool', () => {
  let root: string;

  function context(): ToolContext {
    return {
      workspaceRoot: root,
      signal: new AbortController().signal,
      sessionId: 'shell-outcomes',
      progress: () => undefined,
      audit: () => undefined,
    };
  }

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-shell-'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // Same collapse as run_tests had, in the tool the agent reaches for when no
  // dedicated tool fits. Reporting "does not exist" as "ran and failed" sends
  // the model to debug a program that never started.
  it('says a missing command could not be run, not that it failed', async () => {
    const outcome = await shellTool.run(
      { command: 'eventium-no-such-program-20261120 --version' },
      context(),
    );

    expect(outcome.detail?.couldNotRun).toBe(true);
    expect(outcome.output).toContain('could not be run');
    expect(outcome.output).toContain('says nothing about whether the code works');
    expect(outcome.isError).toBe(true);
  });

  it('still reports a real failure as a failure', async () => {
    const outcome = await shellTool.run(
      { command: `node -e "console.error('boom'); process.exit(2)"` },
      context(),
    );

    expect(outcome.detail?.couldNotRun).toBe(false);
    expect(outcome.detail?.exitCode).toBe(2);
    expect(outcome.output).toContain('exited 2');
    expect(outcome.isError).toBe(true);
  });

  it('still reports success as success', async () => {
    const outcome = await shellTool.run(
      { command: `node -e "console.log('fine')"` },
      context(),
    );
    expect(outcome.detail?.couldNotRun).toBe(false);
    expect(outcome.isError).toBeFalsy();
    expect(outcome.output).toContain('fine');
  });
});
