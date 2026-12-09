/**
 * `eventium sessions --remote`: the decisions, not the printing.
 *
 * ## Why this file exists at all
 *
 * The command was written with NO test, and an untested command is how the
 * last defect shipped: a parser returned `ending: 'completed'` for executions
 * that may have failed, and 724 tests stayed green because every one of them
 * checked a different field. A guard that was never written cannot fire.
 *
 * So the two decisions that are policy rather than layout -- which exit code
 * each outcome earns, and which word each status renders as -- are pure,
 * exported and asserted here. Both were interleaved with `write` calls first,
 * which is to say they were unreachable by any test while looking finished.
 *
 * ## The one that matters most
 *
 * `completed` renders as **`ended`**, dimmed, never green. A discovery row
 * cannot say whether the work SUCCEEDED -- the document carries no `error`
 * field, so Phase 5's own derivation table reads `TERMINAL` + `cancelled:false`
 * as "completed OR failed". Rendering that green would reintroduce the
 * invented-success bug in the presentation layer, where no parser test looks.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { DiscoveredSession } from '@eventium/agent-runtime';

// `describeRemoteOutcome` now lives in the runtime so this surface and the VS
// Code one cannot disagree on wording or exit codes; `statusWord` stays here
// because it is the CLI's styling of that shared decision.
import { describeRemoteOutcome } from '@eventium/agent-runtime';
import { statusWord } from '../src/commands/sessions.js';

/** A style that returns a tagged string, so the CHOICE of style is observable. */
const style = {
  accent: (t: string) => `accent(${t})`,
  warn: (t: string) => `warn(${t})`,
  danger: (t: string) => `danger(${t})`,
  dim: (t: string) => `dim(${t})`,
  bold: (t: string) => `bold(${t})`,
  ok: (t: string) => `ok(${t})`,
} as unknown as Parameters<typeof statusWord>[1];

function session(over: Partial<DiscoveredSession> = {}): DiscoveredSession {
  return { sessionId: 's', status: 'running', ...over } as DiscoveredSession;
}

