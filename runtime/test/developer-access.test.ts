/**
 * The external-access diagnosis, including the case the contract's own
 * diagnostic table got wrong.
 *
 * The diagnostic table supplied with this contract said:
 *
 * > `enabled=false, authority_kinds_agree=true, role="" and plan=""`
 * >   -> never provisioned
 *
 * Read at source, `kinds_agree = bool(role and access and kind == kind)` — so
 * it is **false when either row is absent**, which is exactly the
 * never-provisioned case. `agree=true` with both fields empty is not the
 * never-provisioned shape; `agree=false` is, and it is indistinguishable from
 * a genuine mismatch on that field alone.
 *
 * So `authority_kinds_agree` cannot separate the two conditions, and using it
 * as the discriminator would tell a brand-new developer their authority rows
 * disagree. The emptiness pattern of `role`/`plan` is what separates them,
 * and these tests pin that.
 */

import { describe, expect, it } from 'vitest';

import {
  EXTERNAL_ACCESS_PATH,
  EXTERNAL_ACCESS_PORTAL_URL,
  ExternalAccessRefusal,
  diagnoseExternalAccess,
  enableExternalAccess,
  readExternalAccess,
  revokeExternalAccess,
  type ExternalAccessState,
} from '../src/developer-access.js';

const base: ExternalAccessState = {
  schemaVersion: 'eventium.developer.external-access.v1',
  enabled: false,
  authorityKind: '',
  role: '',
  plan: '',
  authorityKindsAgree: false,
};

