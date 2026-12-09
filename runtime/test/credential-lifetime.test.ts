/**
 * The shared lifetime classifier.
 *
 * Both surfaces consume this, which is the point: the VS Code extension used
 * to carry its own two-valued copy and reported an unstated expiry as a
 * working one. The four values are covered through the CLI's own surface too
 * (`cli/test/scope-provenance.test.ts`); what is tested here is the part that
 * is new and the part most likely to be got wrong — what the helpers do when
 * **no expiry was ever stated**.
 */

import { describe, expect, it } from 'vitest';

import {
  LAPSE_WARNING_SECONDS,
  describeLifetime,
  lapseIsNear,
  secondsUntilLapse,
  tokenLifetime,
} from '../src/credential-lifetime.js';

const inSeconds = (seconds: number): number => Math.floor(Date.now() / 1000) + seconds;

describe('an unstated expiry is an absence, not a value', () => {
  it('🔴 lapseIsNear is FALSE when no expiry was stated', () => {
    // Not "near", because there is nothing to be near to. Returning true
    // would turn an absence into a deadline and have every surface nag about
    // a token that may never expire; returning a number from
    // `secondsUntilLapse` would be worse still, since callers format it.
    expect(lapseIsNear({ accessToken: 'tok' })).toBe(false);
    expect(secondsUntilLapse({ accessToken: 'tok' })).toBeUndefined();
    expect(tokenLifetime({ accessToken: 'tok' })).toBe('unstated');
  });

  it('distinguishes unstated from valid, which a boolean cannot', () => {
    expect(tokenLifetime({ accessToken: 'tok', expiresAt: inSeconds(3600) })).toBe('valid');
    expect(tokenLifetime({ accessToken: 'tok' })).toBe('unstated');
    expect(tokenLifetime({ accessToken: 'tok', expiresAt: inSeconds(-1) })).toBe('expired');
    expect(tokenLifetime({})).toBe('absent');
  });

  it('a lapse already past is not "near" either', () => {
    // `expired` has its own remedy in every caller, and reporting it as
    // approaching would describe a present condition in the future tense.
    expect(lapseIsNear({ accessToken: 'tok', expiresAt: inSeconds(-60) })).toBe(false);
  });

  it('respects the window boundary from both sides', () => {
    const inside = { accessToken: 'tok', expiresAt: inSeconds(LAPSE_WARNING_SECONDS - 60) };
    const outside = { accessToken: 'tok', expiresAt: inSeconds(LAPSE_WARNING_SECONDS + 600) };
    expect(lapseIsNear(inside)).toBe(true);
    expect(lapseIsNear(outside)).toBe(false);
  });

  it('the skew window makes a token about to expire count as expired', () => {
    // A credential with thirty seconds left is not usable for a round trip,
    // and reporting it as valid invites exactly one more failing request.
    expect(tokenLifetime({ accessToken: 'tok', expiresAt: inSeconds(30) })).toBe('expired');
  });
});

describe('describeLifetime picks the unit a developer can act on', () => {
  it('renders the unit it would DISPLAY, not the raw value', () => {
    // 11.99 months must not pass a `< 12` check and then render as "12
    // months" — true, and the wrong unit.
    expect(describeLifetime(30 * 60)).toBe('in about 30 minutes');
    expect(describeLifetime(8 * 3600)).toBe('in about 8 hours');
    expect(describeLifetime(30 * 86_400)).toBe('in about 30 days');
    expect(describeLifetime(180 * 86_400)).toBe('in about 6 months');
    expect(describeLifetime(365 * 86_400)).toBe('in about 1.0 years');
  });

  it('treats a non-finite or past value as immediate rather than rendering it', () => {
    expect(describeLifetime(0)).toBe('immediately');
    expect(describeLifetime(-1)).toBe('immediately');
    expect(describeLifetime(Number.NaN)).toBe('immediately');
  });
});
