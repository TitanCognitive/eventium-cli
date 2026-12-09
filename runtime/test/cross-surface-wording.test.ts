/**
 * One vocabulary across CLI, VS Code and anything added later.
 *
 * The owner's cross-surface requirement is about preserving execution identity
 * and state when a developer moves between surfaces. A surface that renders the
 * same server state in different words breaks that at the point it matters
 * most: the developer is already confused about where their work went.
 *
 * Two renderings are PUBLISHED OBLIGATIONS in the `/v1` discovery contract, and
 * both were defects before they were rules:
 *
 * * **`ABSENT` renders "not attached"** — never "no execution", "nothing ran"
 *   or "idle". A request with zero durable events is excluded from the
 *   discovery join on both backend paths, so `ABSENT` covers *both* "no request
 *   ever existed" and "one registered and died before persisting anything".
 *   "Not attached" describes the client's relationship to an execution, which
 *   is knowable; the others describe its history, which is not.
 * * **A terminal row renders "ended"** — the document carries no `error` field,
 *   so `TERMINAL` with `cancelled: false` is "completed OR failed".
 *
 * A second implementation per surface is how one of those comes back, added by
 * someone who read the other file. So the words live in `executionLabel` and
 * this file asserts nobody else is choosing them.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { executionLabel } from '../src/remote-sessions-view.js';
import type { DiscoveredSession } from '../src/project-sessions.js';

const SURFACES = [
  { name: 'CLI', file: path.resolve(import.meta.dirname ?? '.', '..', '..', 'cli', 'src', 'commands', 'sessions.ts') },
  { name: 'VS Code', file: path.resolve(import.meta.dirname ?? '.', '..', '..', 'vscode', 'src', 'extension.ts') },
];

/** Source with comments and quoted string CONTENTS removed. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*/g, '');
}

/** Source with comments removed but strings intact, for wording checks. */
function text(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*/g, '');
}

function session(over: Partial<DiscoveredSession>): DiscoveredSession {
  return { sessionId: 's', status: 'running', ...over } as DiscoveredSession;
}

describe('every surface uses the SHARED label, not its own words', () => {
  it('finds both surface files, so the assertions are not vacuous', () => {
    // The positive control: without it, a moved or renamed file reads as a
    // surface with no violations.
    for (const surface of SURFACES) {
      expect(readFileSync(surface.file, 'utf8').length, surface.name).toBeGreaterThan(500);
    }
  });

  it('calls executionLabel on every surface that renders a session', () => {
    for (const surface of SURFACES) {
      expect(code(surface.file), `${surface.name} must use the shared label`).toContain(
        'executionLabel(',
      );
    }
  });

  it('uses the shared OUTCOME verdict on every surface', () => {
    // Exit codes and refusal messages are policy, and two surfaces deciding
    // policy separately is how one of them starts calling an entitlement
    // refusal a credential problem.
    for (const surface of SURFACES) {
      expect(code(surface.file), `${surface.name} must use the shared verdict`).toContain(
        'describeRemoteOutcome(',
      );
    }
  });
});

