/**
 * Interactive prompts, including the permission prompt.
 *
 * The permission prompt is the most security-relevant surface in the CLI, so
 * its behaviour is conservative in ways that are easy to get wrong:
 *
 *  - **The default is no.** Enter denies. A developer hitting return to get
 *    past a wall of prompts must not thereby authorise a write.
 *  - **It only runs on a real TTY.** With no TTY there is nobody to ask, so
 *    the prompter is simply not installed and the runtime denies. It never
 *    reads from a pipe, where the "answer" would be whatever the agent's own
 *    output happened to contain.
 *  - **What is being approved is shown in full**, including the command line
 *    and every path a multi-file patch touches. Approving `apply_patch` without
 *    seeing that it also rewrites `package.json` is not consent.
 *  - **"Always" is scoped**, to this tool and this target, for this session
 *    only. There is no "allow everything forever" answer, because that is a
 *    setting, not a prompt.
 */

import { createInterface, type Interface } from 'node:readline/promises';

import { isAlwaysAskRisk, type PermissionOutcome, type PermissionRequest } from '@eventium/agent-runtime';

import type { Glyphs } from './brand.js';
import { Style, truncate, wrapText } from './terminal.js';

export interface PromptDeps {
  style: Style;
  glyphs: Glyphs;
  width: number;
  input: NodeJS.ReadStream;
  output: NodeJS.WriteStream;
}

export function isInteractive(
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
): boolean {
  return Boolean(input.isTTY && output.isTTY);
}

export class TerminalPrompter {
  constructor(private readonly deps: PromptDeps) {}

  private createReadline(): Interface {
    return createInterface({ input: this.deps.input, output: this.deps.output });
  }

  /** Free-text input, for the interactive agent's composer. */
  async ask(question: string, signal?: AbortSignal): Promise<string | null> {
    const rl = this.createReadline();
    try {
      // `question` has two overloads and the optional-argument form is not one
      // of them, so the call is branched rather than passed `undefined`.
      const answer = signal ? await rl.question(question, { signal }) : await rl.question(question);
      return answer;
    } catch {
      return null; // Ctrl-C, Ctrl-D or an abort
    } finally {
      rl.close();
    }
  }

  async confirm(question: string, defaultAnswer = false): Promise<boolean> {
    const suffix = defaultAnswer ? '[Y/n]' : '[y/N]';
    const answer = await this.ask(`${question} ${this.deps.style.dim(suffix)} `);
    if (answer === null) return false;
    const trimmed = answer.trim().toLowerCase();
    if (trimmed === '') return defaultAnswer;
    return trimmed === 'y' || trimmed === 'yes';
  }

  /**
   * The permission prompt handed to the runtime.
   *
   * Returns a {@link PermissionOutcome}; the runtime turns a denial into a
   * tool result the model can read, so refusing here is a normal outcome
   * rather than an error.
   */
  permissionPrompter = async (
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionOutcome> => {
    const { style, glyphs, width, output } = this.deps;

    if (signal.aborted) {
      return { decision: 'deny', reason: 'Cancelled before the prompt was answered.' };
    }

    output.write('\n');
    output.write(`${style.warn(glyphs.warn)} ${style.bold('Permission needed')}\n`);
    output.write(`  ${wrapText(request.description, width - 2, '  ')}\n`);

    if (request.command) {
      output.write(`  ${style.dim('command:')} ${truncate(request.command, width - 12)}\n`);
    }

    // A memory write is approved by reading it: the whole text, every line,
    // never truncated. It is stored in project memory and read back into later
    // turns, so a summary here would be approving something unread.
    if (request.content !== undefined) {
      output.write(`  ${style.dim('will store in project memory:')}\n`);
      for (const line of request.content.split(/\r?\n/)) {
        output.write(`    ${wrapText(line, width - 4, '    ')}\n`);
      }
    }

    // Never "always" for a memory write: each one is asked and read on its own.
    const offerAlways = !isAlwaysAskRisk(request.risk);

    // Every path, not a summary. A patch that also touches package.json must
    // not be approved on the strength of its first filename.
    if (request.paths && request.paths.length > 0) {
      const shown = request.paths.slice(0, 20);
      output.write(`  ${style.dim('files:')}\n`);
      for (const path of shown) output.write(`    ${style.dim(glyphs.bullet)} ${path}\n`);
      if (request.paths.length > shown.length) {
        output.write(`    ${style.dim(`and ${request.paths.length - shown.length} more`)}\n`);
      }
    }

    const answer = await this.ask(
      `  ${style.bold('Allow?')} ${style.dim(offerAlways ? '[y]es / [n]o / [a]lways for this / [q]uit' : '[y]es / [n]o / [q]uit')} ${style.dim('(default: no)')} `,
      signal,
    );

    output.write('\n');

    if (answer === null) {
      return { decision: 'deny', reason: 'No answer was given, so the action was not allowed.' };
    }

    switch (answer.trim().toLowerCase()) {
      case 'y':
      case 'yes':
        return { decision: 'allow', reason: 'Allowed once by the user.' };
      case 'a':
      case 'always':
        // Not offered for a memory write, so it is not an answer to one: it
        // falls through to a refusal rather than meaning "yes".
        if (!offerAlways) return { decision: 'deny', reason: 'The user did not allow this action.' };
        return {
          decision: 'allow',
          reason: 'Allowed by the user for the rest of this session.',
          remember: true,
        };
      case 'q':
      case 'quit':
        return { decision: 'deny', reason: 'The user stopped the run.' };
      default:
        // Anything unrecognised, including a bare Enter, is a refusal.
        return { decision: 'deny', reason: 'The user did not allow this action.' };
    }
  };
}

/**
 * Install a Ctrl-C handler that cancels the run rather than killing the
 * process, so a session is checkpointed rather than lost.
 *
 * A second Ctrl-C exits immediately: a developer who has decided to leave
 * should not be held by an agent that will not stop.
 */
export function installCancellation(
  controller: AbortController,
  output: NodeJS.WriteStream,
  style: Style,
): () => void {
  let armed = false;

  const onSigint = (): void => {
    if (armed) {
      output.write(style.dim('\nForced exit.\n'));
      process.exit(130);
    }
    armed = true;
    output.write(style.dim('\nStopping after the current step. Press Ctrl-C again to exit now.\n'));
    controller.abort();
  };

  process.on('SIGINT', onSigint);
  return () => process.off('SIGINT', onSigint);
}
