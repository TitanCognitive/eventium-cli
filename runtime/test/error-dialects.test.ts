/**
 * The gateway answers errors in four shapes and documents one.
 *
 * Shapes and detection rules were taken from the Developer Console's
 * `normaliseError()` in `backend/shared_site/console-api.js`, read from that
 * file rather than reimplemented from a description, so the CLI and the
 * console read the same service the same way.
 *
 * The property these tests are really protecting is `retryableStated`. Only
 * the documented envelope ever states retryability; for the rest it is
 * inferred from the status. Retrying an agent turn is not free — a
 * non-idempotent turn costs the developer quota twice — so "the service told
 * me to retry" and "I guessed from a 502" must never collapse into one value.
 */

import { describe, expect, it } from 'vitest';

import {
  APEX_ERROR_CODES,
  APEX_RETRYABILITY,
  normaliseGatewayError,
  quotaAdvice,
  quotaDetail,
} from '../src/errors.js';

describe('dialect 1 — the documented envelope', () => {
  it('reads code, message and details, and records retryability as stated', () => {
    const error = normaliseGatewayError({
      status: 429,
      payload: {
        error: {
          schema_version: 'eventium.error.v1',
          code: 'QUOTA_EXCEEDED',
          message: 'Daily turn quota reached.',
          retryable: true,
          details: { limit: 500 },
        },
      },
      requestId: 'req-1',
    });

    expect(error.code).toBe('QUOTA_EXCEEDED');
    expect(error.message).toBe('Daily turn quota reached.');
    expect(error.retryable).toBe(true);
    expect(error.retryableStated).toBe(true);
    expect(error.dialect).toBe('eventium.error.v1');
    expect(error.details).toEqual({ limit: 500 });
    expect(error.requestId).toBe('req-1');
  });

  it('honours a stated retryable:false on a status that would otherwise retry', () => {
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: { code: 'MAINTENANCE', message: 'Down for maintenance.', retryable: false } },
    });
    expect(error.retryable).toBe(false);
    expect(error.retryableStated).toBe(true);
  });

  it('falls back to the status when the envelope omits retryable', () => {
    const error = normaliseGatewayError({
      status: 502,
      payload: { error: { code: 'UPSTREAM', message: 'Bad gateway.' } },
    });
    expect(error.retryable).toBe(true);
    expect(error.retryableStated).toBe(false);
  });

  // Exhausted provider credits arrive as a retryable-looking 503 and no amount
  // of retrying will fund the account. A permanent code wins even over the
  // service stating otherwise.
  it('refuses to retry a permanent code even when the envelope says retryable', () => {
    const error = normaliseGatewayError({
      status: 503,
      payload: {
        error: { code: 'PROVIDER_CREDITS_EXHAUSTED', message: 'Prepaid credits exhausted.', retryable: true },
      },
    });
    expect(error.retryable).toBe(false);
    expect(error.retryableStated).toBe(false);
  });
});

describe('dialect 2 — the credential layer', () => {
  // This one answers before any handler runs, so it is what most auth
  // failures actually look like, and it carries no code field at all.
  it('synthesises AUTHENTICATION_REQUIRED on 401', () => {
    const error = normaliseGatewayError({ status: 401, payload: { error: 'missing api key' } });
    expect(error.code).toBe('AUTHENTICATION_REQUIRED');
    expect(error.message).toBe('missing api key');
    expect(error.dialect).toBe('flat');
    expect(error.retryable).toBe(false);
    expect(error.retryableStated).toBe(false);
  });

  it('synthesises REQUEST_REFUSED for other statuses', () => {
    expect(normaliseGatewayError({ status: 403, payload: { error: 'forbidden' } }).code).toBe(
      'REQUEST_REFUSED',
    );
  });

  // A string `error` must not be mistaken for the documented envelope; that
  // would read `.code` off a string and produce undefined.
  it('is distinguished from the envelope by error being a string', () => {
    const flat = normaliseGatewayError({ status: 400, payload: { error: 'bad' } });
    const structured = normaliseGatewayError({
      status: 400,
      payload: { error: { code: 'BAD', message: 'bad' } },
    });
    expect(flat.dialect).toBe('flat');
    expect(structured.dialect).toBe('eventium.error.v1');
  });
});

