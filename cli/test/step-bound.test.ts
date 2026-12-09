/**
 * `--max-steps` is a cost bound, and this pins it as one.
 *
 * ## Why this test exists
 *
 * The loop issues one gateway request per step (`runtime/src/agent/loop.ts`),
 * and `maxSteps` defaults to **40**. So "this command costs N requests" is a
 * claim about whether the flag reaches the loop.
 *
 * What was pinned before: `args.test.ts` asserts `--max-steps 12` parses to
 * `12` and `--max-steps lots` parses to `undefined`. What was NOT pinned: that
 * the parsed number reaches the step bound. The runtime end was covered too —
 * `runtime/test/loop.test.ts` asserts `consumedTurns === 3` for `maxSteps: 3`.
 * **Both ends of the wire, and nothing on the wire.**
 *
 * That gap was load-bearing. An agreed five-arm unspaced burst against the
 * live gateway was costed at 5 requests on the strength of this flag. Had it
 * not bound, the same five commands would have issued **5 x 40 = 200** — the
 * entire daily budget, spent producing no measurement, with the resulting
 * refusal looking exactly like the rate limit the burst was designed to find.
 *
 * Measured end to end against a local stub before this test was written, so
 * the numbers below are a reading and not an expectation: `--max-steps 1` → 1
 * turn request, `--max-steps 3` → 3, no flag → 40. The 3 arm is the one that
 * matters; 1 alone is consistent with "stopped early for some other reason".
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args.js';
import { overridesFrom } from '../src/main.js';

/** The documented default, and the magnitude of the risk if the flag is lost. */
const DEFAULT_MAX_STEPS = 40;

function maxStepsFor(argv: readonly string[]): unknown {
  return overridesFrom(parseArgs(argv)).maxSteps;
}

describe('--max-steps reaches the config the loop reads', () => {
  it('carries the number through, not merely a truthy flag', () => {
    expect(maxStepsFor(['exec', 'task', '--max-steps', '1'])).toBe(1);
    expect(maxStepsFor(['exec', 'task', '--max-steps', '3'])).toBe(3);
    expect(maxStepsFor(['exec', 'task', '--max-steps', '18'])).toBe(18);
  });

  it('is ABSENT when not given, so the configured value and then 40 apply', () => {
    // Not `undefined` as a value — absent as a key. `agent.ts` resolves
    // `options.maxSteps ?? context.config.maxSteps ?? 40`, so an override key
    // present with value `undefined` would still be nullish and behave the
    // same; but an override key present with any non-nullish value would
    // SHADOW a configured `maxSteps`. Absence is the correct shape.
    expect('maxSteps' in overridesFrom(parseArgs(['exec', 'task']))).toBe(false);
  });

  it('ignores a non-numeric value rather than silently meaning zero', () => {
    // `Number('lots')` is NaN, which is not finite, so the flag is dropped and
    // the default applies. The failure mode this rules out is the opposite one:
    // a dropped-to-zero bound would run no steps and look like a model that
    // answered instantly.
    expect('maxSteps' in overridesFrom(parseArgs(['exec', 'task', '--max-steps', 'lots']))).toBe(
      false,
    );
  });

  it('does not confuse the flag with the workspace and project selectors', () => {
    // All three are global overrides collected by the same function, and a
    // copy-paste between them would be invisible to a test that only checked
    // one. Scope selectors confer nothing on their own; the step bound costs
    // money. They must not be crossed.
    const overrides = overridesFrom(
      parseArgs([
        'exec',
        'task',
        '--max-steps',
        '2',
        '--workspace-id',
        'ws-1',
        '--project-id',
        'pr-1',
      ]),
    );
    expect(overrides).toMatchObject({ maxSteps: 2, workspaceId: 'ws-1', projectId: 'pr-1' });
  });

  it('documents the default in `exec --help`, because that is where cost is decided', async () => {
    // The flag was implemented, listed in the TOP-LEVEL help, and MISSING from
    // `exec --help` -- the one command whose whole purpose is unattended and
    // scripted use, where nobody is watching the request count. A cost bound
    // absent from the help of the command it bounds is a documentation defect,
    // not a cosmetic one.
    //
    // Asserted against the RENDERED help rather than an internal table, so it
    // fails if the flag is listed somewhere the user never sees.
    const { helpText } = await import('../src/commands/help.js');
    const { Style } = await import('../src/ui/terminal.js');
    const plain = new Style({ enabled: false, trueColour: false });

    const execHelp = helpText(plain, 'exec');
    expect(execHelp).toContain('--max-steps');
    expect(execHelp).toContain(String(DEFAULT_MAX_STEPS));

    // And the default stays stated in one voice: the number in the help is the
    // number the code falls back to. A test that only checked presence would
    // let the two drift.
    const agentSource = readFileSync(
      new URL('../src/agent.ts', import.meta.url),
      'utf8',
    );
    expect(agentSource).toContain(`?? ${DEFAULT_MAX_STEPS}`);
  });
});