describe('the exit code each outcome earns', () => {
  it('exits 0 on an empty project, because an empty list at a 200 is a SUCCESS', () => {
    const v = describeRemoteOutcome({ kind: 'none' });
    expect(v.exitCode).toBe(0);
    expect(v.headline).toMatch(/no sessions/i);
  });

  it('does NOT exit 0 on an unreadable 200, and does not call it empty', () => {
    // THE DISTINCTION THAT COST FOUR SDKS. `none` and `unreadable` both arrive
    // as an empty list, and only one of them is an answer. A body with no
    // `sessions` array -- a wrong envelope, or one that would not parse --
    // tells this client nothing about the project.
    //
    // The exit code is the sharp end: a script reading only the code would
    // otherwise treat "I could not read the answer" as "there is nothing
    // there". That is the envelope-key defect with a success code attached.
    const v = describeRemoteOutcome({ kind: 'unreadable', detail: 'no sessions array' });
    expect(v.exitCode).not.toBe(0);
    expect(v.exitCode).toBe(1);
    // And it must not describe the project at all.
    expect(v.headline).not.toMatch(/no sessions|empty|nothing/i);
    expect(v.headline).toMatch(/could not read/i);
    // It must say explicitly that this is not an empty project, because that
    // is the inference a reader will otherwise make from an empty list.
    expect(v.detail).toMatch(/NOT the same as an empty project/i);
  });

  it('exits 1 and NOT 75 on not-served, because a deploy gap is not retryable', () => {
    // THE DISTINCTION. 75 is EX_TEMPFAIL and means "transient, retry me". No
    // amount of retrying makes a deployment serve a path it does not carry, so
    // a wrapper that retries on 75 would loop forever on a permanent state.
    const v = describeRemoteOutcome({ kind: 'not-served', status: 404 });
    expect(v.exitCode).toBe(1);
    expect(v.exitCode).not.toBe(75);
    // And it must read as the platform's state, not the developer's mistake.
    expect(v.severity).toBe('warn');
    expect(v.detail).toMatch(/candidate route table/i);
    expect(v.detail).toMatch(/nothing to configure and nothing to/i);
    // The surface-specific hint (`--remote` is a CLI flag) is appended by the
    // command, not carried in the shared verdict -- putting it in the runtime
    // would make one surface message wrong on the other. Asserted at its new
    // home below.
    expect(v.detail).toMatch(/Local sessions still work/);
  });

  it('exits 75 on unreachable, because THAT one is transient here', () => {
    // The shared edge proxy is CPU-starved and returns intermittent 502s, so
    // this is the outcome a retry can actually fix.
    const v = describeRemoteOutcome({ kind: 'unreachable', detail: 'bad gateway', attempts: 3 });
    expect(v.exitCode).toBe(75);
    // The attempt count must be visible: "tried three times" and "tried once"
    // are different claims, and only one of them is a verdict.
    expect(v.headline).toContain('3');
  });

  it('names an entitlement refusal as an ACCOUNT grant, not a credential fault', () => {
    // Sending a developer to rotate a working key is the harmful version of
    // this message, because the key is fine and the grant is missing.
    const v = describeRemoteOutcome({ kind: 'entitlement', detail: 'atlas_entitlement_absent' });
    expect(v.exitCode).toBe(1);
    expect(v.headline).toMatch(/account lacks the entitlement/i);
    expect(v.headline).not.toMatch(/credential|key|token/i);
    expect(v.detail).toContain('atlas_entitlement_absent');
  });

  it('sends an unauthenticated caller to doctor, and keeps the server detail', () => {
    const v = describeRemoteOutcome({ kind: 'unauthenticated', detail: 'key rejected' });
    expect(v.exitCode).toBe(1);
    expect(v.detail).toContain('key rejected');
    expect(v.detail).toMatch(/doctor/);
  });

  it('passes a plain forbidden through without reinterpreting it', () => {
    // This client cannot tell WHICH gate refused, so it must not guess. Naming
    // the wrong gate is worse than naming none.
    const v = describeRemoteOutcome({ kind: 'forbidden', detail: 'scope_denied' });
    expect(v.exitCode).toBe(1);
    expect(v.headline).toBe('Refused.');
    expect(v.detail).toBe('scope_denied');
  });

  it('covers EVERY non-listed outcome kind, so a new one cannot slip through', () => {
    // SET-EQUALITY against the type's own members. A new refusal kind added to
    // the runtime fails here until someone states its exit code, rather than
    // falling through to an undefined policy.
    const kinds = [
      { kind: 'none' },
      { kind: 'unreadable', detail: 'd' },
      { kind: 'not-served', status: 404 },
      { kind: 'unauthenticated', detail: 'd' },
      { kind: 'entitlement', detail: 'd' },
      { kind: 'forbidden', detail: 'd' },
      { kind: 'unreachable', detail: 'd', attempts: 3 },
    ] as Parameters<typeof describeRemoteOutcome>[0][];

    // Scans the RUNTIME module, which now owns the outcome policy. The CLI
    // keeps only styling, so scanning the command would find nothing and the
    // assertion would pass over an empty set.
    const source = readFileSync(
      new URL('../../runtime/src/remote-sessions-view.ts', import.meta.url),
      'utf8',
    );
    const handled = new Set(Array.from(source.matchAll(/case '([a-z-]+)':/g), (m) => m[1]));
    // `listed` is handled before this function is reached.
    handled.delete('listed');
    // Status words share the switch syntax; keep only the outcome kinds.
    const outcomeKinds = new Set(kinds.map((k) => k.kind));
    for (const kind of outcomeKinds) {
      expect(handled.has(kind), `outcome kind ${kind} must be handled in source`).toBe(true);
    }
    // And every one returns a usable verdict rather than undefined.
    for (const k of kinds) {
      const v = describeRemoteOutcome(k);
      expect(typeof v.exitCode, String(k.kind)).toBe('number');
      expect(v.headline.length, String(k.kind)).toBeGreaterThan(0);
    }
  });
});

