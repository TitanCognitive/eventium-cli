/**
 * Project-type detection and test execution.
 *
 * Detection exists so the agent does not guess a command, run the wrong thing
 * and report a failure that belongs to its own guess. Everything detected is
 * reported with the evidence that produced it (the manifest it was read from),
 * and when nothing is detected the tool says so rather than defaulting to
 * `npm test` in a Python repository.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { Tool, ToolContext, ToolResult } from '../types.js';
import { execute, formatExecResult, isShellNotFound, type ExecResult } from '../util/exec.js';

export interface ProjectKind {
  id: string;
  label: string;
  /** Which file proved it. */
  evidence: string;
  testCommand?: string;
  lintCommand?: string;
  buildCommand?: string;
}

async function readJson(absolute: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await fs.readFile(absolute, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function exists(absolute: string): Promise<boolean> {
  try {
    await fs.access(absolute);
    return true;
  } catch {
    return false;
  }
}

/**
 * Identify the project(s) in a workspace root.
 *
 * Returns every match, not the first: a repository with a `package.json` and a
 * `pyproject.toml` has both, and pretending otherwise is how an agent ends up
 * running half a test suite and declaring the change verified.
 */
export async function detectProjects(root: string): Promise<ProjectKind[]> {
  const found: ProjectKind[] = [];

  const packageJsonPath = path.join(root, 'package.json');
  if (await exists(packageJsonPath)) {
    const manifest = await readJson(packageJsonPath);
    const scripts = (manifest?.scripts ?? {}) as Record<string, unknown>;
    const runner = await detectNodeRunner(root);
    const kind: ProjectKind = {
      id: 'node',
      label: 'Node.js',
      evidence: 'package.json',
    };
    if (typeof scripts.test === 'string') kind.testCommand = `${runner} run test`;
    if (typeof scripts.lint === 'string') kind.lintCommand = `${runner} run lint`;
    if (typeof scripts.build === 'string') kind.buildCommand = `${runner} run build`;
    found.push(kind);
  }

  if ((await exists(path.join(root, 'pyproject.toml'))) || (await exists(path.join(root, 'setup.cfg')))) {
    found.push({
      id: 'python',
      label: 'Python',
      evidence: (await exists(path.join(root, 'pyproject.toml'))) ? 'pyproject.toml' : 'setup.cfg',
      testCommand: 'python -m pytest -q',
    });
  } else if (
    (await exists(path.join(root, 'requirements.txt'))) &&
    (await exists(path.join(root, 'tests')))
  ) {
    found.push({
      id: 'python',
      label: 'Python',
      evidence: 'requirements.txt + tests/',
      testCommand: 'python -m pytest -q',
    });
  }

  if (await exists(path.join(root, 'Cargo.toml'))) {
    found.push({
      id: 'rust',
      label: 'Rust',
      evidence: 'Cargo.toml',
      testCommand: 'cargo test',
      buildCommand: 'cargo build',
    });
  }

  if (await exists(path.join(root, 'go.mod'))) {
    found.push({
      id: 'go',
      label: 'Go',
      evidence: 'go.mod',
      testCommand: 'go test ./...',
      buildCommand: 'go build ./...',
    });
  }

  if (await exists(path.join(root, 'pom.xml'))) {
    found.push({ id: 'maven', label: 'Java (Maven)', evidence: 'pom.xml', testCommand: 'mvn -q test' });
  } else if (
    (await exists(path.join(root, 'build.gradle'))) ||
    (await exists(path.join(root, 'build.gradle.kts')))
  ) {
    found.push({
      id: 'gradle',
      label: 'Java/Kotlin (Gradle)',
      evidence: 'build.gradle',
      testCommand: process.platform === 'win32' ? 'gradlew.bat test' : './gradlew test',
    });
  }

  if (await exists(path.join(root, 'composer.json'))) {
    found.push({ id: 'php', label: 'PHP', evidence: 'composer.json', testCommand: 'composer test' });
  }

  const csproj = await findFirstByExtension(root, ['.csproj', '.sln', '.fsproj']);
  if (csproj) {
    found.push({ id: 'dotnet', label: '.NET', evidence: csproj, testCommand: 'dotnet test' });
  }

  if (await exists(path.join(root, 'Package.swift'))) {
    found.push({ id: 'swift', label: 'Swift', evidence: 'Package.swift', testCommand: 'swift test' });
  }

  if ((await exists(path.join(root, 'CMakeLists.txt'))) || (await exists(path.join(root, 'Makefile')))) {
    found.push({
      id: 'native',
      label: 'C/C++',
      evidence: (await exists(path.join(root, 'CMakeLists.txt'))) ? 'CMakeLists.txt' : 'Makefile',
      buildCommand: (await exists(path.join(root, 'Makefile'))) ? 'make' : 'cmake --build build',
    });
  }

  return found;
}

async function detectNodeRunner(root: string): Promise<string> {
  if (await exists(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (await exists(path.join(root, 'yarn.lock'))) return 'yarn';
  if (await exists(path.join(root, 'bun.lockb'))) return 'bun';
  return 'npm';
}

async function findFirstByExtension(root: string, extensions: readonly string[]): Promise<string | null> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (extensions.some((extension) => entry.name.toLowerCase().endsWith(extension))) return entry.name;
    }
  } catch {
    /* unreadable root */
  }
  return null;
}

const DEFAULT_TEST_TIMEOUT_MS = 600_000;

/**
 * What a test run actually established.
 *
 * Four outcomes rather than two, because the two-way split hides the cases
 * that matter most. A command that *failed to execute* and a command that
 * *executed and reported failure* are indistinguishable from an exit code
 * alone, and so are "every test passed" and "no test ran".
 *
 * - `not_run` — the command does not exist. Reporting this as a failure sends
 *   the agent to fix code that was never tested.
 * - `inconclusive` — exited 0 and printed nothing at all. A runner that ran no
 *   tests also exits 0, and "0 tests passed" is not "the code works".
 * - `failed` — it ran and reported failure. The useful signal.
 * - `passed` — it ran, exited 0, and said something about it.
 */
export type TestOutcome = 'passed' | 'failed' | 'not_run' | 'inconclusive';

export const TEST_OUTCOME_HEADLINE: Record<TestOutcome, string> = {
  passed: 'Tests passed.',
  failed: 'Tests did not pass.',
  not_run:
    'The tests did NOT run: the test command does not exist on this system. This is not a ' +
    'test failure and says nothing about the code — find the right command.',
  inconclusive:
    'The test command exited successfully but produced no output at all, so it is not clear ' +
    'that any test ran. Do not treat this as a pass — check that the command runs the suite.',
};

export function classifyTestRun(
  result: {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    cancelled: boolean;
    notExecutable: boolean;
  },
  command?: string,
): TestOutcome {
  if (result.notExecutable || isShellNotFound(result as ExecResult, command)) return 'not_run';
  if (result.timedOut || result.cancelled) return 'failed';
  if (result.code !== 0) return 'failed';
  // Exited 0. A suite that printed nothing on either stream almost certainly
  // ran nothing: every common runner reports a count.
  if (result.stdout.trim() === '' && result.stderr.trim() === '') return 'inconclusive';
  return 'passed';
}

export const detectProjectTool: Tool = {
  name: 'detect_project',
  description:
    'Identify the project types in the workspace and the test, lint and build commands each one implies, ' +
    'with the manifest file that proved it. Use this before running tests so you run the right suite.',
  risk: 'read',
  inputSchema: { type: 'object', properties: {} },
  describe() {
    return 'detect project type';
  },
  async run(_input, ctx): Promise<ToolResult> {
    const projects = await detectProjects(ctx.workspaceRoot);
    if (projects.length === 0) {
      return {
        output:
          'No recognised project manifest in the workspace root. There may still be a build system in a ' +
          'subdirectory — look for package.json, pyproject.toml, Cargo.toml, go.mod or a Makefile.',
      };
    }

    const lines = projects.map((project) => {
      const commands = [
        project.testCommand ? `test: ${project.testCommand}` : null,
        project.lintCommand ? `lint: ${project.lintCommand}` : null,
        project.buildCommand ? `build: ${project.buildCommand}` : null,
      ].filter((entry): entry is string => entry !== null);
      return `${project.label} (from ${project.evidence})${
        commands.length > 0 ? `\n  ${commands.join('\n  ')}` : '\n  no standard commands declared'
      }`;
    });

    return { output: lines.join('\n'), detail: { projects } };
  },
};

export const runTestsTool: Tool = {
  name: 'run_tests',
  description:
    'Run the project test suite. With no command, the suite is chosen from the detected project type. ' +
    'Read the failures before changing code: the first failure usually names the cause, and a suite that ' +
    'times out has not told you anything about correctness.',
  risk: 'exec',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Override the detected test command.' },
      filter: { type: 'string', description: 'Pattern appended to the detected command to run a subset.' },
      timeout_ms: { type: 'integer', description: `Defaults to ${DEFAULT_TEST_TIMEOUT_MS}.` },
    },
  },
  describe(input) {
    return input.command ? `run tests: ${String(input.command)}` : 'run the project test suite';
  },
  async run(input, ctx): Promise<ToolResult> {
    let command = typeof input.command === 'string' ? input.command.trim() : '';

    if (command === '') {
      const projects = await detectProjects(ctx.workspaceRoot);
      const withTests = projects.filter((project) => project.testCommand);
      if (withTests.length === 0) {
        return {
          output:
            'No test command could be determined for this workspace. Run detect_project, then pass an ' +
            'explicit command rather than guessing one.',
          isError: true,
        };
      }
      command = withTests[0]!.testCommand!;
      if (withTests.length > 1) {
        ctx.progress(
          `${withTests.length} project types detected; running the ${withTests[0]!.label} suite first.`,
        );
      }
    }

    if (typeof input.filter === 'string' && input.filter.trim() !== '') {
      command = `${command} ${input.filter.trim()}`;
    }

    const timeoutMs = Math.min(
      DEFAULT_TEST_TIMEOUT_MS,
      Math.max(5_000, Number(input.timeout_ms ?? DEFAULT_TEST_TIMEOUT_MS)),
    );

    ctx.progress(`running tests: ${command}`);
    const result = await execute(command, [], {
      cwd: ctx.workspaceRoot,
      signal: ctx.signal,
      timeoutMs,
      useShell: true,
      maxOutputBytes: 300_000,
    });

    ctx.audit('tests.run', {
      command,
      exitCode: result.code,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
    });

    const outcome = classifyTestRun(result, command);

    return {
      output: `${TEST_OUTCOME_HEADLINE[outcome]}\n\n${formatExecResult(result, `\`${command}\``, command)}`,
      // Only a genuine pass is not an error. "Could not run" and "ran but
      // reported nothing" are errors precisely because they are not passes,
      // and reporting them as passes is how an unverified change gets called
      // verified.
      isError: outcome !== 'passed',
      detail: {
        command,
        outcome,
        passed: outcome === 'passed',
        exitCode: result.code,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
      },
    };
  },
};

export const testTools: readonly Tool[] = [detectProjectTool, runTestsTool];
