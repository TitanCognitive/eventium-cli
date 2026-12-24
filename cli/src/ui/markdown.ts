/**
 * The assistant's Markdown in a terminal: the CLI's styles handed to the
 * shared terminal emitter.
 *
 * The parser and the emitter live in the shared Eventium Assistant package
 * (`assistant-ui`), beside the HTML and DOM emitters that Eventium Chat, Apex
 * Web and VS Code use, so an answer means the same thing on every surface.
 * Only the choice of escape codes is made here, because only the CLI knows
 * whether the terminal shows colour.
 */

import type { TerminalMarkdownOptions } from '../../../assistant-ui/src/markdown-terminal.js';
import type { Style } from './terminal.js';

export {
  createTerminalMarkdownStream,
  renderMarkdownTerminal,
  type TerminalMarkdownOptions,
  type TerminalMarkdownStream,
} from '../../../assistant-ui/src/markdown-terminal.js';

export function terminalMarkdownOptions(style: Style, width: number, ascii: boolean): TerminalMarkdownOptions {
  const colour = style.colour;
  return {
    width,
    ascii,
    style: {
      bold: (text) => style.bold(text),
      italic: (text) => style.italic(text),
      // Without colour, inline code would be indistinguishable from prose, so
      // it keeps its backticks. Code blocks keep their frame instead: adding
      // backticks there would corrupt code copied from the terminal.
      code: colour ? (text) => style.accent(text) : (text) => `\`${text}\``,
      codeBlock: (text) => style.accent(text),
      heading: colour
        ? (text, level) => (level <= 3 ? style.bold(style.accent(text)) : style.bold(text))
        : (text, level) => `${'#'.repeat(Math.max(1, level - 2))} ${text}`,
      link: (text) => style.faint(text),
      faint: (text) => style.faint(text),
    },
  };
}
