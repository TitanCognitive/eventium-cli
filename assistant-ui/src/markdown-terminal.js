// The Eventium Assistant's Markdown, for a terminal.
//
// The third emitter over the ONE parser in ./markdown.js (the other two are
// the HTML and DOM emitters Eventium Chat, Apex Web and VS Code use). Same
// subset, same tree, so an answer means the same thing on every surface:
// headings, paragraphs, lists, quotes, fenced code, tables, rules, inline
// code, strong, emphasis and https/mailto links.
//
// Styling is INJECTED: this module writes no escape codes of its own, so it
// knows nothing about colour support. The caller passes functions (the CLI's
// Style methods) and they are applied one word at a time, never nested across
// a reset.
//
// MODEL TEXT IS SANITISED. A terminal executes what it is sent: an ESC
// sequence in an answer (or in a tool output the model repeats) can retitle
// the window, rewrite the clipboard (OSC 52) or redraw the screen. Every C0 and
// C1 control character except newline and tab is removed from the text BEFORE
// styling, so the only escape codes that reach the terminal are the caller's.
//
// Streaming: createTerminalMarkdownStream() prints a block once it is FINAL,
// at the parser's own cut points (markdownStreamCuts), and prints the lines of
// an open code block as each one completes. Nothing is ever printed twice or
// taken back, which is what a terminal needs, and the concatenated stream is
// byte-identical to rendering the whole answer at once (tested on every split).

import { MAX_SOURCE, markdownStreamCuts, parseMarkdown } from './markdown.js';

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Remove every control character a terminal would act on, except \n and \t. */
export function sanitizeTerminalText(text) {
  return String(text ?? '').replace(CONTROL, '');
}

const identity = (text) => text;

function resolveOptions(options = {}) {
  const style = options.style ?? {};
  const pick = (name) => (typeof style[name] === 'function' ? style[name] : identity);
  const ascii = options.ascii === true;
  return {
    width: Math.max(20, Math.floor(Number(options.width) || 80)),
    maxSource: Math.min(MAX_SOURCE, Math.max(1, Math.floor(Number(options.maxSource) || MAX_SOURCE))),
    bold: pick('bold'),
    italic: pick('italic'),
    code: pick('code'),
    codeBlock: pick('codeBlock'),
    heading: pick('heading'),
    link: pick('link'),
    faint: pick('faint'),
    bullet: ascii ? '-' : '\u2022',
    rule: ascii ? '-' : '\u2500',
    column: ascii ? '|' : '\u2502',
    cross: ascii ? '+' : '\u253c',
    bar: ascii ? '|' : '\u2502',
  };
}

// ── inline ──────────────────────────────────────────────────────────────────

