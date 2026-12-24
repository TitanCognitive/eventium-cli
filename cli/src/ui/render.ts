/**
 * Render the runtime's event stream to a terminal.
 *
 * The runtime emits typed events and knows nothing about terminals; this is
 * the only place that decides what a developer sees. Two rules shape it:
 *
 *  - **Tool activity is visible.** An agent that edits files while showing a
 *    spinner is asking to be trusted blindly. Every tool call prints what it
 *    is about to do, and every result prints what happened.
 *  - **Nothing is dressed up.** A failed test prints as a failure, a timeout
 *    prints as a timeout rather than a failure, and a denied permission prints
 *    as the user's decision rather than an error.
 */

import { renderUnifiedDiff, type FileDiff, type MultiFilePatch } from '@eventium/agent-runtime';
import type { AgentEvent, ToolRisk } from '@eventium/agent-runtime';

import { authorizationAdvice } from '../advice.js';
import { type Glyphs } from './brand.js';
import {
  createTerminalMarkdownStream,
  renderMarkdownTerminal,
  terminalMarkdownOptions,
  type TerminalMarkdownOptions,
  type TerminalMarkdownStream,
} from './markdown.js';
import { Style, formatCount, formatDuration, truncate, wrapText } from './terminal.js';

export interface RendererOptions {
  style: Style;
  glyphs: Glyphs;
  width: number;
  write: (text: string) => void;
  /** Print the full diff of each change, not just its summary. */
  showDiffs?: boolean;
  /** Suppress tool-by-tool activity, for `exec --quiet`. */
  quiet?: boolean;
  /**
   * Render answers as Markdown: headings, lists, tables, code. For a
   * terminal only -- piped output keeps the answer's own text, which is what
   * a script or a file wants.
   */
  markdown?: boolean;
  /** ASCII rules and borders, for terminals without box drawing. */
  ascii?: boolean;
}

const RISK_LABEL: Record<ToolRisk, string> = {
  read: 'read',
  write: 'write',
  exec: 'run',
  network: 'network',
  memory_write: 'memory',
};

export class Renderer {
  private readonly style: Style;
  private readonly glyphs: Glyphs;
  private readonly width: number;
  private readonly write: (text: string) => void;
  private readonly showDiffs: boolean;
  private readonly quiet: boolean;

  /** True while assistant prose is streaming, so we know when to break a line. */
  private streaming = false;
  private readonly started = new Map<string, number>();
  private lastAssistantText = '';
  private readonly markdown: TerminalMarkdownOptions | null;
  /** The answer being streamed as Markdown, while one is. */
  private markdownStream: TerminalMarkdownStream | null = null;

  constructor(options: RendererOptions) {
    this.style = options.style;
    this.glyphs = options.glyphs;
    this.width = options.width;
    this.write = options.write;
    this.showDiffs = options.showDiffs ?? false;
    this.quiet = options.quiet ?? false;
    this.markdown = options.markdown
      ? terminalMarkdownOptions(this.style, this.width, options.ascii ?? false)
      : null;
  }

  /** The assistant text of the most recent completed message. */
  get lastMessage(): string {
    return this.lastAssistantText;
  }

