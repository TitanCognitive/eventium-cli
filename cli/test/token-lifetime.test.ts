/**
 * What `doctor` says about a credential that will lapse.
 *
 * ## The gap this closes, and why it is not cosmetic
 *
 * The remaining lifetime was stated **once**, at login, and never again. There
 * is no refresh token — measured on 2026-12-02 against the live metadata at
 * `/.well-known/oauth-authorization-server`, which advertises
 * `grant_types_supported: ["authorization_code"]` and no `refresh_token`, and
 * no `revocation_endpoint` either. So a lapse is an interactive sign-in, not a
 * background renewal, and a developer who discovers that on the day it happens
 * discovers it at the worst possible moment: project memory stops working and
 * nothing in the product has mentioned the clock since the day they signed in.
 *
 * ## Three outcomes, and the one that must not acquire a number
 *
 * `tokenLifetime` is four-valued on purpose. `unstated` means the server never
 * sent `expires_in` — legitimate under RFC 6749 §5.1 — and it must NOT be
 * rendered with a lifetime, because inventing one would turn "we do not know"
 * into a measurement. That is the assertion with teeth here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { credentialCheck } from '../src/commands/doctor.js';
import type { Context } from '../src/context.js';
import type { StoredCredential } from '../src/credentials.js';

// Only the field the no-credential branch reads. A fuller stub would invite
// the test to depend on things this function does not use.
const context = { endpoint: { origin: 'https://api.test' } } as unknown as Context;

function credential(overrides: Partial<StoredCredential> = {}): StoredCredential {
  return {
    origin: 'https://api.test',
    apiKey: 'ev_live_x',
    accessToken: 'tok',
    ...overrides,
  } as StoredCredential;
}

const inSeconds = (seconds: number): number => Math.floor(Date.now() / 1000) + seconds;

// `credentialCheck` reads EVENTIUM_API_KEY as well as the stored key, so a key
// in the environment running these tests would silently move every case onto
// the key-holder branch. Pin it empty; a case that wants it sets it.
beforeEach(() => vi.stubEnv('EVENTIUM_API_KEY', ''));
afterEach(() => vi.unstubAllEnvs());

describe('a credential that will lapse says so before it does', () => {
  it('reports the remaining lifetime, not merely that it is unexpired', () => {
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(365 * 24 * 3600) }));
    // Renamed 2026-12-23: the browser sign-in is an ACCOUNT sign-in that can also
    // execute, so "browser token" undersold what it is.
    expect(check.detail).toMatch(/account sign-in unexpired/);
    expect(check.detail).toMatch(/lapses in about 1\.0 years/);
  });

  it('🔴 says nothing about a lifetime the server never stated', () => {
    // THE ASSERTION WITH TEETH. `unstated` is a real outcome: no `expires_in`
    // was sent, which RFC 6749 §5.1 permits. Rendering a number here would
    // manufacture a measurement out of an absence — and it would read as the
    // most reassuring of the four outcomes rather than the least decidable.
    const check = credentialCheck(context, credential());
    expect(check.detail).toMatch(/expiry NEVER STATED/);
    expect(check.detail).not.toMatch(/lapses/);
    expect(check.note ?? '').not.toMatch(/lapses/);
  });

  it('warns inside the window, and names why nothing will renew it', () => {
    // Browser token only: the lapse takes memory with it, and the note says so.
    // The consequence, not just the fact. "No refresh token" is jargon; "project
    // memory stops working" is the thing the developer will experience.
    const check = credentialCheck(
      context,
      credential({ apiKey: undefined, expiresAt: inSeconds(3 * 24 * 3600) }),
    );
    expect(check.note ?? '').toMatch(/no refresh token/);
    expect(check.note ?? '').toMatch(/project memory stops working when it does/i);
    expect(check.note ?? '').toMatch(/before then/);
  });

  it('with an API key, the lapse warning does not claim memory will stop', () => {
    // This case used to assert "memory simply stops working" for a credential
    // that HOLDS a key -- and memory takes the key first (`memoryCredential`),
    // so that note contradicted the "(execution and memory)" in its own row.
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(3 * 24 * 3600) }));
    expect(check.detail).toMatch(/API key stored \(execution and memory\)/);
    expect(check.note ?? '').toMatch(/no refresh token/);
    expect(check.note ?? '').toMatch(/uses the API key first, so this does not stop it/);
    expect(check.note ?? '').not.toMatch(/stops working/i);
  });

  it('a key in EVENTIUM_API_KEY counts the same as a stored one', () => {
    vi.stubEnv('EVENTIUM_API_KEY', 'synthetic-key-for-doctor-test');
    const check = credentialCheck(
      context,
      credential({ apiKey: undefined, expiresAt: inSeconds(3 * 24 * 3600) }),
    );
    expect(check.detail).toMatch(/API key from EVENTIUM_API_KEY \(execution and memory\)/);
    expect(check.note ?? '').toMatch(/uses the API key first/);
    expect(check.note ?? '').not.toMatch(/stops working/i);
    // The key is fingerprinted, never printed.
    expect(`${check.detail} ${check.note ?? ''}`).not.toMatch(/synthetic-key-for-doctor-test/);
  });

  it('does not nag outside the window', () => {
    // A note a developer sees for eleven months is a note they learn to skip,
    // and then miss in the fortnight it matters.
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(200 * 24 * 3600) }));
    expect(check.note).toBeUndefined();
  });

  it('a credential already lapsed keeps the lapsed note, not the warning', () => {
    // Different remedies in different tenses: one is "plan to sign in", the
    // other is "you are signed out of memory right now".
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(-60) }));
    expect(check.status).toBe('warn');
    expect(check.note ?? '').toMatch(/has lapsed/);
    expect(check.note ?? '').not.toMatch(/before then/);
  });

  it('a lapsed token says what it costs: nothing for memory with a key, memory without one', () => {
    const withKey = credentialCheck(context, credential({ expiresAt: inSeconds(-60) }));
    expect(withKey.status).toBe('warn');
    expect(withKey.note ?? '').toMatch(/uses the API key first, so this does not stop it/);
    expect(withKey.note ?? '').toMatch(/eventium login/);

    const withoutKey = credentialCheck(context, credential({ apiKey: undefined, expiresAt: inSeconds(-60) }));
    expect(withoutKey.status).toBe('warn');
    expect(withoutKey.note ?? '').toMatch(/eventium login. again/);
    expect(withoutKey.note ?? '').not.toMatch(/API key/);
  });

  it('an unexpired token is still OK, because a clock is not a fault', () => {
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(3 * 24 * 3600) }));
    expect(check.status).toBe('ok');
  });
});