describe('dialect 3 — the framework', () => {
  // `code` here is an HTTP status, not a symbolic name. Mapping it onto the
  // same field as dialect 1's `code` would give "405" where a caller expects
  // a name.
  it('does not mistake the framework status for an error code', () => {
    const error = normaliseGatewayError({
      status: 405,
      payload: { code: 405, message: 'Method Not Allowed' },
    });
    expect(error.code).toBe('HTTP_405');
    expect(error.code).not.toBe('405');
    expect(error.message).toBe('Method Not Allowed');
    expect(error.dialect).toBe('framework');
    expect(error.retryableStated).toBe(false);
  });

  it('is detected by a string message with no error key', () => {
    expect(normaliseGatewayError({ status: 404, payload: { message: 'Not Found' } }).dialect).toBe(
      'framework',
    );
  });
});

describe('no readable body', () => {
  // Telling a developer their network is down when the service returned a 502
  // with an HTML error page sends them to debug the wrong thing.
  it('separates an opaque response from an unreachable service', () => {
    const opaque = normaliseGatewayError({
      status: 502,
      payload: null,
      fallbackText: '<html><body>502 Bad Gateway</body></html>',
    });
    expect(opaque.dialect).toBe('opaque');
    expect(opaque.code).toBe('HTTP_502');
    expect(opaque.retryable).toBe(true);
    expect(opaque.message).toContain('502 Bad Gateway');

    const network = normaliseGatewayError({ payload: null });
    expect(network.dialect).toBe('network');
    expect(network.code).toBe('CONNECTION_FAILED');
    expect(network.retryable).toBe(true);
  });

  it('describes an empty body without inventing a reason', () => {
    const error = normaliseGatewayError({ status: 500, payload: null, fallbackText: '' });
    expect(error.message).toContain('no readable error body');
  });

  it('bounds a huge HTML error page', () => {
    const error = normaliseGatewayError({
      status: 502,
      payload: null,
      fallbackText: 'x'.repeat(5_000),
    });
    expect(error.message.length).toBeLessThan(500);
  });
});

describe('what the CLI prints', () => {
  it('carries the code, the status and the gateway request id', () => {
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: { code: 'PROVIDER_UNAVAILABLE', message: 'Upstream is down.', retryable: true } },
      requestId: 'req-abc123',
    });

    const line = error.describeForUser();
    expect(line).toContain('Upstream is down.');
    expect(line).toContain('PROVIDER_UNAVAILABLE');
    expect(line).toContain('HTTP 503');
    // The only thing that correlates a developer's failure with the service's
    // own logs.
    expect(line).toContain('req-abc123');
    // Stated, so it is not labelled a guess.
    expect(line).not.toContain('not stated by the service');
  });

  it('says plainly when retryability was inferred rather than stated', () => {
    const error = normaliseGatewayError({ status: 502, payload: { error: 'bad gateway' } });
    expect(error.describeForUser()).toContain('not stated by the service');
  });
});

describe('an override is visible, not laundered', () => {
  // A service claiming a permanent failure is retryable is itself a defect,
  // and the client is the only party positioned to notice it.
  it('keeps the service\u2019s claim when the client declines to retry', () => {
    const error = normaliseGatewayError({
      status: 503,
      payload: {
        error: {
          code: 'PROVIDER_CREDITS_EXHAUSTED',
          message: 'Prepaid credits exhausted.',
          retryable: true,
        },
      },
    });

    expect(error.retryable).toBe(false);
    // Not rewritten to false: the service really did say true.
    expect(error.serverStatedRetryable).toBe(true);
    // And it is not presented as a contract, because we overrode it.
    expect(error.retryableStated).toBe(false);

    const line = error.describeForUser();
    expect(line).toContain('the service stated this was retryable');
    expect(line).toContain('PROVIDER_CREDITS_EXHAUSTED');
  });

  it('says nothing extra when the service and the client agree', () => {
    const error = normaliseGatewayError({
      status: 429,
      payload: { error: { code: 'RATE_LIMITED', message: 'Slow down.', retryable: true } },
    });
    expect(error.retryable).toBe(true);
    expect(error.serverStatedRetryable).toBe(true);
    expect(error.describeForUser()).not.toContain('the service stated');
  });

  it('records nothing when the dialect cannot state retryability', () => {
    const error = normaliseGatewayError({ status: 502, payload: { error: 'bad gateway' } });
    expect(error.serverStatedRetryable).toBeUndefined();
  });
});

