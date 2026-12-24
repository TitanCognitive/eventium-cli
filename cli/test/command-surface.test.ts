/**
 * Every command the CLI dispatches is accounted for, and a permission mode
 * is never guessed at.
 *
 * ## Why this file exists
 *
 * The release requirement is that every advertised command, option
 * and flag be accounted for before acceptance, with an automated coverage
 * guard that detects newly introduced commands, subcommands or options
 * without corresponding acceptance coverage — using actual inventory
 * equality rather than hardcoded command counts.
 *
 * So the inventory is DERIVED from `COMMANDS` in `main.ts`, and three
 * independent surfaces are compared against it: the help text a user reads,
 * the acceptance matrix a tester follows, and this suite. A hardcoded count
 * would pass while a new command went untested, which is the failure the
 * requirement names.
 *
 * ## The defect that prompted the permission-mode half
 *
 * Found by EXECUTING the acceptance run rather than writing it:
 *
 * ```
 * eventium --permission-mode bogus agents
 *   exit 0
 *   permission mode   bogus
 * ```
 *
 * Three paths set this mode. The config file and the environment both
 * validated against the known list; the FLAG did not, and the flag is the
 * one a human types. The engine fails safe — `baselineDecision`'s default
 * arm asks rather than allows — so it was never an escalation, but a stated
 * intent was being discarded in silence, and `--permission-mode deney` in CI
 * turns deny-everything into ask-everything.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..');

/**
 * The commands the CLI actually dispatches, read from the registry.
 *
 * Deriving beats listing: a second list here would drift the first time
 * someone adds a command, which is precisely the drift this guard is for.
 */
function registryCommands(): string[] {
  const source = readFileSync(path.join(CLI, 'src', 'main.ts'), 'utf8');
  const start = source.indexOf('const COMMANDS');
  const block = source.slice(start, source.indexOf('};', start));
  return [...block.matchAll(/^\s+(\w+):/gm)].map((match) => match[1]!).sort();
}

