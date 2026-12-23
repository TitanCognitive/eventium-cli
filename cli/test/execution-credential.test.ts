/**
 * `requireApiKey` returns whatever credential can run the agent. Before
 * 2026-12-23 a developer who had signed in through the browser, with no key
 * stored, was told "Not signed in" (NOT_AUTHENTICATED): authenticated, and
 * reported as not authenticated.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { requireApiKey, type Context } from '../src/context.js';

function contextWith(credential: Record<string, unknown> | null): Context {
  return {
    endpoint: { origin: 'https://api.eventium.ai', baseUrl: 'https://api.eventium.ai' },
    credential: async () => credential,
  } as unknown as Context;
}

describe('requireApiKey with an account sign-in only', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.EVENTIUM_API_KEY;
    delete process.env.EVENTIUM_API_KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.EVENTIUM_API_KEY;
    else process.env.EVENTIUM_API_KEY = saved;
  });

  it('runs with the sign-in token when account execution is ENABLED', async () => {
    process.env.EVENTIUM_ACCOUNT_EXECUTION = '1';
    try {
      const future = Math.floor(Date.now() / 1000) + 3600;
      await expect(
        requireApiKey(contextWith({ accessToken: 'evt_mcp_signedin', expiresAt: future, scopes: ['dev:api'] })),
      ).resolves.toBe('evt_mcp_signedin');
    } finally {
      delete process.env.EVENTIUM_ACCOUNT_EXECUTION;
    }
  });

  it('by DEFAULT says the sign-in cannot run the agent yet, never "not signed in"', async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    await expect(requireApiKey(contextWith({ accessToken: 'evt_mcp_signedin', expiresAt: future }))).rejects.toMatchObject({
      code: 'ACCOUNT_EXECUTION_NOT_ENABLED',
    });
  });

  it('says an expired sign-in EXPIRED, with its own code', async () => {
    await expect(requireApiKey(contextWith({ accessToken: 'evt_mcp_old', expiresAt: 1 }))).rejects.toMatchObject({
      code: 'SIGN_IN_EXPIRED',
    });
  });

  it('keeps NOT_AUTHENTICATED for the case it means: nothing stored', async () => {
    await expect(requireApiKey(contextWith(null))).rejects.toMatchObject({ code: 'NOT_AUTHENTICATED' });
  });

  it('still uses an API key alone, with no sign-in', async () => {
    await expect(requireApiKey(contextWith({ apiKey: 'ev_live_only' }))).resolves.toBe('ev_live_only');
  });
});
