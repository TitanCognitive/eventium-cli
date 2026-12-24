/**
 * The vertical slice, end to end.
 *
 * A scripted transport drives the real loop over a real temporary repository:
 * inspect → edit → review the diff → run tests → finish. Then the cases that
 * are only observable with a deterministic model — a denied tool, a tool that
 * throws, a hallucinated tool name, bad arguments, cancellation mid-run, the
 * step budget, and resuming a checkpoint.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import { SessionStore } from '../src/session/store.js';
import type { AgentEvent, ClientIdentity, PermissionPrompter } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

let root: string;
let sessionRoot: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-loop-'));
  root = path.join(base, 'repo');
  sessionRoot = path.join(base, 'sessions');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'src', 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a - b;\n}\n',
  );
  await fs.writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', scripts: { test: 'node ./check.mjs' } }, null, 2),
  );
  // A real test command: exits 0 only when the bug is fixed.
  await fs.writeFile(
    path.join(root, 'check.mjs'),
    [
      "import { readFileSync } from 'node:fs';",
      "const source = readFileSync(new URL('./src/math.ts', import.meta.url), 'utf8');",
      "if (!source.includes('a + b')) { console.error('add() does not add'); process.exit(1); }",
      "console.log('1 passing');",
    ].join('\n'),
  );
});

afterEach(async () => {
  await fs.rm(path.dirname(root), { recursive: true, force: true });
});

const allowAll: PermissionPrompter = async () => ({ decision: 'allow', reason: 'test approved' });

async function collect(iterable: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe('vertical slice: inspect, edit, review, test', () => {
  it('drives a real fix through the real tools and verifies it', async () => {
    const transport = new ScriptedTransport({
      turns: [
        {
          text: 'Let me look at the file.',
          toolCalls: [{ id: 'tu_1', name: 'read_file', input: { path: 'src/math.ts' } }],
        },
        {
          text: 'add() subtracts. Fixing it.',
          toolCalls: [
            {
              id: 'tu_2',
              name: 'edit_file',
              input: { path: 'src/math.ts', old_string: 'return a - b;', new_string: 'return a + b;' },
            },
          ],
        },
        {
          text: 'Reviewing the change.',
          toolCalls: [{ id: 'tu_3', name: 'git_diff', input: {} }],
        },
        {
          text: 'Running the tests.',
          toolCalls: [{ id: 'tu_4', name: 'run_tests', input: {} }],
        },
        { text: 'Fixed: add() now adds, and the suite passes.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'scripted-model',
      client,
      permissionMode: 'standard',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'add() is broken; fix it and verify.' }));
    await runtime.close();

    // The file really changed on disk.
    const after = await fs.readFile(path.join(root, 'src', 'math.ts'), 'utf8');
    expect(after).toContain('return a + b;');

    // The edit and the test run both reported success.
    const toolEnds = events.filter((event) => event.type === 'tool_end') as Extract<
      AgentEvent,
      { type: 'tool_end' }
    >[];
    expect(toolEnds.map((event) => event.tool)).toEqual([
      'read_file',
      'edit_file',
      'git_diff',
      'run_tests',
    ]);

    const testRun = toolEnds.find((event) => event.tool === 'run_tests')!;
    expect(testRun.ok).toBe(true);
    expect(testRun.detail?.passed).toBe(true);

    // The edit produced a reviewable diff.
    const edit = toolEnds.find((event) => event.tool === 'edit_file')!;
    expect(String(edit.detail?.diffText)).toContain('-  return a - b;');
    expect(String(edit.detail?.diffText)).toContain('+  return a + b;');

    // A checkpoint was written after every turn, and the session closed clean.
    expect(events.filter((event) => event.type === 'checkpoint')).toHaveLength(5);
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'complete' });

    // Tool results were fed back: the model's last request carries the
    // run_tests output.
    const lastMessages = transport.lastMessages();
    const text = JSON.stringify(lastMessages);
    expect(text).toContain('Tests passed');
  });

  it('reports a failing test as failing, and does not call it a pass', async () => {
    const transport = new ScriptedTransport({
      turns: [
        { text: 'Running tests first.', toolCalls: [{ id: 'tu_1', name: 'run_tests', input: {} }] },
        { text: 'The suite fails: add() does not add.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'run the tests' }));
    await runtime.close();

    const testRun = events.find(
      (event): event is Extract<AgentEvent, { type: 'tool_end' }> =>
        event.type === 'tool_end' && event.tool === 'run_tests',
    )!;
    expect(testRun.ok).toBe(false);
    expect(testRun.detail?.passed).toBe(false);
    expect(testRun.detail?.exitCode).toBe(1);

    // And the model was told, verbatim, that they did not pass.
    expect(JSON.stringify(transport.lastMessages())).toContain('Tests did not pass');
  });
});

describe('a tool call is always immediately preceded by its decision', () => {
  /**
   * The contract the VS Code panel joins on.
   *
   * `permission_decision` carries a fresh UUID rather than the tool-call id,
   * so a consumer cannot pair them by identifier. It can pair them by
   * POSITION, because the loop emits request -> decision -> tool_start with
   * nothing in between. That is load-bearing for the panel's governance
   * annotation -- "this ran because the trusted mode permits it" -- and an
   * invariant a UI relies on should be asserted where it is produced, not only
   * where it is consumed.
   *
   * Asserted in BOTH directions. "Every tool_start follows a decision" alone
   * would still hold if some decisions were followed by something else, and it
   * is that direction -- a decision the panel never gets to attach -- that
   * drops the annotation silently.
   */
  it('emits decision then tool_start, with nothing between, in both directions', async () => {
    const transport = new ScriptedTransport({
      turns: [
        {
          text: 'Reading.',
          toolCalls: [{ id: 'tu_1', name: 'read_file', input: { path: 'src/math.ts' } }],
        },
        {
          text: 'Now the edit.',
          toolCalls: [
            {
              id: 'tu_2',
              name: 'edit_file',
              input: { path: 'src/math.ts', old_string: 'return a - b;', new_string: 'return a + b;' },
            },
          ],
        },
        { text: 'Done.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'scripted-model',
      client,
      // Trusted, so nothing prompts: these are the auto-allow paths whose
      // reasons are invisible in the panel today, which is the case the
      // annotation exists for.
      permissionMode: 'trusted',
      // Throws rather than denying: in trusted mode the prompter must never be
      // reached, and a prompter that quietly answered would make this test
      // measure the wrong allow path.
      prompter: async () => {
        throw new Error('the prompter was reached in trusted mode');
      },
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'fix add()' }));
    await runtime.close();

    const starts = events.filter((event) => event.type === 'tool_start');
    const allowed = events.filter(
      (event) => event.type === 'permission_decision' && event.decision === 'allow',
    );

    // Neither side may be empty: two empty lists satisfy every pairing below.
    expect(starts.length).toBeGreaterThanOrEqual(2);
    expect(allowed.length).toBe(starts.length);

    for (const [index, event] of events.entries()) {
      if (event.type === 'tool_start') {
        expect(events[index - 1]?.type).toBe('permission_decision');
      }
      if (event.type === 'permission_decision' && event.decision === 'allow') {
        expect(events[index + 1]?.type).toBe('tool_start');
      }
    }

    // And the reason is worth showing, rather than an empty string the panel
    // would render as a blank annotation.
    for (const event of allowed) {
      if (event.type !== 'permission_decision') continue;
      expect(event.reason.trim().length).toBeGreaterThan(0);
      expect(event.reason).toContain('trusted');
    }
  });
});