describe('the two kinds of 429', () => {
  // The advice differs completely: one means slow down, the other means you
  // are done until the window resets. Collapsing them would send a developer
  // to wait out a limit that will not lift for hours, or to abandon one that
  // would clear in seconds.
  const quota = (details: Record<string, unknown>, code = 'QUOTA_EXCEEDED', retryAfterMs?: number) =>
    normaliseGatewayError({
      status: 429,
      payload: { error: { code, message: 'Quota refused.', retryable: true, details } },
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });

  it('reads a rate refusal and advises waiting briefly', () => {
    const error = quota({ scope: 'rate' }, 'RATE_LIMITED', 3000);
    expect(quotaDetail(error)?.kind).toBe('rate');
    expect(quotaAdvice(error)).toContain('Try again in about 3s');
  });

  it('reads a budget refusal and says retrying will not help', () => {
    const error = quota({ limit: 500, window_seconds: 86_400, remaining: 0, window_end: '2026-11-21T00:00:00Z' });
    const detail = quotaDetail(error)!;
    expect(detail.kind).toBe('budget');
    expect(detail.limit).toBe(500);
    expect(detail.windowSeconds).toBe(86_400);

    const advice = quotaAdvice(error)!;
    expect(advice).toContain('retrying now will not help');
    expect(advice).toContain('500 per day');
    expect(advice).toContain('2026-11-21T00:00:00Z');
  });

  it('infers budget from the shape when scope is absent', () => {
    expect(quotaDetail(quota({ limit: 100, window_seconds: 3600 }))?.kind).toBe('budget');
  });

  it('says it does not know rather than guessing', () => {
    const error = quota({});
    expect(quotaDetail(error)?.kind).toBe('unknown');
    expect(quotaAdvice(error)).toContain('did not say whether');
  });

  it('is not a quota refusal at all for other failures', () => {
    const error = normaliseGatewayError({ status: 500, payload: { error: { code: 'BOOM', message: 'x' } } });
    expect(quotaDetail(error)).toBeNull();
    expect(quotaAdvice(error)).toBeNull();
  });
});

describe('the API-key authorization gate', () => {
  // It answers in the flat dialect -- no code field -- and puts the only
  // discriminating information in `reason`. Two independent gates can refuse
  // behind separate env flags, and the remedies are different: mint a key
  // with the right scopes, versus nothing the developer can do because the
  // route is absent from the published contract.
  const refusal = (reason: string, detail?: unknown) =>
    normaliseGatewayError({
      status: 403,
      payload: {
        error: 'API key is not authorized for this operation',
        ...(detail === undefined ? {} : { detail }),
        reason,
      },
      requestId: 'req-authz',
    });

  it('distinguishes a scope refusal from a contract refusal', () => {
    expect(refusal('capability_not_in_key_scopes').code).toBe('KEY_SCOPE_INSUFFICIENT');
    expect(refusal('outside_published_contract').code).toBe('OUTSIDE_PUBLISHED_CONTRACT');
    // A DIFFERENT code, and the difference is the point. These arrive from
    // different branches of the gate behind different flags: one route is
    // classified out of the developer surface, the other is a developer route
    // nobody described. They were mapped onto one code here, and the collapse
    // led me to report the wrong enforcement stage to two other sessions.
    expect(refusal('not_in_published_contract').code).toBe('OPERATION_NOT_DESCRIBED');
  });

  it('keeps the reason and detail for the UI, and the request id for correlation', () => {
    const error = refusal('capability_not_in_key_scopes', { capability: 'single_agent' });
    expect((error.details as Record<string, unknown>).reason).toBe('capability_not_in_key_scopes');
    expect((error.details as Record<string, unknown>).detail).toEqual({ capability: 'single_agent' });
    // The server discards the INFO-level evidence for these refusals, so the
    // client's request id is what correlates a developer's 403 with anything.
    expect(error.requestId).toBe('req-authz');
  });

  it('never retries an authorization refusal', () => {
    for (const reason of [
      'capability_not_in_key_scopes',
      'outside_published_contract',
      'not_in_published_contract',
    ]) {
      expect(refusal(reason).retryable, reason).toBe(false);
    }
  });

  it('falls back cleanly for a reason this client has not seen', () => {
    const error = refusal('some_future_reason');
    expect(error.code).toBe('REQUEST_REFUSED');
    // Unknown, but not discarded: the reason is still shown to the developer.
    expect((error.details as Record<string, unknown>).reason).toBe('some_future_reason');
  });

  it('still reads a flat refusal that carries no reason at all', () => {
    const error = normaliseGatewayError({
      status: 403,
      payload: { error: 'forbidden' },
    });
    expect(error.code).toBe('REQUEST_REFUSED');
    expect(error.message).toBe('forbidden');
  });
});