  render(event: AgentEvent): void {
    switch (event.type) {
      case 'session_start':
        this.line(
          this.style.dim(
            `session ${event.sessionId.slice(0, 8)} ${this.glyphs.bullet} ${event.model} ${this.glyphs.bullet} ${event.workspaceRoot}`,
          ),
        );
        this.blank();
        break;

      case 'turn_start':
        break; // the turn boundary is implied by what follows

      case 'assistant_delta':
        this.streaming = true;
        if (this.markdown) {
          // Printed as each block becomes final, so nothing shown is taken
          // back; code lines appear as they complete.
          this.markdownStream ??= createTerminalMarkdownStream(this.markdown);
          this.write(this.markdownStream.push(event.text));
        } else {
          this.write(event.text);
        }
        break;

      case 'assistant_message':
        this.lastAssistantText = event.text;
        if (this.streaming) {
          this.endStream();
        } else if (event.text.trim() !== '') {
          if (this.markdown) this.write(renderMarkdownTerminal(event.text, this.markdown));
          else this.line(wrapText(event.text, this.width));
          this.blank();
        }
        break;

      case 'plan':
        this.renderPlan(event.steps);
        break;

      case 'permission_request':
        break; // the prompter itself is the visible part

      case 'permission_decision':
        if (event.decision === 'deny') {
          this.breakStream();
          this.line(
            `${this.style.warn(this.glyphs.cross)} ${this.style.warn('denied')} ${this.style.dim(event.reason)}`,
          );
        }
        break;

      case 'tool_start':
        if (this.quiet) break;
        this.breakStream();
        this.started.set(event.id, Date.now());
        this.line(
          `${this.style.faint(this.glyphs.arrow)} ${this.style.bold(
            truncate(event.description, this.width - 12),
          )} ${this.style.dim(`[${RISK_LABEL[event.risk]}]`)}`,
        );
        break;

      case 'tool_progress':
        if (this.quiet) break;
        this.line(`  ${this.style.dim(truncate(event.message, this.width - 4))}`);
        break;

      case 'tool_end':
        if (this.quiet) break;
        this.renderToolEnd(event);
        break;

      case 'usage':
        break; // reported once at the end rather than per turn

      case 'checkpoint':
        break; // a checkpoint is routine; saying so every turn is noise

      case 'notice':
        this.breakStream();
        this.line(this.renderNotice(event.level, event.message));
        break;

      case 'turn_end':
        // The terminal's version of the Apex turn footer. Duration and time
        // are the same facts the panel shows; the panel's Copy is a
        // terminal's ordinary text selection, and its Branch is a command,
        // so the footer names the command with the turn number filled in —
        // "fork at a turn" is unusable without knowing which turn you just
        // read.
        //
        // No feedback control: a thumb in a terminal, recorded locally with
        // nothing to read it, would be a button wired to nowhere.
        if (!this.quiet) {
          this.breakStream();
          this.line(this.renderTurnFooter(event));
        }
        break;

      case 'session_end':
        this.breakStream();
        break;

      case 'error':
        this.breakStream();
        this.line(
          `${this.style.danger(this.glyphs.cross)} ${this.style.danger(
            wrapText(event.message, this.width - 2, '  '),
          )}`,
        );
        if (event.requestId) {
          // Quotable: the only thing correlating this failure with the
          // service's own logs.
          this.line(this.style.dim(`  request id ${event.requestId}`));
        }
        if (event.retryable) {
          this.line(this.style.dim('  This looked transient. Running the command again may work.'));
        }
        // An authorization refusal arrives here, not in the command's catch:
        // the loop turns a transport error into an event rather than throwing
        // it out. Without this the developer sees only the server's sentence
        // and none of what to do about it.
        {
          const advice = authorizationAdvice(event.code);
          if (advice) {
            for (const line of advice.trimEnd().split('\n')) {
              this.line(this.style.dim(`  ${line}`));
            }
          }
        }
        break;
    }
  }

  private renderToolEnd(event: Extract<AgentEvent, { type: 'tool_end' }>): void {
    const startedAt = this.started.get(event.id);
    this.started.delete(event.id);
    const elapsed = startedAt ? ` ${this.style.dim(formatDuration(Date.now() - startedAt))}` : '';

    const marker = event.ok
      ? this.style.faint(this.glyphs.check)
      : this.style.danger(this.glyphs.cross);

    this.line(`  ${marker} ${truncate(event.summary, this.width - 12)}${elapsed}`);

    const patch = event.detail?.patch as MultiFilePatch | undefined;
    if (patch && this.showDiffs) {
      for (const file of patch.files) this.renderDiff(file);
    }
  }

