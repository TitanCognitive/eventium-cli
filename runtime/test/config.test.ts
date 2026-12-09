/**
 * Endpoint resolution and credential binding.
 *
 * These exist because of a defect Phase 2 found in `shared_site/`: an API
 * origin hardcoded to production with a localhost carve-out. It is correct on
 * exactly the hosts that exist today, which is why it had no symptom, and it
 * sends a live credential to production from anywhere else. A CLI is a worse
 * place for that shape than a web page, because an API key in a dotfile has no
 * `Sec-Fetch-Site` check standing behind it.
 */

import { describe, expect, it } from 'vitest';

import {
  ENV_BASE_URL,
  PRODUCTION_BASE_URL,
  credentialKey,
  portalKeysUrl,
  resolveBaseUrl,
  sameOrigin,
} from '../src/config.js';
import { EventiumRuntimeError } from '../src/errors.js';

const noEnv: Record<string, string | undefined> = {};

describe('precedence', () => {
  it('prefers explicit configuration over the environment', () => {
    const resolved = resolveBaseUrl({
      explicit: 'https://api.staging.eventium.ai',
      env: { [ENV_BASE_URL]: 'https://api.other.example' },
    });
    expect(resolved.baseUrl).toBe('https://api.staging.eventium.ai');
    expect(resolved.source).toBe('explicit');
    expect(resolved.isProduction).toBe(false);
  });

  it('falls back to the environment, then to production', () => {
    expect(resolveBaseUrl({ env: { [ENV_BASE_URL]: 'https://api.staging.eventium.ai' } })).toMatchObject({
      baseUrl: 'https://api.staging.eventium.ai',
      source: 'environment',
    });

    expect(resolveBaseUrl({ env: noEnv })).toMatchObject({
      baseUrl: PRODUCTION_BASE_URL,
      source: 'default',
      isProduction: true,
    });
  });

  it('ignores a blank override rather than treating it as a base URL', () => {
    expect(resolveBaseUrl({ explicit: '   ', env: { [ENV_BASE_URL]: '  ' } }).source).toBe('default');
  });

  it('normalises a trailing slash so two spellings produce one origin', () => {
    expect(resolveBaseUrl({ explicit: 'https://api.eventium.ai/', env: noEnv }).baseUrl).toBe(
      'https://api.eventium.ai',
    );
    expect(resolveBaseUrl({ explicit: 'https://api.eventium.ai:443', env: noEnv }).isProduction).toBe(true);
  });

  it('keeps a path prefix for a gateway mounted under one', () => {
    const resolved = resolveBaseUrl({ explicit: 'https://gw.example/eventium/', env: noEnv });
    expect(resolved.baseUrl).toBe('https://gw.example/eventium');
    expect(resolved.origin).toBe('https://gw.example');
  });
});

