/**
 * Terminal primitives: colour, width, and the brand palette.
 *
 * Eventium's identity is black, charcoal, white and grayscale with minimal
 * decoration, so the palette here is almost entirely greys. One accent exists
 * — the cyan the reversed logo uses on dark surfaces — and it is reserved for
 * the mark and for things the user must not miss.
 *
 * Colour is suppressed when the stream is not a TTY, when `NO_COLOR` is set
 * (the de-facto standard), when `TERM=dumb`, and when `FORCE_COLOR=0`. A CLI
 * whose output is piped into a file should produce text, not escape codes.
 */

const RESET = '\u001b[0m';

export interface ColourSupport {
  enabled: boolean;
  trueColour: boolean;
}

export function detectColour(stream: NodeJS.WriteStream = process.stdout): ColourSupport {
  const env = process.env;
  if (env.FORCE_COLOR === '0' || env.NO_COLOR !== undefined) {
    return { enabled: false, trueColour: false };
  }
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') {
    return { enabled: true, trueColour: env.COLORTERM === 'truecolor' };
  }
  if (env.TERM === 'dumb') return { enabled: false, trueColour: false };
  if (!stream.isTTY) return { enabled: false, trueColour: false };
  return { enabled: true, trueColour: env.COLORTERM === 'truecolor' };
}

export class Style {
  constructor(private readonly support: ColourSupport) {}

  /** Whether escape codes are written at all. */
  get colour(): boolean {
    return this.support.enabled;
  }

  private wrap(code: string, text: string): string {
    return this.support.enabled ? `${code}${text}${RESET}` : text;
  }

  /** Primary text. */
  bold(text: string): string {
    return this.wrap('\u001b[1m', text);
  }

  /** Supporting detail — the charcoal of the palette. */
  dim(text: string): string {
    return this.wrap('\u001b[2m', text);
  }

  italic(text: string): string {
    return this.wrap('\u001b[3m', text);
  }

  underline(text: string): string {
    return this.wrap('\u001b[4m', text);
  }

  /** The one accent, from the reversed logo. Used sparingly. */
  accent(text: string): string {
    return this.wrap(this.support.trueColour ? '\u001b[38;2;56;189;248m' : '\u001b[36m', text);
  }

  /** A state that needs attention but is not an error. */
  warn(text: string): string {
    return this.wrap('\u001b[33m', text);
  }

  /** A failure. */
  danger(text: string): string {
    return this.wrap('\u001b[31m', text);
  }

  /** Something that worked. Deliberately restrained: not every success is green. */
  ok(text: string): string {
    return this.wrap('\u001b[32m', text);
  }

  /** Mid-grey, for structure such as rules and gutters. */
  faint(text: string): string {
    return this.wrap(this.support.trueColour ? '\u001b[38;2;130;140;155m' : '\u001b[90m', text);
  }
}

export function terminalWidth(stream: NodeJS.WriteStream = process.stdout): number {
  const columns = stream.columns ?? 0;
  if (!columns || columns < 20) return 80;
  return Math.min(columns, 120);
}

/** Visible length, ignoring ANSI escapes. */
export function visibleLength(text: string): number {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '').length;
}

/** Wrap text to a width, preserving existing newlines and indenting continuations. */
export function wrapText(text: string, width: number, indent = ''): string {
  const limit = Math.max(20, width - indent.length);
  const out: string[] = [];

  for (const paragraph of text.split('\n')) {
    if (paragraph.trim() === '') {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      if (line === '') {
        line = word;
      } else if (visibleLength(line) + 1 + visibleLength(word) <= limit) {
        line += ` ${word}`;
      } else {
        out.push(line);
        line = word;
      }
    }
    if (line !== '') out.push(line);
  }

  return out.map((line, index) => (index === 0 ? line : indent + line)).join('\n');
}

/** Truncate to a visible width, with an ellipsis. */
export function truncate(text: string, width: number): string {
  if (visibleLength(text) <= width) return text;
  return `${text.slice(0, Math.max(0, width - 1))}…`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}
