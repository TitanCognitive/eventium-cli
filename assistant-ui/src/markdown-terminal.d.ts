/** Types for ./markdown-terminal.js, for TypeScript consumers such as the CLI. */

export interface TerminalMarkdownStyle {
  bold?: (text: string) => string;
  italic?: (text: string) => string;
  /** Inline code. */
  code?: (text: string) => string;
  /** Each line of a fenced code block. */
  codeBlock?: (text: string) => string;
  /** `level` is the rendered level: Markdown `#` is 3, as in the HTML emitter. */
  heading?: (text: string, level: number) => string;
  /** The " (url)" printed after a link's label. */
  link?: (text: string) => string;
  /** Structure: rules, gutters, bullets, the code-block frame. */
  faint?: (text: string) => string;
}

export interface TerminalMarkdownOptions {
  style?: TerminalMarkdownStyle;
  /** Columns to wrap prose to. At least 20. */
  width?: number;
  /** ASCII bullets, rules and table borders, for terminals without box drawing. */
  ascii?: boolean;
  /** Characters rendered as Markdown before the rest is printed plain. Tests only. */
  maxSource?: number;
}

export interface TerminalMarkdownStream {
  /** Add text; returns what is final and can be printed now. */
  push(delta: string): string;
  /** The answer is complete; returns the rest. */
  end(): string;
}

export function sanitizeTerminalText(text: string): string;
export function renderMarkdownTerminal(source: string, options?: TerminalMarkdownOptions): string;
export function createTerminalMarkdownStream(options?: TerminalMarkdownOptions): TerminalMarkdownStream;
