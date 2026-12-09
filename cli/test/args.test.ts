import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { flagBoolean, flagNumber, flagString, parseArgs } from '../src/args.js';

describe('parseArgs', () => {
  it('reads a command and its positionals', () => {
    const args = parseArgs(['exec', 'fix', 'the', 'bug']);
    expect(args.command).toBe('exec');
    expect(args.positionals).toEqual(['fix', 'the', 'bug']);
  });

  it('reads flags before and after the command', () => {
    const args = parseArgs(['--diff', 'review', '--base', 'main']);
    expect(args.command).toBe('review');
    expect(args.flags.get('diff')).toBe(true);
    expect(flagString(args, 'base')).toBe('main');
  });

  it('accepts --key=value', () => {
    expect(flagString(parseArgs(['exec', '--model=claude-opus-5']), 'model')).toBe('claude-opus-5');
  });

  it('treats --no-x as false', () => {
    const args = parseArgs(['login', '--no-browser']);
    expect(flagBoolean(args, 'browser')).toBe(false);
  });

  it('splits combined short flags', () => {
    const args = parseArgs(['exec', '-qh']);
    expect(args.flags.get('q')).toBe(true);
    expect(args.flags.get('h')).toBe(true);
  });

  it('does not swallow the next token for a boolean flag', () => {
    // `--diff` takes no value, so `review` stays a positional rather than
    // becoming the flag's argument.
    const args = parseArgs(['exec', '--diff', 'review']);
    expect(args.flags.get('diff')).toBe(true);
    expect(args.positionals).toEqual(['review']);
  });

  it('does not take a flag as a value flag’s argument', () => {
    const args = parseArgs(['exec', '--model', '--diff']);
    expect(args.flags.get('model')).toBe(true);
    expect(args.flags.get('diff')).toBe(true);
  });

  it('passes everything after -- through untouched', () => {
    const args = parseArgs(['exec', 'task', '--', '--not-a-flag', 'raw']);
    expect(args.positionals).toEqual(['task']);
    expect(args.passthrough).toEqual(['--not-a-flag', 'raw']);
  });

  it('handles an empty argv', () => {
    const args = parseArgs([]);
    expect(args.command).toBe('');
    expect(args.positionals).toEqual([]);
  });

  it('reads --version with no command', () => {
    expect(flagBoolean(parseArgs(['--version']), 'version')).toBe(true);
  });

  it('parses numbers and rejects nonsense', () => {
    expect(flagNumber(parseArgs(['exec', '--max-steps', '12']), 'max-steps')).toBe(12);
    expect(flagNumber(parseArgs(['exec', '--max-steps', 'lots']), 'max-steps')).toBeUndefined();
  });

  it('keeps a bare hyphen as a positional', () => {
    expect(parseArgs(['exec', '-']).positionals).toEqual(['-']);
  });
});

describe('credential lifetime wording', () => {
  // "expires in about 8760h" is technically true and tells a developer
  // nothing about whether they hold a session or a year-long key.
  it('scales the unit to the lifetime', async () => {
    const { describeLifetime } = await import('../src/commands/login.js');
    expect(describeLifetime(30 * 60)).toBe('in about 30 minutes');
    expect(describeLifetime(8 * 3600)).toBe('in about 8 hours');
    expect(describeLifetime(30 * 86_400)).toBe('in about 30 days');
    expect(describeLifetime(180 * 86_400)).toBe('in about 6 months');
    expect(describeLifetime(365 * 86_400)).toBe('in about 1.0 years');
  });

  it('does not pretend an elapsed credential is still live', async () => {
    const { describeLifetime } = await import('../src/commands/login.js');
    expect(describeLifetime(0)).toBe('immediately');
    expect(describeLifetime(-1)).toBe('immediately');
    expect(describeLifetime(Number.NaN)).toBe('immediately');
  });
});

