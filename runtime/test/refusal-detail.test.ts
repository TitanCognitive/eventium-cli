/**
 * `refusalDetail`, and the two error shapes this stack actually produces.
 *
 * ## Why this file exists
 *
 * `refusalDetail` read `body.error` and nothing else. Apex is FastAPI, where
 * `raise HTTPException(503, "...")` serialises as `{"detail": "..."}` — so for
 * every Apex-originated refusal it returned the EMPTY STRING, behind 858
 * passing tests, because nothing asserted the text.
 *
 * Empty text is not a cosmetic loss here: two classifiers READ it.
 * `classifyRefusal` decides `entitlement` vs `forbidden` by matching against
 * it, and `fetchSessionApprovals` decides whether a 503 is a permanent
 * approval-authority integrity failure or a retryable outage by matching
 * against it. With empty text, both fall through to the vaguer answer — and
 * the 503 case is the worse direction: a PERMANENT integrity problem retried
 * three times and then reported as transient.
 *
 * So the consequence tests below matter more than the unit ones: a function
 * returning better text is only worth having if the decisions downstream
 * change with it.
 */

import { describe, expect, it } from 'vitest';

import { classifyRefusal, refusalDetail } from '../src/collections.js';
import { normaliseGatewayError } from '../src/errors.js';
import { fetchSessionApprovals } from '../src/session-approvals.js';

function body(value: unknown, status = 503): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Every assertion in this file is about a 403, where the route FAMILY is
// immaterial: the 404/405 reading is per-family but a 403 is not. Named so it
// is clear the value is not load-bearing here, and so a future 404/405 test
// added below has to choose its family deliberately.
const ANY_PATH = '/api/projects';

describe('the gateway shape, which already worked and must keep working', () => {
  it('reads a message and a code', async () => {
    expect(await refusalDetail(body({ error: { message: 'nope', code: 'X1' } }))).toBe('nope [X1]');
  });

  it('reads a bare string error', async () => {
    expect(await refusalDetail(body({ error: 'plain refusal' }))).toBe('plain refusal');
  });

  it('WINS over a FastAPI detail when both are present', async () => {
    // The gateway is the surface that refused and it names a code, which is
    // more specific than prose. Asserted so the precedence is a decision
    // rather than an accident of ordering.
    expect(
      await refusalDetail(body({ error: { message: 'gateway said no', code: 'G7' }, detail: 'apex said no' })),
    ).toBe('gateway said no [G7]');
  });
});

describe('the FastAPI shape, which was silently discarded', () => {
  it('reads a string detail', async () => {
    expect(await refusalDetail(body({ detail: 'Approval authority is inconsistent' }))).toBe(
      'Approval authority is inconsistent',
    );
  });

  it('reads a 422 validation LIST, which a string check alone would drop', async () => {
    // The case a developer is most likely to need: they got the request
    // wrong and the server said exactly how.
    const text = await refusalDetail(
      body(
        {
          detail: [
            { loc: ['query', 'session_id'], msg: 'field required', type: 'value_error.missing' },
            { loc: ['body', 'client_request_id'], msg: 'invalid uuid', type: 'type_error.uuid' },
          ],
        },
        422,
      ),
    );
    expect(text).toContain('query.session_id: field required');
    expect(text).toContain('body.client_request_id: invalid uuid');
  });

  it('reads a message out of an object detail without inventing the rest', async () => {
    expect(await refusalDetail(body({ detail: { message: 'structured', irrelevant: 1 } }))).toBe(
      'structured',
    );
  });

  it('returns EMPTY for a detail it cannot read, rather than a guess', async () => {
    // Callers all do `detail || HTTP ${status}`, so empty is the contract for
    // "nothing to add" and the status still gets reported.
    expect(await refusalDetail(body({ detail: 12345 }))).toBe('');
    expect(await refusalDetail(body({}))).toBe('');
  });

  it('still falls back to the status for a body that is not JSON at all', async () => {
    const notJson = new Response('<html>502 Bad Gateway</html>', { status: 502 });
    expect(await refusalDetail(notJson)).toBe('HTTP 502');
  });
});