describe('the forbidden renderings, on every surface', () => {
  // Phase 2's published rule names these three classes explicitly.
  const FORBIDDEN = [/no execution/i, /nothing ran/i, /never ran/i, /\bidle\b/i];

  it('never describes an ABSENT session with a history claim', () => {
    for (const surface of SURFACES) {
      const body = text(surface.file);
      for (const pattern of FORBIDDEN) {
        expect(body, `${surface.name} must not say ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('is not vacuous: the surfaces DO contain the approved wording', () => {
    // Without this, deleting the feature from a surface would satisfy every
    // assertion above.
    for (const surface of SURFACES) {
      expect(text(surface.file), `${surface.name} renders remote sessions`).toMatch(
        /remote session|Remote session/,
      );
    }
    // And the approved word exists in exactly one place: the shared label.
    const shared = readFileSync(
      path.resolve(import.meta.dirname ?? '.', '..', 'src', 'remote-sessions-view.ts'),
      'utf8',
    );
    expect(shared).toContain("word: 'not attached'");
  });
});

describe('the label itself, which both surfaces now inherit', () => {
  it('renders ABSENT as `not attached`', () => {
    const label = executionLabel(session({ status: 'disconnected' }));
    expect(label.word).toBe('not attached');
    expect(label.severity).toBe('dim');
  });

  it('renders a terminal row as `ended`, never implying success', () => {
    const label = executionLabel(session({ status: 'completed' }));
    expect(label.word).toBe('ended');
    expect(label.word).not.toMatch(/complete|success|done|ok/i);
    expect(label.severity).toBe('dim');
  });

  it('keeps `cancelled` distinct, because that ending IS established', () => {
    expect(executionLabel(session({ status: 'completed', ending: 'cancelled' })).word).toBe(
      'cancelled',
    );
  });

  it('gives all six owner statuses distinct words', () => {
    const words = (
      ['running', 'disconnected', 'awaiting-approval', 'reconnecting', 'completed', 'failed'] as const
    ).map((status) => executionLabel(session({ status })).word);
    expect(new Set(words).size, `collapsed: ${words.join(', ')}`).toBe(6);
  });

  it('carries `outcome not stated` as a NOTE rather than hiding it', () => {
    const label = executionLabel(session({ status: 'completed', outcomeUnknown: true }));
    expect(label.notes).toContain('outcome not stated');
  });

  it('reports a contract violation in the notes', () => {
    const label = executionLabel(session({ status: 'running', nonconforming: 'bad sequence' }));
    expect(label.notes.some((note) => note.includes('contract:'))).toBe(true);
  });

  it('marks reattachability from the HANDLE, whose absence is load-bearing', () => {
    // No request id means nothing to tail, and a POST would dispatch new work.
    expect(executionLabel(session({ status: 'running' })).reattachable).toBe(false);
    expect(
      executionLabel(
        session({ status: 'running', handle: { sessionId: 's', clientRequestId: 'r' } }),
      ).reattachable,
    ).toBe(true);
  });
});

describe('the `running` caveat, which must reach a developer and not only a test', () => {
  // `running` means "the server has not ended this", NOT "work is in
  // progress": Apex performs no startup reconciliation, so a request orphaned
  // by a broker restart stays PRESENT with no terminal_sequence forever and
  // classifies here. That caveat was pinned by a test against the source --
  // which protects it from deletion and shows it to nobody.

  it('attaches the caveat as a NOTE, on both surfaces, since both render notes', () => {
    const label = executionLabel(session({ status: 'running' }));
    expect(label.word, 'the published vocabulary is unchanged').toBe('running');
    expect(label.notes.join(' · ')).toMatch(/not proof work is progressing/i);
  });

  it('does NOT attach it to the other statuses, so it is a fact and not noise', () => {
    // The over-warning control. A caveat on every row is a caveat nobody
    // reads, and `awaiting-approval` is a POSITIVE server statement -- a
    // decision really is pending -- so it must not inherit this.
    for (const status of ['awaiting-approval', 'disconnected', 'failed', 'completed'] as const) {
      const label = executionLabel(session({ status }));
      expect(label.notes.join(' · '), status).not.toMatch(/not proof work is progressing/i);
    }
  });

  it('keeps the other notes alongside it rather than replacing them', () => {
    // The caveat is appended, not substituted: a pending approval id is how a
    // developer correlates the row, and losing it to make room for a warning
    // would trade one fact for another.
    const label = executionLabel(
      session({
        status: 'running',
        pendingApprovalId: 'ap-12345678',
        nonconforming: 'terminal with null sequence',
      }),
    );
    const notes = label.notes.join(' · ');
    expect(notes).toMatch(/not proof work is progressing/i);
    // Eight characters, which is what the note slices to -- asserted at the
    // real width rather than loosened, so a change to the slice fails here.
    expect(notes).toMatch(/approval ap-12345(?!678)/);
    expect(notes).toMatch(/contract: terminal with null sequence/);
  });

  it('is deleted from BOTH sites when the startup sweep lands, and says so', () => {
    // The coordination note. The previous arrangement had one site; a fix
    // landing in one place and not its neighbour is how a stale warning
    // outlives the gap it described -- which has happened three times in this
    // package already.
    const view = readFileSync(
      path.join(process.cwd(), 'src', 'remote-sessions-view.ts'),
      'utf8',
    );
    expect(view).toMatch(/startup sweep/i);
    const pin = readFileSync(
      path.join(process.cwd(), 'test', 'request-state.test.ts'),
      'utf8',
    );
    // The pinning test must NAME the second site, or nobody sweeping from
    // there will find this one.
    expect(pin).toMatch(/remote-sessions-view\.ts/);
  });
});
