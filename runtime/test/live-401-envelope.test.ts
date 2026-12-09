/**
 * The app-wide missing-credential 401, in BOTH dialects, from the live hosts.
 *
 * WHY THIS FILE EXISTS. Phase 2 asked whether changing `error` from a string
 * to an object on every `@require_user` route would break installed CLI and
 * VS Code clients. The answer was no for the type -- the envelope branch is
 * checked first -- but yes for one thing that is easy to miss: the client's
 * ONLY source of `AUTHENTICATION_REQUIRED` was the status-shaped fallback
 *
 *     code ?? (status === 401 ? 'AUTHENTICATION_REQUIRED' : 'REQUEST_REFUSED')
 *
 * and that code keys the VS Code **Sign in** action. Any other spelling in
 * `error.code` would have silently removed a working button from every
 * installed extension -- no throw, no crash, exit 0, a capability simply
 * gone. Phase 2 emitted `AUTHENTICATION_REQUIRED` because of that, so this
 * file pins the agreement from the client side.
 *
 * BOTH BODIES BELOW WERE CAPTURED FROM A LIVE HOST, not written from the
 * source. A fixture derived from the code under test certifies the code; one
 * captured from the server measures the contract. Phase 7 asked for this
 * clause measured in both directions rather than one direction twice, so the
 * two dialects are asserted to agree rather than each asserted alone.
 */

import { describe, expect, it } from 'vitest';

import {
  CLIENT_SYNTHESISED_CODES,
  normaliseGatewayError,
} from '../src/errors.js';

/**
 * Captured 2026-11-27 from `GET https://api.eventium.ai/api/dev/agent/models`
 * with no credential, at deployed `5c3e78d`
 * (`X-Eventium-Backend-Build: src-b3e01e499486`), 3 of 3 samples identical
 * but for `request_id`.
 */
const ENVELOPE_401 = {
  error: {
    code: 'AUTHENTICATION_REQUIRED',
    details: {},
    message: 'Missing bearer token or API key',
    request_id: '93b5f194-307a-4b3f-b576-69c95d353ff5',
    retryable: false,
    schema_version: 'eventium.error.v1',
  },
};

/**
 * Captured the same way at deployed `b674e6f6`, BEFORE the corrective
 * release. Kept deliberately: an installed client meets both bodies during a
 * rollout, and a host that has not taken the release yet still sends this.
 */
const FLAT_401 = { error: 'Missing bearer token or API key' };

describe('the live missing-credential 401', () => {
  it('parses the envelope dialect into the code the remedy keys on', () => {
    const error = normaliseGatewayError({ status: 401, payload: ENVELOPE_401 });

    expect(error.code).toBe('AUTHENTICATION_REQUIRED');
    expect(error.dialect).toBe('eventium.error.v1');
    // The server STATED retryability here, so the client must not be
    // inferring it from the status.
    expect(error.retryable).toBe(false);
    expect(error.retryableStated).toBe(true);
    expect(error.message).toContain('Missing bearer token or API key');
  });

  it('parses the pre-release flat dialect into the SAME code', () => {
    const error = normaliseGatewayError({ status: 401, payload: FLAT_401 });

    // The compatibility property, and the whole point of the file: a client
    // meeting either body reaches one code, so the remedy does not depend on
    // which host answered.
    expect(error.code).toBe('AUTHENTICATION_REQUIRED');
    expect(error.dialect).toBe('flat');
  });

  it('agrees across the dialects on the code, and differs on the dialect', () => {
    const envelope = normaliseGatewayError({ status: 401, payload: ENVELOPE_401 });
    const flat = normaliseGatewayError({ status: 401, payload: FLAT_401 });

    expect(envelope.code).toBe(flat.code);
    // The negative half. If `dialect` matched too, the two fixtures would not
    // be exercising different branches and the agreement above would be
    // vacuous -- a test that passes because both inputs took one path.
    expect(envelope.dialect).not.toBe(flat.dialect);
  });

  it('reports a server-sent code as the server’s, not as synthesised', () => {
    const error = normaliseGatewayError({ status: 401, payload: ENVELOPE_401 });

    // Phase 7 asked for allowlist membership to be recorded. The point of
    // `CLIENT_SYNTHESISED_CODES` is to mark codes this client INVENTED when
    // the server named none. `AUTHENTICATION_REQUIRED` now arrives from the
    // server, so it must NOT be in that list -- otherwise evidence keyed on
    // it would be attributed to the client.
    expect(CLIENT_SYNTHESISED_CODES).not.toContain('AUTHENTICATION_REQUIRED');
    expect(CLIENT_SYNTHESISED_CODES).toContain('ATLAS_ENTITLEMENT_UNSPECIFIED');
    expect(error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('does not let a 401 look transient', () => {
    const error = normaliseGatewayError({ status: 401, payload: ENVELOPE_401 });

    // A retried sign-in failure is a worse experience than a stated one, and
    // 401 is not in the inferred-retryable set.
    expect(error.retryable).toBe(false);
  });
});

/**
 * Captured 2026-11-27 from a real over-limit turn on `src-0e8f092d07a2`:
 * 401 messages against a documented ceiling of 400.
 */
const COUNT_BOUND_422 = {
  error: {
    code: 'INVALID_MESSAGES',
    message: 'A turn may carry at most 400 messages.',
    request_id: '9452d33d5b0840488710f50ca1b1e13a',
    retryable: false,
    schema_version: 'eventium.error.v1',
  },
};

describe('a refusal whose code is shared by several bounds', () => {
  it('keeps the ceiling the server named', () => {
    const error = normaliseGatewayError({ status: 422, payload: COUNT_BOUND_422 });

    // Phase 7 measured that several request bounds answer with the SAME code,
    // `INVALID_MESSAGES`, and are distinguishable only because each message
    // names its own ceiling. This client's advice keys on the CODE, so if it
    // ever replaced the server's sentence with advice text, three different
    // defects would read identically and the one actionable fact -- the
    // number -- would be gone.
    expect(error.code).toBe('INVALID_MESSAGES');
    expect(error.describeForUser()).toContain('400');
    expect(error.describeForUser()).toContain('at most 400 messages');
  });

  it('is not treated as transient', () => {
    const error = normaliseGatewayError({ status: 422, payload: COUNT_BOUND_422 });

    // A request too large does not become smaller on a retry, and the server
    // states so rather than leaving it to a status guess.
    expect(error.retryable).toBe(false);
    expect(error.retryableProvenance).toBe('observed');
  });
});
