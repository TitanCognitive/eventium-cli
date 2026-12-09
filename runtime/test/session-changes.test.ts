/**
 * The session's change record, and what undoing it would do.
 *
 * Two different jobs with different failure modes:
 *
 * **Showing a diff** needs the FIRST baseline. `reconstructBefore(diff, after)`
 * recovers the content before *that* edit, so for a file touched three times
 * the later reconstructions describe intermediate states the developer never
 * saw. Getting it backwards would not fail loudly — the chip would show a
 * count, the diff would open, and it would show the last edit while claiming
 * to show the session.
 *
 * **Undoing one** needs two more facts, and getting either wrong destroys
 * work. An empty baseline is ambiguous between "the agent created this file"
 * and "this file was empty", which are delete versus truncate. And if the file
 * on disk no longer matches what the agent wrote, the developer has edited it
 * since — restoring the baseline would discard their work along with the
 * agent's, silently, under a button labelled undo.
 */

import { describe, expect, it } from 'vitest';

import { SessionChanges, planRevert, type ChangedFile } from '../src/session/changes.js';

/** A file the agent modified: existed before, agent left `lastSeen`. */
function modified(overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path: 'src/math.ts',
    baseline: 'ORIGINAL',
    existedBefore: true,
    lastSeen: 'AGENT WROTE THIS',
    ...overrides,
  };
}

describe('what this session changed', () => {
  it('keeps the first baseline and ignores later ones', () => {
    const changes = new SessionChanges();

    expect(changes.record('src/math.ts', 'ORIGINAL', true, 'FIRST EDIT')).toBe(true);
    // The second edit's "before" is the first edit's result. Storing it would
    // silently narrow the diff to the most recent change.
    expect(changes.record('src/math.ts', 'FIRST EDIT', true, 'SECOND EDIT')).toBe(false);

    expect(changes.files()).toEqual([
      { path: 'src/math.ts', baseline: 'ORIGINAL', existedBefore: true, lastSeen: 'SECOND EDIT' },
    ]);
  });

  it('updates lastSeen on every edit, which the baseline must not be', () => {
    // The asymmetry IS the design. A stale `lastSeen` would make a revert
    // think the developer had edited a file they had not — or worse, that
    // they had not when they had.
    const changes = new SessionChanges();
    changes.record('a.ts', 'v0', true, 'v1');
    changes.record('a.ts', 'v1', true, 'v2');
    changes.record('a.ts', 'v2', true, 'v3');

    const [file] = changes.files();
    expect(file!.baseline).toBe('v0');
    expect(file!.lastSeen).toBe('v3');
  });

  it('reports whether it stored, so a caller can skip work', () => {
    const changes = new SessionChanges();
    expect(changes.has('a.ts')).toBe(false);
    changes.record('a.ts', 'x', true, 'y');
    expect(changes.has('a.ts')).toBe(true);
  });

  it('lists files in the order first touched', () => {
    const changes = new SessionChanges();
    changes.record('first.ts', '1', true, '1b');
    changes.record('second.ts', '2', true, '2b');
    changes.record('first.ts', 'ignored', true, '1c');
    changes.record('third.ts', '3', true, '3b');

    expect(changes.files().map((file) => file.path)).toEqual([
      'first.ts',
      'second.ts',
      'third.ts',
    ]);
  });

  it('keeps an empty baseline, which is what a created file has', () => {
    // `reconstructBefore` returns '' for an added file, and '' is falsy. A
    // guard written as `if (baseline)` would drop every newly created file
    // from the review — the changes most worth looking at.
    const changes = new SessionChanges();
    expect(changes.record('new.ts', '', false, 'content')).toBe(true);
    expect(changes.size).toBe(1);
    expect(changes.files()[0]!.existedBefore).toBe(false);
  });

  it('forgets everything when the session does', () => {
    const changes = new SessionChanges();
    changes.record('a.ts', 'x', true, 'y');
    changes.clear();

    expect(changes.size).toBe(0);
    expect(changes.record('a.ts', 'z', true, 'w')).toBe(true);
  });
});

describe('planning an undo', () => {
  it('restores a file the agent modified and nobody touched since', () => {
    expect(planRevert(modified(), 'AGENT WROTE THIS')).toEqual({
      kind: 'restore',
      path: 'src/math.ts',
      content: 'ORIGINAL',
    });
  });

  it('DELETES a file the agent created, rather than emptying it', () => {
    // The ambiguity this exists to resolve: an empty baseline means "did not
    // exist" for a created file and "was empty" for one that was. Writing ''
    // in the first case leaves a stray empty file behind that nothing cleans
    // up, and the developer has no reason to connect it to the agent.
    expect(planRevert(modified({ existedBefore: false, baseline: '' }), 'AGENT WROTE THIS')).toEqual(
      { kind: 'delete', path: 'src/math.ts' },
    );
  });

  it('TRUNCATES a file that was genuinely empty before', () => {
    // Same empty baseline, opposite action, decided by `existedBefore` alone.
    expect(planRevert(modified({ existedBefore: true, baseline: '' }), 'AGENT WROTE THIS')).toEqual({
      kind: 'restore',
      path: 'src/math.ts',
      content: '',
    });
  });

  it('refuses a file the developer has edited since', () => {
    // The dangerous case. The baseline predates the developer's edit as well
    // as the agent's, so restoring it discards both — under a button that
    // says "undo", which the developer reasonably reads as "undo the agent".
    const action = planRevert(modified(), 'THE DEVELOPER CHANGED THIS');

    expect(action.kind).toBe('conflict');
    expect(action.path).toBe('src/math.ts');
  });

  it('does nothing when the file already matches its baseline', () => {
    // Reverted by hand, or edited back. Writing identical content would
    // touch the mtime and make a build think something changed.
    expect(planRevert(modified({ lastSeen: 'ORIGINAL' }), 'ORIGINAL')).toEqual({
      kind: 'unchanged',
      path: 'src/math.ts',
    });
  });

  it('does not resurrect a file that is already gone', () => {
    // Someone deleted it on purpose. Recreating it from a baseline is a
    // stranger outcome than leaving it alone, and an undo should not be the
    // thing that brings a deliberately deleted file back.
    expect(planRevert(modified(), null)).toEqual({ kind: 'unchanged', path: 'src/math.ts' });
    expect(planRevert(modified({ existedBefore: false, baseline: '' }), null)).toEqual({
      kind: 'unchanged',
      path: 'src/math.ts',
    });
  });

  it('treats a developer edit as a conflict even on a created file', () => {
    // Created by the agent, then edited by the developer. Deleting it would
    // throw away their work entirely, which is the worst outcome available
    // here — so it conflicts rather than deleting.
    const action = planRevert(
      modified({ existedBefore: false, baseline: '' }),
      'THE DEVELOPER ADDED TO IT',
    );

    expect(action.kind).toBe('conflict');
  });
});