describe('refusals', () => {
  it('refuses plaintext HTTP to a non-loopback host outright', () => {
    expect(() => resolveBaseUrl({ explicit: 'http://api.eventium.ai', env: noEnv })).toThrow(
      /plaintext HTTP/,
    );
    // Even with the opt-in: the opt-in is for loopback, not for the internet.
    expect(() =>
      resolveBaseUrl({ explicit: 'http://evil.example', env: noEnv, allowInsecureLoopback: true }),
    ).toThrow(/plaintext HTTP/);
  });

  // The carve-out this module exists to avoid: loopback HTTP must be asked
  // for, never inferred, so it cannot end up in a shipped default.
  it('refuses loopback HTTP unless it is asked for explicitly', () => {
    expect(() => resolveBaseUrl({ explicit: 'http://127.0.0.1:8080', env: noEnv })).toThrow(
      /asked for explicitly/,
    );
    expect(
      resolveBaseUrl({ explicit: 'http://127.0.0.1:8080', env: noEnv, allowInsecureLoopback: true })
        .baseUrl,
    ).toBe('http://127.0.0.1:8080');
  });

  it('accepts https to a loopback host without any opt-in', () => {
    expect(resolveBaseUrl({ explicit: 'https://localhost:8443', env: noEnv }).baseUrl).toBe(
      'https://localhost:8443',
    );
  });

  it('refuses credentials embedded in the URL', () => {
    expect(() => resolveBaseUrl({ explicit: 'https://user:pass@api.eventium.ai', env: noEnv })).toThrow(
      /must not embed credentials/,
    );
  });

  it('refuses a query or fragment', () => {
    expect(() => resolveBaseUrl({ explicit: 'https://api.eventium.ai?x=1', env: noEnv })).toThrow(
      /query or fragment/,
    );
    expect(() => resolveBaseUrl({ explicit: 'https://api.eventium.ai#f', env: noEnv })).toThrow(
      /query or fragment/,
    );
  });

  it('refuses a non-http scheme', () => {
    expect(() => resolveBaseUrl({ explicit: 'file:///etc/passwd', env: noEnv })).toThrow(
      /must be http or https/,
    );
    expect(() => resolveBaseUrl({ explicit: 'ftp://api.eventium.ai', env: noEnv })).toThrow(
      /must be http or https/,
    );
  });

  it('names where a malformed URL came from', () => {
    expect(() => resolveBaseUrl({ explicit: 'not a url', env: noEnv })).toThrow(/from configuration/);
    expect(() => resolveBaseUrl({ env: { [ENV_BASE_URL]: 'not a url' } })).toThrow(
      new RegExp(ENV_BASE_URL),
    );
  });

  it('throws a typed error, so a CLI can report it without string matching', () => {
    try {
      resolveBaseUrl({ explicit: 'http://evil.example', env: noEnv });
      expect.unreachable('should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(EventiumRuntimeError);
      expect((error as EventiumRuntimeError).code).toBe('INSECURE_BASE_URL');
      expect((error as EventiumRuntimeError).retryable).toBe(false);
    }
  });
});

describe('credential binding', () => {
  // The point: a misconfigured base URL becomes an authentication failure
  // rather than a credential disclosure, because the key for production is
  // simply not found under another origin.
  it('files a credential under its origin, so it is not reachable from another', () => {
    const production = credentialKey(resolveBaseUrl({ env: noEnv }).origin);
    const staging = credentialKey(
      resolveBaseUrl({ explicit: 'https://api.staging.eventium.ai', env: noEnv }).origin,
    );
    expect(production).not.toBe(staging);
    expect(production).toBe('eventium:https://api.eventium.ai');
  });

  it('treats the same origin spelled differently as one key', () => {
    const plain = credentialKey(resolveBaseUrl({ explicit: 'https://api.eventium.ai', env: noEnv }).origin);
    const slashed = credentialKey(
      resolveBaseUrl({ explicit: 'https://API.Eventium.AI:443/', env: noEnv }).origin,
    );
    expect(plain).toBe(slashed);
  });

  it('does not treat a lookalike host as the same origin', () => {
    expect(sameOrigin('https://api.eventium.ai', 'https://api.eventium.ai.evil.example')).toBe(false);
    expect(sameOrigin('https://api.eventium.ai', 'http://api.eventium.ai')).toBe(false);
    expect(sameOrigin('https://api.eventium.ai', 'https://api.eventium.ai/v1')).toBe(true);
    expect(sameOrigin('not a url', 'https://api.eventium.ai')).toBe(false);
  });
});

/**
 * The portal destination.
 *
 * Shown to a developer whenever an operation is session-only, from both
 * clients. One implementation rather than two, so these are the only cases to
 * get right.
 */
describe('portalKeysUrl', () => {
  it('points at the portal beside the API it was given', () => {
    expect(portalKeysUrl('https://api.eventium.ai')).toBe(
      'https://developer.eventium.ai/docs/keys/',
    );
  });

  it('keeps a non-production endpoint non-production', () => {
    // The whole point: a developer working against a cert stack must not be
    // sent to the production portal to revoke a credential that is not there.
    expect(portalKeysUrl('https://api-next.eventium.ai')).toBe(
      'https://api-next.eventium.ai/docs/keys/',
    );
    expect(portalKeysUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/docs/keys/');
  });

  it('rewrites only a leading api. label', () => {
    // `rapid.example.test` contains "api"; a looser pattern would rewrite it.
    expect(portalKeysUrl('https://rapid.example.test')).toBe(
      'https://rapid.example.test/docs/keys/',
    );
    expect(portalKeysUrl('https://api.api.example.test')).toBe(
      'https://developer.api.example.test/docs/keys/',
    );
  });

  it('drops a query and fragment rather than carrying them into the link', () => {
    expect(portalKeysUrl('https://api.eventium.ai/v1?token=secret#frag')).toBe(
      'https://developer.eventium.ai/docs/keys/',
    );
  });

  it('falls back to production for an unusable base URL', () => {
    for (const bad of ['', 'not a url', '://missing-scheme']) {
      expect(portalKeysUrl(bad)).toBe('https://developer.eventium.ai/docs/keys/');
    }
  });
});