  renderDiff(diff: FileDiff): void {
    const text = renderUnifiedDiff(diff);
    this.blank();
    for (const line of text.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) {
        this.line(`  ${this.style.bold(line)}`);
      } else if (line.startsWith('@@')) {
        this.line(`  ${this.style.faint(line)}`);
      } else if (line.startsWith('+')) {
        this.line(`  ${this.style.ok(line)}`);
      } else if (line.startsWith('-')) {
        this.line(`  ${this.style.danger(line)}`);
      } else {
        this.line(`  ${this.style.dim(line)}`);
      }
    }
    this.blank();
  }

  private renderPlan(steps: Extract<AgentEvent, { type: 'plan' }>['steps']): void {
    if (steps.length === 0) return;
    this.breakStream();
    for (const step of steps) {
      const marker =
        step.status === 'done'
          ? this.style.ok(this.glyphs.check)
          : step.status === 'failed'
            ? this.style.danger(this.glyphs.cross)
            : step.status === 'active'
              ? this.style.accent(this.glyphs.running)
              : this.style.dim(this.glyphs.pending);
      this.line(`  ${marker} ${step.title}`);
    }
    this.blank();
  }

  /**
   * The turn footer: how long it took, when it finished, and what to do next.
   *
   * Dim throughout. It is metadata beside an answer, and a footer that
   * competes with the answer for attention is worse than no footer.
   */
  private renderTurnFooter(event: {
    turn: number;
    durationMs: number;
    at: string;
  }): string {
    const parts: string[] = [];
    if (Number.isFinite(event.durationMs) && event.durationMs >= 0) {
      parts.push(`worked for ${formatDuration(event.durationMs)}`);
    }
    const at = new Date(event.at);
    if (!Number.isNaN(at.getTime())) {
      parts.push(at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    }
    parts.push(`fork here: eventium sessions --fork <id> --at-turn ${event.turn}`);
    return this.style.dim(`  ${parts.join('  \u00b7  ')}`);
  }

  private renderNotice(level: 'info' | 'warn' | 'error', message: string): string {
    const body = wrapText(message, this.width - 4, '  ');
    if (level === 'error') return `${this.style.danger(this.glyphs.cross)} ${this.style.danger(body)}`;
    if (level === 'warn') return `${this.style.warn(this.glyphs.warn)} ${this.style.warn(body)}`;
    return `${this.style.faint(this.glyphs.bullet)} ${this.style.dim(body)}`;
  }

  /** End a streaming line before printing something structural. */
  private breakStream(): void {
    if (this.streaming) this.endStream();
  }

  /** Finish the streamed answer: the rest of the Markdown, or end the raw line. */
  private endStream(): void {
    this.streaming = false;
    if (this.markdownStream) {
      // Ends with a newline already, as every rendered block does.
      this.write(this.markdownStream.end());
      this.markdownStream = null;
    } else {
      this.blank();
    }
  }

  line(text = ''): void {
    this.write(`${text}\n`);
  }

  blank(): void {
    this.write('\n');
  }

  /** A closing summary. Printed once, at the end of a run. */
  summary(options: {
    turns: number;
    usage: { input_tokens: number; output_tokens: number };
    sessionId: string;
    elapsedMs: number;
    reason: string;
  }): void {
    const parts = [
      `${options.turns} model call${options.turns === 1 ? '' : 's'}`,
      formatDuration(options.elapsedMs),
    ];
    if (options.usage.input_tokens || options.usage.output_tokens) {
      parts.push(
        `${formatCount(options.usage.input_tokens)} in / ${formatCount(options.usage.output_tokens)} out`,
      );
    }
    parts.push(`session ${options.sessionId.slice(0, 8)}`);

    this.line(this.style.dim(parts.join(` ${this.glyphs.bullet} `)));
    if (options.reason === 'cancelled') {
      this.line(
        this.style.dim(`Cancelled. Resume with: eventium resume ${options.sessionId.slice(0, 8)}`),
      );
    }
  }
}
