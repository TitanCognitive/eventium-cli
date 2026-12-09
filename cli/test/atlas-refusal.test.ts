/**
 * What `doctor` tells a developer when the gateway refuses.
 *
 * Three Atlas refusal reasons reach this client, and they have different
 * remedies. Getting them wrong is expensive in a specific direction:
 *
 * ```
 * atlas_entitlement_absent      403   no entitlement on the account
 * atlas_entitlement_inactive    403   one exists and is not active
 * atlas_entitlement_unverified  503   THE LOOKUP FAILED — retryable
 * ```
 *
 * The third is the one with teeth. Reported as "no Atlas access" it tells a
 * **fully entitled** developer to go and buy something, on the strength of a
 * dependency failure. Same family as the MCP check reporting reachability as
 * authorization — a refusal described in terms of the wrong thing — except
 * the remedy it suggests costs money.
 *
 * And there is a fourth reason the class is easy to get wrong: the SAME
 * status means OPPOSITE things on two paths. The owner-approved candidate
 * `b674e6f` exempts exactly `/api/dev/agent/{models,turn}` from the Atlas
 * gate, so a 403 THERE is a deployment state and buying a plan changes
 * nothing. On `/v1/` the gate is deliberate and permanent, and no deploy
 * clears it. A note that says "deployment gap" for both sends an
 * entitlement-blocked developer to wait for a release that will never fix
 * them — which is what this file's own advice did until 2026-11-26.
 *
 * These are pure classifications, so they are tested directly rather than
 * through a live refusal — which is also the only way to exercise the two
 * reasons the server does not yet emit.
 */

import { describe, expect, it } from 'vitest';

import { noteForGatewayRefusal } from '../src/commands/doctor.js';

const ATLAS = { message: 'Atlas access required' };

function noteFor(status: number, body: string, error = ATLAS): string {
  return noteForGatewayRefusal(error, status, body).note ?? '';
}

describe('an Atlas refusal is explained by what it actually means', () => {
  it('treats a failed LOOKUP as retryable, and not as a verdict on the account', () => {
    // The expensive case. A 503 here means the entitlement check itself
    // broke; the account may be perfectly entitled.
    const note = noteFor(503, JSON.stringify({ reason: 'atlas_entitlement_unverified' }));
    expect(note).toMatch(/lookup/i);
    expect(note).toMatch(/retryable/i);
    expect(note).toMatch(/says nothing about your account/i);
  });

  it('never suggests buying anything on a failed lookup', () => {
    // Stated as its own assertion because it is the harm, not a detail of
    // the wording. A note that merely omitted the word today could acquire
    // it tomorrow from a well-meaning edit.
    const note = noteFor(503, JSON.stringify({ reason: 'atlas_entitlement_unverified' }));
    expect(note).not.toMatch(/\b(purchase|buy a|upgrade|plan)\b/i);
  });

  it('classifies on the reason even when the status disagrees', () => {
    // The reason is the server's own classification and outranks a status
    // that several conditions share.
    const note = noteFor(403, JSON.stringify({ reason: 'atlas_entitlement_unverified' }));
    expect(note).toMatch(/lookup/i);
  });

  it('separates an INACTIVE entitlement from an absent one', () => {
    // Different remedies: reactivate versus acquire. Collapsing them sends
    // someone to buy a second copy of what they already have.
    const note = noteFor(403, JSON.stringify({ reason: 'atlas_entitlement_inactive' }));
    expect(note).toMatch(/not active/i);
    expect(note).toMatch(/reactivat/i);
  });

  it('names the deployment state when the server offers no reason', () => {
    // Today's production shape: `{"error": "Atlas access required"}` with no
    // reason field. On THIS path (the gateway) that is the running build
    // lacking the exemption, not an entitlement problem.
    //
    // The wording is "state" rather than "gap" deliberately. "Gap" said the
    // fix was unshipped, which was true while the exemption sat on a branch
    // and stopped being the only possibility once the owner approved
    // `b674e6f`: after that deploy, a 403 here is a REGRESSION or a deploy
    // that did not land. "State" covers both without naming a cause the
    // client cannot see.
    const note = noteFor(403, '{"error": "Atlas access required"}');
    expect(note).toMatch(/DEPLOYMENT state/);
    expect(note).toMatch(/not your entitlement/i);
    // And it must not tell a /v1/-blocked reader to wait for a release.
    expect(note).toMatch(/NOT fixed by any deploy/);
  });

  it('survives a body that is not JSON at all', () => {
    // An edge proxy returning HTML on a bad day must not throw inside a
    // diagnostic. The status-based branch still applies.
    const note = noteFor(503, '<html>502 Bad Gateway</html>');
    expect(note).toMatch(/lookup/i);
  });

  it('still explains a refusal of the credential KIND', () => {
    // The pre-existing branch, asserted so the new reasons did not displace
    // it: a Bearer refusal has the opposite remedy to a bad credential, and
    // signing in again mints another of the same unusable kind.
    const note = noteFor(
      401,
      '{}',
      { message: 'Bearer compatibility has expired. Exchange it through /api/auth/session.' },
    );
    expect(note).toMatch(/KIND of credential/);
    expect(note).toMatch(/will not help/i);
  });

  it('says nothing about a refusal it does not recognise', () => {
    // THE POSITIVE CONTROL, inverted. Every assertion above would hold of a
    // function that attached a note to everything; this one fails if it
    // does. Silence is correct when the classifier has nothing to add.
    expect(noteFor(500, '{"error":"boom"}', { message: 'boom' })).toBe('');
  });
});

