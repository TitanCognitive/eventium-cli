import { describe, expect, it } from 'vitest';

import {
  ANNEX_ABSENT,
  EXECUTION_LOCUS,
  continuity,
  continuityForResume,
  describeContinuity,
  toPortable,
  type ContinuitySurface,
} from '../src/session/portable.js';
import type { SessionMeta } from '../src/types.js';

const SURFACES: ContinuitySurface[] = ['cli', 'vscode', 'apex-web'];

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'local-1',
    workspaceRoot: '/home/dev/api',
    model: 'claude-opus-5',
    title: 'Fix the auth gate',
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T01:00:00.000Z',
    turns: 3,
    // snake_case, as `SessionStore.create` writes it. The cast below would
    // have accepted camelCase just as happily, which is how a fixture comes
    // to describe a shape the product does not use.
    usage: { input_tokens: 0, output_tokens: 0 },
    status: 'active',
    surface: 'cli',
    ...overrides,
  } as SessionMeta;
}

describe('the continuity matrix', () => {
  it('covers every surface, derived from the union rather than listed', () => {
    // Derived: a fourth surface added to `ContinuitySurface` without an entry
    // in `EXECUTION_LOCUS` fails here. A hardcoded list of three would pass
    // and leave the new surface silently unclassified — the two-lists shape.
    for (const surface of SURFACES) {
      expect(EXECUTION_LOCUS[surface], `${surface} has no execution locus`).toBeTruthy();
    }
    expect(Object.keys(EXECUTION_LOCUS).sort()).toEqual([...SURFACES].sort());
  });

  it('answers all nine directions without throwing, and never invents a fourth level', () => {
    // A denominator: nine, so an empty loop cannot pass as agreement.
    let answered = 0;
    for (const from of SURFACES) {
      for (const to of SURFACES) {
        const verdict = continuity(from, to, { sameWorkspace: true });
        expect(['full', 'conversation-only', 'refused']).toContain(verdict.level);
        expect(verdict.reason.length).toBeGreaterThan(20);
        answered += 1;
      }
    }
    expect(answered).toBe(9);
  });

  it('degrades to conversation-only across the execution-locus boundary, both ways', () => {
    const out = continuity('cli', 'apex-web', { sameWorkspace: true });
    const back = continuity('apex-web', 'vscode', { sameWorkspace: true });

    expect(out.level).toBe('conversation-only');
    expect(back.level).toBe('conversation-only');

    // `sameWorkspace: true` is deliberately passed and must NOT rescue these.
    // A cloud sandbox and a local checkout are different trees whatever the
    // caller believes about fingerprints, so the locus check has to dominate.
    expect(out.missing).toContain('diffBaselines');
    expect(back.missing).toContain('workspaceBinding');
    expect(out.reason).toMatch(/sandbox/i);
  });

  it('continues in full between two local surfaces on the same workspace', () => {
    const verdict = continuity('cli', 'vscode', { sameWorkspace: true });
    expect(verdict.level).toBe('full');
  });

  it('still reports remembered permissions missing on a FULL continuation', () => {
    // The one assertion most likely to be deleted by someone tidying up, and
    // the one that stops `full` promising something it does not do. A `full`
    // verdict with an empty `missing` would read as "everything carried over",
    // including trust decisions that are withheld on purpose.
    const verdict = continuity('vscode', 'cli', { sameWorkspace: true });
    expect(verdict.level).toBe('full');
    expect(verdict.missing).toEqual(['rememberedPermissions']);
  });

  it('treats an unmeasured workspace as unmeasured, not as a match', () => {
    const unchecked = continuity('cli', 'vscode');
    const mismatch = continuity('cli', 'vscode', { sameWorkspace: false });

    // Both land short of `full`, and for stated reasons that differ. If
    // `undefined` were coerced to `true` this would be `full` — which is the
    // harmful direction: it would promise diffs that are not there.
    expect(unchecked.level).toBe('conversation-only');
    expect(mismatch.level).toBe('conversation-only');
    expect(unchecked.reason).toMatch(/nothing compared|not established/i);
    expect(mismatch.reason).toMatch(/different workspace/i);

    // And the two reasons must not be the same sentence. Both verdicts carry
    // the same level and the same `missing` list, so the prose is the only
    // thing distinguishing "nobody checked" from "checked, and it differs" —
    // which is the distinction the whole three-state design exists to keep.
    expect(unchecked.reason).not.toBe(mismatch.reason);
  });

  it('never claims a remembered permission crosses any boundary', () => {
    // Every direction, including the full ones. There is no combination of
    // surfaces and workspace state that carries a trust decision over.
    for (const from of SURFACES) {
      for (const to of SURFACES) {
        for (const sameWorkspace of [true, false, undefined]) {
          const verdict = continuity(from, to, { sameWorkspace });
          expect(
            verdict.missing,
            `${from} -> ${to} (sameWorkspace=${String(sameWorkspace)}) dropped the withholding`,
          ).toContain('rememberedPermissions');
        }
      }
    }
    expect(ANNEX_ABSENT.rememberedPermissions).toBe(false);
  });
});