describe('the consequences, which are the reason the text matters', () => {
  it('classifies a FastAPI entitlement 403 as ENTITLEMENT, not generic forbidden', async () => {
    // THE REGRESSION. With the empty string this returned `forbidden`, losing
    // the name of the gate that refused — and "a 403 from the wrong gate is
    // not the control you were testing".
    const detail = await refusalDetail(body({ detail: 'atlas_entitlement_absent' }, 403));
    expect(detail).toBe('atlas_entitlement_absent');
    const classified = classifyRefusal(403, detail, ANY_PATH);
    // Asserted defined rather than reached through: a 403 ALWAYS classifies,
    // and if that ever stopped being true this must fail here rather than at
    // a property access.
    expect(classified, 'a 403 must always classify').toBeDefined();
    expect(classified?.kind).toBe('entitlement');

    // The control: a 403 that is NOT an entitlement refusal must still be
    // `forbidden`, so this is not passing by classifying everything as
    // entitlement.
    const other = await refusalDetail(body({ detail: 'project access denied' }, 403));
    expect(classifyRefusal(403, other, ANY_PATH)?.kind).toBe('forbidden');
  });

  it('treats an approval-authority 503 as a permanent integrity failure, and does NOT retry it', async () => {
    // THE WORSE DIRECTION. Before this, the branch could not fire: the text
    // was empty, so a permanent integrity problem was retried three times and
    // reported as a transient `unreachable`.
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      return Promise.resolve(body({ detail: 'Approval authority is inconsistent' }, 503));
    }) as unknown as typeof fetch;

    const outcome = await fetchSessionApprovals('https://api.test', 'k', 'sess-1', fetchImpl);

    expect(outcome.kind).toBe('authority-inconsistent');
    // ONE call. A retry here would be the client arguing with a server that
    // has stated its own authority is inconsistent.
    expect(calls).toBe(1);
  });

  it('still RETRIES an ordinary 503, so the fix did not make every 5xx permanent', async () => {
    // The base-rate control for the test above. Without it, a change that
    // classified every 503 as permanent would pass.
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      return Promise.resolve(body({ detail: 'upstream briefly unavailable' }, 503));
    }) as unknown as typeof fetch;

    const outcome = await fetchSessionApprovals('https://api.test', 'k', 'sess-1', fetchImpl);

    expect(outcome.kind).toBe('unreachable');
    expect(calls).toBeGreaterThan(1);
    if (outcome.kind === 'unreachable') {
      // And the server's own words now reach the developer.
      expect(outcome.detail).toContain('upstream briefly unavailable');
    }
  });
});

describe('the entitlement gate, whose real wording was measured not assumed', () => {
  it('names the LIVE wording as an entitlement, not a generic refusal', () => {
    // MEASURED 2026-11-28 against api.eventium.ai with a stored execution key:
    //   GET /v1/approvals?session_id=<nil>  403  "Atlas access required"
    //   GET /v1/sessions/<nil>/events       403  "Atlas access required"
    //
    // The classifier matched `atlas_entitlement_absent|entitlement` -- two
    // spellings nobody had observed -- so the real refusal from the real gate
    // classified as `forbidden`, and the CLI printed "Refused." A developer
    // told that runs `login` again and mints another key refused identically,
    // because the remedy is a grant on the ACCOUNT.
    expect(classifyRefusal(403, 'Atlas access required', ANY_PATH)?.kind).toBe('entitlement');
    // Case-insensitively, since prose capitalisation is not a contract.
    expect(classifyRefusal(403, 'atlas access REQUIRED', ANY_PATH)?.kind).toBe('entitlement');
  });

  it('keeps the previously assumed spellings rather than swapping them out', () => {
    // They may be what other paths emit. Dropping an unobserved alternative to
    // make room for an observed one trades a guess for a fact and loses the
    // guess's coverage -- the fix is additive on purpose.
    expect(classifyRefusal(403, 'atlas_entitlement_absent', ANY_PATH)?.kind).toBe('entitlement');
    expect(classifyRefusal(403, 'entitlement missing', ANY_PATH)?.kind).toBe('entitlement');
  });

  it('does NOT widen to any 403 that merely mentions Atlas', () => {
    // The over-matching control. Matching on `atlas` alone would classify
    // every Atlas-related refusal as an account grant, which would send
    // developers to an account administrator for a problem they could fix themselves.
    expect(classifyRefusal(403, 'Atlas rule rejected this write', ANY_PATH)?.kind).toBe('forbidden');
    expect(classifyRefusal(403, 'project access denied', ANY_PATH)?.kind).toBe('forbidden');
    expect(classifyRefusal(403, 'atlas memory bank is read-only', ANY_PATH)?.kind).toBe('forbidden');
  });
});

