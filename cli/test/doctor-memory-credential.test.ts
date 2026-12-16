/**
 * doctor's sign-in row must not tell a key-only developer that memory is out
 * of reach.
 *
 * Memory takes the API key first (`memoryCredential`), and on production the
 * hosted MCP accepted a developer API key from CLI 0.3.10 with no browser token stored
 * (`mcp tools`: 25 tools). The row still said "no browser token, so this CLI
 * cannot reach project memory" for exactly that setup: it was written before
 * memory learned to use the key.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { credentialCheck } from '../src/commands/doctor.js';
import type { Context } from '../src/context.js';
import type { StoredCredential } from '../src/credentials.js';

const context = { endpoint: { origin: 'https://api.test' } } as unknown as Context;

function credential(overrides: Partial<StoredCredential>): StoredCredential {
  return { origin: 'https://api.test', ...overrides } as StoredCredential;
}

const saved = process.env.EVENTIUM_API_KEY;
afterEach(() => {
  if (saved === undefined) delete process.env.EVENTIUM_API_KEY;
  else process.env.EVENTIUM_API_KEY = saved;
});

describe("doctor's sign-in row and project memory", () => {
  it('a stored key with no browser token is NOT reported as unable to reach memory', () => {
    delete process.env.EVENTIUM_API_KEY;
    const check = credentialCheck(context, credential({ apiKey: 'ev_live_x' }));
    expect(check.detail).not.toMatch(/cannot reach project memory/);
    expect(check.detail).toMatch(/API key stored \(execution and memory\)/);
  });

  it('a key from the environment, no browser token: the same', () => {
    process.env.EVENTIUM_API_KEY = 'ev_live_from_env';
    const check = credentialCheck(context, null);
    expect(check.detail).not.toMatch(/cannot reach project memory/);
    expect(check.detail).toMatch(/API key from EVENTIUM_API_KEY \(execution and memory\)/);
  });

  it('the other polarity: neither a key nor a token IS reported, with both halves named', () => {
    delete process.env.EVENTIUM_API_KEY;
    // A stored record with neither credential, so the row is built rather
    // than short-circuited by the no-credential branch.
    const check = credentialCheck(context, credential({}));
    expect(check.detail).toMatch(/no API key, so tasks cannot run/);
    expect(check.detail).toMatch(/no browser token either, so this CLI cannot reach project memory/);
  });

  it('a browser token alone reaches memory and is not reported as unable to', () => {
    delete process.env.EVENTIUM_API_KEY;
    const check = credentialCheck(context, credential({ accessToken: 'tok' }));
    expect(check.detail).not.toMatch(/cannot reach project memory/);
    expect(check.detail).toMatch(/no API key, so tasks cannot run/);
  });
});