/**
 * The server names the missing capability; the client has to show it.
 *
 * For a scope refusal the gate sends a CATEGORY in `error` ("API key is not
 * authorized for this operation") and the MEASUREMENT in `detail` ("This
 * operation requires the 'x' capability, which this key's scopes do not
 * grant"). The category was all a developer saw. The one piece of information
 * they could act on was arriving and being dropped — the same shape as the
 * request id, and found the same way: by reading what the server sends rather
 * than what the client already displays.
 */
describe('merging a refusal detail into its message', () => {
  const refuse = (error: string, detail?: unknown) =>
    normaliseGatewayError({
      status: 403,
      payload: { error, ...(detail === undefined ? {} : { detail }), reason: 'capability_not_in_key_scopes' },
    });

  it('names the capability the gate asked for', () => {
    const error = refuse(
      'API key is not authorized for this operation',
      "This operation requires the 'single_agent' capability, which this key's scopes do not grant.",
    );
    expect(error.message).toContain('single_agent');
    // The category is kept, because it is the HTTP-level statement.
    expect(error.message).toContain('not authorized for this operation');
  });

  it('does not say the same thing twice', () => {
    const error = refuse('API key is not authorized', 'API key is not authorized');
    expect(error.message).toBe('API key is not authorized');
  });

  it('prefers the longer sentence when one contains the other', () => {
    const error = refuse(
      'Not authorized',
      'Not authorized for this operation because the key lacks a scope',
    );
    expect(error.message).toBe('Not authorized for this operation because the key lacks a scope');
  });

  it('ignores a detail that is not a usable string', () => {
    const plain = 'API key is not authorized for this operation';
    for (const detail of [undefined, null, '', '   ', 42, { capability: 'x' }, ['x']]) {
      expect(refuse(plain, detail).message, JSON.stringify(detail) ?? 'undefined').toBe(plain);
    }
  });

  it('still keeps the structured detail for anything that wants it', () => {
    // Merging into the message must not remove it from `details`: the
    // structured form is what a UI could parse, and dropping it would trade
    // one loss for another.
    const error = refuse('Refused', { capability: 'single_agent' });
    expect((error.details as Record<string, unknown>).detail).toEqual({
      capability: 'single_agent',
    });
  });

  it('joins with a single separator regardless of punctuation', () => {
    expect(refuse('Refused', 'Needs scope x.').message).toBe('Refused. Needs scope x.');
    expect(refuse('Refused.', 'Needs scope x.').message).toBe('Refused. Needs scope x.');
    expect(refuse('Refused?', 'Needs scope x.').message).toBe('Refused? Needs scope x.');
  });
});

/**
 * Apex's closed `ErrorCode` enum in the client normaliser.
 *
 * The integration has one rule that shapes everything else: **a stated
 * `retryable` is the service's own judgement about its own failure, and this
 * client does not second-guess it.** Apex's `ErrorEnvelope` states one on
 * every error. So the code table fills the gap where nothing stated anything
 * — and there, a code-specific fact beats the HTTP status, which is a much
 * blunter instrument.
 */