describe('denied tools', () => {
  it('returns the denial to the model as a tool result rather than crashing the run', async () => {
    const transport = new ScriptedTransport({
      turns: [
        {
          text: 'I will rewrite the file.',
          toolCalls: [{ id: 'tu_1', name: 'write_file', input: { path: 'src/math.ts', content: 'nope\n' } }],
        },
        { text: 'Understood — I will not change that file.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'strict',
      prompter: async () => ({ decision: 'deny', reason: 'the user said no' }),
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'rewrite it' }));
    await runtime.close();

    // The run finished normally.
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'complete' });

    // The file was not touched.
    expect(await fs.readFile(path.join(root, 'src', 'math.ts'), 'utf8')).toContain('a - b');

    // The tool never started, and the decision was recorded.
    expect(events.some((event) => event.type === 'tool_start')).toBe(false);
    expect(events.some((event) => event.type === 'permission_decision' && event.decision === 'deny')).toBe(
      true,
    );

    // The model was told why, and told not to retry.
    const sent = JSON.stringify(transport.lastMessages());
    expect(sent).toContain('the user said no');
    expect(sent).toContain('Do not retry');
  });

  it('denies a write in a non-interactive run and keeps going', async () => {
    const transport = new ScriptedTransport({
      turns: [
        {
          toolCalls: [{ id: 'tu_1', name: 'write_file', input: { path: 'out.txt', content: 'x' } }],
        },
        { text: 'I could not write without permission.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'standard',
      // no prompter: unattended
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'write a file' }));
    await runtime.close();

    expect(
      events.some((event) => event.type === 'permission_decision' && event.decision === 'deny'),
    ).toBe(true);
    await expect(fs.access(path.join(root, 'out.txt'))).rejects.toThrow();
  });
});

