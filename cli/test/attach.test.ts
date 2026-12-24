/**
 * Attaching files from the terminal: `/attach`, a dragged file's pasted path
 * (confirmed, never assumed), `exec --attach`, and regenerate carrying them.
 *
 * Reading, framing and refusing are tested in the runtime's own suite. What is
 * tested HERE is the wiring: which request gets which block, that a path in a
 * sentence is never read, and that a refusal stops `exec` before any agent.
 * `buildRuntime` and `runInstruction` are stubbed; the subject is what they
 * are handed.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionStore, attachmentBlock } from '@eventium/agent-runtime';

const runs: { instruction: string; attachmentBlock?: string }[] = [];

vi.mock('../src/agent.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agent.js')>();
  return {
    ...actual,
    buildRuntime: vi.fn(async () => ({ close: async () => {}, loop: { sessionMeta: undefined }, tools: { list: () => [] } })),
    runInstruction: vi.fn(async (_c: unknown, _r: unknown, instruction: string, options: { attachmentBlock?: string } = {}) => {
      runs.push({ instruction, ...(options.attachmentBlock ? { attachmentBlock: options.attachmentBlock } : {}) });
      return { exitCode: 0, sessionId: 's', turns: 1, usage: { input_tokens: 0, output_tokens: 0 }, finalMessage: 'ok', reason: 'complete', elapsedMs: 1 };
    }),
  };
});

const { runChat } = await import('../src/commands/chat.js');
const { runExec } = await import('../src/commands/exec.js');
const { runRegenerate } = await import('../src/commands/regenerate.js');
const agent = await import('../src/agent.js');
const { Style } = await import('../src/ui/terminal.js');
const { glyphs } = await import('../src/ui/brand.js');

let dir: string;
let home: string;
let notes: string;
let spaced: string;
let binary: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'ev-attach-cli-'));
  home = mkdtempSync(path.join(os.tmpdir(), 'ev-attach-home-'));
  process.env.EVENTIUM_HOME = home;
  notes = path.join(dir, 'notes.md');
  spaced = path.join(dir, 'my notes.txt');
  binary = path.join(dir, 'shot.png');
  writeFileSync(notes, '# Notes\nthe content');
  writeFileSync(spaced, 'spaced content');
  writeFileSync(binary, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
});

afterAll(() => {
  delete process.env.EVENTIUM_HOME;
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  runs.length = 0;
  vi.mocked(agent.buildRuntime).mockClear();
});

function context(lines: string[], answers: boolean[] = []) {
  const written: string[] = [];
  const asked: string[] = [];
  const ctx = {
    interactive: true,
    workspaceRoot: dir,
    model: 'm',
    permissionMode: 'standard',
    width: 80,
    config: {},
    endpoint: { isProduction: true, baseUrl: 'https://api.eventium.ai' },
    style: new Style({ enabled: false, trueColour: false }),
    glyphs: glyphs(false),
    write: (text: string) => written.push(text),
    renderer: { summary: vi.fn(), render: vi.fn(), lastMessage: '' },
    prompter: {
      ask: vi.fn(async () => (lines.length ? lines.shift()! : null)),
      confirm: vi.fn(async (question: string) => {
        asked.push(question);
        return answers.shift() ?? false;
      }),
    },
  };
  return { ctx: ctx as never, said: () => written.join(''), asked };
}

const args = (positionals: string[] = [], flags: [string, string | true][] = []) =>
  ({ command: '', positionals, flags: new Map(flags), passthrough: [] }) as never;

describe('the interactive agent', () => {
  it('/attach sends the file with the NEXT request only', async () => {
    const { ctx, said } = context([`/attach ${notes}`, 'summarise it', 'and now this']);
    await runChat(ctx, args());
    expect(runs.map((r) => r.instruction)).toEqual(['summarise it', 'and now this']);
    expect(runs[0]!.attachmentBlock).toBe(attachmentBlock([{ name: 'notes.md', path: notes, bytes: 19, text: '# Notes\nthe content' }]));
    expect(runs[1]!.attachmentBlock).toBeUndefined();
    expect(said()).toContain('notes.md');
    expect(said()).toContain('goes with your next message');
  });

  it('a dragged file (a line that is only a path) is attached once confirmed, and not sent', async () => {
    const pasted = process.platform === 'win32' ? `"${spaced}"` : spaced.replace(/ /g, '\\ ');
    const { ctx, asked } = context([pasted, 'read it'], [true]);
    await runChat(ctx, args());
    expect(asked).toHaveLength(1);
    expect(runs.map((r) => r.instruction)).toEqual(['read it']);
    expect(runs[0]!.attachmentBlock).toContain('spaced content');
  });

  it('declining the prompt sends the line as the instruction it was', async () => {
    const { ctx } = context([notes], [false]);
    await runChat(ctx, args());
    expect(runs).toEqual([{ instruction: notes }]);
  });

  it('a path inside a sentence is never read and never asked about', async () => {
    const sentence = `why is ${notes} so short?`;
    const { ctx, asked } = context([sentence]);
    await runChat(ctx, args());
    expect(asked).toHaveLength(0);
    expect(runs).toEqual([{ instruction: sentence }]);
  });

  it('a binary file is refused with the reason, and nothing is attached', async () => {
    const { ctx, said } = context([`/attach ${binary}`, 'go']);
    await runChat(ctx, args());
    expect(said()).toContain('Not attached:');
    expect(said()).toContain('accepts text only');
    expect(runs).toEqual([{ instruction: 'go' }]);
  });

  it('/detach clears what was attached', async () => {
    const { ctx } = context([`/attach ${notes}`, '/detach', 'go']);
    await runChat(ctx, args());
    expect(runs).toEqual([{ instruction: 'go' }]);
  });
});

describe('eventium exec --attach', () => {
  it('parses from a real command line: the path is the flag\u2019s value, not part of the task', async () => {
    // The tests below build their flags by hand, which bypasses the parser;
    // they passed while `attach` was not registered as a value flag.
    const { parseArgs } = await import('../src/args.js');
    const parsed = parseArgs(['exec', '--attach', notes, 'summarise', 'it']);
    expect(parsed.flags.get('attach')).toBe(notes);
    expect(parsed.positionals).toEqual(['summarise', 'it']);
  });

  it('refuses before building any agent when the file cannot be attached', async () => {
    const { ctx } = context([]);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await runExec(ctx, args(['summarise'], [['attach', binary]]));
    stderr.mockRestore();
    expect(code).toBe(2);
    expect(agent.buildRuntime).not.toHaveBeenCalled();
  });

  it('sends the file with the task', async () => {
    const { ctx } = context([]);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runExec(ctx, args(['summarise'], [['attach', notes]]));
    stderr.mockRestore();
    stdout.mockRestore();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.attachmentBlock).toContain('the content');
  });
});

describe('eventium regenerate', () => {
  it('asks again with the files the request was asked with', async () => {
    const block = attachmentBlock([{ name: 'notes.md', path: notes, bytes: 19, text: '# Notes\nthe content' }])!;
    const store = new SessionStore();
    const meta = await store.create({ workspaceRoot: dir, model: 'm', title: 't', surface: 'cli' });
    await store.saveCheckpoint({
      meta,
      messages: [
        { role: 'user', content: [{ type: 'text', text: block }, { type: 'text', text: 'summarise it' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'a summary' }] },
      ],
      plan: [],
      rememberedPermissions: [],
    });
    const { ctx, said } = context([]);
    await runRegenerate(ctx, args([meta.id]));
    expect(runs).toEqual([{ instruction: 'summarise it', attachmentBlock: block }]);
    expect(said()).toContain('attached again');
  });
});