describe('Apex ErrorCode integration', () => {
  const envelope = (code: string, extra: Record<string, unknown> = {}, status = 503) =>
    normaliseGatewayError({
      status,
      payload: { error: { code, message: 'something happened', ...extra } },
      requestId: 'req-apex',
    });

  it('NEVER overrides a stated retryable', () => {
    // Both directions. Apex saying a 503 is permanent, and Apex saying a 400
    // is worth retrying, are both respected — the service knows which of its
    // failures are which and this client does not.
    expect(envelope('SANDBOX_UNAVAILABLE', { retryable: false }).retryable).toBe(false);
    expect(envelope('AUTH_FORBIDDEN', { retryable: true }, 400).retryable).toBe(true);
    expect(envelope('PI_TIMEOUT', { retryable: false }).retryableStated).toBe(true);
  });

  it('uses the code when nothing stated retryability', () => {
    // A 503 would infer `true` for both of these. The code is the better
    // evidence: an unsupported Pi version will never become supported by
    // retrying, and a cancelled turn was cancelled on purpose.
    expect(envelope('PI_UNSUPPORTED_VERSION').retryable).toBe(false);
    expect(envelope('PI_CANCELLED').retryable).toBe(false);
    expect(envelope('AUTH_FORBIDDEN').retryable).toBe(false);
    expect(envelope('PACKAGE_DENIED').retryable).toBe(false);
  });

  it('keeps transient codes transient even on a status that would not infer it', () => {
    // A 400 infers `false`. `SANDBOX_UNAVAILABLE` is transient regardless of
    // which status the service chose to carry it on.
    expect(envelope('SANDBOX_UNAVAILABLE', {}, 400).retryable).toBe(true);
    expect(envelope('MCP_UNAVAILABLE', {}, 400).retryable).toBe(true);
    expect(envelope('PROJECT_LOCKED', {}, 400).retryable).toBe(true);
  });

  it('marks code-derived retryability as NOT stated by the server', () => {
    // The distinction this client has always drawn. A value derived from a
    // table is an inference, however good, and must not be presented as the
    // service's own claim.
    const error = envelope('PI_TIMEOUT');
    expect(error.retryable).toBe(true);
    expect(error.retryableStated).toBe(false);
    expect(error.serverStatedRetryable).toBeUndefined();
  });

  it('preserves an unknown code verbatim and falls back to the status', () => {
    // Forward compatibility. A code this client has never seen must reach the
    // developer unchanged, not be flattened into a generic refusal, and must
    // keep the pre-existing status-based behaviour.
    const future = envelope('PI_SOMETHING_NEW_IN_2027');
    expect(future.code).toBe('PI_SOMETHING_NEW_IN_2027');
    expect(future.retryable).toBe(true); // 503 infers retryable, as before
    expect(envelope('PI_SOMETHING_NEW_IN_2027', {}, 400).retryable).toBe(false);
  });

  it('leaves codes deliberately absent from the table to the status', () => {
    // PI_PROTOCOL_ERROR and ATLAS_NO_EVIDENCE are omitted on purpose: this
    // client cannot tell a transient framing fault from a real
    // incompatibility, and an empty recall is not a transport failure.
    // Absence in the table means "no opinion", not "not retryable".
    expect(envelope('PI_PROTOCOL_ERROR', {}, 503).retryable).toBe(true);
    expect(envelope('PI_PROTOCOL_ERROR', {}, 400).retryable).toBe(false);
    expect(envelope('ATLAS_NO_EVIDENCE', {}, 503).retryable).toBe(true);
  });

  it('still lets a known-permanent code override a stated retryable', () => {
    // The pre-existing override, unchanged. Exhausted credits arrive as a
    // retryable-looking 503 and no amount of retrying will fund the account.
    const error = envelope('PROVIDER_CREDITS_EXHAUSTED', { retryable: true });
    expect(error.retryable).toBe(false);
    expect(error.serverStatedRetryable).toBe(true);
  });

  it('covers every code the closed enum defines, or omits it on purpose', () => {
    // Derived from the enum itself, so a code added to Apex and copied here
    // without a decision shows up as neither classified nor documented.
    const deliberatelyAbsent = new Set(['PI_PROTOCOL_ERROR', 'ATLAS_NO_EVIDENCE']);

    // The floor. This scan derives entirely from `APEX_ERROR_CODES`, so an
    // empty one produces an empty `unaccounted` and a green test over nothing
    // -- every code unclassified and the suite reporting it as fine.
    // Nothing-unaccounted and nothing-examined are different facts.
    expect(APEX_ERROR_CODES.length).toBeGreaterThan(10);
    // `AUTH_INVALID`, not `TURN_TOO_LARGE` -- the latter is an EV-GW-1 code
    // that lives in the retryability table without being in Apex's enum,
    // which this floor established by failing on its first run.
    expect(APEX_ERROR_CODES).toContain('AUTH_INVALID');

    const unaccounted = APEX_ERROR_CODES.filter(
      (code) => !(code in APEX_RETRYABILITY) && !deliberatelyAbsent.has(code),
    );
    expect(unaccounted).toEqual([]);

    // And the exceptions are real codes, so the list cannot outlive them.
    for (const code of deliberatelyAbsent) expect(APEX_ERROR_CODES).toContain(code);
    expect(APEX_ERROR_CODES).toHaveLength(19);
  });
});

