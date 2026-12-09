/**
 * Apex brand surface for the terminal.
 *
 * The CLI is one of Apex's three native interfaces, so it carries the Apex
 * mark — as the VS Code extension now does. The platform keeps the Eventium
 * name; the engineering surface is Apex.
 *
 * The mark is the Apex A from `Eventium_Apex/static/logos/apex-mark.svg`,
 * transcribed rather than redrawn. Its three paths are the source:
 *
 *     m18 43 14-27 14 27     two legs meeting at an apex
 *     M23.5 34h17            a crossbar, between the legs at that height
 *     M28 43l4-9 4 9         an inner counter, apex at the bar, feet at the
 *                            baseline
 *
 * Restraint is part of the identity: black, charcoal, white and grayscale,
 * minimal decorative effects. So the banner is four lines, one accent colour,
 * and it is not printed for scripted output. A CLI that paints a billboard
 * over a developer's scrollback is not professional, whatever its colours.
 */

import { Style, truncate, visibleLength } from './terminal.js';

/**
 * The Apex A, four rows on a 7-column grid.
 *
 * The divergence is derived from the SVG rather than eyeballed. At the
 * crossbar row the legs sit at columns 1 and 5, so the bar fills 2-4; one row
 * down they have diverged to 0 and 6, with the counter's feet at 2 and 4.
 * Same shape, at the resolution a terminal has.
 *
 * `/` and `\\` in BOTH variants, deliberately. The box-drawing diagonals
 * U+2571/U+2572 are the obvious Unicode choice and they are the wrong one:
 * they are frequently double-width, or gapped at the joins, in exactly the
 * consoles this module warns about below. So only the crossbar differs
 * between the modes — the one element where a box-drawing character is safe.
 *
 * Every row is the same visible width, asserted in `brand.test.ts`. A mark
 * that is half a column out in some terminals is not a mark.
 */
const MARK = ['   /\\  ', '  /  \\ ', ' /───\\ ', '/ / \\ \\'];

/** The same construction with characters every terminal font has. */
const MARK_ASCII = ['   /\\  ', '  /  \\ ', ' /---\\ ', '/ / \\ \\'];

const WORDMARK = 'EVENTIUM APEX';

export interface BannerOptions {
  version: string;
  /** What this invocation is: "developer agent", "login", … */
  subtitle?: string;
  /** Fall back to ASCII-only glyphs. */
  ascii?: boolean;
  width: number;
}

/**
 * The full banner, for an interactive session start.
 *
 * Never printed when stdout is not a TTY, when `--quiet` is passed, or for
 * `exec`: those outputs are read by scripts and by other programs.
 */
export function banner(style: Style, options: BannerOptions): string {
  const rows = options.ascii ? MARK_ASCII : MARK;
  const right = [
    '',
    style.bold(WORDMARK),
    style.faint(options.subtitle ?? 'developer agent'),
    style.dim(`v${options.version}`),
  ];

  return rows
    .map((row, index) => {
      const mark = style.accent(row);
      const text = right[index] ?? '';
      return text === '' ? `  ${mark}` : `  ${mark}   ${text}`;
    })
    .join('\n');
}

/**
 * One-line identity, for a non-interactive header.
 *
 * `/\` in both variants, for the same reason the mark uses ASCII diagonals:
 * the obvious Unicode choice here is `△`, and it is commonly rendered
 * double-width, which silently shifts everything after it on the line. The
 * glyph it replaced was `◈` — the Eventium cube's inner diamond, which was
 * right for the cube and says nothing about Apex.
 *
 * The `ascii` option is GONE from the signature rather than accepted and
 * ignored. There is nothing left for it to switch, and a parameter a function
 * takes and does not consult is a promise it is not keeping — a caller
 * passing `ascii: true` would reasonably expect it to matter.
 */
export function compactMark(style: Style, options: { version: string }): string {
  const glyph = '/\\';
  return `${style.accent(glyph)} ${style.bold(WORDMARK.toLowerCase())} ${style.dim(`v${options.version}`)}`;
}

/**
 * A horizontal rule in the charcoal of the palette.
 *
 * Both branches fill `width` exactly. They did not: the labelled branch
 * subtracted a further 2 from the budget, so
 * `rule(style, context.width, 'tools')` in `eventium agents` drew a rule two
 * columns shorter than the unlabelled `rule(style, context.width)` in
 * `eventium chat` — same function, same argument, two answers on the same
 * terminal. No caller indents, so nothing depended on the slack; the
 * disagreement between the two branches is what identified it as a slip
 * rather than an inset.
 *
 * A label wider than the rule is truncated rather than allowed to overflow.
 * The old `Math.max(0, …)` kept `repeat` from throwing on a negative count,
 * which is a different problem: the count was safe and the LINE still ran
 * past `width`, wrapping and shifting everything after it.
 */
export function rule(style: Style, width: number, label?: string): string {
  if (!label) return style.faint('─'.repeat(Math.max(0, width)));
  // Two spaces of padding plus at least one rule character either side.
  const text = ` ${truncate(label, Math.max(0, width - 4))} `;
  const remaining = Math.max(0, width - visibleLength(text));
  const left = Math.min(2, remaining);
  const right = remaining - left;
  return style.faint(`${'─'.repeat(left)}${text}${'─'.repeat(right)}`);
}

/**
 * Glyphs for activity lines. Each has an ASCII fallback, because a box-drawing
 * character that renders as a replacement square is worse than a hyphen.
 */
export const GLYPHS = {
  unicode: {
    bullet: '·',
    arrow: '→',
    check: '✓',
    cross: '✗',
    warn: '!',
    pending: '◦',
    running: '◆',
    gutter: '│',
    corner: '└',
    branch: '├',
    ellipsis: '…',
  },
  ascii: {
    bullet: '-',
    arrow: '->',
    check: 'OK',
    cross: 'X',
    warn: '!',
    pending: 'o',
    running: '*',
    gutter: '|',
    corner: '\\',
    branch: '+',
    ellipsis: '...',
  },
} as const;

export type Glyphs = (typeof GLYPHS)['unicode'];

/**
 * Whether the terminal can be trusted with box-drawing characters.
 *
 * Windows consoles outside Windows Terminal frequently cannot, and a banner
 * full of replacement characters is a worse first impression than plain ASCII.
 */
export function preferAscii(): boolean {
  if (process.env.EVENTIUM_ASCII === '1') return true;
  if (process.env.EVENTIUM_ASCII === '0') return false;
  if (process.platform !== 'win32') return false;
  // Windows Terminal and VS Code's terminal both identify themselves and both
  // render Unicode correctly.
  return !(process.env.WT_SESSION || process.env.TERM_PROGRAM === 'vscode');
}

export function glyphs(ascii = preferAscii()): Glyphs {
  return ascii ? (GLYPHS.ascii as unknown as Glyphs) : GLYPHS.unicode;
}