function run(args: string[]): { code: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [path.join(CLI, 'dist', 'main.js'), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failure.status ?? -1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

describe('the command surface is fully accounted for', () => {
  it('reads a real registry, so an empty comparison would mean something', () => {
    // The denominator. Every assertion below is vacuous over an empty list.
    expect(registryCommands().length).toBeGreaterThanOrEqual(13);
    expect(registryCommands()).toContain('doctor');
  });

  it('advertises in help exactly what it dispatches', () => {
    // Two independent sources: the registry and the prose a user reads.
    // A command that dispatches but is undocumented is undiscoverable; one
    // documented but not dispatched is a promise the CLI breaks.
    const help = readFileSync(path.join(CLI, 'src', 'commands', 'help.ts'), 'utf8');
    const advertised = new Set([...help.matchAll(/eventium (\w+)/g)].map((match) => match[1]!));
    for (const command of registryCommands()) {
      expect(advertised.has(command), `${command} dispatches but help never names it`).toBe(true);
    }
  });

  it('LISTS every dispatched command in the rendered Commands section', async () => {
    // The guard above reads help.ts as SOURCE and matches `eventium (\w+)`,
    // so a command satisfies it from inside its own `usage` string. `undo`
    // did exactly that: it dispatched, it ran, `eventium undo --help`
    // printed real help, and `eventium --help` never listed it, because the
    // rendered list iterated a hardcoded `order` array of 12 beside a
    // 13-entry registry.
    //
    // A test that reads the source of the thing it checks can only show
    // that someone wrote the word down somewhere. This reads the OUTPUT.
    const { helpText } = await import('../src/commands/help.js');
    const plain = new Proxy(
      {},
      { get: () => (value: string) => value },
    ) as unknown as Parameters<typeof helpText>[0];

    const rendered = helpText(plain);
    const section = rendered.split('Commands')[1]?.split('Global options')[0] ?? '';

    // A denominator: an empty section would make every check below pass.
    expect(section.trim().length).toBeGreaterThan(100);

    for (const command of registryCommands()) {
      expect(
        new RegExp(`^\\s+${command}\\s`, 'm').test(section),
        `${command} dispatches but 'eventium --help' never LISTS it`,
      ).toBe(true);
    }
  });

  it('answers --help for every command it dispatches', () => {
    // Exercised, not asserted from source: `eventium <command> --help` takes
    // a different branch from `eventium help <command>`, and a command with
    // no help topic falls back to the general banner, which reads like
    // success.
    for (const command of registryCommands()) {
      const result = run([command, '--help']);
      expect(result.code, `eventium ${command} --help exited ${result.code}`).toBe(0);
      expect(
        result.output.includes(command),
        `eventium ${command} --help does not mention ${command}`,
      ).toBe(true);
    }
  });

  it('rejects a command it does not have, with a usable exit code', () => {
    const result = run(['frobnicate']);
    expect(result.code).toBe(2);
    expect(result.output).toContain('Unknown command');
  });
});

describe('a permission mode is never guessed at', () => {
  const VALID = ['strict', 'standard', 'trusted', 'deny'];

  it('accepts each documented mode', () => {
    // The positive control. A validator that rejected everything would pass
    // the refusal test below and break the product.
    for (const mode of VALID) {
      const result = run(['--permission-mode', mode, 'sessions']);
      expect(result.code, `--permission-mode ${mode} exited ${result.code}`).toBe(0);
    }
  });

  it('refuses an unknown mode instead of adopting it', () => {
    // The measured defect: this exited 0 and `bogus` became the active mode.
    const result = run(['--permission-mode', 'bogus', 'sessions']);
    expect(result.code).toBe(2);
    expect(result.output).toMatch(/unknown permission mode/i);
  });

  it('names the valid modes, so the error is actionable', () => {
    // An error that says only "invalid" leaves the developer guessing at a
    // security control, which is how they end up pasting one that works
    // rather than the one they meant.
    const result = run(['--permission-mode', 'stirct', 'sessions']);
    for (const mode of VALID) {
      expect(result.output, `the refusal does not mention ${mode}`).toContain(mode);
    }
  });

  it('refuses a near-miss of the most dangerous mode to get wrong', () => {
    // `deny` misspelled is the case with teeth: in CI it silently becomes
    // ask-everything, and an unanswerable prompt is not the same policy as
    // a refusal.
    const result = run(['--permission-mode', 'deney', 'exec', 'anything']);
    expect(result.code).toBe(2);
    expect(result.output).toMatch(/unknown permission mode/i);
  });
});

describe('a step bound is never guessed at', () => {
  // `--max-steps` bounds how many paid model calls one command may make.
  // Before this, any finite number was passed through: `--max-steps=0` and
  // `--max-steps=` (both Number 0) ran NO model call and recorded the session
  // "complete", `2.5` ran three calls, and `-1` or `lots` were dropped in
  // silence so the default of 40 applied, more than the developer asked for.
  it.each([['--max-steps=0'], ['--max-steps='], ['--max-steps=2.5'], ['--max-steps=-1'], ['--max-steps=lots']])(
    'refuses %s before doing anything',
    (flag) => {
      const result = run([flag, 'sessions']);
      expect(result.code).toBe(2);
      expect(result.output).toMatch(/--max-steps expects a whole number of at least 1/);
    },
  );

  it('refuses the flag with its value missing, rather than using the default', () => {
    // `--max-steps -1` parses as the flag with NO value, since `-1` looks like
    // another flag. Dropping it silently meant 40 calls.
    const result = run(['sessions', '--max-steps']);
    expect(result.code).toBe(2);
    expect(result.output).toMatch(/--max-steps expects a whole number of at least 1/);
  });

  it('accepts a whole number, so the refusal is not simply always on', () => {
    const result = run(['--max-steps', '3', 'sessions']);
    expect(result.code).not.toBe(2);
    expect(result.output).not.toMatch(/--max-steps expects/);
  });
});