/** Flatten inline nodes into styled pieces: { text, apply }. */
function pieces(nodes, o, apply = identity, out = []) {
  for (const node of nodes) {
    switch (node.t) {
      case 'text':
        out.push({ text: sanitizeTerminalText(node.v), apply });
        break;
      case 'code':
        out.push({ text: sanitizeTerminalText(node.v), apply: (s) => apply(o.code(s)), unbroken: true });
        break;
      case 'strong':
        pieces(node.c, o, (s) => apply(o.bold(s)), out);
        break;
      case 'em':
        pieces(node.c, o, (s) => apply(o.italic(s)), out);
        break;
      case 'a': {
        const label = plain(node.c);
        pieces(node.c, o, apply, out);
        // A terminal cannot follow a link it is not shown. The address is
        // printed, once, rather than hidden behind text the reader cannot click.
        if (label !== node.url) out.push({ text: ` (${sanitizeTerminalText(node.url)})`, apply: o.link });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** The raw text of inline nodes: what a link label is compared by. */
function plain(nodes) {
  return nodes.map((node) => (node.t === 'text' || node.t === 'code' ? node.v : node.c ? plain(node.c) : '')).join('');
}

/** Pieces into words: runs of non-space text, each a list of styled parts. */
function words(parts) {
  const out = [];
  let current = [];
  const close = () => {
    if (current.length) out.push(current);
    current = [];
  };
  for (const part of parts) {
    const chunks = part.text.split(/(\s+)/);
    for (const chunk of chunks) {
      if (chunk === '') continue;
      if (/^\s+$/.test(chunk)) close();
      else current.push({ text: chunk, apply: part.apply });
    }
  }
  close();
  return out;
}

const wordLength = (word) => word.reduce((sum, part) => sum + part.text.length, 0);
const wordText = (word) => word.map((part) => part.apply(part.text)).join('');
const wordPlain = (word) => word.map((part) => part.text).join('');

/** Inline nodes on one line, styled, and the visible text they print as. */
function flat(nodes, o) {
  const list = words(pieces(nodes, o));
  return { styled: list.map(wordText).join(' '), text: list.map(wordPlain).join(' ') };
}

/**
 * Wrap inline nodes to `width`, the first line after `first` and the rest
 * after `rest` (both already-styled prefixes of the given visible widths).
 */
function wrapInline(nodes, o, first = '', rest = '', prefixWidth = 0) {
  const limit = Math.max(10, o.width - prefixWidth);
  const lines = [];
  let line = [];
  let length = 0;
  for (const word of words(pieces(nodes, o))) {
    const size = wordLength(word);
    if (line.length && length + 1 + size > limit) {
      lines.push(line);
      line = [];
      length = 0;
    }
    length += (line.length ? 1 : 0) + size;
    line.push(word);
  }
  if (line.length || !lines.length) lines.push(line);
  return lines.map((words, index) => (index === 0 ? first : rest) + words.map(wordText).join(' '));
}

// ── blocks ──────────────────────────────────────────────────────────────────

function codeHeader(lang, o) {
  return `${o.faint(`${o.rule.repeat(3)}${lang ? ` ${sanitizeTerminalText(lang)}` : ''}`)}\n`;
}

function codeLine(line, o) {
  // Not wrapped and not indented, so code copied from the terminal is the code.
  return `${o.codeBlock(sanitizeTerminalText(line))}\n`;
}

function codeFooter(o) {
  return `${o.faint(o.rule.repeat(3))}\n`;
}

function table(block, o) {
  const head = block.head.map((nodes) => flat(nodes, o));
  const rows = block.rows.map((row) => row.map((nodes) => flat(nodes, o)));
  const widths = head.map((cell, column) =>
    Math.max(cell.text.length, ...rows.map((row) => row[column].text.length)),
  );
  const total = widths.reduce((sum, w) => sum + w, 0) + 3 * Math.max(0, widths.length - 1);

  if (total <= o.width) {
    const line = (cells, isHead) =>
      cells
        .map((cell, column) => {
          const shown = isHead ? o.bold(cell.styled) : cell.styled;
          return column === cells.length - 1 ? shown : shown + ' '.repeat(widths[column] - cell.text.length);
        })
        .join(` ${o.faint(o.column)} `);
    const out = [line(head, true)];
    out.push(o.faint(widths.map((w) => o.rule.repeat(w)).join(`${o.rule}${o.cross}${o.rule}`)));
    for (const row of rows) out.push(line(row, false));
    return `${out.join('\n')}\n`;
  }

  // Too wide for the terminal: one record per row, "heading: value", rather
  // than columns that wrap into each other and can no longer be read.
  const out = [];
  block.rows.forEach((row, r) => {
    if (r > 0) out.push(o.faint(o.rule.repeat(Math.min(o.width, 20))));
    row.forEach((nodes, column) => {
      const label = `${head[column].text}: `;
      const wrapped = wrapInline(nodes, o, o.bold(label), ' '.repeat(label.length), label.length);
      out.push(...wrapped);
    });
  });
  return `${out.join('\n')}\n`;
}

function renderBlock(block, o) {
  switch (block.t) {
    case 'p':
      return `${block.lines.flatMap((line) => wrapInline(line, o)).join('\n')}\n`;
    case 'h':
      return `${o.heading(flat(block.c, o).text, block.level)}\n`;
    case 'hr':
      return `${o.faint(o.rule.repeat(Math.min(o.width, 40)))}\n`;
    case 'code': {
      const lines = block.text === '' && !block.closed ? [] : block.text.split('\n');
      return codeHeader(block.lang, o) + lines.map((line) => codeLine(line, o)).join('') + codeFooter(o);
    }
    case 'table':
      return table(block, o);
    case 'list': {
      const out = [];
      block.items.forEach((parts, index) => {
        const marker = block.ordered ? `${index + 1}. ` : `${o.bullet} `;
        const hang = ' '.repeat(marker.length);
        parts.forEach((nodes, part) => {
          out.push(...wrapInline(nodes, o, part === 0 ? o.faint(marker) : hang, hang, marker.length));
        });
      });
      return `${out.join('\n')}\n`;
    }
    case 'quote': {
      const bar = `${o.faint(o.bar)} `;
      return `${block.lines.flatMap((line) => wrapInline(line, o, bar, bar, 2)).join('\n')}\n`;
    }
    default:
      return '';
  }
}

/** Blocks separated by one blank line, the shape both functions below share. */
function renderBlocks(blocks, o, started) {
  let out = '';
  for (const block of blocks) {
    const text = renderBlock(block, o);
    if (text === '') continue;
    out += (started.value ? '\n' : '') + text;
    started.value = true;
  }
  return out;
}

function normalise(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/**
 * Render a whole answer for a terminal. Past `maxSource` characters (the
 * parser's limit) the rest is printed as plain, sanitised text rather than
 * dropped: a terminal user has no other way to see it.
 */
export function renderMarkdownTerminal(source, options) {
  const o = resolveOptions(options);
  const text = normalise(source);
  const started = { value: false };
  let out = renderBlocks(parseMarkdown(text.slice(0, o.maxSource)), o, started);
  if (text.length > o.maxSource) out += sanitizeTerminalText(text.slice(o.maxSource));
  return out;
}

/**
 * Render an answer as it streams. `push(delta)` returns what can be printed
 * now; `end()` returns the rest. The concatenation of every return value is
 * exactly `renderMarkdownTerminal(the whole answer)`.
 */
export function createTerminalMarkdownStream(options) {
  const o = resolveOptions(options);
  const started = { value: false };
  let pending = ''; // normalised text not yet final
  let consumed = 0; // normalised characters already printed as Markdown
  let heldCR = false; // a trailing \r, which may be the first half of \r\n
  let fence = null; // { lines } of an open code block already started on screen
  let raw = false; // past maxSource: plain text from here on

  /** Print the open code block's new complete lines. */
  const fenceLines = (lang, lines) => {
    let out = '';
    if (!fence) {
      out += (started.value ? '\n' : '') + codeHeader(lang, o);
      started.value = true;
      fence = { lines: 0 };
    }
    for (const line of lines.slice(fence.lines)) out += codeLine(line, o);
    fence.lines = lines.length;
    return out;
  };

  /** Print final blocks; the first may be the code block already on screen. */
  const finish = (blocks) => {
    let out = '';
    let rest = blocks;
    if (fence && blocks.length && blocks[0].t === 'code') {
      const lines = blocks[0].text === '' && !blocks[0].closed ? [] : blocks[0].text.split('\n');
      for (const line of lines.slice(fence.lines)) out += codeLine(line, o);
      out += codeFooter(o);
      fence = null;
      rest = blocks.slice(1);
    }
    return out + renderBlocks(rest, o, started);
  };

  const drain = () => {
    let out = '';
    for (;;) {
      const room = o.maxSource - consumed;
      if (pending.length > room) {
        // The parser's limit falls inside this text: render up to it exactly
        // as the whole-answer render does, then plain text.
        out += finish(parseMarkdown(pending.slice(0, room)));
        out += sanitizeTerminalText(pending.slice(room));
        consumed += pending.length;
        pending = '';
        raw = true;
        return out;
      }
      const cuts = markdownStreamCuts(pending);
      if (cuts.stable > 0) {
        out += finish(parseMarkdown(pending.slice(0, cuts.stable)));
        consumed += cuts.stable;
        pending = pending.slice(cuts.stable);
        continue;
      }
      if (cuts.fence) out += fenceLines(cuts.fence.lang, cuts.fence.lines);
      return out;
    }
  };

  return {
    push(delta) {
      let text = String(delta ?? '');
      if (text === '') return '';
      if (heldCR) {
        text = `\r${text}`;
        heldCR = false;
      }
      if (text.endsWith('\r')) {
        heldCR = true;
        text = text.slice(0, -1);
      }
      if (raw) return sanitizeTerminalText(normalise(text));
      pending += normalise(text);
      return drain();
    },
    end() {
      if (heldCR) {
        heldCR = false;
        if (raw) return '\n';
        pending += '\n';
      }
      if (raw) return '';
      const out = drain();
      if (raw) return out;
      const tail = pending;
      pending = '';
      return out + finish(parseMarkdown(tail));
    },
  };
}