/**
 * Three EV-GW-1 codes Phase 2 added, one of which the status misreads.
 *
 * The gateway states `retryable` on every error, so this table is consulted
 * only when something strips the envelope — and then the STATUS is the
 * fallback. For `SANDBOX_STEP_FAILED` the status is wrong.
 */
describe('EV-GW-1 sandbox and size codes', () => {
  const unstated = (code: string, status: number) =>
    normaliseGatewayError({
      status,
      payload: { error: { code, message: 'x' } },
    });

  it('does not retry a step that genuinely failed, despite its 502', () => {
    // The entry the status cannot supply: 502 infers retryable, and Phase 2
    // was explicit that retrying this in a loop keeps failing.
    expect(unstated('SANDBOX_STEP_FAILED', 502).retryable).toBe(false);
  });

  it('retries a transient dependency failure', () => {
    // Narrowly classified upstream: only 502/503/504 from the storage layer.
    expect(unstated('SANDBOX_DEPENDENCY_UNAVAILABLE', 503).retryable).toBe(true);
    // And still transient if it ever arrives on a status that would not infer it.
    expect(unstated('SANDBOX_DEPENDENCY_UNAVAILABLE', 400).retryable).toBe(true);
  });

  it('never retries an oversized turn', () => {
    // The ceiling is above the widest routed context window, so retrying
    // cannot succeed — the request is the problem.
    expect(unstated('TURN_TOO_LARGE', 422).retryable).toBe(false);
    expect(unstated('TURN_TOO_LARGE', 503).retryable).toBe(false);
  });

  it('still lets the gateway overrule the table when it states a value', () => {
    // The rule the whole table is subordinate to: a stated value is the
    // service's own judgement about its own failure.
    //
    // The example used to be `SANDBOX_STEP_FAILED` stating `true`. That is now
    // COUNTERFACTUAL -- the gateway states `false` for it, agreeing with the
    // table -- and Phase 2 was right that a test whose scenario cannot occur
    // quietly stops meaning anything. Worse, while it could occur it was the
    // live bug: the server stated `true` unconditionally, so this client's
    // non-retryable entry never took effect and the retry loop the table
    // existed to prevent was the actual behaviour. The test passed throughout.
    //
    // `PROJECT_LOCKED` is a real overrule in the direction the mechanism
    // exists for: the table says a lock clears, and the service may know this
    // particular one does not.
    const stated = normaliseGatewayError({
      status: 503,
      payload: { error: { code: 'PROJECT_LOCKED', message: 'archived', retryable: false } },
    });
    expect(stated.retryable).toBe(false);
    expect(stated.retryableStated).toBe(true);
    expect(stated.serverStatedRetryable).toBe(false);
  });

  it('prefers a stated value over the status for a code it has never seen', () => {
    // The broader half of the same mechanism, and the one that keeps working
    // as the gateway grows codes this client predates. A 400 infers
    // non-retryable; the service says otherwise and is believed.
    const future = normaliseGatewayError({
      status: 400,
      payload: { error: { code: 'SOMETHING_ADDED_IN_2027', message: 'x', retryable: true } },
    });
    expect(future.code).toBe('SOMETHING_ADDED_IN_2027');
    expect(future.retryable).toBe(true);
    expect(future.retryableStated).toBe(true);
  });

  it('agrees with the gateway about SANDBOX_STEP_FAILED rather than fighting it', () => {
    // What the counterfactual test should have been asserting all along: the
    // table and the stated value now say the same thing, so the client is not
    // relying on an override to get the right answer.
    const stated = normaliseGatewayError({
      status: 502,
      payload: { error: { code: 'SANDBOX_STEP_FAILED', message: 'x', retryable: false } },
    });
    expect(stated.retryable).toBe(false);
    expect(APEX_RETRYABILITY.SANDBOX_STEP_FAILED).toBe(false);
  });
});


