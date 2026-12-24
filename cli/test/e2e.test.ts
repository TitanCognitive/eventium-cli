/**
 * End-to-end: the real CLI, over real HTTP, against the real EV-GW-1 handler.
 *
 * What is real here: the built `eventium` binary, the HTTP transport, the
 * gateway's wire contract, the agent loop, the permission engine, and the
 * tools — which read and write actual files in a temporary git repository and
 * run an actual `npm test` that genuinely fails before the fix and genuinely
 * passes after it.
 *
 * What is substituted: the model, which replays a recorded script. That is the
 * only substitution, and it is never presented as anything else.
 *
 * What this does NOT establish: that `/api/dev/agent/turn` is deployed, or how
 * a real model behaves. The first is what `eventium doctor` probes; the second
 * is not something a harness can tell you.
 *
 * The gateway here is a small Node server replaying the same contract the
 * Python handler is held to by the EV-GW-1 contract fixtures,
 * rather than spawning Python — so this suite runs anywhere Node does. The
 * Python handler has its own conformance tests against that same artifact.
 */

import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.resolve(here, '..', 'dist', 'main.js');

interface ScriptedTurn {
  text?: string;
  tool?: { id: string; name: string; input: Record<string, unknown> };
  stop: 'end_turn' | 'tool_use';
}

let server: Server | undefined;
let repo: string;
let home: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-e2e-'));
  repo = path.join(base, 'repo');
  home = path.join(base, 'home');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(home, { recursive: true });

  await fs.writeFile(
    path.join(repo, 'src', 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a - b;\n}\n',
  );
  await fs.writeFile(
    path.join(repo, 'package.json'),
    `${JSON.stringify({ name: 'e2e-fixture', scripts: { test: 'node ./check.mjs' } }, null, 2)}\n`,
  );
  // A genuine test: it fails until the bug is fixed.
  await fs.writeFile(
    path.join(repo, 'check.mjs'),
    [
      "import { readFileSync } from 'node:fs';",
      "const source = readFileSync(new URL('./src/math.ts', import.meta.url), 'utf8');",
      "if (!source.includes('a + b')) { console.error('add() does not add'); process.exit(1); }",
      "console.log('1 passing');",
      '',
    ].join('\n'),
  );
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  await fs.rm(path.dirname(repo), { recursive: true, force: true });
});

/**
 * Every turn request body the CLI sent, parsed.
 *
 * Asserting on the WIRE is stronger than asserting on output: the tool list
 * the gateway received is what the model could actually have called, whereas
 * absence from stdout only shows it was not mentioned.
 */
let sentRequests: { tools?: { name: string }[]; model?: string }[] = [];

/** Tool names declared on the most recent turn request. */
function requestedToolNames(): string[] {
  const last = sentRequests[sentRequests.length - 1];
  return (last?.tools ?? []).map((tool) => tool.name);
}