describe('the four materially different disabled conditions', () => {
  it('🔴 no rows at all is NOT-PROVISIONED, even though agree is false', () => {
    // THE CASE THE TABLE GOT WRONG. A new developer has no rows, so the
    // server computes agree=false — and diagnosing on that field alone would
    // report "your authority rows disagree" to someone who has none.
    const diagnosis = diagnoseExternalAccess({ ...base, authorityKindsAgree: false });
    expect(diagnosis.state).toBe('not-provisioned');
    expect(diagnosis.detail).toMatch(/no external MCP authority/i);
    // The remedy names the signed-in page, never the raw route: a key can no
    // longer change its own MCP authority (security ruling, 2026-12-24).
    const remedy = diagnosis.state === 'not-provisioned' ? diagnosis.remedy : '';
    expect(remedy).toContain(EXTERNAL_ACCESS_PORTAL_URL);
    expect(remedy).not.toContain(EXTERNAL_ACCESS_PATH);
  });

  it('🔴 an access row with no role row is PARTIAL, the billing shape', () => {
    // Server-side note: a Stripe webhook writes atlas_api_access ALONE. A
    // paying customer who never enabled external access lands here, not in
    // not-provisioned — same 401, different remedy, and the plan field is the
    // only thing that says so.
    const diagnosis = diagnoseExternalAccess({ ...base, plan: 'pro' });
    expect(diagnosis.state).toBe('partial');
    expect(diagnosis.state === 'partial' && diagnosis.present).toBe('access-only');
    expect(diagnosis.detail).toMatch(/billing event/i);
  });

  it('a role row with no access row is PARTIAL the other way', () => {
    const diagnosis = diagnoseExternalAccess({ ...base, role: 'developer' });
    expect(diagnosis.state).toBe('partial');
    expect(diagnosis.state === 'partial' && diagnosis.present).toBe('role-only');
  });

  it('both rows present with differing kinds is KIND-MISMATCH', () => {
    const diagnosis = diagnoseExternalAccess({
      ...base,
      role: 'developer',
      plan: 'free',
      authorityKind: 'acceptance',
      authorityKindsAgree: false,
    });
    expect(diagnosis.state).toBe('kind-mismatch');
    // The part a developer cannot work out alone: MCP treats a mismatch as
    // INVALID, so the refusal is identical to having no access.
    expect(diagnosis.detail).toMatch(/INVALID/);
  });

  it('names the VISIBLE failing condition rather than listing candidates', () => {
    const diagnosis = diagnoseExternalAccess({
      ...base,
      role: 'viewer',
      plan: 'free',
      authorityKind: 'acceptance',
      authorityKindsAgree: true,
    });
    expect(diagnosis.state).toBe('incomplete');
    // Both failing conditions are IN the response, so both are named with
    // their actual values. Listing three possibilities when two are visible
    // asks the reader to do elimination the code can do.
    expect(diagnosis.detail).toMatch(/"viewer"/);
    expect(diagnosis.detail).toMatch(/"acceptance"/);
  });

  it('🔴 a REVOKED grant is INACTIVE, derived by elimination', () => {
    // THE POST-REVOCATION STATE, and the reason it needed its own branch.
    // `DELETE` DEACTIVATES the role row rather than deleting it, so `role`
    // stays non-empty and the pair still agrees — it is NOT the `partial`
    // shape. Every conjunct the GET exposes is satisfied, so an `active`
    // flag is the only thing left, and the code says so instead of handing
    // the reader three candidates.
    const diagnosis = diagnoseExternalAccess({
      ...base,
      role: 'developer',
      plan: 'free',
      authorityKind: 'durable',
      authorityKindsAgree: true,
      enabled: false,
    });
    expect(diagnosis.state).toBe('inactive');
    expect(diagnosis.detail).toMatch(/inactive/);
    expect(diagnosis.detail).toMatch(/revoking external access/i);
    // And it must say what it CANNOT tell: the GET exposes neither flag.
    expect(diagnosis.detail).toMatch(/not visible in this response/i);
  });

  it('does not attribute the revoked state to billing', () => {
    // `partial/access-only` carries a billing attribution, and a revoked
    // grant must not land there — otherwise a developer who just revoked is
    // told a payment event did it. The role row surviving deactivation is
    // what keeps these apart.
    const revoked = diagnoseExternalAccess({
      ...base,
      role: 'developer',
      plan: 'free',
      authorityKind: 'durable',
      authorityKindsAgree: true,
    });
    expect(revoked.state).not.toBe('partial');
    expect(revoked.detail).not.toMatch(/billing/i);
  });

  it('🔴 the six conditions produce six DIFFERENT states and sentences', () => {
    // Collapsing any two would defeat the point: `enabled: false` already
    // tells a developer nothing, and six conditions sharing one sentence
    // would send five of them to the wrong fix.
    const states: ExternalAccessState[] = [
      { ...base, enabled: true, role: 'developer', plan: 'free', authorityKindsAgree: true },
      { ...base },
      { ...base, plan: 'pro' },
      { ...base, role: 'developer' },
      { ...base, role: 'developer', plan: 'free', authorityKind: 'acceptance' },
      {
        ...base,
        role: 'developer',
        plan: 'free',
        authorityKind: 'durable',
        authorityKindsAgree: true,
      },
    ];
    // Asserted on the DISCRIMINATING pair, not on `state` alone. The two
    // `partial` conditions deliberately share a state name and differ in
    // `present`, so six conditions map to five state names by design — this
    // assertion said six and was wrong about the code rather than finding a
    // defect in it.
    const keys = states.map((state) => {
      const diagnosis = diagnoseExternalAccess(state);
      return diagnosis.state === 'partial'
        ? `partial:${diagnosis.present}`
        : diagnosis.state;
    });
    expect(new Set(keys).size, 'two conditions collapsed to one').toBe(6);

    // And the sentences must differ too, since the state name is not what a
    // developer reads.
    const details = states.map((state) => diagnoseExternalAccess(state).detail);
    expect(new Set(details).size, 'two conditions share a sentence').toBe(6);
  });
});

describe('Trap 1 — absent is the empty string, not null', () => {
  it('does not treat an empty plan as a provisioned empty plan', () => {
    // A falsy check would collapse "no row" into "row with no plan". The
    // server cannot distinguish them either, which is why the CLIENT must not
    // invent a distinction — it reports not-provisioned, which is the honest
    // reading of `""`.
    expect(diagnoseExternalAccess({ ...base, plan: '' }).state).toBe('not-provisioned');
  });

  it('an enabled state renders without empty fragments', () => {
    // `""` must not reach the rendered sentence as "on the  plan".
    const detail = diagnoseExternalAccess({ ...base, enabled: true }).detail;
    expect(detail).not.toMatch(/on the\s+plan/);
    expect(detail).not.toMatch(/role\s*$/);
  });
});