describe('the reason CODE, which the reader used to walk past', () => {
  // THE REAL 403 BODY, measured 2026-11-28 against api.eventium.ai with a
  // stored execution key. Reduced to the fields that matter here.
  const LIVE_403 = {
    error: 'Atlas access required',
    reason: 'atlas_entitlement_absent',
    detail:
      "Atlas memory is a commercial entitlement and is separate from your API key's scopes.",
    activation_guide: '/docs/guides/plans-and-usage.html',
    developer_portal: '/docs/',
  };

  it('carries the code beside the prose, so the classifier can match the stable half', async () => {
    // The reader returned `error` and STOPPED, so `reason` never reached
    // `classifyRefusal` -- whose regex was looking for exactly this code. The
    // classifier was right and starved.
    const detail = await refusalDetail(body(LIVE_403, 403));
    expect(detail).toContain('Atlas access required');
    expect(detail).toContain('atlas_entitlement_absent');
  });

  it('classifies the live body as an entitlement BY CODE, not by its wording', async () => {
    // The point of the root-cause fix: this must keep working if the gate
    // rewords its prose, because the code is the contract and the sentence is
    // not. Verified by rewording the prose and keeping the code.
    const reworded = { ...LIVE_403, error: 'Upgrade required to continue', detail: 'see the guide' };
    const detail = await refusalDetail(body(reworded, 403));
    expect(detail).toContain('atlas_entitlement_absent');
    expect(classifyRefusal(403, detail, ANY_PATH)?.kind).toBe('entitlement');
  });

  it('reports a bare reason when there is no prose at all', async () => {
    // A code beats `HTTP 403`.
    expect(await refusalDetail(body({ reason: 'atlas_entitlement_absent' }, 403))).toBe(
      '[atlas_entitlement_absent]',
    );
  });

  it('does not invent a bracket when there is no reason', async () => {
    // The control: the gateway envelope has no `reason`, and its output must
    // be byte-identical to what it was before this change.
    expect(await refusalDetail(body({ error: { message: 'nope', code: 'X1' } }, 403))).toBe(
      'nope [X1]',
    );
    expect(await refusalDetail(body({ error: 'plain' }, 403))).toBe('plain');
  });
});

