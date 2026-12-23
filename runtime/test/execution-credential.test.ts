/**
 * Account sign-in and an API key are ALTERNATIVE execution credentials
 * (product decision, 2026-12-23). These pin the one rule both surfaces use.
 */
import { describe, expect, it } from 'vitest';

import {
  ACCOUNT_EXECUTION_DEFAULT,
  accountExecutionEnabled,
  accountSignInCoversExecution,
  resolveExecutionCredential,
} from '../src/execution-credential.js';
import { signInScopes } from '../src/oauth.js';

const NOW = Math.floor(Date.now() / 1000);

describe('resolveExecutionCredential', () => {
  it('uses an account sign-in when no key is stored: no key required after browser sign-in', () => {
    const resolved = resolveExecutionCredential({
      stored: { accessToken: 'evt_mcp_abc', expiresAt: NOW + 3600, scopes: ['memory.read', 'dev:api'] },
      allowAccount: true,
    });
    expect(resolved).toEqual({ kind: 'account', value: 'evt_mcp_abc', expiresAt: NOW + 3600, scopes: ['memory.read', 'dev:api'] });
  });

  it('uses an API key alone, with no sign-in at all', () => {
    expect(resolveExecutionCredential({ stored: { apiKey: 'ev_live_k' } })).toEqual({
      kind: 'api-key',
      value: 'ev_live_k',
    });
  });

  it('prefers the environment, then a stored key, then the sign-in', () => {
    const stored = { apiKey: 'ev_live_k', accessToken: 'evt_mcp_abc' };
    expect(resolveExecutionCredential({ environmentKey: ' ev_env ', stored })).toEqual({
      kind: 'environment',
      value: 'ev_env',
    });
    expect(resolveExecutionCredential({ stored }).kind).toBe('api-key');
  });

  it('reports an EXPIRED sign-in as expired, not as "not signed in"', () => {
    expect(
      resolveExecutionCredential({ stored: { accessToken: 'evt_mcp_old', expiresAt: NOW - 3600 } }),
    ).toEqual({ kind: 'account-expired', expiresAt: NOW - 3600 });
  });

  it('HOLDS account-token execution by default: "pending", never "not signed in" (security review, 2026-12-23)', () => {
    expect(
      resolveExecutionCredential({ stored: { accessToken: 'evt_mcp_abc', expiresAt: NOW + 3600 }, allowAccount: false }),
    ).toEqual({ kind: 'account-execution-pending' });
    expect(ACCOUNT_EXECUTION_DEFAULT).toBe(false);
    expect(accountExecutionEnabled({})).toBe(false);
    expect(accountExecutionEnabled({ EVENTIUM_ACCOUNT_EXECUTION: '1' })).toBe(true);
  });

  it('sign-in asks for memory scopes only while execution is held, and adds execution when enabled', () => {
    expect(signInScopes({})).toEqual(['memory.read', 'memory.write', 'memory.timeline']);
    expect(signInScopes({ EVENTIUM_ACCOUNT_EXECUTION: '1' })).toEqual([
      'memory.read', 'memory.write', 'memory.timeline', 'dev:api', 'apex:execute',
    ]);
  });

  it('is "none" only when nothing usable is stored', () => {
    expect(resolveExecutionCredential({ stored: null })).toEqual({ kind: 'none' });
    expect(resolveExecutionCredential({ stored: { apiKey: '  ', accessToken: '' } })).toEqual({ kind: 'none' });
  });
});

describe('accountSignInCoversExecution', () => {
  it('reads the scopes, and keeps "not recorded" distinct from either answer', () => {
    expect(accountSignInCoversExecution(['memory.read', 'dev:api'])).toBe(true);
    expect(accountSignInCoversExecution(['memory.read'])).toBe(false);
    expect(accountSignInCoversExecution(undefined)).toBeUndefined();
  });
});