describe('the capability an authorization refusal names', () => {
  /**
   * `capability` is a first-class field of `eventium.error.v1` and was being
   * dropped — the same defect as `detail` before it: the one thing a
   * developer needs, arriving and discarded before they see it.
   *
   * Found via Phase 6, who documented the deployed envelope while answering
   * an unrelated question about Exchange. Not an Exchange fix: any endpoint
   * can send it, and `capability_not_in_key_scopes` is the same vocabulary
   * from the authorization gate this client already talks to.
   */
  it('preserves it from the envelope', () => {
    const error = normaliseGatewayError({
      status: 403,
      payload: {
        error: {
          schema_version: 'eventium.error.v1',
          code: 'CAPABILITY_DENIED',
          message: 'Not entitled.',
          retryable: false,
          capability: 'marketplace_browse',
        },
      },
    });

    expect(error.code).toBe('CAPABILITY_DENIED');
    expect(error.capability).toBe('marketplace_browse');
  });

  it('leaves it absent when the server omits it, rather than inventing one', () => {
    // The case that makes `code` the primary discriminator: `capability` is
    // CONDITIONAL in the server's `error_response` while `retryable` is not,
    // so the same code arrives both with and without it. A client defaulting
    // it to something would be fabricating an authority, which is the shape
    // of every provenance defect this estate has had.
    const error = normaliseGatewayError({
      status: 403,
      payload: {
        error: { code: 'CAPABILITY_DENIED', message: 'Not entitled.', retryable: false },
      },
    });

    expect(error.code).toBe('CAPABILITY_DENIED');
    expect(error.capability).toBeUndefined();
  });

  it('ignores a non-string capability rather than passing it through', () => {
    const error = normaliseGatewayError({
      status: 403,
      payload: { error: { code: 'CAPABILITY_DENIED', message: 'x', capability: 42 } },
    });

    expect(error.capability).toBeUndefined();
  });

  it('honours a stated non-retryable 503, which is what Exchange sends', () => {
    // Phase 6 measured that `error_response` emits `retryable`
    // UNCONDITIONALLY, so for those operations the stated value always wins
    // and this client's code table is never consulted. Pinned with their
    // real code rather than added to that table, where it would be inert:
    // an entry agreeing with what already happens cannot fail.
    const error = normaliseGatewayError({
      status: 503,
      payload: {
        error: {
          code: 'MARKETPLACE_PUBLICATION_NOT_READY',
          message: 'Publication worker is not enabled.',
          retryable: false,
        },
      },
    });

    expect(error.retryable).toBe(false);
    expect(error.retryableStated).toBe(true);
  });
});