describe('the remedy the server offered', () => {
  it('carries the activation guide, which the client was discarding', async () => {
    // A refusal naming where to fix it beats one that does not, and dropping
    // it leaves a developer with an accurate dead end.
    const detail = await refusalDetail(
      body(
        {
          error: 'Atlas access required',
          reason: 'atlas_entitlement_absent',
          activation_guide: '/docs/guides/plans-and-usage.html',
        },
        403,
      ),
    );
    expect(detail).toContain('Atlas access required');
    expect(detail).toContain('[atlas_entitlement_absent]');
    expect(detail).toContain('(see /docs/guides/plans-and-usage.html)');
  });

  it('leaves the path RELATIVE, as the server sent it', async () => {
    // Resolving it against a base URL here would be this client inventing a
    // link, and the host it would invent is the one that just refused us.
    const detail = await refusalDetail(
      body({ error: 'nope', activation_guide: '/docs/x.html' }, 403),
    );
    expect(detail).not.toMatch(/https?:\/\//);
  });

  it('adds nothing when the server offered no guide', async () => {
    // The control, so the suffix cannot appear from nowhere.
    expect(await refusalDetail(body({ error: 'plain refusal' }, 403))).toBe('plain refusal');
  });
});

describe('the two readers of one envelope, compared deliberately', () => {
  /**
   * This package has TWO readers of the same gateway envelope:
   * `normaliseGatewayError` (gateway transport, MCP, the extension) and
   * `refusalDetail` (the /v1 recovery commands). They serve different call
   * paths and are easy to improve one at a time.
   *
   * That is exactly what happened: only `refusalDetail` learned to surface
   * the entitlement 403's `activation_guide`, so the SAME measured body read
   * differently depending on which command made the request — and the half
   * that dropped the remedy left the developer an accurate dead end.
   *
   * The same shape was observed ACROSS clients: two independent readers
   * of one contract, one divergence in the first place anybody looked. These
   * tests are that comparison done on purpose rather than discovered.
   */

  // The real entitlement 403, captured from this client on 2026-11-28.
  const ATLAS_403 = {
    error: 'Atlas access required',
    reason: 'atlas_entitlement_absent',
    detail: "Atlas memory is a commercial entitlement and is separate from your API key's scopes.",
    activation_guide: '/docs/guides/plans-and-usage.html',
    developer_portal: '/docs/',
  };

  it('both surface the remedy the server offered', async () => {
    const viaCollections = await refusalDetail(body(ATLAS_403, 403));
    const viaGateway = normaliseGatewayError({ status: 403, payload: ATLAS_403 });

    expect(viaCollections).toContain('/docs/guides/plans-and-usage.html');
    expect(viaGateway.message, 'the gateway reader used to drop it').toContain(
      '/docs/guides/plans-and-usage.html',
    );
  });

  it('both leave the path RELATIVE, as sent', () => {
    // Neither may resolve it against a base URL: the host it would invent is
    // the one that just refused the request.
    const viaGateway = normaliseGatewayError({ status: 403, payload: ATLAS_403 });
    expect(viaGateway.message).not.toMatch(/https?:\/\//);
  });

  it('both add nothing when no remedy is offered', async () => {
    // The control, so neither can appear to agree by always appending.
    const plain = { error: 'nope', reason: 'atlas_entitlement_absent' };
    expect(await refusalDetail(body(plain, 403))).not.toMatch(/\(see /);
    expect(normaliseGatewayError({ status: 403, payload: plain }).message).not.toMatch(/\(see /);
  });

  it('treat a BLANK guide as no guide, in both readers', async () => {
    // Uncaught by every control above, which all used an ABSENT guide. A
    // blank one is the different case: it is present, it is a string, and
    // appending it yields a dangling "(see )" that reads like a broken link
    // rather than like no link. Absent and empty are not the same empty.
    const blank = { error: 'nope', activation_guide: '   ' };
    expect(await refusalDetail(body(blank, 403))).not.toMatch(/\(see/);
    expect(normaliseGatewayError({ status: 403, payload: blank }).message).not.toMatch(/\(see/);
  });

  it('agree on the CODE for the same body', async () => {
    // The other half of the envelope they both read. `refusalDetail` returns
    // text rather than a code, so this is asserted where a code exists: the
    // gateway reader must derive the reason-based code, not the raw string.
    const viaGateway = normaliseGatewayError({ status: 403, payload: ATLAS_403 });
    expect(viaGateway.code).toMatch(/ATLAS/i);
    // And the text reader must still carry the reason through to the caller.
    expect(await refusalDetail(body(ATLAS_403, 403))).toContain('atlas_entitlement_absent');
  });
});