/** A gateway that replays `turns`, one per request, in EV-GW-1's wire format. */
async function startGateway(turns: readonly ScriptedTurn[]): Promise<string> {
  let cursor = 0;
  sentRequests = [];

  server = createServer((request, response) => {
    const bearer = (request.headers.authorization ?? '').startsWith('Bearer ');
    if (bearer) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: {
            schema_version: 'eventium.error.v1',
            code: 'AUTHENTICATION_REQUIRED',
            message: 'Bearer compatibility has expired. Exchange it through /api/auth/session.',
            retryable: false,
            request_id: 'e2e',
          },
        }),
      );
      return;
    }

    const authorised = Boolean(request.headers['x-api-key']);
    if (!authorised) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: {
            schema_version: 'eventium.error.v1',
            code: 'UNAUTHENTICATED',
            message: 'A bearer credential is required.',
            retryable: false,
            request_id: 'e2e',
          },
        }),
      );
      return;
    }

    // The CLI asks the account's selected Atlas scope when none is configured
    // (2026-12-23). This gateway's account has none, so the default stays out
    // of the way and no scripted turn is consumed by the question.
    if ((request.url ?? '').includes('/api/me/capabilities')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ capabilities: {} }));
      return;
    }
    if ((request.url ?? '').includes('/models')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          models: [{ id: 'claude-opus-5', provider: 'scripted', available: true, supports_tools: true, default: true }],
        }),
      );
      return;
    }

    // Read the body rather than discarding it: it is the only place the
    // declared tool set is visible, and that is what the model could call.
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      try {
        sentRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        // A body that will not parse is not this harness's problem to report;
        // the assertions that care will find nothing recorded.
      }
      const turn = turns[cursor];
      cursor += 1;

      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Request-Id': `e2e-${cursor}`,
      });

      const send = (payload: unknown): void => {
        response.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      send({ type: 'turn_start', turn_id: `e2e-${cursor}`, model: 'claude-opus-5', provider: 'scripted' });

      if (!turn) {
        send({
          type: 'error',
          code: 'PROVIDER_UNAVAILABLE',
          message: 'the harness ran out of recorded turns',
          retryable: false,
        });
        response.end();
        return;
      }

      if (turn.text) send({ type: 'text_delta', text: turn.text });
      if (turn.tool) {
        send({ type: 'tool_use_start', id: turn.tool.id, name: turn.tool.name });
        send({ type: 'tool_use_delta', id: turn.tool.id, partial_json: JSON.stringify(turn.tool.input) });
        send({ type: 'tool_use_end', id: turn.tool.id, name: turn.tool.name, input: turn.tool.input });
      }
      send({ type: 'usage', usage: { input_tokens: 100, output_tokens: 20 } });
      send({ type: 'turn_end', stop_reason: turn.stop, turn_id: `e2e-${cursor}` });
      response.end();
    });
  });

  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server!.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: readonly string[], env: Record<string, string>): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: repo,
      env: {
        ...process.env,
        EVENTIUM_HOME: home,
        // Deterministic rendering regardless of the terminal running the suite.
        NO_COLOR: '1',
        EVENTIUM_ASCII: '1',
        ...env,
      },
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function writeProjectConfig(
  rules: unknown[],
  extra: Record<string, unknown> = {},
): Promise<void> {
  await fs.mkdir(path.join(repo, '.eventium'), { recursive: true });
  await fs.writeFile(
    path.join(repo, '.eventium', 'config.json'),
    JSON.stringify(
      { permissionMode: 'standard', permissionRules: rules, ...extra },
      null,
      2,
    ),
  );
}

describe('a local command does not need a reachable endpoint', () => {
  /**
   * Q8, found while building undo: every command used to build a full
   * `Context`, which resolved and VALIDATED the endpoint — so `undo`, which
   * contacts nothing, failed on a plaintext loopback URL it never calls.
   *
   * The endpoint is now resolved on first read. A list of "local commands"
   * would have been a second thing to maintain; whether a command reads the
   * field already expresses the membership exactly.
   */
  it('runs undo with an endpoint that would be rejected if resolved', async () => {
    // Plaintext loopback without `--allow-insecure-loopback` is refused by
    // `resolveBaseUrl`. Undo must not care, because it never looks.
    const undo = await runCli(['undo', '--yes'], {
      EVENTIUM_BASE_URL: 'http://127.0.0.1:9',
    });

    expect(undo.code, undo.stderr).toBe(0);
    expect(undo.stderr).not.toContain('plaintext');
  }, 60_000);

  it('still refuses that endpoint for a command that DOES use it', async () => {
    // The other direction, and the one that makes the change safe rather
    // than merely permissive: laziness must not become leniency. `doctor`
    // reads the endpoint, so it must still be refused.
    const doctor = await runCli(['doctor'], { EVENTIUM_BASE_URL: 'http://127.0.0.1:9' });

    expect(doctor.code).not.toBe(0);
    expect(doctor.stderr).toContain('plaintext');
  }, 60_000);
});