describe('request tracing', () => {
  it('is off unless EVENTIUM_TRACE names a file', async () => {
    const { requestTracer } = await import('../src/trace.js');
    expect(requestTracer({})).toBeUndefined();
    expect(requestTracer({ EVENTIUM_TRACE: '' })).toBeUndefined();
    expect(requestTracer({ EVENTIUM_TRACE: '   ' })).toBeUndefined();
    expect(requestTracer({ EVENTIUM_TRACE: '/tmp/x.jsonl' })).toBeTypeOf('function');
  });

  it('writes one JSON object per request, with the gateway request id', async () => {
    const { requestTracer } = await import('../src/trace.js');
    const { mkdtempSync, readFileSync } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');

    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'ev-trace-')), 'trace.jsonl');
    const trace = requestTracer({ EVENTIUM_TRACE: file })!;

    trace({ method: 'POST', path: '/api/dev/agent/turn', status: 200, ok: true, requestId: 'req-1', durationMs: 12 });
    trace({
      method: 'GET',
      path: '/api/dev/agent/models',
      status: 403,
      ok: false,
      requestId: 'req-2',
      reason: 'capability_not_in_key_scopes',
      code: 'KEY_SCOPE_INSUFFICIENT',
      durationMs: 8,
    });

    const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ path: '/api/dev/agent/turn', requestId: 'req-1', ok: true });
    // The reason is what the migration needs: which gate refused, per call.
    expect(lines[1]).toMatchObject({ reason: 'capability_not_in_key_scopes', status: 403 });
    expect(lines[0].ts).toBeTypeOf('string');
  });

  it('never fails the command it is observing', async () => {
    const { requestTracer } = await import('../src/trace.js');
    // A path that cannot be written: a developer with a bad trace setting
    // should still get their answer.
    const trace = requestTracer({ EVENTIUM_TRACE: '/\u0000/impossible/trace.jsonl' })!;
    expect(() =>
      trace({ method: 'GET', path: '/x', status: 200, ok: true, durationMs: 1 }),
    ).not.toThrow();
  });
});

/**
 * Every value-taking flag must be registered with the parser.
 *
 * `parseArgs` treats a flag as boolean unless it is in `VALUE_FLAGS`, so
 * `--fork abc123` parses as `fork: true` plus a stray positional. The command
 * then reads `flagString(args, 'fork')`, gets `undefined`, and falls through
 * to its default path — silently, with no error anywhere.
 *
 * That is exactly how `sessions --fork` shipped broken for the length of one
 * manual test: the feature was implemented, typechecked and unit-tested, and
 * the flag never reached it because a registry in a different file did not
 * know about it.
 *
 * Both sides are derived from source. A hand-written list of "flags that take
 * values" would be a third thing to drift, and the drift is the defect.
 */
describe('value flags are registered with the parser', () => {
  const SRC = path.join(process.cwd(), 'src');

  function sourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
      else if (entry.endsWith('.ts')) out.push(full);
    }
    return out;
  }

  /**
   * Flag names any command reads as a VALUE — string or number.
   *
   * `flagNumber` was absent from the first version of this scanner, which
   * would have let `--at <turn>` ship with the same defect it was written
   * to catch: a guard with a hole exactly where the next bug goes.
   */
  function stringFlags(): Map<string, string> {
    const found = new Map<string, string>();
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/flag(?:String|Number)\(\s*args\s*,\s*((?:'[a-z][a-z-]*'\s*,?\s*)+)\)/g)) {
        for (const name of match[1]!.matchAll(/'([a-z][a-z-]*)'/g)) {
          found.set(name[1]!, path.relative(SRC, file).split(path.sep).join('/'));
        }
      }
    }
    return found;
  }

  /** The registry, read from the parser's own source. */
  function registered(): Set<string> {
    const text = readFileSync(path.join(SRC, 'args.ts'), 'utf8');
    const block = text.slice(text.indexOf('const VALUE_FLAGS'), text.indexOf(']);', text.indexOf('const VALUE_FLAGS')));
    return new Set([...block.matchAll(/'([a-z][a-z-]*)'/g)].map((m) => m[1]!));
  }

  it('finds flags on both sides, so the comparison is not vacuous', () => {
    expect(stringFlags().size).toBeGreaterThanOrEqual(5);
    expect(registered().size).toBeGreaterThanOrEqual(10);
    // Known members, so a scanner that silently matched nothing is visible.
    expect([...stringFlags().keys()]).toContain('fork');
    expect(registered().has('model')).toBe(true);
  });

  it('registers every flag a command reads as a string', () => {
    const known = registered();
    const missing = [...stringFlags().entries()]
      .filter(([name]) => !known.has(name))
      .map(([name, where]) => `--${name} (read in ${where}, not in VALUE_FLAGS)`);
    expect(missing).toEqual([]);
  });
});
