/**
 * The CLI renders answers as Markdown in a terminal, through the shared
 * emitter, and leaves piped output as the answer's own text.
 *
 * The emitter's own properties (exact cut points, stream == whole on every
 * split, sanitisation) are tested in `assistant-ui`. What is tested here is
 * the WIRING: that the Renderer uses it when asked, does not when not, ends
 * a streamed answer once, and flushes what it was holding when a tool step
 * interrupts.
 */

import { describe, expect, it } from 'vitest';

import { glyphs } from '../src/ui/brand.js';
import { renderMarkdownTerminal, terminalMarkdownOptions } from '../src/ui/markdown.js';
import { Renderer } from '../src/ui/render.js';
import { Style } from '../src/ui/terminal.js';

const ANSWER = [
  '## Result',
  '',
  'The parser **matches** links on `escaped` text.',
  '',
  '| file | change |',
  '|---|---|',
  '| a.ts | +3 |',
  '',
  '```ts',
  'const x = 1;',
  '```',
  '',
].join('\n');

function renderer(options: { markdown: boolean; colour?: boolean }) {
  const out: string[] = [];
  const style = new Style({ enabled: options.colour ?? false, trueColour: false });
  const r = new Renderer({
    style,
    glyphs: glyphs(false),
    width: 80,
    write: (text) => out.push(text),
    markdown: options.markdown,
    ascii: false,
  });
  return { r, out, style, text: () => out.join('') };
}

const delta = (text: string) => ({ type: 'assistant_delta', text }) as const;
const message = (text: string) => ({ type: 'assistant_message', text }) as const;

describe('answers in a terminal are rendered as Markdown', () => {
  it('streams the rendered answer, identical to rendering it whole', () => {
    const { r, text, style } = renderer({ markdown: true });
    for (let at = 0; at < ANSWER.length; at += 7) r.render(delta(ANSWER.slice(at, at + 7)));
    r.render(message(ANSWER));
    expect(text()).toBe(renderMarkdownTerminal(ANSWER, terminalMarkdownOptions(style, 80, false)));
    expect(text()).toContain('# Result'); // no colour: the heading keeps a marker
    expect(text()).toContain('`escaped`'); // ...and inline code its backticks
    expect(text()).toContain('a.ts │ +3');
    expect(text()).not.toContain('|---|');
    expect(r.lastMessage).toBe(ANSWER);
  });

  it('control: without the option the answer is written exactly as received', () => {
    const { r, text } = renderer({ markdown: false });
    for (let at = 0; at < ANSWER.length; at += 7) r.render(delta(ANSWER.slice(at, at + 7)));
    r.render(message(ANSWER));
    expect(text()).toBe(`${ANSWER}\n`);
  });

  it('renders an answer that arrives whole, without deltas', () => {
    const { r, text } = renderer({ markdown: true });
    r.render(message('- one\n- two'));
    expect(text()).toBe('• one\n• two\n\n');
  });

  it('flushes what it was holding when a tool step interrupts the answer', () => {
    const { r, text } = renderer({ markdown: true });
    r.render(delta('Let me check **the'));
    expect(text()).toBe(''); // the paragraph is not final yet
    r.render({ type: 'tool_start', id: 't1', tool: 'read_file', description: 'Read a.ts', risk: 'read' } as never);
    expect(text().startsWith('Let me check **the\n')).toBe(true);
  });

  it('strips control sequences from the answer, keeping only its own escape codes', () => {
    const { r, text } = renderer({ markdown: true, colour: true });
    r.render(message('look\u001b]52;c;ZXZpbA==\u0007 here and **bold**'));
    const escapes = text().match(/\u001b[^m]*m|\u001b/g) ?? [];
    // Every escape left is an SGR colour code the Style wrote.
    expect(escapes.every((code) => /^\u001b\[[0-9;]*m$/.test(code))).toBe(true);
    expect(text()).not.toContain('\u0007');
    expect(text()).toContain('\u001b[1mbold');
  });
});
