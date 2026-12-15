/**
 * Whether a status means "this deployment does not serve that route".
 *
 * ## 🔴 The mapping is PER-FAMILY, and the two families are REVERSED
 *
 * This file first shipped as a single family-blind predicate,
 * `status === 404 || status === 405`, which is correct for `/api/...` and
 * **wrong in the expensive direction** for `/v1/...`.
 *
 * `/api/...` — absence is **405**, not 404. The server carries a CORS catch-all
 * that registers every path under `/api` for OPTIONS, so every path under
 * `/api` matches a *rule*; a GET to an unregistered path then fails **method**
 * matching rather than **path** matching and the server answers 405. Measured
 * against production 2026-11-20, and again on 2026-12-02:
 *
 *     OPTIONS /api/zz-nonexistent  -> 204
 *     GET     /api/zz-nonexistent  -> 405
 *     GET     /zz-nonexistent      -> 404
 *
 * `/v1/...` — no catch-all applies, so the ordinary meanings hold and **405
 * means the route EXISTS and refused the method**. Measured 2026-11-28 on both
 * production and a pre-production host, 3/3 stable:
 *
 *     GET  /v1/projects/<uuid>                   -> 401  registered, GET allowed
 *     POST /v1/projects/<uuid>/sessions          -> 405  registered, GET-only
 *     GET  /v1/projects/<uuid>/artifacts/latest  -> 404  NO SUCH RULE
 *
 * So reading a `/v1` 405 as absence inverts the answer: it reports *"this
 * deployment does not serve the route and retrying cannot change that"* about a
 * route that is registered and was simply called with the wrong method. That
 * forecloses the investigation — the developer stops looking at the client,
 * which is where the fault actually is.
 *
 * **Never carry a status→meaning mapping across route families.** Both rows
 * above are PRIOR measurements, cited rather than re-measured here.
 *
 * ## Why the family is derived from the URL and not passed in
 *
 * A caller that can pass a family can pass the wrong one, and that mistake
 * looks like nothing at the call site. The URL is already in the caller's hand
 * and cannot disagree with itself, so `routeFamily` reads it.
 *
 * ## The bound on BOTH readings
 *
 * This is about **routing**, never the payload contract: a route can be
 * registered and still reject the body shape you intend to send. And under
 * `/api` a 405 cannot distinguish *absent* from *registered for another
 * method*, because the catch-all makes both produce 405 — which is why the
 * `/api` callers here all probe a **GET-specified** endpoint, where absence is
 * the only remaining reading.
 *
 * ## What this is NOT for
 *
 * A **registered** route answering 404 about a **missing object** is a
 * different question with a different remedy. `cli/src/commands/logout.ts` is
 * the live example: a 404 from `DELETE /api/api-keys/{key_id}` means that
 * credential is already gone, which is the end state the user asked for. It
 * reads `=== 404` on purpose and is allowlisted in
 * `one-route-presence-source.test.ts` with that reason.
 */

/**
 * Which status→meaning mapping applies to a path.
 *
 * `api` is the family with the CORS catch-all. Everything else (`/v1`, and any
 * future non-`/api` mount — gets the ordinary HTTP meanings, which is the safe
 * default: it reads 405 as "registered" rather than as "absent", and so errs
 * toward keeping a route under investigation instead of writing it off.
 */
/**
 * 🔴 The second value is `'no-catchall'` on purpose, and must not be renamed to
 * the obvious short word for it.
 *
 * `cli/test/login-flow.test.ts` forbids that word, in quotes or backticks,
 * anywhere in these sources — it is the name of the weak PKCE
 * `code_challenge_method`, and a downgrade needs the literal, so the guard
 * refuses the string outright rather than trying to tell a real downgrade from
 * a mention. It was used as this family's name first and the guard caught it in
 * one run.
 *
 * Note this comment cannot quote the word either: the guard does NOT strip
 * comments, so prose explaining the rename trips it exactly like code would.
 * That is the guard being right twice — its subject is "the literal must not
 * appear", and a comment is a place the literal can appear. Do not loosen it to
 * accommodate a sentence; `no-catchall` is the better name anyway, because the
 * catch-all is the whole mechanism.
 */
export type RouteFamily = 'api' | 'no-catchall';

/** The family a URL or path belongs to. Accepts a full URL or a bare path. */
export function routeFamily(urlOrPath: string): RouteFamily {
  // Tolerate a full URL, a bare path, and a path with a query string. A URL
  // that does not parse is treated as a path, because a caller passing
  // something unparseable should not silently get the catch-all mapping.
  let pathname = urlOrPath;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrPath)) pathname = new URL(urlOrPath).pathname;
  } catch {
    pathname = urlOrPath;
  }
  const withoutQuery = pathname.split('?')[0] ?? pathname;
  return withoutQuery === '/api' || withoutQuery.startsWith('/api/') ? 'api' : 'no-catchall';
}

/**
 * Whether `status` means this deployment does not serve `urlOrPath` at all.
 *
 * Under `/api` that is 404 or 405; everywhere else it is 404 only, because a
 * 405 there says the route is registered.
 */
export function routeNotServed(status: number, urlOrPath: string): boolean {
  if (status === 404) return true;
  return status === 405 && routeFamily(urlOrPath) === 'api';
}

/**
 * Whether `status` means the route EXISTS and refused this method.
 *
 * Only answerable outside `/api`. Under `/api` a 405 is ambiguous between
 * absence and a method refusal — the catch-all produces it for both — so this
 * returns false there rather than guessing, and `routeNotServed` owns that
 * case. A caller that needs to tell them apart under `/api` has to probe a
 * GET-specified sibling, which a status alone cannot substitute for.
 */
export function methodNotAllowed(status: number, urlOrPath: string): boolean {
  return status === 405 && routeFamily(urlOrPath) === 'no-catchall';
}
