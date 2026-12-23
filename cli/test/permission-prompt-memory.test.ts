/**
 * The terminal's permission prompt for a memory write (the always-ask tier).
 *
 * Security review, 2026-12-23: every write to project memory is read by a
 * person in full and the answer is never remembered. The runtime refuses to
 * cache it regardless; this pins the terminal half, which must SHOW the whole
 * text (the description is short and may be truncated) and must not offer an
 * "always" the runtime would not honour. Typing "a" out of habit is a refusal,
 * never a yes.
 */
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import type { PermissionRequest } from '@eventium/agent-runtime';

import { GLYPHS } from '../src/ui/brand.js';
import { TerminalPrompter } from '../src/ui/prompt.js';
import { Style } from '../src/ui/terminal.js';

async function answer(request: PermissionRequest, typed: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.on('data', (chunk: Buffer) => (shown += chunk.toString('utf8')));
  const prompter = new TerminalPrompter({
    style: new Style({ enabled: false, trueColour: false }),
    glyphs: GLYPHS.unicode,
    width: 80,
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
  });
  const pending = prompter.permissionPrompter(request, new AbortController().signal);
  setTimeout(() => input.write(`${typed}\n`), 10);
  const outcome = await pending;
  return { outcome, shown };
}

const FACT = 'Retries use exponential backoff capped at 30 seconds.';
const STORE: PermissionRequest = {
  tool: 'memory_store',
  risk: 'memory_write',
  description: 'memory_store({"text":"Retries use…"})',
  content: `${FACT}\nSecond line, kept as a line.`,
  input: { text: FACT },
};

describe('a memory write in the terminal', () => {
  it('shows every line of what it would store', async () => {
    const { shown } = await answer(STORE, 'n');
    expect(shown).toContain('will store in project memory:');
    expect(shown).toContain(FACT);
    expect(shown).toContain('Second line, kept as a line.');
  });

  it('does not offer "always", and "a" is a refusal, not a yes', async () => {
    const { shown, outcome } = await answer(STORE, 'a');
    expect(shown).toContain('[y]es / [n]o / [q]uit');
    expect(shown).not.toContain('[a]lways');
    expect(outcome.decision).toBe('deny');
    expect(outcome.remember).toBeFalsy();
  });

  it('"y" allows this one write, without remembering it', async () => {
    const { outcome } = await answer(STORE, 'y');
    expect(outcome.decision).toBe('allow');
    expect(outcome.remember).toBeFalsy();
  });

  it('control: an ordinary write still offers "always", and "a" remembers it', async () => {
    const { shown, outcome } = await answer(
      { tool: 'write_file', risk: 'write', description: 'write a.txt', input: {}, paths: ['a.txt'] },
      'a',
    );
    expect(shown).toContain('[a]lways for this');
    expect(shown).not.toContain('will store in project memory');
    expect(outcome).toMatchObject({ decision: 'allow', remember: true });
  });
});