describe('the remedy the server names is passed through, in the shape reviewed and no other', () => {
  /** Phase 2's richer refusal, as the owner-approved candidate emits it. */
  const RICH = JSON.stringify({
    error: 'Atlas access required',
    reason: 'atlas_entitlement_absent',
    detail:
      'Atlas memory is a commercial entitlement and is separate from your API key scopes.',
    activation_guide: '/docs/guides/plans-and-usage.html',
    developer_portal: '/docs/',
    activation_requires_session: true,
  });

  it('absolutises the guide against the API host it was given', () => {
    // Measured on the real hosts: api.eventium.ai/docs/guides/... 302s to
    // developer.eventium.ai/docs/guides/... and lands 200 in one hop, so
    // joining the server's relative path to the API base is correct.
    const note = noteForGatewayRefusal(ATLAS, 403, RICH, 'https://api.eventium.ai').note ?? '';
    expect(note).toContain('https://api.eventium.ai/docs/guides/plans-and-usage.html');
    expect(note).toContain('https://api.eventium.ai/docs/');
  });

  it('joins to the configured host FAITHFULLY, even where the guide 404s there', () => {
    // Phase 7 measured the advertised path per host: 200 on production
    // (api.eventium.ai 302s to developer.eventium.ai), 404 on
    // api-next.eventium.ai, and no connection at all to developer-next.
    // api-next is where certification probes.
    //
    // So this pins a DECISION rather than a behaviour: the client reports
    // the path against the host that sent it, and does not rewrite a
    // non-production base into a developer origin. A 404 is then a property
    // of that deployment rather than a client bug, and hardcoding an origin
    // would be correct exactly until the hosts change.
    const note =
      noteForGatewayRefusal(ATLAS, 403, RICH, 'https://api-next.eventium.ai').note ?? '';
    expect(note).toContain('https://api-next.eventium.ai/docs/guides/plans-and-usage.html');
    expect(note).not.toContain('developer.eventium.ai');
  });

  it('says what a path is relative to when given no host, rather than printing a bare path', () => {
    const note = noteFor(403, RICH);
    expect(note).toContain('/docs/guides/plans-and-usage.html');
    expect(note).toMatch(/relative to the API host/);
  });

  it('carries the activation-requires-session fact, which is the part a key holder cannot act on', () => {
    expect(noteFor(403, RICH)).toMatch(/cannot grant its own entitlement/);
  });

  it('tells the reader that /v1/ is NOT fixed by a deploy', () => {
    // The lane confusion this note previously created by saying "deployment
    // gap" for every Atlas 403, including the one no deploy can clear.
    expect(noteFor(403, RICH)).toMatch(/NOT fixed by any deploy/);
  });

  it('still explains the refusal when the server sends the OLD bare body', () => {
    // The pre-deploy shape, and any future shape that drops a field. The
    // note must not depend on fields that do not exist, and must not print
    // an empty `Guide:` line.
    const note = noteFor(403, '{"error": "Atlas access required"}');
    expect(note).toMatch(/DEPLOYMENT state/);
    expect(note).not.toMatch(/Guide:/);
    expect(note).not.toMatch(/Portal:/);
  });

  it('REFUSES an absolute URL in activation_guide', () => {
    // A remedy line is copied and opened by someone already stuck, so only
    // a rooted path is accepted. An absolute URL is how that line becomes a
    // link somewhere else.
    const note = noteFor(
      403,
      JSON.stringify({
        error: 'Atlas access required',
        activation_guide: 'https://evil.example/pay',
      }),
    );
    expect(note).not.toContain('evil.example');
    expect(note).not.toMatch(/Guide:/);
  });

  it('REFUSES a protocol-relative host, which the path pattern alone admits', () => {
    // `//evil.example/pay` is slashes, letters and dots, so it satisfies a
    // rooted-path pattern and still resolves to another origin in a browser.
    // This is the case the pattern could not catch by itself.
    const note = noteFor(
      403,
      JSON.stringify({ error: 'Atlas access required', activation_guide: '//evil.example/pay' }),
    );
    expect(note).not.toContain('evil.example');
    expect(note).not.toMatch(/Guide:/);
  });

  it('REFUSES a traversal', () => {
    const note = noteFor(
      403,
      JSON.stringify({
        error: 'Atlas access required',
        activation_guide: '/docs/../../etc/passwd',
      }),
    );
    expect(note).not.toMatch(/Guide:/);
  });

  it('strips anything in the server prose that can move a terminal cursor', () => {
    const note = noteFor(
      403,
      JSON.stringify({
        error: 'Atlas access required',
        detail: 'line one\u001b[2Kforged line\nsecond line',
      }),
    );
    expect(note).not.toContain('\u001b');
    // Collapsed to one line, so a newline cannot forge a second field.
    expect(note).toContain('line one [2Kforged line second line');
  });
});