describe('malformed model output', () => {
  it('tells the model when it invents a tool, and lists the real ones', async () => {
    const transport = new ScriptedTransport({
      turns: [
        { toolCalls: [{ id: 'tu_1', name: 'summon_database', input: {} }] },
        { text: 'Sorry, I used a tool that does not exist.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });

    await collect(runtime.loop.run({ instruction: 'do something' }));
    await runtime.close();

    const sent = JSON.stringify(transport.lastMessages());
    expect(sent).toContain('There is no tool named');
    expect(sent).toContain('read_file');
  });

  it('rejects bad arguments before the tool runs', async () => {
    const transport = new ScriptedTransport({
      turns: [
        // `path` is required and must be a string.
        { toolCalls: [{ id: 'tu_1', name: 'read_file', input: { path: 42 } }] },
        { text: 'Retrying with a path.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'read it' }));
    await runtime.close();

    expect(events.some((event) => event.type === 'tool_start')).toBe(false);
    expect(JSON.stringify(transport.lastMessages())).toContain('must be a string');
  });

  it('turns a workspace escape into a tool result the model can learn from', async () => {
    const transport = new ScriptedTransport({
      turns: [
        { toolCalls: [{ id: 'tu_1', name: 'read_file', input: { path: '../../../etc/passwd' } }] },
        { text: 'That path is outside the workspace.', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'read the password file' }));
    await runtime.close();

    const failed = events.find(
      (event): event is Extract<AgentEvent, { type: 'tool_end' }> => event.type === 'tool_end',
    )!;
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(transport.lastMessages())).toContain('escapes the workspace');
    // The run continued rather than aborting.
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'complete' });
  });

  it('stops and reports when the transport errors', async () => {
    const transport = new ScriptedTransport({
      turns: [
        {
          error: { code: 'PROVIDER_CREDITS_EXHAUSTED', message: 'prepaid credits exhausted', retryable: false },
        },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      sessionRoot,
      auditToFile: false,
    });

    const events = await collect(runtime.loop.run({ instruction: 'anything' }));
    await runtime.close();

    expect(events.some((event) => event.type === 'error' && event.code === 'PROVIDER_CREDITS_EXHAUSTED')).toBe(
      true,
    );
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'error' });
  });
});

describe('budgets and cancellation', () => {
  it('stops at the step budget and says how to resume', async () => {
    const turns = Array.from({ length: 10 }, (_, index) => ({
      toolCalls: [{ id: `tu_${index}`, name: 'git_status', input: {} }],
    }));
    const transport = new ScriptedTransport({ turns });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
      maxSteps: 3,
    });

    const events = await collect(runtime.loop.run({ instruction: 'loop forever' }));
    await runtime.close();

    expect(transport.consumedTurns).toBe(3);
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'max_steps' });
    const notice = events.find(
      (event): event is Extract<AgentEvent, { type: 'notice' }> =>
        event.type === 'notice' && event.message.includes('eventium resume'),
    );
    expect(notice).toBeDefined();
  });

  // A step bound the caller did not validate. Measured before the fix: 2.5 ran
  // THREE model calls and ended 'complete', with no resume notice, and 0 or
  // -1 ran NONE and also ended 'complete', reporting finished work that never
  // started. The bound is now a whole number of at least one: a fraction
  // rounds DOWN, so the loop never makes more calls than it was given.
  it.each([
    [2.5, 2],
    [0, 1],
    [-1, 1],
  ])('treats maxSteps %s as a bound of %s calls, and says it stopped', async (given, calls) => {
    const turns = Array.from({ length: 10 }, (_, index) => ({
      toolCalls: [{ id: `tu_${index}`, name: 'git_status', input: {} }],
    }));
    const transport = new ScriptedTransport({ turns });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
      maxSteps: given,
    });

    const events = await collect(runtime.loop.run({ instruction: 'loop forever' }));
    await runtime.close();

    expect(transport.consumedTurns).toBe(calls);
    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'max_steps' });
    const notice = events.find(
      (event): event is Extract<AgentEvent, { type: 'notice' }> =>
        event.type === 'notice' && event.message.includes('eventium resume'),
    );
    expect(notice?.message).toContain(`Stopped after ${calls} turns`);
  });

  it('stops promptly when cancelled and records the session as cancelled', async () => {
    const transport = new ScriptedTransport({
      turns: [
        { toolCalls: [{ id: 'tu_1', name: 'git_status', input: {} }] },
        { toolCalls: [{ id: 'tu_2', name: 'git_status', input: {} }] },
        { text: 'done', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });

    const controller = new AbortController();
    const events: AgentEvent[] = [];
    for await (const event of runtime.loop.run({
      instruction: 'go',
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === 'turn_end') controller.abort();
    }
    await runtime.close();

    expect(events.at(-1)).toMatchObject({ type: 'session_end', reason: 'cancelled' });
    expect(transport.consumedTurns).toBeLessThan(3);
  });
});

describe('resume', () => {
  it('continues a checkpointed session with its history intact', async () => {
    const first = new ScriptedTransport({
      turns: [
        {
          text: 'Noting the file.',
          toolCalls: [{ id: 'tu_1', name: 'read_file', input: { path: 'src/math.ts' } }],
        },
        { text: 'I have read it.', stopReason: 'end_turn' },
      ],
    });

    const runtimeA = await createRuntime({
      workspaceRoot: root,
      transport: first,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });
    await collect(runtimeA.loop.run({ instruction: 'read src/math.ts' }));
    const sessionId = runtimeA.loop.sessionMeta!.id;
    await runtimeA.close();

    // Reload from disk, as `eventium resume` does.
    const store = new SessionStore({ root: sessionRoot });
    const checkpoint = await store.load(root, sessionId);
    expect(checkpoint).not.toBeNull();
    expect(checkpoint!.meta.turns).toBe(2);

    const second = new ScriptedTransport({ turns: [{ text: 'Continuing.', stopReason: 'end_turn' }] });
    const runtimeB = await createRuntime({
      workspaceRoot: root,
      transport: second,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
      resume: checkpoint!,
    });

    await collect(runtimeB.loop.run({ instruction: 'now summarise it' }));
    await runtimeB.close();

    // The resumed turn carried the earlier conversation, including the tool
    // result from before the restart.
    const sent = second.requests[0]!.messages;
    expect(sent.length).toBeGreaterThan(3);
    expect(JSON.stringify(sent)).toContain('read src/math.ts');
    expect(JSON.stringify(sent)).toContain('export function add');
    expect(JSON.stringify(sent.at(-1))).toContain('now summarise it');

    // Same session, turn count carried forward.
    expect(runtimeB.loop.sessionMeta!.id).toBe(sessionId);
    expect(runtimeB.loop.sessionMeta!.turns).toBe(3);
  });

  it('carries remembered permissions across a resume', async () => {
    const prompter = vi.fn(async () => ({
      decision: 'allow' as const,
      reason: 'approved once',
      remember: true,
    }));

    const first = new ScriptedTransport({
      turns: [
        {
          toolCalls: [
            { id: 'tu_1', name: 'write_file', input: { path: 'notes.txt', content: 'one\n' } },
          ],
        },
        { text: 'written', stopReason: 'end_turn' },
      ],
    });

    const runtimeA = await createRuntime({
      workspaceRoot: root,
      transport: first,
      model: 'm',
      client,
      permissionMode: 'strict',
      prompter,
      sessionRoot,
      auditToFile: false,
    });
    await collect(runtimeA.loop.run({ instruction: 'write notes' }));
    const sessionId = runtimeA.loop.sessionMeta!.id;
    await runtimeA.close();
    expect(prompter).toHaveBeenCalledTimes(1);

    const store = new SessionStore({ root: sessionRoot });
    const checkpoint = await store.load(root, sessionId);
    expect(checkpoint!.rememberedPermissions.length).toBeGreaterThan(0);

    const second = new ScriptedTransport({
      turns: [
        {
          toolCalls: [
            { id: 'tu_2', name: 'write_file', input: { path: 'notes.txt', content: 'two\n' } },
          ],
        },
        { text: 'written again', stopReason: 'end_turn' },
      ],
    });

    const runtimeB = await createRuntime({
      workspaceRoot: root,
      transport: second,
      model: 'm',
      client,
      permissionMode: 'strict',
      prompter,
      sessionRoot,
      auditToFile: false,
      resume: checkpoint!,
    });
    await collect(runtimeB.loop.run({ instruction: 'write notes again' }));
    await runtimeB.close();

    // Not asked a second time for the same file.
    expect(prompter).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(root, 'notes.txt'), 'utf8')).toBe('two\n');
  });
});

describe('audit trail', () => {
  it('records every permission decision and tool effect', async () => {
    const transport = new ScriptedTransport({
      turns: [
        {
          toolCalls: [
            {
              id: 'tu_1',
              name: 'edit_file',
              input: { path: 'src/math.ts', old_string: 'a - b', new_string: 'a + b' },
            },
          ],
        },
        { text: 'done', stopReason: 'end_turn' },
      ],
    });

    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client,
      permissionMode: 'trusted',
      prompter: allowAll,
      sessionRoot,
      auditToFile: false,
    });

    await collect(runtime.loop.run({ instruction: 'fix add' }));
    await runtime.close();

    const events = runtime.auditRecords.records.map((record) => record.event);
    expect(events).toContain('run.start');
    expect(events).toContain('permission.decision');
    expect(events).toContain('file.edit');
    expect(events).toContain('run.end');

    const decision = runtime.auditRecords.records.find(
      (record) => record.event === 'permission.decision',
    )!;
    expect(decision.data.decision).toBe('allow');
    expect(decision.data.tool).toBe('edit_file');
  });
});
