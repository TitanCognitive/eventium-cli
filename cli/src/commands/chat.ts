/**
 * `eventium` — the interactive coding agent.
 *
 * A read-eval loop over the agent: the developer types an instruction, the
 * agent works with its tool activity visible, and the session persists so it
 * can be resumed after the terminal closes.
 *
 * Slash commands are handled here rather than passed to the model, because
 * `/exit` should exit rather than being interpreted.
 */

import { SessionStore, type SessionCheckpoint } from '@eventium/agent-runtime';

import type { ParsedArgs } from '../args.js';
import { buildRuntime, runInstruction } from '../agent.js';
import type { Context } from '../context.js';
import { banner, rule } from '../ui/brand.js';
import { VERSION } from '../version.js';

export async function runChat(
  context: Context,
  args: ParsedArgs,
  resume?: SessionCheckpoint,
): Promise<number> {
  const { style, glyphs, write } = context;

  if (!context.interactive) {
    write(
      `${style.danger('The interactive agent needs a terminal.')}\n` +
        `${style.dim('Use ‘eventium exec "<task>"’ for scripts and CI.')}\n`,
    );
    return 2;
  }

  write(
    `\n${banner(style, {
      version: VERSION,
      width: context.width,
      ascii: context.config.ascii ?? false,
    })}\n\n`,
  );

  write(`  ${style.dim('workspace')}  ${context.workspaceRoot}\n`);
  write(`  ${style.dim('model')}      ${context.model}\n`);
  write(`  ${style.dim('permission')} ${context.permissionMode}\n`);
  if (!context.endpoint.isProduction) {
    write(`  ${style.dim('endpoint')}   ${style.warn(context.endpoint.baseUrl)}\n`);
  }
  write('\n');
  write(
    `${style.dim(`  ${glyphs.bullet} /help for commands  ${glyphs.bullet} /exit to leave  ${glyphs.bullet} Ctrl-C stops the current step`)}\n`,
  );
  write(`${rule(style, context.width)}\n\n`);

  const runtime = await buildRuntime(context, {
    surface: 'cli',
    ...(resume === undefined ? {} : { resume }),
  });

  if (resume) {
    write(
      `${style.dim(`Resumed session ${resume.meta.id.slice(0, 8)} — ${resume.meta.turns} model calls, "${resume.meta.title}"`)}\n\n`,
    );
  }

  let exitCode = 0;

  try {
    for (;;) {
      const input = await context.prompter.ask(`${style.accent('›')} `);

      if (input === null) {
        write(`\n${style.dim('Goodbye.')}\n`);
        break;
      }

      const instruction = input.trim();
      if (instruction === '') continue;

      if (instruction.startsWith('/')) {
        const outcome = await handleSlash(context, runtime, instruction);
        if (outcome === 'exit') break;
        continue;
      }

      write('\n');
      const result = await runInstruction(context, runtime, instruction);
      exitCode = result.exitCode;

      write('\n');
      context.renderer.summary({
        turns: result.turns,
        usage: result.usage,
        sessionId: result.sessionId,
        elapsedMs: result.elapsedMs,
        reason: result.reason,
      });
      write('\n');

      // A cancelled run leaves the session resumable; the loop continues so a
      // developer can redirect rather than being thrown back to the shell.
      if (result.reason === 'error') {
        write(`${style.dim('The run stopped on an error. You can try again or change approach.')}\n\n`);
      }
    }
  } finally {
    await runtime.close();
  }

  const meta = runtime.loop.sessionMeta;
  if (meta) {
    write(`${style.dim(`Session saved. Resume with: eventium resume ${meta.id.slice(0, 8)}`)}\n`);
  }

  return exitCode;
}

type SlashOutcome = 'continue' | 'exit';

async function handleSlash(
  context: Context,
  runtime: Awaited<ReturnType<typeof buildRuntime>>,
  input: string,
): Promise<SlashOutcome> {
  const { style, write } = context;
  const [command, ...rest] = input.slice(1).split(/\s+/);

  switch (command) {
    case 'exit':
    case 'quit':
      return 'exit';

    case 'help':
      write(
        [
          '',
          `  ${style.bold('/help')}       this list`,
          `  ${style.bold('/exit')}       leave (the session is saved)`,
          `  ${style.bold('/model')}      show the active model`,
          `  ${style.bold('/tools')}      list the tools the agent may use`,
          `  ${style.bold('/permission')} show or change the permission mode`,
          `  ${style.bold('/audit')}      show what the agent has done this session`,
          `  ${style.bold('/sessions')}   list sessions for this repository`,
          `  ${style.bold('/clear')}      clear the screen`,
          '',
        ].join('\n'),
      );
      return 'continue';

    case 'model':
      write(`  ${context.model}\n\n`);
      return 'continue';

    case 'tools': {
      write('\n');
      for (const tool of runtime.tools.list()) {
        write(`  ${style.bold(tool.name.padEnd(16))} ${style.dim(`[${tool.risk}]`)} ${tool.description.split('.')[0]}.\n`);
      }
      write('\n');
      return 'continue';
    }

    case 'permission': {
      const requested = rest[0];
      if (!requested) {
        write(`  ${context.permissionMode}\n\n`);
        return 'continue';
      }
      // Deliberately not changeable mid-session: the runtime's permission
      // engine is constructed with the mode, and quietly rebuilding it would
      // discard the answers the user already gave.
      write(
        `  ${style.dim(
          'The permission mode is fixed for a session. Restart with --permission-mode, or set it in .eventium/config.json.',
        )}\n\n`,
      );
      return 'continue';
    }

    case 'audit': {
      const records = runtime.auditRecords.records;
      if (records.length === 0) {
        write(`  ${style.dim('Nothing yet.')}\n\n`);
        return 'continue';
      }
      write('\n');
      for (const record of records.slice(-30)) {
        write(`  ${style.dim(record.ts.slice(11, 19))} ${record.event.padEnd(22)} ${summarise(record.data)}\n`);
      }
      write('\n');
      return 'continue';
    }

    case 'sessions': {
      const store = new SessionStore();
      const sessions = await store.list(context.workspaceRoot, 10);
      write('\n');
      for (const session of sessions) {
        write(
          `  ${style.bold(session.id.slice(0, 8))} ${style.dim(session.updatedAt.slice(0, 16).replace('T', ' '))}  ${session.title}\n`,
        );
      }
      write('\n');
      return 'continue';
    }

    case 'clear':
      process.stdout.write('\u001b[2J\u001b[H');
      return 'continue';

    default:
      write(`  ${style.dim(`Unknown command /${command ?? ''}. Try /help.`)}\n\n`);
      return 'continue';
  }
}

function summarise(data: Record<string, unknown>): string {
  const interesting = ['path', 'tool', 'command', 'decision', 'sha', 'files'];
  const parts: string[] = [];
  for (const key of interesting) {
    const value = data[key];
    if (value === undefined) continue;
    parts.push(`${key}=${Array.isArray(value) ? value.join(',') : String(value)}`);
  }
  return parts.join(' ').slice(0, 100);
}
