/**
 * Can every preference the CLI HONOURS be reached through the CLI?
 *
 * ## The defect this was written for
 *
 * `subtasks` was declared on `CliConfig`, read by `loadUserConfig`, and passed
 * to the runtime by `agent.ts` — where it registers `run_subtasks` and changes
 * how a turn executes. It was NOT in `SETTABLE` and NOT in `config list`.
 *
 * So the preference worked, and the only way to reach it was to hand-edit
 * `~/.eventium/config.json`. The VS Code extension exposed it as
 * `eventium.subtasks` the whole time, which is how the asymmetry surfaced:
 * nine settings in the editor against seven reachable through the CLI.
 *
 * A working preference with no way to set it through the product's own
 * interface is the same class of defect as a control that does not perform its
 * advertised operation, approached from the other side — and it is invisible
 * to every test that exercises the preference directly, because the
 * preference works.
 *
 * ## Both directions, and the second one is a silent no-op
 *
 *   honoured subset of settable-or-declared
 *       a key the loader reads with no way to set it: this defect.
 *
 *   settable subset of honoured
 *       a key `config set` accepts and the loader IGNORES. That is worse,
 *       because the command reports success, writes the file, and nothing
 *       happens. No current key is in this state; the assertion is here so
 *       that stays true.
 *
 * ## What is NOT asserted
 *
 * Whether each settable key appears in `config list`. The rows are a
 * presentation choice and at least one settable key is deliberately absent
 * from the table, so asserting coverage there would need its own declared
 * exceptions; `subtasks` was added to the rows because it changes execution.
 * Worth revisiting, and not guessed at here.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { SETTABLE } from '../src/commands/config.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const LOADER = path.join(SRC, 'config.js').replace(/\.js$/, '.ts');

/**
 * Keys `loadUserConfig` actually reads off the parsed file.
 *
 * Read from the loader's source rather than from the `CliConfig` interface: a
 * field can be DECLARED on the type and never read, and it is the reading that
 * makes a preference real. The two happen to agree today, which is worth
 * knowing and is not the thing to assert.
 */
function honouredKeys(): string[] {
  const source = readFileSync(LOADER, 'utf8');
  const keys = new Set<string>();
  for (const match of source.matchAll(/raw\.([A-Za-z][A-Za-z0-9]*)/g)) {
    const key = match[1];
    if (key) keys.add(key);
  }
  return [...keys].sort();
}

/**
 * Honoured, and deliberately not settable through `config set key value`.
 * Each entry needs a reason, because "absent from SETTABLE" and "declared
 * unsettable" look identical from outside and only one of them is a decision.
 */
const NOT_SETTABLE_BY_DESIGN: Readonly<Record<string, string>> = {
  permissionRules:
    'A structured list of rules, not a scalar. `config set k v` takes one ' +
    'string, so a rule set would have to be smuggled through as encoded text ' +
    'and would silently truncate or mis-parse. Edited as JSON, or through the ' +
    'permission prompts that write it.',
};

describe('every preference the CLI honours is reachable through the CLI', () => {
  it('the loader scan is not blind', () => {
    // The instrument first. An empty scan makes both subset checks pass over
    // nothing, which is how a readable-but-unsettable key hid in the first
    // place.
    const honoured = honouredKeys();

    expect(honoured.length).toBeGreaterThan(5);
    expect(honoured).toContain('model');
    expect(honoured).toContain('subtasks');
  });

  it('has no preference it reads but cannot set', () => {
    const unreachable = honouredKeys()
      .filter((key) => !(key in SETTABLE))
      .filter((key) => !(key in NOT_SETTABLE_BY_DESIGN))
      .sort();

    expect(unreachable).toEqual([]);
  });

  it('accepts no preference the loader would ignore', () => {
    // The silent no-op direction. `config set` would report success, write the
    // file, and change nothing.
    const honoured = new Set(honouredKeys());
    const inert = Object.keys(SETTABLE)
      .filter((key) => !honoured.has(key))
      .sort();

    expect(inert).toEqual([]);
  });

  it('declares unsettable keys that are real and genuinely unsettable', () => {
    // Keeps the exception list honest in both directions: an entry for a key
    // the loader does not read describes nothing, and an entry that is ALSO in
    // SETTABLE is a contradiction rather than a decision.
    const honoured = new Set(honouredKeys());

    for (const [key, reason] of Object.entries(NOT_SETTABLE_BY_DESIGN)) {
      expect(honoured.has(key), `${key} is not read by the loader`).toBe(true);
      expect(key in SETTABLE, `${key} is declared unsettable AND settable`).toBe(false);
      expect(reason.length, `${key} has no reason`).toBeGreaterThan(40);
    }
  });

  it('coerces the booleans rather than storing the string "false"', () => {
    // `subtasks: 'false'` is truthy, so a boolean preference stored as text
    // would turn "off" into "on" — and this preference REGISTERS A TOOL that
    // spawns child agents, so the failure is not cosmetic.
    for (const key of ['subtasks', 'showDiffs', 'ascii', 'allowInsecureLoopback']) {
      expect(SETTABLE[key]!('true'), `${key} true`).toBe(true);
      expect(SETTABLE[key]!('false'), `${key} false`).toBe(false);
      // Anything that is not exactly `true` is false, rather than truthy.
      expect(SETTABLE[key]!('yes'), `${key} yes`).toBe(false);
    }
  });
});
