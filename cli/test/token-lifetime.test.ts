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

import { describe, expect, it } from 'vitest';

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

describe('a credential that will lapse says so before it does', () => {
  it('reports the remaining lifetime, not merely that it is unexpired', () => {
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(365 * 24 * 3600) }));
    expect(check.detail).toMatch(/browser token unexpired/);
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
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(3 * 24 * 3600) }));
    expect(check.note ?? '').toMatch(/no refresh token/);
    // The consequence, not just the fact. "No refresh token" is jargon; "project
    // memory simply stops working" is the thing the developer will experience.
    expect(check.note ?? '').toMatch(/memory simply stops working/i);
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

  it('an unexpired token is still OK, because a clock is not a fault', () => {
    const check = credentialCheck(context, credential({ expiresAt: inSeconds(3 * 24 * 3600) }));
    expect(check.status).toBe('ok');
  });
});
