/**
 * A sandbox key's refusal, and an API key changing external access, say
 * where to go -- from ANY call, not only `eventium mcp access`.
 *
 * Both codes arrive in the server's eventium.error.v1 envelope, whose `code`
 * is passed through, so the CLI (main.ts) and VS Code (controller) reach this
 * advice through the same authorizationAdvice() they use for every refusal.
 */

import { describe, expect, it } from 'vitest';

import { authorizationAdvice } from '../src/advice.js';
import { EXTERNAL_ACCESS_PORTAL_URL } from '../src/developer-access.js';
import { normaliseGatewayError } from '../src/errors.js';

describe('advice for the published 403s', () => {
  it('a sandbox key: why, and where to get a developer key', () => {
    const advice = authorizationAdvice('SANDBOX_CREDENTIAL_NOT_ACCEPTED')!;
    expect(advice).toContain('shares one account');
    expect(advice).toContain(EXTERNAL_ACCESS_PORTAL_URL);
  });

  it('changing external access with a key: it needs a signed-in session, on the API Keys page', () => {
    const advice = authorizationAdvice('EXTERNAL_ACCESS_REQUIRES_SESSION')!;
    expect(advice).toContain('signed-in session');
    expect(advice).toContain(EXTERNAL_ACCESS_PORTAL_URL);
  });

  it('the envelope\u2019s code reaches the advice unchanged', () => {
    const error = normaliseGatewayError({
      status: 403,
      payload: { error: { code: 'SANDBOX_CREDENTIAL_NOT_ACCEPTED', message: 'Sandbox credentials are not accepted here.' } },
    });
    expect(error.code).toBe('SANDBOX_CREDENTIAL_NOT_ACCEPTED');
    expect(authorizationAdvice(error.code)).toContain(EXTERNAL_ACCESS_PORTAL_URL);
  });
});
