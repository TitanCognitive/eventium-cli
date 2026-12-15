/**
 * The gateway's 503 states `retryable: true` and labels it an inference.
 * This client must not re-assert it as an observation.
 *
 * WHY. The 503 on a failed usage reservation comes from a bare
 * `except Exception` that cannot tell an unreachable authority from a rejected
 * value — its `retryable: true` is a guess. The published schema REQUIRES the
 * field on all three error shapes, so the service cannot honestly omit it; it
 * labels the provenance beside it instead (`details.retryable_basis`,
 * `details.cause_observed`), the same pattern `/api/health` uses when it emits
 * `commit_sha` next to `commit_sha_source` and `identity_verifiable: false`.
 *
 * Without reading that label, `retryableStated` would report that the service
 * stated recoverability while the service itself says it did not observe it —
 * **laundering a labelled guess back into an assertion, one layer further
 * out and in this client's voice.** A label only helps if the next reader
 * honours it.
 *
 * PROVENANCE OF THE FIXTURE, stated because it is not a wire capture. These
 * are the real bytes emitted by the real blueprint and envelope builder,
 * exercised in-process on the server with the reservation raising the way a
 * constraint violation does. They are NOT captured from the live host, and
 * they cannot be: after the `scope_kind` fix a correct reservation no longer
 * fails, so the path does not fire without deliberately breaking production.
 * Stronger than the schema's description, weaker than bytes off the wire; the
 * gap is the web-framework and edge layer, which does not touch the body. To be
 * re-verified against the wire if that path is ever reachable again.
 */

import { describe, expect, it } from 'vitest';

import { normaliseGatewayError } from '../src/errors.js';

/** Emitted by the server's error-envelope builder, in-process. */
const LABELLED_503 = {
  error: {
    code: 'UPSTREAM_TIMEOUT',
    details: { cause_observed: false, retryable_basis: 'status_inference' },
    message:
      'The usage reservation did not complete; the turn was not started and nothing was charged.',
    request_id: '2740e3d16e03440e9c5348cdde2d2fb5',
    retryable: true,
    schema_version: 'eventium.error.v1',
  },
};

/** The same shape with no provenance label — the earlier body, and any
 *  other service that states a value without saying how it knows. */
const UNLABELLED_503 = {
  error: {
    code: 'UPSTREAM_TIMEOUT',
    details: {},
    message: 'Something upstream failed.',
    request_id: 'abc',
    retryable: true,
    schema_version: 'eventium.error.v1',
  },
};

describe('a stated-but-inferred retryable', () => {
  it('is not credited as something the service observed', () => {
    const error = normaliseGatewayError({ status: 503, payload: LABELLED_503 });

    expect(error.retryableProvenance).toBe('server-inferred');
    // The laundering guard: the service said it did NOT observe the cause, so
    // this client must not report that the service stated it.
    expect(error.retryableStated).toBe(false);
    // And the raw claim is still preserved, because hiding it would conceal a
    // service defect from the only party positioned to see it.
    expect(error.serverStatedRetryable).toBe(true);
    // The retry BEHAVIOUR is unchanged: a 503 is worth retrying either way,
    // and the asymmetry of harms favours it — a wasted retry costs seconds, a
    // missed one costs the developer a failed turn.
    expect(error.retryable).toBe(true);
  });

  it('says so in the sentence a developer reads', () => {
    const error = normaliseGatewayError({ status: 503, payload: LABELLED_503 });
    const text = error.describeForUser();

    expect(text).toContain('labelled it inferred from the status');
    // NOT the unstated wording: the service did state it, so claiming it said
    // nothing would be wrong in the other direction.
    expect(text).not.toContain('not stated by the service');
  });

  it('claims no cause, matching a body that names none', () => {
    const error = normaliseGatewayError({ status: 503, payload: LABELLED_503 });

    // The message that sent three sessions to the wrong layer said "could not
    // be reached" about an authority that answered immediately and refused a
    // value. Nothing in this client's output may reintroduce that claim.
    for (const claim of ['could not be reached', 'unreachable', 'timed out']) {
      expect(error.describeForUser().toLowerCase()).not.toContain(claim);
    }
    expect(error.message).toContain('was not started');
  });
});

describe('an unlabelled stated retryable', () => {
  it('is still taken at the service’s word', () => {
    const error = normaliseGatewayError({ status: 503, payload: UNLABELLED_503 });

    // THE NEGATIVE CONTROL, and the reason the change is safe: downgrading
    // every unlabelled body would discard information this client has always
    // honoured, and would make the two fixtures indistinguishable — which
    // would make the assertion above vacuous.
    expect(error.retryableProvenance).toBe('observed');
    expect(error.retryableStated).toBe(true);
    expect(error.describeForUser()).not.toContain('labelled it inferred');
  });
});

describe('a body that states nothing', () => {
  it('is reported as this client’s own inference', () => {
    const error = normaliseGatewayError({
      status: 503,
      payload: { error: { code: 'SOMETHING', message: 'x' } },
    });

    expect(error.retryableProvenance).toBe('unstated');
    expect(error.retryableStated).toBe(false);
    expect(error.describeForUser()).toContain('not stated by the service');
  });
});