describe('describeContinuity', () => {
  it('names what is lost, in words a developer can act on', () => {
    const text = describeContinuity(continuity('cli', 'apex-web'));
    expect(text).toMatch(/conversation only/i);
    expect(text).toMatch(/undo/);
    expect(text).toMatch(/activity log/);
  });

  it('does not pretend a full continuation lost nothing', () => {
    const text = describeContinuity(continuity('cli', 'vscode', { sameWorkspace: true }));
    expect(text).toMatch(/Continuing this session/);
    expect(text).toMatch(/re-asked/);
  });
});

describe('toPortable', () => {
  it('carries the conversation and the lineage, and never the path', () => {
    const portable = toPortable(meta({ forkedFrom: 'local-0', forkedAtTurn: 2 }), [], [], {
      serverSessionId: 'srv-9',
      workspaceFingerprint: 'abc123',
    });

    expect(portable.serverSessionId).toBe('srv-9');
    expect(portable.localSessionId).toBe('local-1');
    expect(portable.forkedFrom).toBe('local-0');
    expect(portable.forkedAtTurn).toBe(2);
    expect(portable.workspaceFingerprint).toBe('abc123');

    // The developer's directory layout is not the server's business, and
    // `workspaceRoot` is the field most likely to be added by reflex.
    expect(JSON.stringify(portable)).not.toContain('/home/dev/api');
    expect(Object.keys(portable)).not.toContain('workspaceRoot');
  });

  it('keeps an unlinked session distinguishable from a self-linked one', () => {
    const portable = toPortable(meta(), [], []);
    // Absent, not equal to the local id. Collapsing the two fields would make
    // "never pushed to /v1/" and "pushed" the same state on disk.
    expect(portable.serverSessionId).toBeUndefined();
    expect('serverSessionId' in portable).toBe(false);
  });

  it('maps the test surface to cli rather than widening the contract', () => {
    // `ClientIdentity['surface']` includes `'test'`; `ContinuitySurface` must
    // not, or a fixture value reaches a server contract.
    expect(toPortable(meta({ surface: 'test' }), [], []).originSurface).toBe('cli');
    expect(toPortable(meta({ surface: 'vscode' }), [], []).originSurface).toBe('vscode');
  });

  it('defaults the workflow mode to engineer, which is what this client does', () => {
    expect(toPortable(meta(), [], []).workflowMode).toBe('engineer');
    expect(toPortable(meta(), [], [], { workflowMode: 'chat' }).workflowMode).toBe('chat');
  });
});

describe('continuityForResume', () => {
  it('measures the two workspace roots instead of trusting the caller', () => {
    const same = continuityForResume(
      { surface: 'cli', workspaceRoot: '/home/dev/api' },
      'vscode',
      '/home/dev/api',
    );
    const different = continuityForResume(
      { surface: 'cli', workspaceRoot: '/home/dev/api' },
      'vscode',
      '/home/dev/other',
    );

    expect(same.level).toBe('full');
    expect(different.level).toBe('conversation-only');
  });

  it('agrees with the store about what counts as the same tree', () => {
    // THE CLAIM ITS OWN COMMENT MAKES, asserted rather than asserted-in-prose.
    //
    // `workspaceKey` resolves and lowercases, so these are one workspace. A
    // hand-rolled `a === b` comparison would call them different and refuse a
    // `full` continuation on Windows for every developer whose shell and
    // editor disagree about drive-letter case -- which they routinely do.
    const verdict = continuityForResume(
      { surface: 'cli', workspaceRoot: 'C:\\Users\\dev\\API' },
      'vscode',
      'c:\\users\\dev\\api',
    );
    expect(verdict.level).toBe('full');

    // The control: genuinely different trees must still differ, or the
    // assertion above would pass for a comparator that said yes to
    // everything.
    expect(
      continuityForResume(
        { surface: 'cli', workspaceRoot: 'C:\\Users\\dev\\API' },
        'vscode',
        'c:\\users\\dev\\api-staging',
      ).level,
    ).toBe('conversation-only');
  });

  it('reads the origin surface from the record, not from the target', () => {
    // A resumed vscode session continuing in the CLI is direction 2, and the
    // origin has to come from the stored meta. Hardcoding the origin would
    // make every verdict a cli-to-X verdict and nothing would notice, because
    // cli and vscode share an execution locus and therefore a level.
    const fromEditor = continuityForResume(
      { surface: 'vscode', workspaceRoot: '/w' },
      'cli',
      '/w',
    );
    expect(fromEditor.reason).toMatch(/^vscode and cli/);

    const fromCli = continuityForResume({ surface: 'cli', workspaceRoot: '/w' }, 'vscode', '/w');
    expect(fromCli.reason).toMatch(/^cli and vscode/);
  });
});