describe('readExternalAccess', () => {
  function respond(body: unknown, status = 200): typeof fetch {
    return (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;
  }

  it('sends the API key in X-Api-Key, not as a bearer', async () => {
    const seen: Headers[] = [];
    const impl = (async (_u: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ enabled: false }), { status: 200 });
    }) as unknown as typeof fetch;

    await readExternalAccess({ baseUrl: 'https://api.test', apiKey: 'ev_live_x', fetchImpl: impl });
    expect(seen[0]!.get('x-api-key')).toBe('ev_live_x');
    expect(seen[0]!.get('authorization')).toBeNull();
  });

  it('uses GET, which is what makes it safe on load', async () => {
    // Licensed by `test_reading_writes_no_authority` server-side, and pinned
    // here so a later edit cannot quietly make the read a write.
    let method = '';
    const impl = (async (_u: unknown, init?: RequestInit) => {
      method = String(init?.method);
      return new Response(JSON.stringify({ enabled: false }), { status: 200 });
    }) as unknown as typeof fetch;

    await readExternalAccess({ baseUrl: 'https://api.test', apiKey: 'k', fetchImpl: impl });
    expect(method).toBe('GET');
  });

  it('reads every field, and defaults a missing one to the absent value', async () => {
    const state = await readExternalAccess({
      baseUrl: 'https://api.test',
      apiKey: 'k',
      fetchImpl: respond({
        schema_version: 'eventium.developer.external-access.v1',
        enabled: true,
        authority_kind: 'durable',
        role: 'developer',
        plan: 'free',
        authority_kinds_agree: true,
      }),
    });
    expect(state).toEqual({
      schemaVersion: 'eventium.developer.external-access.v1',
      enabled: true,
      authorityKind: 'durable',
      role: 'developer',
      plan: 'free',
      authorityKindsAgree: true,
    });
  });

  it('treats a non-boolean enabled as false rather than truthy', async () => {
    // `enabled` is the field everything turns on. A string "false" is truthy
    // in JavaScript, and reading it loosely would report authority that is
    // not there.
    const state = await readExternalAccess({
      baseUrl: 'https://api.test',
      apiKey: 'k',
      fetchImpl: respond({ enabled: 'false' }),
    });
    expect(state.enabled).toBe(false);
  });

  it('throws on a refusal rather than reporting a disabled state', async () => {
    // A 403 is not "external access is off" — it is "this question was not
    // answered", and rendering it as off would be a fabricated measurement.
    await expect(
      readExternalAccess({
        baseUrl: 'https://api.test',
        apiKey: 'k',
        fetchImpl: respond({ error: 'nope' }, 403),
      }),
    ).rejects.toThrow(/HTTP 403/);
  });
});

