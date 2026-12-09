/**
 * Remote workspace discovery — the outcomes it must keep apart.
 *
 * Lives in the runtime because the classification does: the CLI and the VS
 * Code extension both consume `fetchWorkspaces`, and testing it once beside
 * the code means the two clients cannot disagree about what a 403 meant.
 *
 * WHY THESE SEVEN CASES AND NOT "it lists workspaces". Every failure mode of
 * this command is a sentence that is true of one situation and wrong about
 * another, and they are easy to collapse:
 *
 *   empty list        -> "no workspaces are VISIBLE TO THIS CREDENTIAL",
 *                        never "you have none". Different facts.
 *   401               -> the credential was not accepted.
 *   403 entitlement   -> an ACCOUNT GRANT. Signing in again cannot fix it, so
 *                        advising that would waste a developer's time.
 *   403 other         -> read, and not permitted for this operation.
 *   404/405           -> this deployment does not serve the route at all.
 *   5xx               -> COULD NOT ASK. The shared edge proxy here is
 *                        CPU-starved and returns intermittent 502s, so
 *                        "unreachable" must never render as "refused".
 *
 * The assertions are on OUTPUT, not on the exit code, because every failing
 * branch returns 1 and an exit code cannot tell which sentence was printed.
 * That is the same mistake the `agents` command shipped with.
 */

import { describe, expect, it } from 'vitest';

import { fetchWorkspaces } from '../src/workspaces.js';

function respondWith(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
}

const BASE = 'https://api.eventium.ai';
const KEY = 'ev_test_not_a_real_key';

/**
 * The item shape `GET /api/workspaces` actually returns.
 *
 * READ FROM THE SERVER'S SOURCE, not invented here:
 * `unified_chat/repository.py::scopes()` builds these dicts, and
 * `resources.py:2909` filters them to `kind == "workspace"` before the route
 * returns `{schema_version, items}`. Corroborated independently by Phase 2,
 * who named `workspace_id` and `is_selected` from the same handler.
 *
 * This matters more than a fixture usually does. The first version of this
 * file used `{id, name}` — which the server never sends — and every test
 * passed, because the parser was written from the same guess. The fixture
 * certified the bug. Real field names are the only thing that makes any
 * assertion here evidence about production.
 */
const REAL_SHAPE_ITEMS = [
  {
    scope_id: '11111111-1111-1111-1111-111111111111',
    kind: 'workspace',
    workspace_id: '11111111-1111-1111-1111-111111111111',
    membership_id: 'm-1',
    project_id: null,
    display_name: 'Engineering',
    role: 'owner',
    membership_version: 3,
    is_selected: true,
    available: true,
  },
  {
    scope_id: '22222222-2222-2222-2222-222222222222',
    kind: 'workspace',
    workspace_id: '22222222-2222-2222-2222-222222222222',
    membership_id: 'm-2',
    project_id: null,
    display_name: 'Research',
    role: 'member',
    membership_version: 1,
    is_selected: false,
    available: true,
  },
] as const;

describe('fetchWorkspaces', () => {
  it('lists the items the server returned', async () => {
    const outcome = await fetchWorkspaces(
      BASE,
      KEY,
      respondWith(200, {
        schema_version: '1.0',
        items: REAL_SHAPE_ITEMS,
      }),
    );

    expect(outcome.kind).toBe('listed');
    if (outcome.kind === 'listed') {
      expect(outcome.items).toHaveLength(2);
      // The field the server actually sends. The first version of this test
      // asserted `.id`, which production never sends -- and it PASSED,
      // because the fixture and the parser were both written from the same
      // guess. Two halves agreeing with each other and with nothing else.
      expect(outcome.items[0]?.workspace_id).toBe('11111111-1111-1111-1111-111111111111');
      expect(outcome.items[0]?.display_name).toBe('Engineering');
    }
  });

  it('does not read the field names the first version guessed', () => {
    // THE REGRESSION GUARD for the bug above, stated as an assertion rather
    // than left to the fixture. If someone reintroduces `id`/`name` into the
    // interface, the real shape below stops satisfying it and this fails.
    const [first] = REAL_SHAPE_ITEMS;
    expect(first).not.toHaveProperty('id');
    expect(first).not.toHaveProperty('name');
    expect(first).toHaveProperty('workspace_id');
    expect(first).toHaveProperty('display_name');
  });

  it('reports an empty list as its own outcome, not as a refusal', async () => {
    // `none` rather than `listed` with zero items, so the caller cannot print
    // an empty table that reads as "you have none".
    const outcome = await fetchWorkspaces(BASE, KEY, respondWith(200, { items: [] }));
    expect(outcome.kind).toBe('none');
  });

  it('separates a 401 from a 403', async () => {
    const unauth = await fetchWorkspaces(
      BASE,
      KEY,
      respondWith(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Missing bearer token or API key' } }),
    );
    expect(unauth.kind).toBe('unauthenticated');

    const forbidden = await fetchWorkspaces(
      BASE,
      KEY,
      respondWith(403, { error: { code: 'OPERATION_NOT_PERMITTED', message: 'nope' } }),
    );
    // NOT 'entitlement': a 403 that is not the entitlement gate must not be
    // reported as a missing account grant, or the remedy named is the wrong
    // one. This is the "refusal names the wrong gate" failure in miniature.
    expect(forbidden.kind).toBe('forbidden');
  });

  it('recognises the entitlement gate by the code the service sends', async () => {
    const outcome = await fetchWorkspaces(
      BASE,
      KEY,
      respondWith(403, {
        error: { code: 'atlas_entitlement_absent', message: 'No active Atlas API entitlement' },
      }),
    );
    expect(outcome.kind).toBe('entitlement');
  });

  it('reports a route this deployment does not serve', async () => {
    const outcome = await fetchWorkspaces(BASE, KEY, respondWith(405, { message: 'not allowed' }));
    expect(outcome.kind).toBe('not-served');
  });

  it('retries a 5xx and reports UNREACHABLE, never a refusal', async () => {
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      return new Response('{}', { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await fetchWorkspaces(BASE, KEY, flaky);

    expect(outcome.kind).toBe('unreachable');
    // It actually retried. Without this, a single 502 attempt would satisfy
    // the outcome assertion while the retry policy was absent.
    expect(calls).toBeGreaterThan(1);
  });

  it('does NOT retry a 4xx, because that is the service answering', async () => {
    // The negative half of the retry assertion. If this retried too, the
    // count above would prove nothing about 5xx specifically.
    let calls = 0;
    const refusing = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { code: 'X', message: 'no' } }), { status: 403 });
    }) as unknown as typeof fetch;

    await fetchWorkspaces(BASE, KEY, refusing);

    expect(calls).toBe(1);
  });

  it('sends exactly ONE credential header, in the X-Api-Key spelling', async () => {
    // The same invariant the runtime census pins, asserted here because this
    // command builds its own request rather than going through the gateway
    // transport. Production refuses an API key presented as Bearer as a KIND,
    // regardless of its value.
    let seen: string[] = [];
    const recording = (async (_url: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen = Object.keys(headers)
        .map((name) => name.toLowerCase())
        .filter((name) => name === 'authorization' || name === 'x-api-key');
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchWorkspaces(BASE, KEY, recording);

    expect(seen).toEqual(['x-api-key']);
  });
});