describe('the flat dialect DOES state retryability, measured in production', () => {
  /**
   * The comment this fixes asserted "this dialect states no retryability, so
   * there is nothing of the server's to override here". Nothing tested that,
   * every later reader took it as settled, and it was false.
   *
   * Phase 1 measured `_webhooks_unavailable()` at `12c4142` and on API-PROD:
   * a 503 whose `error` is a STRING — so this branch — carrying
   * `retryable: false` and a `detail` saying the condition is not transient.
   * Six published webhook operations route through it and `WEBHOOKS_ENABLED`
   * is false in production, so the path is live.
   *
   * It failed OPEN toward retry, and it is acted upon rather than merely
   * reported: `isRetryable()` reads this field and the turn loop retries on
   * it, against an edge proxy already throwing intermittent 502s.
   */

  const WEBHOOKS_503 = {
    error: 'Webhooks are unavailable.',
    code: 'WEBHOOKS_DISABLED',
    detail: 'This is not transient: the backing tables are not present.',
    retryable: false,
  };

  it('honours a stated FALSE on a status that would infer true', () => {
    // THE REGRESSION, exactly as measured. 503 is in the inferred-retryable
    // set and `WEBHOOKS_DISABLED` is in neither code table, so before this
    // the value fell through to `inferred` and reported true.
    const error = normaliseGatewayError({ status: 503, payload: WEBHOOKS_503 });

    expect(error.dialect).toBe('flat');
    expect(error.code).toBe('WEBHOOKS_DISABLED');
    expect(error.retryable, 'the server said false').toBe(false);
    // And it must stop claiming the server was silent.
    expect(error.retryableStated).toBe(true);
    expect(error.serverStatedRetryable).toBe(false);
    expect(error.retryableProvenance).toBe('observed');
  });

  it('honours a stated TRUE on a status that would infer false', () => {
    // The other direction, so this is not just "always false".
    const error = normaliseGatewayError({
      status: 403,
      payload: { error: 'try again', code: 'SOMETHING_TRANSIENT', retryable: true },
    });
    expect(error.retryable).toBe(true);
    expect(error.retryableStated).toBe(true);
  });

  it('lets a PERMANENT code beat a stated true, as dialect 1 does', () => {
    // Precedence mirrored rather than invented: permanent wins, then stated,
    // then the code table, then the status guess.
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: 'nope', code: 'PROVIDER_CREDITS_EXHAUSTED', retryable: true },
    });
    expect(error.retryable).toBe(false);
    expect(error.retryableStated, 'a permanent override is not the server being heard').toBe(false);
  });

  it('leaves an UNSTATED flat body exactly as it behaved before', () => {
    // The control. This change must alter nothing for the bodies that
    // genuinely state no retryability — which is still the common case.
    const inferredTrue = normaliseGatewayError({ status: 503, payload: { error: 'down' } });
    expect(inferredTrue.retryable).toBe(true);
    expect(inferredTrue.retryableStated).toBe(false);
    expect(inferredTrue.retryableProvenance).toBe('unstated');

    const inferredFalse = normaliseGatewayError({ status: 400, payload: { error: 'bad' } });
    expect(inferredFalse.retryable).toBe(false);
    expect(inferredFalse.retryableStated).toBe(false);
  });

  it('ignores a non-boolean `retryable` rather than coercing it', () => {
    // `retryable: "false"` is a string and must not be read as a statement —
    // truthiness on a string is how a value gets inverted silently.
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: 'down', retryable: 'false' },
    });
    expect(error.retryableStated).toBe(false);
    expect(error.retryable, 'falls back to the status inference').toBe(true);
  });
});

describe('the flat dialect’s code precedence, which was a comment and not a guard', () => {
  it('prefers an authorization REASON over a top-level code', () => {
    // UNCAUGHT BY EVERY OTHER TEST until this one. The source says the
    // server `code` is "ranked BELOW the reason-derived code deliberately",
    // and reversing the two changed no test at all — a precedence claim
    // living only in a comment.
    //
    // The combination is not observed today: the measured Atlas 403 carries
    // `reason` and no `code`, and the measured webhooks 503 carries `code`
    // and no `reason`. It is pinned because the decision is real, and a
    // server adding `code` to a reason-bearing body must not silently change
    // which one this client believes.
    const error = normaliseGatewayError({
      status: 403,
      payload: {
        error: 'Atlas access required',
        reason: 'atlas_entitlement_absent',
        code: 'SOMETHING_ELSE',
      },
    });
    expect(error.code, 'the reason is the more specific statement').not.toBe('SOMETHING_ELSE');
    expect(error.code).toMatch(/ATLAS/i);
  });

  it('falls back to the top-level code when there is no reason', () => {
    // The other half, so the test above cannot pass by ignoring `code`
    // entirely — which is the behaviour that was just fixed.
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: 'down', code: 'WEBHOOKS_DISABLED' },
    });
    expect(error.code).toBe('WEBHOOKS_DISABLED');
  });

  it('ignores a blank or non-string code rather than adopting it', () => {
    // An empty code would replace a meaningful fallback with nothing.
    expect(
      normaliseGatewayError({ status: 400, payload: { error: 'bad', code: '   ' } }).code,
    ).toBe('REQUEST_REFUSED');
    expect(
      normaliseGatewayError({ status: 400, payload: { error: 'bad', code: 42 } }).code,
    ).toBe('REQUEST_REFUSED');
  });
});