describe('the write operations, which the server insists must be explicit', () => {
  function recorder(body: unknown, status = 200) {
    const calls: { method: string; headers: Headers }[] = [];
    const impl = (async (_u: unknown, init?: RequestInit) => {
      calls.push({ method: String(init?.method), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return { calls, impl };
  }

  const granted = {
    schema_version: 'eventium.developer.external-access.v1',
    enabled: true,
    authority_kind: 'durable',
    role: 'developer',
    plan: 'free',
    authority_kinds_agree: true,
    project_id: 'prj_7',
  };

  it('POST grants, and carries the POST-only project_id through', async () => {
    const { calls, impl } = recorder(granted);
    const grant = await enableExternalAccess({
      baseUrl: 'https://api.test',
      apiKey: 'ev_live_x',
      fetchImpl: impl,
    });
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers.get('x-api-key')).toBe('ev_live_x');
    expect(grant.projectId).toBe('prj_7');
    expect(grant.enabled).toBe(true);
  });

  it('🔴 POST with no project_id THROWS rather than returning an empty one', async () => {
    // Trap 2 enforced instead of documented. A `projectId` of "" would hand a
    // consumer a project id that is not one -- and since the schema_version is
    // identical on both responses, nothing else would signal it. A response
    // missing it is a GET shape, which means the grant is unconfirmed, not
    // that the project is anonymous.
    const { project_id: _omitted, ...withoutProject } = granted;
    const { impl } = recorder(withoutProject);
    await expect(
      enableExternalAccess({ baseUrl: 'https://api.test', apiKey: 'k', fetchImpl: impl }),
    ).rejects.toThrow(/no project_id/);
  });

  it('DELETE revokes, and returns the GET shape with NO project_id', async () => {
    // Read at source rather than assumed symmetric with POST:
    // `disable_external_access` returns `external_access_state(user_id)`
    // directly, without the extra assignment `enable_external_access` makes.
    const { calls, impl } = recorder({ ...granted, enabled: false });
    const state = await revokeExternalAccess({
      baseUrl: 'https://api.test',
      apiKey: 'k',
      fetchImpl: impl,
    });
    expect(calls[0]!.method).toBe('DELETE');
    expect(Object.keys(state).sort()).toEqual([
      'authorityKind',
      'authorityKindsAgree',
      'enabled',
      'plan',
      'role',
      'schemaVersion',
    ]);
  });

  it('🔴 the state a revocation leaves diagnoses as INACTIVE, not not-provisioned', async () => {
    // THE COMPOSITION, which is where the user-visible sentence actually comes
    // from. DELETE deactivates the role row and keeps Atlas access, so its own
    // response still shows both rows present and agreeing. Reading that as
    // "never granted" would tell a developer who just revoked that they never
    // had it -- and the two have opposite remedies.
    const { impl } = recorder({
      schema_version: 'eventium.developer.external-access.v1',
      enabled: false,
      authority_kind: 'durable',
      role: 'developer',
      plan: 'free',
      authority_kinds_agree: true,
    });
    const after = await revokeExternalAccess({
      baseUrl: 'https://api.test',
      apiKey: 'k',
      fetchImpl: impl,
    });
    expect(diagnoseExternalAccess(after).state).toBe('inactive');
  });
});

describe('a refusal names WHICH GATE said no', () => {
  function refuse(body: unknown, status: number): typeof fetch {
    return (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;
  }

  async function caught(fetchImpl: typeof fetch, method: 'read' | 'enable') {
    const call = method === 'read' ? readExternalAccess : enableExternalAccess;
    try {
      await call({ baseUrl: 'https://api.test', apiKey: 'k', fetchImpl });
    } catch (error) {
      return error as ExternalAccessRefusal;
    }
    throw new Error('the call resolved, so there was no refusal to inspect');
  }

  it('preserves the CONTRACT gate reason, which is not about MCP authority', async () => {
    // This 403 means the operation is withheld from API keys. It says nothing
    // about whether the account holds MCP authority, and rendering it as
    // "access is off" would send someone to request a grant they may already
    // have.
    const error = await caught(
      refuse(
        {
          error: 'API key is not authorized for this operation',
          detail: 'This operation is not part of the published developer API contract.',
          reason: 'outside_published_contract',
        },
        403,
      ),
      'enable',
    );
    expect(error.reason).toBe('outside_published_contract');
    expect(error.status).toBe(403);
    expect(error.method).toBe('POST');
  });

  it('reads the OBJECT envelope too, because this server sends both shapes', async () => {
    const error = await caught(
      refuse({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Invalid API key' } }, 401),
      'read',
    );
    expect(error.reason).toBe('AUTHENTICATION_REQUIRED');
    expect(error.said).toBe('Invalid API key');
  });

  it('🔴 does not route on the prose, only on the structured code', async () => {
    // `detail` is a sentence for a human and the server may reword it. Taking
    // it as the reason would make a display string load-bearing, which is the
    // defect `namesBothLanes` exists to avoid. It is carried as `said`.
    const error = await caught(
      refuse({ detail: 'This operation requires the atlas:write capability.' }, 403),
      'enable',
    );
    expect(error.reason).toBeUndefined();
    expect(error.said).toMatch(/atlas:write/);
  });

  it('a refusal with an unreadable body is still a refusal', async () => {
    const impl = (async () =>
      new Response('<html>502 Bad Gateway</html>', { status: 502 })) as unknown as typeof fetch;
    const error = await caught(impl, 'read');
    expect(error.status).toBe(502);
    expect(error.reason).toBeUndefined();
  });
});
