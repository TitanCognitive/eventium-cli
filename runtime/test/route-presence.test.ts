/**
 * Absence is 405 on this API, and the bound on reading it that way.
 */

import { describe, expect, it } from 'vitest';

import { methodNotAllowed, routeFamily, routeNotServed } from '../src/route-presence.js';

describe('routeNotServed', () => {
  it('404 is absence in BOTH families', () => {
    expect(routeNotServed(404, '/api/anything')).toBe(true);
    expect(routeNotServed(404, '/v1/anything')).toBe(true);
  });

  it('🔴 405, which is how the /api family expresses an absent route', () => {
    // The whole reason this function exists. A CORS catch-all registers every
    // path under `/api` for OPTIONS, so a GET to an unregistered path fails
    // METHOD matching rather than PATH matching and the server answers 405.
    // Measured against production 2026-11-20; confirmed again 2026-12-02.
    // Three client sites tested 404 alone and so could never report absence.
    expect(routeNotServed(405, '/api/dev/agent/models')).toBe(true);
    expect(routeNotServed(405, 'https://api.eventium.ai/api/dev/agent/models')).toBe(true);
  });

  it('🔴 405 on /v1 is NOT absence: there the route is REGISTERED', () => {
    // The reversal, and the reason this takes a path at all. Measured
    // 2026-11-28 on the production and staging hosts, 3/3 stable:
    //   GET  /v1/projects/<uuid>                  -> 401 registered
    //   POST /v1/projects/<uuid>/sessions         -> 405 registered, GET-only
    //   GET  /v1/projects/<uuid>/artifacts/latest -> 404 no such rule
    // Reading this 405 as absence told a developer a working route was
    // undeployed, which forecloses looking at the client -- where the fault
    // actually is.
    expect(routeNotServed(405, '/v1/approvals')).toBe(false);
    expect(methodNotAllowed(405, '/v1/approvals')).toBe(true);
  });

  it('a 405 under /api is NOT reported as a method refusal, because it is ambiguous', () => {
    // The catch-all produces 405 for absence AND for a real method refusal,
    // so claiming to tell them apart there would be a guess. `routeNotServed`
    // owns that case and this one declines it.
    expect(methodNotAllowed(405, '/api/projects')).toBe(false);
  });

  it('classifies the families, including a full URL and a query string', () => {
    expect(routeFamily('/api/projects')).toBe('api');
    expect(routeFamily('https://api.eventium.ai/api/projects?x=1')).toBe('api');
    expect(routeFamily('/v1/approvals?session_id=abc')).toBe('no-catchall');
    expect(routeFamily('/apidocs/keys-session.js')).toBe('no-catchall');
  });

  it('an unparseable or empty path falls to the NO-CATCHALL side, which is safe', () => {
    // 'no-catchall' reads 405 as registered rather than absent, so a bad value
    // keeps a route under investigation instead of writing it off. The
    // opposite default would turn a typo into a false `not-served`.
    expect(routeFamily('')).toBe('no-catchall');
    expect(routeFamily('not a url at all')).toBe('no-catchall');
    expect(routeNotServed(405, '')).toBe(false);
  });

  it('nothing else is absence, including the statuses that look adjacent', () => {
    // 401 is the POSITIVE signal for registration on this stack, and folding
    // it in would turn every unauthenticated probe into "not deployed".
    // 403 is a gate refusing, which means the route is very much there.
    for (const status of [200, 201, 204, 400, 401, 403, 409, 422, 429, 500, 502, 503]) {
      expect(routeNotServed(status, '/api/x'), String(status)).toBe(false);
      expect(routeNotServed(status, '/v1/x'), String(status)).toBe(false);
      expect(methodNotAllowed(status, '/v1/x'), String(status)).toBe(false);
    }
  });
});
