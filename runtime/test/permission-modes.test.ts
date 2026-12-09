/**
 * No two permission modes may be the same policy.
 *
 * ## The defect
 *
 * `strict` and `standard` were byte-for-byte identical across all four risk
 * tiers. The baseline hoisted `if (risk === 'read') return 'allow'` above the
 * switch, so `strict` could never ask about a read — leaving four modes, three
 * behaviours, two settings documented as different safety levels, and a panel
 * offering both.
 *
 * The tell was in the source: `standard` read
 * `risk === 'write' ? 'ask' : 'ask'`, a conditional whose arms agree. Someone
 * wrote that intending a distinction. Every existing permission test passed,
 * because each one asserted a mode against what that mode does rather than
 * against what the other modes do — a property no single-mode test can see.
 *
 * ## How the policy is read here
 *
 * Through the public API, with no prompter, which makes all three outcomes
 * distinguishable by `source` rather than by decision alone:
 *
 * | baseline | decision | source            |
 * |----------|----------|-------------------|
 * | allow    | allow    | `mode`            |
 * | deny     | deny     | `mode`            |
 * | ask      | deny     | `non-interactive` |
 *
 * Deliberately not calling `baselineDecision` — it is private, and a test
 * reaching past the API would assert the implementation it is checking. The
 * `source` field exists for the panel; this is the second thing it earns.
 */

import { describe, expect, it } from 'vitest';

import { PermissionEngine } from '../src/permissions/engine.js';
import type { PermissionMode, PermissionRequest, ToolRisk } from '../src/types.js';

const MODES: readonly PermissionMode[] = ['strict', 'standard', 'trusted', 'deny'];
const RISKS: readonly ToolRisk[] = ['read', 'write', 'exec', 'network'];

function request(risk: ToolRisk): PermissionRequest {
  return { tool: `a_${risk}_tool`, risk, description: `does a ${risk}`, input: {} };
}

/** `allow` | `deny` | `ask`, as the engine's own decision reveals it. */
async function baseline(mode: PermissionMode, risk: ToolRisk): Promise<string> {
  // No rules and no prompter: nothing but the mode can decide.
  const engine = new PermissionEngine({ mode, rules: [] });
  const outcome = await engine.check(request(risk), new AbortController().signal);
  if (outcome.decision === 'allow') return 'allow';
  return outcome.source === 'non-interactive' ? 'ask' : 'deny';
}

async function policy(mode: PermissionMode): Promise<string> {
  const decisions = [];
  for (const risk of RISKS) decisions.push(`${risk}:${await baseline(mode, risk)}`);
  return decisions.join(' ');
}

describe('permission modes', () => {
  it('reads a policy that is not uniform, so the comparison can discriminate', async () => {
    // If every probe returned the same answer, the inequality below would be
    // measuring the harness rather than the modes.
    const strict = await policy('strict');
    const trusted = await policy('trusted');
    expect(strict).toContain('read:ask');
    expect(trusted).toContain('read:allow');
    expect(trusted).toContain('exec:ask');
  });

  it('gives every mode a policy no other mode has', async () => {
    const policies = new Map<string, PermissionMode[]>();
    for (const mode of MODES) {
      const summary = await policy(mode);
      policies.set(summary, [...(policies.get(summary) ?? []), mode]);
    }

    const collapsed = [...policies.entries()]
      .filter(([, modes]) => modes.length > 1)
      .map(([summary, modes]) => `${modes.join(' and ')} are both: ${summary}`);

    expect(collapsed).toEqual([]);
    expect(policies.size).toBe(MODES.length);
  });

  it('never silently escalates on an unrecognised mode', async () => {
    // A typo in a config file must not be read as permission. `ask` with no
    // prompter becomes a denial, which is the safe direction.
    const outcome = await new PermissionEngine({
      mode: 'nonsense' as PermissionMode,
      rules: [],
    }).check(request('write'), new AbortController().signal);

    expect(outcome.decision).toBe('deny');
  });

  it('lets `deny` refuse without ever needing an answer', async () => {
    // The point of that mode: an unattended run must not block on a prompt
    // nobody is there to answer, so its refusals come from the mode itself
    // rather than from the absence of a prompter.
    expect(await baseline('deny', 'write')).toBe('deny');
    expect(await baseline('deny', 'read')).toBe('allow');

    const outcome = await new PermissionEngine({ mode: 'deny', rules: [] }).check(
      request('exec'),
      new AbortController().signal,
    );
    expect(outcome.source).toBe('mode');
  });
});