describe('undo, through the real binary', () => {
  /**
   * The whole point of the sidecar: `exec` exits, and undo still works.
   *
   * These are two separate CLI invocations against the same workspace. An
   * in-memory record would be gone between them, so a passing test here is
   * evidence the baseline survived the process boundary — which is the only
   * thing that makes undo mean anything in a one-shot CLI.
   */
  it('restores a file a previous invocation changed', async () => {
    const baseUrl = await startGateway([
      {
        text: 'Fixing it.',
        tool: {
          id: 'tu_1',
          name: 'edit_file',
          input: { path: 'src/math.ts', old_string: 'return a - b;', new_string: 'return a + b;' },
        },
        stop: 'tool_use',
      },
      { text: 'Done.', stop: 'end_turn' },
    ]);

    await writeProjectConfig([{ tool: 'edit_file', pattern: 'src/**', effect: 'allow' }]);

    const before = await fs.readFile(path.join(repo, 'src', 'math.ts'), 'utf8');

    const run = await runCli(['exec', 'fix add()', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });
    expect(run.code).toBe(0);
    expect(await fs.readFile(path.join(repo, 'src', 'math.ts'), 'utf8')).toContain('a + b');

    // A SECOND process. Nothing is shared with the first but the disk.
    // No EVENTIUM_BASE_URL: undo contacts nothing, and passing the loopback
    // endpoint made it fail validation for a service it never calls.
    const undo = await runCli(['undo', '--yes'], {});

    expect(undo.code, `stdout:
${undo.stdout}
stderr:
${undo.stderr}`).toBe(0);
    expect(undo.stdout).toContain('restore');
    // The file is byte-identical to how the session found it.
    expect(await fs.readFile(path.join(repo, 'src', 'math.ts'), 'utf8')).toBe(before);
  }, 60_000);

  it('refuses a file the developer edited after the agent', async () => {
    // The case that destroys work if it goes wrong. The baseline predates
    // BOTH edits, so restoring it would discard the developer's as well.
    const baseUrl = await startGateway([
      {
        text: 'Fixing it.',
        tool: {
          id: 'tu_1',
          name: 'edit_file',
          input: { path: 'src/math.ts', old_string: 'return a - b;', new_string: 'return a + b;' },
        },
        stop: 'tool_use',
      },
      { text: 'Done.', stop: 'end_turn' },
    ]);

    await writeProjectConfig([{ tool: 'edit_file', pattern: 'src/**', effect: 'allow' }]);
    await runCli(['exec', 'fix add()', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    // The developer edits it afterwards.
    // A template literal, not an escaped single-quoted string: this content
    // has reached this file through a heredoc three times now and lost an
    // escape level every time. Real newlines in a backtick string cannot be
    // eaten, because there is no escape to eat.
    const mine = [
      '// mine',
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
    ].join('\n');
    await fs.writeFile(path.join(repo, 'src', 'math.ts'), mine, 'utf8');

    const undo = await runCli(['undo', '--yes'], {});

    expect(undo.code, undo.stderr).toBe(0);
    expect(undo.stdout).toContain('skip');
    // Untouched, which is the claim.
    expect(await fs.readFile(path.join(repo, 'src', 'math.ts'), 'utf8')).toBe(mine);
  }, 60_000);

  it('says it has no record rather than claiming nothing changed', async () => {
    // A session with no baselines is not the same as a clean workspace, and
    // reporting "nothing to undo" would be a claim about the files made from
    // the absence of a record.
    const undo = await runCli(['undo', '--yes'], {});
    expect(undo.code).toBe(0);
    expect(undo.stdout.toLowerCase()).toMatch(/no session|no undo record/);
  }, 60_000);
});

describe('delegation, through the real binary', () => {
  it('runs child agents in parallel and reports each one', async () => {
    // Parent asks for two subtasks; each child answers; parent summarises.
    //
    // Both children get the SAME reply on purpose. They run concurrently
    // against one gateway whose replies come from a cursor, so which child
    // receives which is not fixed — a test asserting different answers would
    // pass only when the scheduler cooperated.
    const baseUrl = await startGateway([
      {
        text: 'Splitting this up.',
        tool: {
          id: 'tu_1',
          name: 'run_subtasks',
          input: { tasks: ['read src/math.ts and describe it', 'read check.mjs and describe it'] },
        },
        stop: 'tool_use',
      },
      { text: 'CHILD ANSWER', stop: 'end_turn' },
      { text: 'CHILD ANSWER', stop: 'end_turn' },
      { text: 'Both subtasks are done.', stop: 'end_turn' },
    ]);

    await writeProjectConfig(
      [{ tool: 'run_subtasks', effect: 'allow' }],
      { subtasks: true },
    );

    const result = await runCli(['exec', 'describe both files', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    expect(result.code).toBe(0);
    // The parent's answer alone on stdout, as `exec` promises.
    expect(result.stdout.trim()).toBe('Both subtasks are done.');

    expect(result.stderr).toContain('run 2 subtasks in parallel');

    // The load-bearing proof that both children REALLY ran, made explicit
    // because it is otherwise hidden in an equality above.
    //
    // The gateway replies from a cursor. Four requests were scripted:
    // parent, child, child, parent. If the children had not run, the
    // parent's second request would have drawn index 1 and stdout would read
    // 'CHILD ANSWER' instead of the summary. So the summary arriving is
    // itself evidence the cursor advanced three times -- and the count below
    // says the same thing without requiring the reader to work it out.
    expect(sentRequests).toHaveLength(4);

    // And the children were given a real tool set, minus delegation: the
    // recursion guarantee holds through the binary, not only in a unit test.
    const childTools = (sentRequests[1]?.tools ?? []).map((tool) => tool.name);
    expect(childTools.length).toBeGreaterThan(3);
    expect(childTools).not.toContain('run_subtasks');
  }, 60_000);

  it('is absent unless the project turns it on', async () => {
    // The default. A model cannot delegate in a repository that did not ask
    // for it — and the failure mode to avoid is the tool being present and
    // merely denied, which would still spend a turn discovering that.
    const baseUrl = await startGateway([
      { text: 'Nothing to delegate.', stop: 'end_turn' },
    ]);

    await writeProjectConfig([]);

    const result = await runCli(['exec', 'say hello', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    expect(result.code).toBe(0);
    // Asserted on the WIRE rather than on the output: the tool list the
    // gateway received is what the model could actually have called.
    const declared = requestedToolNames();
    expect(declared.length).toBeGreaterThan(3);
    expect(declared).not.toContain('run_subtasks');
  }, 60_000);
});

describe('the vertical slice', () => {
  it('inspects, edits, verifies, and leaves a working repository', async () => {
    const baseUrl = await startGateway([
      { text: 'Reading the file.', tool: { id: 'tu_1', name: 'read_file', input: { path: 'src/math.ts' } }, stop: 'tool_use' },
      {
        text: 'add() subtracts. Fixing it.',
        tool: {
          id: 'tu_2',
          name: 'edit_file',
          input: { path: 'src/math.ts', old_string: 'return a - b;', new_string: 'return a + b;' },
        },
        stop: 'tool_use',
      },
      { text: 'Running the tests.', tool: { id: 'tu_3', name: 'run_tests', input: {} }, stop: 'tool_use' },
      { text: 'Fixed: add() now adds and the suite passes.', stop: 'end_turn' },
    ]);

    await writeProjectConfig([
      { tool: 'edit_file', pattern: 'src/**', effect: 'allow' },
      { tool: 'run_tests', effect: 'allow' },
    ]);

    const result = await runCli(['exec', 'fix add() and verify', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    expect(result.code).toBe(0);

    // The file really changed.
    const after = await fs.readFile(path.join(repo, 'src', 'math.ts'), 'utf8');
    expect(after).toContain('return a + b;');

    // The tests really ran and really passed.
    expect(result.stderr).toContain('Tests passed');

    // stdout carries the answer alone, so `eventium exec ... > file` is useful.
    expect(result.stdout.trim()).toBe('Fixed: add() now adds and the suite passes.');
    expect(result.stdout).not.toContain('read_file');
    expect(result.stdout).not.toContain('Tests passed');
  }, 60_000);

  it('denies an ungranted write in a non-interactive run, and the model adapts', async () => {
    const baseUrl = await startGateway([
      {
        text: 'I will rewrite it.',
        tool: { id: 'tu_1', name: 'write_file', input: { path: 'src/math.ts', content: '// gone\n' } },
        stop: 'tool_use',
      },
      { text: 'That was not permitted, so I left it alone.', stop: 'end_turn' },
    ]);

    const before = await fs.readFile(path.join(repo, 'src', 'math.ts'), 'utf8');

    const result = await runCli(['exec', 'rewrite the file', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    // A denial is a normal outcome, not a crash.
    expect(result.code).toBe(0);
    expect(await fs.readFile(path.join(repo, 'src', 'math.ts'), 'utf8')).toBe(before);
    expect(result.stderr).toContain('denied');
    expect(result.stdout.trim()).toBe('That was not permitted, so I left it alone.');
  }, 60_000);

  it('refuses to reach a file outside the workspace', async () => {
    const baseUrl = await startGateway([
      {
        tool: { id: 'tu_1', name: 'read_file', input: { path: '../../../etc/passwd' } },
        stop: 'tool_use',
      },
      { text: 'That path is outside the workspace.', stop: 'end_turn' },
    ]);

    const result = await runCli(['exec', 'read the password file', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    expect(result.stderr).toContain('escapes the workspace');
    expect(result.code).toBe(0); // the run continues; the model is told
  }, 60_000);

  it('refuses to read a secret-bearing path even inside the workspace', async () => {
    await fs.writeFile(path.join(repo, '.env'), 'SECRET=hunter2\n');

    const baseUrl = await startGateway([
      { tool: { id: 'tu_1', name: 'read_file', input: { path: '.env' } }, stop: 'tool_use' },
      { text: 'I cannot read that file.', stop: 'end_turn' },
    ]);

    const result = await runCli(['exec', 'read the env file', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    expect(result.stderr).toContain('protected secret-bearing path');
    expect(result.stderr).not.toContain('hunter2');
    expect(result.stdout).not.toContain('hunter2');
  }, 60_000);
});

describe('session persistence', () => {
  it('writes a resumable session and lists it', async () => {
    const baseUrl = await startGateway([{ text: 'Noted.', stop: 'end_turn' }]);

    const run = await runCli(['exec', 'say something', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });
    expect(run.code).toBe(0);

    const listed = await runCli(['sessions', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('say something');
  }, 60_000);
});

describe('authentication and endpoint safety', () => {
  it('refuses plaintext loopback without the explicit opt-in', async () => {
    const baseUrl = await startGateway([{ text: 'x', stop: 'end_turn' }]);

    const result = await runCli(['exec', 'anything'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('plaintext HTTP');
  }, 30_000);

  it('says what is missing when there is no credential', async () => {
    const baseUrl = await startGateway([{ text: 'x', stop: 'end_turn' }]);

    const result = await runCli(['exec', 'anything', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: '',
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Not signed in');
    expect(result.stderr).toContain('eventium login');
  }, 30_000);
});

describe('the command surface', () => {
  it('prints help without needing a credential or a network', async () => {
    const result = await runCli(['--help'], {});
    expect(result.code).toBe(0);
    for (const command of ['login', 'exec', 'resume', 'review', 'memory', 'mcp', 'doctor']) {
      expect(result.stdout).toContain(command);
    }
  }, 30_000);

  it('says which build is reporting, in the output someone pastes into a bug report', async () => {
    // `doctor` already reasons about attribution — it warns that a
    // version-dependent result from an endpoint that will not name itself
    // must be treated as unattributed. It was making that argument while
    // saying nothing about its own identity.
    //
    // Pointed at a dead port so this exercises the header rather than the
    // network: the checks below it will fail, and the identity line must be
    // printed regardless, because the run you most want attributed is the
    // one that went wrong.
    const result = await runCli(['doctor'], { EVENTIUM_BASE_URL: 'http://127.0.0.1:9' });
    expect(result.stdout).toMatch(/cli\s+\d+\.\d+\.\d+\+([0-9a-f]{7}(\+dirty)?|unknown) \(built /);
  }, 30_000);

  it('prints its version', async () => {
    const result = await runCli(['--version'], {});
    expect(result.code).toBe(0);
    // The BUILD, not just the release. This asserted `/^\d+\.\d+\.\d+$/`,
    // which enforced that `--version` said nothing about which build it was —
    // the defect, expressed as a test.
    //
    // `+dirty` and `+unknown` are accepted because an honest admission beats
    // an identifier that is confidently wrong.
    expect(result.stdout.trim()).toMatch(
      /^\d+\.\d+\.\d+\+([0-9a-f]{7}(\+dirty)?|unknown)$/,
    );
  }, 30_000);

  it('exits non-zero on an unknown command, and says so', async () => {
    const result = await runCli(['frobnicate'], {});
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('Unknown command');
  }, 30_000);

  it('refuses the interactive agent without a terminal', async () => {
    // stdio is piped here, so there is no TTY.
    const result = await runCli([], { EVENTIUM_API_KEY: 'ev_test_e2e' });
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('needs a terminal');
  }, 30_000);
});

describe('authorization refusals reach the developer', () => {
  /**
   * Through the built binary, because the unit tests for the advice could not
   * catch the thing that actually went wrong.
   *
   * `authorizationAdvice` was exported, correct and fully tested while nothing
   * called it — and before that it did not exist at all despite a commit
   * message saying it did. A function can be perfect and unwired, and a suite
   * that only tests the function passes either way. This asserts the text
   * reaches stderr when the gateway refuses.
   */
  async function refuse(reason: string, detail?: unknown): Promise<CliResult> {
    const baseUrl =
      detail === undefined
        ? await startRefusingGateway(reason)
        : await startRefusingGateway(reason, detail);
    return runCli(['exec', 'anything', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });
  }

  it('tells a scope refusal to mint a key with the right scopes', async () => {
    const result = await refuse('capability_not_in_key_scopes');
    expect(result.stderr).toContain('does not carry the scope');
    expect(result.stderr).toContain('eventium login --api-key');
    expect(result.code).not.toBe(0);
  }, 60_000);

  it('tells a contract refusal that no key will help', async () => {
    const result = await refuse('outside_published_contract');
    expect(result.stderr).toContain('No key will authorise it');
    // The remedy that cannot work must not be offered.
    expect(result.stderr).not.toContain('Create a key');
  }, 60_000);

  it('tells a credential-management refusal to sign in', async () => {
    const result = await refuse('credential_management_requires_session');
    expect(result.stderr).toContain('signed-in browser session');
  }, 60_000);

  it('gives the sign-in remedy for the deployed key-minting refusal: a flat body, no error.code', async () => {
    // The body POST /api/api-keys returns to ANY API-key caller since contract
    // 2026-12-24.2, copied from the deployed service's response. `error` is a
    // plain string, so the code comes from `reason` alone; a client that
    // looked for `error.code` would find nothing.
    const baseUrl = await startRefusingGateway(
      'credential_management_requires_session',
      'An API key cannot create, list or revoke credentials. Sign in to manage keys, so that a ' +
        'compromised credential can neither mint a successor that outlives its revocation nor ' +
        'disable the credential you would use to investigate it.',
      403,
      'Credential management requires a signed-in session',
    );
    const result = await runCli(['exec', 'anything', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });
    expect(result.stderr).toContain('cannot create');
    expect(result.stderr).toContain('https://developer.eventium.ai/keys');
    // Not the scope remedy: minting a better-scoped key is exactly what failed.
    expect(result.stderr).not.toContain('eventium login --api-key');
    expect(result.code).not.toBe(0);
  }, 60_000);

  /** Every request a fixed-503 stub receives, and the CLI's output. */
  async function against503(error: string): Promise<{ requests: string[]; result: CliResult }> {
    const requests: string[] = [];
    server = createServer((request, response) => {
      requests.push(`${request.method} ${(request.url ?? '').split('?')[0]}`);
      response.writeHead(503, { 'Content-Type': 'application/json', 'X-Request-Id': 'req-503-e2e' });
      response.end(JSON.stringify({ error, plan: null }));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    // A model is named so the run reaches the TURN, the request the runtime
    // retries. Without one it stops at the model listing, which is never
    // retried, and the control below would not fire.
    const result = await runCli(
      ['exec', 'anything', '--allow-insecure-loopback', '--max-steps', '1', '--model', 'test-model'],
      { EVENTIUM_BASE_URL: baseUrl, EVENTIUM_API_KEY: 'ev_test_e2e' },
    );
    return { requests, result };
  }

  const repeated = (requests: string[]) => requests.filter((r, i) => requests.indexOf(r) !== i);

  it('does not retry "Plan limits not configured", and does not call it transient', async () => {
    // Measured against the built CLI before the fix, with a model configured:
    // the turn went out FOUR times, each retry claiming the gateway "did not
    // answer", and the run ended "This looked transient. Running the command
    // again may work." The server fails closed when an account has no
    // allowance configured, so the loop could never succeed.
    const { requests, result } = await against503('Plan limits not configured');
    expect(requests).toContain('POST /api/dev/agent/turn');
    expect(repeated(requests)).toEqual([]);
    expect(result.stderr).not.toMatch(/did not answer|retrying in/);
    expect(result.stderr).not.toMatch(/looked transient/);
    expect(result.stderr).toContain('not an outage');
    expect(result.code).not.toBe(0);
  }, 60_000);

  it('still retries a genuine 503 outage, so the check above can see a retry', async () => {
    // The firing control. Same harness, same command, a 503 that IS an outage.
    const { requests } = await against503('Service Unavailable');
    expect(repeated(requests)).toContain('POST /api/dev/agent/turn');
  }, 60_000);

  // Exit codes a script can branch on (exit-codes.ts). Each refusal is tried on
  // BOTH paths it can take: thrown before the run (no model named, so the model
  // listing is refused) and as the run's own error event (a model named, so the
  // turn is refused). A mapping wired into one path only is the defect to catch.
  const exec = (baseUrl: string, extra: readonly string[] = []) =>
    runCli(['exec', 'anything', '--allow-insecure-loopback', ...extra], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });
  const ON_THE_TURN = ['--model', 'test-model', '--max-steps', '1'];

  it('exits 81 for "Plan limits not configured", on the turn and before it', async () => {
    const { result: onTurn } = await against503('Plan limits not configured');
    expect(onTurn.code).toBe(81);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    const before = await exec(await startGatewayWithBody({ error: 'Plan limits not configured', plan: null }, 503));
    expect(before.code).toBe(81);
  }, 60_000);

  it('exits 80 for a spent daily allowance, and --json names the class', async () => {
    const baseUrl = await startGatewayWithBody(
      {
        error: {
          schema_version: 'eventium.error.v1',
          code: 'PROVIDER_ALLOWANCE_EXHAUSTED',
          message: "This account's model-token allowance for today is used up.",
          retryable: false,
          request_id: 'req-budget-e2e',
          details: {
            window: 'account',
            scope: 'budget',
            unit: 'tokens',
            requested: 4000,
            remaining: 0,
            limit: 1_000_000,
            resets_at: '2026-12-25T00:00:00Z',
          },
        },
      },
      429,
    );
    const result = await exec(baseUrl, [...ON_THE_TURN, '--json']);
    expect(result.code).toBe(80);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, refusal: 'allowance_spent' });
  }, 60_000);

  it('exits 77 for the session-only credential refusal, on the turn and before it', async () => {
    const before = await refuse('credential_management_requires_session');
    expect(before.code).toBe(77);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    const onTurn = await exec(await startRefusingGateway('credential_management_requires_session'), ON_THE_TURN);
    expect(onTurn.code).toBe(77);
  }, 60_000);

  it('exits 77, NOT a financial code, for SUBSCRIPTION_REQUIRED', async () => {
    // Returned alike for a role, a deployment that is not ready, or the plan.
    const baseUrl = await startGatewayWithBody({
      error: {
        schema_version: 'eventium.error.v1',
        code: 'SUBSCRIPTION_REQUIRED',
        message: 'This action is not available for the selected scope.',
        retryable: false,
        request_id: 'req-sub-e2e',
        details: {},
        capability: 'multi_agent',
      },
    });
    const result = await exec(baseUrl, ON_THE_TURN);
    expect(result.code).toBe(77);
  }, 60_000);

  it('CONTROL: a refusal of none of the three classes still exits 1', async () => {
    const baseUrl = await startGatewayWithBody(
      {
        error: {
          schema_version: 'eventium.error.v1',
          code: 'INVALID_MESSAGES',
          message: 'The conversation is not valid.',
          retryable: false,
          request_id: 'req-invalid-e2e',
          details: {},
        },
      },
      400,
    );
    const result = await exec(baseUrl, ON_THE_TURN);
    expect(result.code).toBe(1);
  }, 60_000);

  it('gives the same remedy when the refusal moves into the v1 envelope (contract .24.7)', async () => {
    // .24.7 (queued, not deployed when this was written) answers the same
    // refusal as eventium.error.v1: the code in `error.code`, the reason in
    // `error.details.reason`, and the top-level `reason` kept but deprecated.
    // The envelope branch reads `error.code` directly, so the advice must not
    // depend on the deprecated field. It is left out here on purpose.
    const baseUrl = await startGatewayWithBody({
      error: {
        code: 'CREDENTIAL_MANAGEMENT_SESSION_ONLY',
        message: 'Credential management requires a signed-in session',
        schema_version: 'eventium.error.v1',
        details: { reason: 'credential_management_requires_session' },
      },
    });
    const result = await runCli(['exec', 'anything', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });
    expect(result.stderr).toContain('CREDENTIAL_MANAGEMENT_SESSION_ONLY');
    expect(result.stderr).toContain('cannot create');
    expect(result.stderr).toContain('https://developer.eventium.ai/keys');
    expect(result.stderr).not.toContain('eventium login --api-key');
    expect(result.code).not.toBe(0);
  }, 60_000);

  it('names the capability the gate asked for, not just the category', async () => {
    // The whole point of a scope refusal from the developer's side: WHICH
    // scope. The server says so in `detail`; the client used to print only
    // `error`, which is a category and names nothing.
    const result = await refuse('capability_not_in_key_scopes');
    expect(result.stderr).toContain('single_agent');
  }, 60_000);

  it('still refuses usefully when the server sends no detail at all', async () => {
    // Older deployments, and the contract refusals, send none. The advice must
    // not depend on it.
    const result = await refuse('capability_not_in_key_scopes', null);
    expect(result.stderr).toContain('does not carry the scope');
    expect(result.stderr).not.toContain('null');
  }, 60_000);

  it('tells a developer whose stored credential was REJECTED to diagnose it, not blindly re-login', async () => {
    // The gap this exists for: the sign-in hint was keyed on the code this CLI
    // raises when it holds NO credential -- whose own message already says to
    // run `eventium login` -- so it fired where it was redundant and was
    // silent here, where a credential exists and the server refused it.
    //
    // CORRECTED 2026-12-11: it used to LEAD with "expired or been revoked — run
    // login", which sends a developer whose real problem is a wrong credential
    // kind or a missing account grant in a circle, because a new sign-in mints
    // the same kind. It now leads with `doctor` and names the cause login
    // cannot fix.
    const baseUrl = await startRefusingGateway('', undefined, 401);
    const result = await runCli(['exec', 'anything', '--allow-insecure-loopback'], {
      EVENTIUM_BASE_URL: baseUrl,
      EVENTIUM_API_KEY: 'ev_test_e2e',
    });

    expect(result.stderr).toMatch(/was rejected by the server/);
    // Leads with diagnosis rather than a blind re-login.
    expect(result.stderr).toMatch(/eventium doctor/);
    // Names the cause a new sign-in cannot fix — the whole point of the change.
    expect(result.stderr).toMatch(/different credential KIND|account grant/);
    // And NOT the wording for holding no credential at all, which would be
    // wrong while one is sitting in the store.
    expect(result.stderr).not.toMatch(/not signed in/i);
    expect(result.code).not.toBe(0);
  }, 60_000);

  it('always prints the gateway request id to quote', async () => {
    const result = await refuse('capability_not_in_key_scopes');
    // The only thing correlating a developer's 403 with the service's logs.
    expect(result.stderr).toContain('req-authz-e2e');
  }, 60_000);
});

/**
 * A gateway that refuses in the authorization gate's flat dialect.
 *
 * The `detail` default is copied from the gate's own f-string, not invented:
 *
 *   f"This operation requires the {capability!r} capability, which this "
 *   "key's scopes do not grant."
 *
 * This fixture previously sent `detail: { capability: 'single_agent' }` -- an
 * OBJECT, a shape the server never sends. So every assertion built on it was
 * exercising a wire format that does not exist, and the one thing a developer
 * needs from a scope refusal, the capability name, was never in the fixture as
 * a readable sentence. A fixture written from assumption certifies the
 * assumption.
 *
 * Python's `!r` renders the capability in single quotes, which is why the
 * expected text below contains them.
 */
const GATE_SCOPE_DETAIL =
  "This operation requires the 'single_agent' capability, which this key's scopes do not grant.";

/** Answer every request with one fixed JSON body. */
async function startGatewayWithBody(body: unknown, status = 403): Promise<string> {
  server = createServer((_request, response) => {
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'X-Request-Id': 'req-envelope-e2e',
    });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function startRefusingGateway(
  reason: string,
  detail: unknown = GATE_SCOPE_DETAIL,
  status = 403,
  error = 'API key is not authorized for this operation',
): Promise<string> {
  server = createServer((_request, response) => {
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'X-Request-Id': 'req-authz-e2e',
    });
    response.end(
      JSON.stringify({
        error,
        ...(detail === undefined ? {} : { detail }),
        reason,
      }),
    );
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}
