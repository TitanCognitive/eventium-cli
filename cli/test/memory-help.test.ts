import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { helpText } from '../src/commands/help.js';
import {
  MEMORY_ACTIONS,
  memoryActionWords,
  memoryUsage,
  resolveMemoryAction,
} from '../src/commands/memory-actions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const plain = { bold: (s: string) => s, dim: (s: string) => s } as never;

/**
 * Found on the published 0.3.6: `eventium memory --help` printed
 * "eventium memory [recall <query> | list | status]" and "Nothing is uploaded by
 * this command", while the command also dispatched init, clients, repair,
 * remove and remember -- the last of which stores text. A reviewer concluded
 * from the help that the CLI had no write.
 */
describe('eventium memory help is the dispatcher’s own table', () => {
  const dispatched = (): string[] => {
    const source = readFileSync(path.join(here, '..', 'src', 'commands', 'memory.ts'), 'utf8');
    const body = source.slice(source.indexOf('export async function runMemory'), source.indexOf('default:'));
    return [...body.matchAll(/case '([a-z]+)':/g)].map((m) => m[1]!);
  };

  it('every action the dispatcher handles is in the table, and nothing else is', () => {
    const cases = dispatched();
    // The control: the dispatcher really was read.
    expect(cases.length).toBeGreaterThanOrEqual(8);
    expect([...cases].sort()).toEqual(MEMORY_ACTIONS.map((a) => a.name).sort());
  });

  it('the usage line names every action', () => {
    const usage = memoryUsage();
    for (const action of MEMORY_ACTIONS) expect(usage, action.name).toContain(action.name);
    expect(helpText(plain, 'memory')).toContain(usage);
  });

  it('the help says which actions write, and what', () => {
    const help = helpText(plain, 'memory').replace(/\s+/g, ' ');
    const writers = MEMORY_ACTIONS.filter((a) => a.writes !== 'nothing');
    // The control: there IS a writing action, so the next assertions bite.
    expect(writers.map((a) => a.name)).toContain('remember');
    expect(help).toContain('`remember` writes project memory');
    for (const action of writers) expect(help, action.name).toContain(`\`${action.name}\``);
  });

  it('no sentence claims the command does not write while a writing action exists', () => {
    const help = helpText(plain, 'memory').toLowerCase();
    for (const claim of ['nothing is uploaded', 'does not write', 'read-only', 'only reads what', 'nothing is stored']) {
      expect(help, claim).not.toContain(claim);
    }
  });

  it('an alias is named in the help and resolves to its action', () => {
    expect(resolveMemoryAction('recent')?.name).toBe('list');
    expect(resolveMemoryAction('uninstall')?.name).toBe('remove');
    expect(helpText(plain, 'memory')).toContain('`recent` is another name for `list`');
  });

  it('a word that is not an action resolves to nothing, including the MCP tool’s name', () => {
    for (const word of ['store', 'zzzbogus', 'memory_store', 'delete']) {
      expect(resolveMemoryAction(word), word).toBeUndefined();
    }
    expect(memoryActionWords()).not.toContain('store');
  });

  it('`memory <unknown> --help` is refused in main, not answered with help', () => {
    const main = readFileSync(path.join(here, '..', 'src', 'main.ts'), 'utf8');
    const block = main.slice(main.indexOf("if (wantsHelp && args.command !== '')"));
    const refusal = block.indexOf('resolveMemoryAction(word) === undefined');
    const answer = block.indexOf('context.write(helpText(context.style, args.command))');
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(answer);
  });
});