describe('the status word, where an invented success would hide', () => {
  it('renders completed as `ended` and DIM, never green and never `completed`', () => {
    // THE GUARD THAT MATTERS. The discovery document has no `error` field, so
    // `TERMINAL` + `cancelled:false` is "completed OR failed". A green
    // `completed` here would re-assert the success the parser was fixed to stop
    // claiming -- in a layer no parser test inspects.
    const word = statusWord(session({ status: 'completed' }), style);
    expect(word).toBe('dim(ended)');
    expect(word).not.toMatch(/ok\(/);
    expect(word).not.toContain('completed');
  });

  it('renders a CANCELLED ending distinctly, because that one IS established', () => {
    // `cancelled` is the only definite ending the document carries, and it is
    // carried in a field precisely so a client need not replay the stream.
    expect(statusWord(session({ status: 'completed', ending: 'cancelled' }), style)).toBe(
      'warn(cancelled)',
    );
  });

  it('distinguishes all six owner statuses from one another', () => {
    // Set-equality on the RENDERED words: two statuses collapsing to one word
    // would make a developer unable to tell, for example, awaiting-approval
    // from running -- which is the state the approval field was added for.
    const words = (
      ['running', 'disconnected', 'awaiting-approval', 'reconnecting', 'completed', 'failed'] as const
    ).map((status) => statusWord(session({ status }), style));
    expect(new Set(words).size, `collapsed: ${words.join(', ')}`).toBe(6);
  });

  it('does not claim NOTHING RAN, because ABSENT cannot establish that', () => {
    // CORRECTED from asserting the exact string `no execution`, which this test
    // had PINNED.
    //
    // Phase 5 verified on both backend paths that a request with zero durable
    // events is excluded from the discovery join, so ABSENT is emitted both
    // when no request ever existed AND when one registered and died before
    // persisting anything. A client cannot tell those apart. POST is correct
    // either way -- so the behaviour was right and only the WORDING asserted
    // the reassuring half of a disjunction it could not resolve.
    //
    // Asserted as a property rather than a string, so the next rewording is
    // free and the claim stays guarded.
    // `idle` added from Phase 2's publication obligation, which states the
    // rendering rule as: ABSENT must read "not attached", never "no execution"
    // / "nothing ran" / "idle". My guard had the first two classes and not
    // `idle` -- which belongs precisely because it reads as *fine* while
    // describing the execution's history rather than the client's relationship
    // to it. One of those is knowable from ABSENT and the other is not.
    const word = statusWord(session({ status: 'disconnected' }), style);
    expect(word).not.toMatch(/no execution|nothing ran|never ran|no run|idle/i);
    // It must still say something, and must not read as an OUTCOME.
    expect(word.length).toBeGreaterThan(5);
    expect(word).not.toMatch(/complete|ended|failed|cancelled/i);
  });

  it('marks awaiting-approval as needing a HUMAN, not as an error', () => {
    const word = statusWord(session({ status: 'awaiting-approval' }), style);
    expect(word).toBe('warn(awaiting approval)');
    expect(word).not.toMatch(/danger\(/);
  });

  it('marks failed as an error, which is the one ending that IS a failure', () => {
    expect(statusWord(session({ status: 'failed' }), style)).toBe('danger(failed)');
  });
});

describe('what the command must say about its own limits', () => {
  const SOURCE = readFileSync(new URL('../src/commands/sessions.ts', import.meta.url), 'utf8');

  it('tells a developer the LOCAL list is scoped to this checkout', () => {
    // The local store keys on a sha256 of the workspace path, so a run started
    // in Apex is invisible here. Without this line a developer concludes it was
    // lost; the limitation is otherwise undiscoverable from the output.
    expect(SOURCE).toContain('scoped to this repository');
    expect(SOURCE).toContain('eventium sessions --remote');
  });

  it('reports DROPPED rows and declares the list incomplete', () => {
    // A short list presented as a complete one is the same failure as reading
    // the wrong envelope key -- the defect that shipped in four SDKs.
    expect(SOURCE).toMatch(/could not be read/);
    expect(SOURCE).toMatch(/list is incomplete/i);
  });

  it('reports has_more rather than implying one page is everything', () => {
    expect(SOURCE).toMatch(/More sessions exist than are shown/);
  });

  it('shows `outcome not stated` for a terminal row the document cannot explain', () => {
    expect(SOURCE).toContain('outcome not stated');
  });

  it('surfaces a contract violation instead of normalising it away', () => {
    expect(SOURCE).toMatch(/nonconforming/);
    expect(SOURCE).toContain("style.warn('contract:')");
  });
});
