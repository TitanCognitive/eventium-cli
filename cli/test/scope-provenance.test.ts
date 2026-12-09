/**
 * A requested scope set must never be reported as a granted one.
 *
 * ## The defect, and how it was found
 *
 * `login` stores scopes as `token.scope ? token.scope.split(...) : requested`.
 * RFC 6749 §5.1 only requires a server to send `scope` when the granted set
 * DIFFERS from the requested one, so a server granting exactly what was asked
 * may legitimately omit it — and the fallback then stores **this client's own
 * request** under the field everything downstream reads as the answer.
 *
 * `eventium doctor` printed `memory scopes: memory.read, memory.write,
 * memory.timeline` either way, in green. So a diagnostic was presenting a
 * request as a measurement, and nothing distinguished the two.
 *
 * Found while running `doctor` to gather current state for an owner-action
 * list — not by review. I had just told another phase that grants were
 * "unmeasured"; the sharper truth is that they were **unmeasurable from the
 * stored record**, which is a different and more fixable problem.
 *
 * ## Why three values and not a boolean
 *
 * A credential written before this field existed carries no evidence about
 * what the server did. Reporting that as `'requested'` would invent a
 * measurement; reporting it as `'server-stated'` would invent a stronger one.
 * `undefined` is its own answer, and it says "sign in again to find out".
 */

import { describe, expect, it } from 'vitest';

import { checkMemoryTokenForTest } from '../src/commands/doctor.js';
import { tokenExpired, tokenLifetime } from '../src/credentials.js';

const base = { accessToken: 'tok', expiresAt: Math.floor(Date.now() / 1000) + 3600 };

describe('doctor distinguishes a granted scope set from a requested one', () => {
  it('🔴 reports a REQUESTED set as requested, and NOT as ok', async () => {
    // The defect's exact arrangement: the server omitted `scope`, so the list
    // is what we asked for. Green beside a scope list reads as the grant.
    const result = await checkMemoryTokenForTest({
      ...base,
      scopes: ['memory.read', 'memory.write'],
      scopeProvenance: 'requested',
    });
    expect(result.status, 'a request must not be reported green').toBe('warn');
    expect(result.detail).toMatch(/REQUESTED/);
    expect(result.detail, 'it must say the real grant could be narrower').toMatch(/narrower/i);
    // The scopes themselves are still shown — the point is the label, not
    // withholding the list.
    expect(result.detail).toMatch(/memory\.read/);
  });

  it('reports a SERVER-STATED set as granted, and as ok', async () => {
    const result = await checkMemoryTokenForTest({
      ...base,
      scopes: ['memory.read'],
      scopeProvenance: 'server-stated',
    });
    expect(result.status).toBe('ok');
    expect(result.detail).toMatch(/granted/);
    expect(result.detail, 'a grant must not be labelled a request').not.toMatch(/REQUESTED/);
  });

  it('🔴 an OLD credential says provenance is UNKNOWN, not either answer', async () => {
    // A record written before the field existed is not evidence about the
    // server. Defaulting it either way would invent a measurement.
    const result = await checkMemoryTokenForTest({
      ...base,
      scopes: ['memory.read'],
    });
    expect(result.status).toBe('warn');
    expect(result.detail).toMatch(/provenance unknown/i);
    expect(result.detail, 'and it must say how to resolve it').toMatch(/Sign in again|sign in again/);
    // Asserted on the LABELS, not on substrings. A first version used
    // /the server stated these/ and failed, because the unknown sentence
    // legitimately contains "whether the server stated these cannot be
    // recovered" — the negative was matching prose ABOUT the claim rather
    // than the claim. The same trap as a regex that reads its own docs.
    expect(result.detail, 'must not claim the server stated them').not.toMatch(
      /granted — the server stated these/,
    );
    expect(result.detail, 'must not claim these are merely requested').not.toMatch(
      /REQUESTED — the server did not state/,
    );
  });

  it('still reports the ordinary no-token and expired states', async () => {
    // The two paths that existed before, unchanged — so this change did not
    // quietly turn an absent token into a scope claim.
    expect((await checkMemoryTokenForTest(null)).status).toBe('skip');
    expect(
      (await checkMemoryTokenForTest({
        accessToken: 'tok',
        expiresAt: Math.floor(Date.now() / 1000) - 10,
        scopes: ['memory.read'],
        scopeProvenance: 'server-stated',
      })).status,
    ).toBe('warn');
  });

  it('🔴 an UNSTATED expiry is not the same as a valid one', () => {
    // THE SAME SHAPE, ONE FIELD OVER. `tokenExpired` returned false both for
    // a stated expiry in the future and for NO EXPIRY EVER STATED, and
    // RFC 6749 §5.1 makes `expires_in` only RECOMMENDED — so the silent case
    // is legitimate and was indistinguishable.
    //
    // Phase 5 named the family: a single field carrying two questions,
    // defaulting toward the favourable reading. This codebase had already
    // noticed half of it and applied the WEAKER remedy — careful wording
    // ("UNEXPIRED", not "valid") around a value that cannot support either
    // reading. The condition is checkable, so now it is distinguished.
    const now = Math.floor(Date.now() / 1000);
    expect(tokenLifetime({})).toBe('absent');
    expect(tokenLifetime({ accessToken: 't' })).toBe('unstated');
    expect(tokenLifetime({ accessToken: 't', expiresAt: now + 600 })).toBe('valid');
    expect(tokenLifetime({ accessToken: 't', expiresAt: now - 10 })).toBe('expired');
    // Within the skew window counts as expired, not valid.
    expect(tokenLifetime({ accessToken: 't', expiresAt: now + 30 })).toBe('expired');
  });

  it('tokenExpired keeps its old behaviour, so no call site starts refusing', () => {
    // Deliberately unchanged: every existing call site GATES AN ACTION on
    // this, and flipping `unstated` to expired would start refusing tokens
    // that work. The new function is for answers that get REPORTED.
    const now = Math.floor(Date.now() / 1000);
    expect(tokenExpired({}), 'no token is still expired').toBe(true);
    expect(tokenExpired({ accessToken: 't' }), 'unstated must NOT gate as expired').toBe(false);
    expect(tokenExpired({ accessToken: 't', expiresAt: now - 10 })).toBe(true);
    expect(tokenExpired({ accessToken: 't', expiresAt: now + 600 })).toBe(false);
  });

  it('the three provenance states produce three DIFFERENT sentences', async () => {
    // Collapsing any two would defeat the whole point: a reader must be able
    // to tell which of the three situations they are in.
    const details = await Promise.all(
      [
        { ...base, scopes: ['memory.read'], scopeProvenance: 'server-stated' as const },
        { ...base, scopes: ['memory.read'], scopeProvenance: 'requested' as const },
        { ...base, scopes: ['memory.read'] },
      ].map(async (credential) => (await checkMemoryTokenForTest(credential)).detail),
    );
    expect(new Set(details).size, 'two states share a sentence').toBe(3);
  });
});
