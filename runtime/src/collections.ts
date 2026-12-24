/**
 * Reading one resource collection from the gateway, classified.
 *
 * WHY THIS IS GENERIC. `fetchWorkspaces` was written first and all of its
 * interesting content — the SEVEN outcomes — turned out to have nothing to do
 * with workspaces. Each outcome is a sentence that is true of one situation
 * and wrong about another, and the reasoning is identical for every collection
 * on this gateway. A second copy for projects would drift, and the drift would
 * present as two commands disagreeing about the same account with no way to
 * tell which was stale.
 *
 * So the classification lives here once and the collections supply only a path
 * and an item type. The rendering stays in each client, because a terminal
 * table and a QuickPick are genuinely different.
 *
 * ALL SEVEN RESOURCE COLLECTIONS ARE TABLE-GENERATED SERVER-SIDE
 * (from one table of resource specifications), which is why they answer
 * so uniformly — and also why none of them appears in a source scan for a
 * route decorator. That is a fact about the server worth knowing before
 * concluding one of these routes does not exist.
 */

import { authorizationHeaders } from './transport/credentials.js';
import { remedyLink } from './errors.js';
import { methodNotAllowed, routeNotServed } from './route-presence.js';

const ATTEMPTS = 3;

/**
 * The shape of the answer, kept separate from how it is printed.
 *
 * `unreachable` is its own case and is never folded into a refusal. The shared
 * edge proxy in front of this platform is CPU-starved and returns intermittent
 * 502s, so one failure is not a verdict — reporting it as a refusal would
 * blame the developer's credential for someone else's load.
 *
 * `none` is likewise not folded into `listed` with an empty array. "You have
 * none" and "this credential can see none" are different facts, and only the
 * second one is earned here.
 */
export type CollectionOutcome<T> =
  | { kind: 'listed'; items: T[] }
  | { kind: 'none' }
  | { kind: 'unauthenticated'; detail: string }
  | { kind: 'entitlement'; detail: string }
  | { kind: 'forbidden'; detail: string }
  | { kind: 'not-served'; status: number }
  /**
   * The route EXISTS and refused this METHOD. Only distinguishable outside
   * `/api`, where no CORS catch-all collapses it into `not-served`. Kept
   * separate because the remedy is the opposite one: `not-served` means stop,
   * this deployment cannot do it; `method-not-allowed` means the route is there
   * and the caller or the contract is wrong.
   */
  | { kind: 'method-not-allowed'; status: number }
  | { kind: 'unreachable'; detail: string; attempts: number };

/**
 * Classify a NON-OK response, or return undefined when it is worth retrying.
 *
 * EXTRACTED TO BE SHARED, and only this. `fetchCollection`'s retry loop is ten
 * mechanical lines; the drift risk lives here -- which 403 is an entitlement
 * grant rather than an authorization refusal, that 404/405 mean this
 * deployment does not serve the route and retrying cannot change it, and that
 * only 5xx is retryable. A second collection re-deriving THAT is how two
 * commands come to disagree about one account with no way to tell which is
 * stale.
 *
 * `undefined` means "retryable 5xx", so the caller owns its own attempt budget
 * and the decision stays in one place.
 */
export function classifyRefusal(
  status: number,
  detail: string,
  /**
   * The URL or path the status came from. REQUIRED, because the 404/405 reading
   * is per-family and this function used to get it wrong for the five `/v1`
   * callers: a 405 there means registered-with-the-wrong-method, and reading it
   * as absence told a developer a working route was undeployed.
   */
  urlOrPath: string,
): Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' } | { kind: 'unreachable' }> | undefined {
  if (status === 401) return { kind: 'unauthenticated', detail };
  if (status === 403) {
    // The entitlement gate runs BEFORE contract and authorization checks on
    // this platform and pre-empts most of the API-key surface, so its refusal
    // is the likeliest 403 here and needs naming as an account grant: the
    // remedy is an entitlement on the ACCOUNT, and a developer told only
    // "Refused" will run `login` again and mint another key that is refused
    // identically.
    //
    // THIS WAS DIAGNOSED WRONGLY FIRST, and the wrong diagnosis is worth
    // keeping because it is the more tempting one.
    //
    // Measured 2026-11-28 against api.eventium.ai with a stored execution key,
    // the live refusal displayed as "Atlas access required" -- matching
    // neither alternative -- so the real gate classified as generic
    // `forbidden`. The first conclusion was that the regex was looking for
    // codes nobody emits, and the observed PROSE was added as an alternative.
    // That worked, and it was
    // the symptom.
    //
    // The full body says otherwise:
    //
    //   { error:  "Atlas access required",
    //     reason: "atlas_entitlement_absent",      <-- it was always there
    //     detail: "Atlas memory is a commercial entitlement ...",
    //     activation_guide: "/docs/guides/plans-and-usage.html", ... }
    //
    // The code this regex wanted was in the body all along. `refusalDetail`
    // returned `error` and STOPPED, so `reason` never arrived here: the
    // classifier was right and STARVED -- handed prose and asked to find a
    // code. The root cause was the reader, and it is fixed there.
    //
    // `atlas access required` is kept as a FALLBACK, not the load-bearing
    // path: verified live by stripping every prose alternative and watching
    // the real 403 still classify as `entitlement` off the code alone. It
    // covers a gate that someday sends prose without a reason, and it is
    // matched as a phrase rather than on `atlas` alone, which would catch any
    // 403 merely mentioning the product.
    return /atlas_entitlement_absent|entitlement|atlas access required/i.test(detail)
      ? { kind: 'entitlement', detail }
      : { kind: 'forbidden', detail };
  }
  // Registered, but not for this method. Checked BEFORE absence because under
  // `/api` the two collapse and `routeNotServed` owns that case, while outside
  // it they are opposite answers.
  if (methodNotAllowed(status, urlOrPath)) return { kind: 'method-not-allowed', status };
  // This deployment does not serve the route. Not a credential problem, and
  // retrying cannot change it.
  if (routeNotServed(status, urlOrPath)) return { kind: 'not-served', status };
  // Any other 4xx is the service's answer; only 5xx is worth retrying.
  if (status < 500) return { kind: 'forbidden', detail };
  return undefined;
}

/** Attempt budget, shared so two collections cannot drift apart on it. */
export const COLLECTION_ATTEMPTS = ATTEMPTS;

/**
 * FastAPI's `detail`, which this function used to discard entirely.
 *
 * Apex is FastAPI, and `raise HTTPException(503, "...")` serialises as
 * `{"detail": "..."}` — not `{"error": {...}}`, which is the GATEWAY's shape.
 * Both reach this client: the gateway's own refusals carry `error`, and
 * anything Apex refuses is forwarded with `detail`. One concept, two surfaces
 * that disagree, so both are read.
 *
 * A 422 makes `detail` a LIST of `{loc, msg, type}`, so a string check alone
 * would drop validation errors — the case most likely to be read by a
 * developer debugging a request they got wrong.
 */
function fastApiDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail.trim();
  if (Array.isArray(detail)) {
    return detail
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        const message = (entry as { msg?: unknown })?.msg;
        const where = (entry as { loc?: unknown })?.loc;
        const field = Array.isArray(where) ? where.filter((p) => typeof p === 'string').join('.') : '';
        if (typeof message !== 'string') return '';
        return field === '' ? message : `${field}: ${message}`;
      })
      .filter((line) => line !== '')
      .join('; ');
  }
  // An object detail is real but unknown in shape; a message field is the
  // only part worth guessing at, and anything else is left to the status.
  if (detail !== null && typeof detail === 'object') {
    const message = (detail as { message?: unknown }).message;
    return typeof message === 'string' ? message.trim() : '';
  }
  return '';
}

/**
 * The best available text for why a request was refused.
 *
 * ## The defect this shape was hiding
 *
 * This read `body.error` and nothing else, so for every FastAPI refusal it
 * returned the EMPTY STRING. Three consequences, none of them visible as a
 * failure:
 *
 * 1. `classifyRefusal` matches `/entitlement/i` against this text, so a 403
 *    carrying `{"detail": "atlas_entitlement_absent"}` classified as a generic
 *    `forbidden` — losing the name of the gate that actually refused.
 * 2. `fetchSessionApprovals` only treats a 503 as an approval-authority
 *    integrity failure when the text says so, so that branch could never fire:
 *    a PERMANENT integrity problem was retried three times and then reported
 *    as a transient `unreachable`.
 * 3. Every Apex error message a developer might act on was dropped, leaving
 *    `HTTP 503` where the server had explained itself.
 *
 * An empty string is returned when the body carries neither shape, which is
 * what callers already expect — each of them does `detail || \`HTTP ${status}\``,
 * so the status is still reported and that behaviour is unchanged.
 */
export async function refusalDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; capability?: unknown } | string;
      detail?: unknown;
      reason?: unknown;
    };
    // THE MACHINE-READABLE CODE, CARRIED ALONGSIDE WHATEVER PROSE IS FOUND.
    //
    // Measured 2026-11-28: the entitlement gate's 403 body is
    //
    //   { error: "Atlas access required",
    //     reason: "atlas_entitlement_absent",
    //     detail: "Atlas memory is a commercial entitlement ...",
    //     activation_guide: "/docs/guides/plans-and-usage.html", ... }
    //
    // and this function returned `error` and STOPPED -- so `reason` never
    // reached `classifyRefusal`, whose regex was looking for exactly that
    // code. The classifier was right and starved: it had been given prose and
    // asked to find a code. A prose alternative was added first, which worked
    // and treated the symptom; this is the root cause, and it is why a reader
    // that returns the first thing it finds is a liability when something
    // downstream needs a specific field rather than any field.
    //
    // Appended in brackets, matching the gateway's own `message [CODE]`
    // convention, so a developer sees both and the classifier can match the
    // stable half.
    const reason = typeof body.reason === 'string' && body.reason.trim() !== ''
      ? `[${body.reason.trim()}]`
      : undefined;
    // THE REMEDY THE SERVER OFFERED, which this client was throwing away.
    //
    // The entitlement 403 carries `activation_guide` and `developer_portal`.
    // A refusal that names where to fix it is strictly more useful than one
    // that does not, and discarding it leaves a developer with an accurate
    // dead end. Relative, as the server sends it -- resolving it against a
    // base URL here would be this client inventing a link.
    // THE SHARED EXTRACTION. This logic existed here and nowhere else, so the
    // gateway reader dropped the remedy for the same body. One function now,
    // in `errors.ts`, which imports nothing and so can be depended on from
    // here without a cycle.
    const guide = remedyLink(body);
    const withReason = (text: string): string =>
      [text, reason, guide === undefined || guide === '' ? undefined : `(see ${guide})`]
        .filter((part) => part !== undefined && part !== '')
        .join(' ');

    if (typeof body.error === 'string') return withReason(body.error);
    const code = body.error?.code;
    const message = body.error?.message;
    // The gateway's own framing wins when present: it names a code, which is
    // more specific than prose, and it is the surface that refused.
    // THE REFUSED CAPABILITY, which the capability gate puts inside `error`
    // and this used to drop, so "not available for the selected scope" never
    // said WHAT was not available.
    //
    // And one sentence for SUBSCRIPTION_REQUIRED, because its name invites
    // the wrong remedy. The server chooses it by WHICH capability was refused
    // (six of them: apex_workspace, multi_agent, the marketplace three,
    // raw_tps_access), whatever the cause: a role, a deployment that is not
    // ready, or the plan. The bare `/v1/` routes this runtime calls are
    // guarded by apex_workspace. Worded without "entitlement", so
    // `classifyRefusal` still reads it as an authorization refusal.
    //
    // CONDITIONAL ON A SERVER LIMITATION, not a permanent truth. The sentence
    // exists because the server cannot yet tell the three causes apart under
    // one code. If the service splits them into distinct codes, this sentence
    // becomes wrong the other way, disclaiming an ambiguity that no longer
    // exists. Key copy on the new codes then, and delete this.
    const capability =
      typeof body.error?.capability === 'string' && body.error.capability.trim() !== ''
        ? body.error.capability.trim()
        : undefined;
    const fromGateway = [
      message,
      code ? `[${code}]` : undefined,
      capability ? `(capability ${capability})` : undefined,
      code === 'SUBSCRIPTION_REQUIRED'
        ? '\u2014 returned alike for a role, a deployment that is not ready, or the plan, so it does not by itself mean a purchase is needed.'
        : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    if (fromGateway !== '') return fromGateway;
    const fromApex = fastApiDetail(body.detail);
    if (fromApex !== '') return withReason(fromApex);
    // A body carrying ONLY a reason is still worth reporting: a bare code
    // beats `HTTP 403`.
    return reason ?? '';
  } catch {
    return `HTTP ${response.status}`;
  }
}

/**
 * GET one collection and classify the result.
 *
 * `path` is an absolute API path, e.g. `/api/projects`. It is interpolated
 * rather than built from parts so the literal appears in the source, which is
 * what the contract test scans for — a path assembled from fragments would be
 * invisible to it.
 */
export async function fetchCollection<T>(
  baseUrl: string,
  apiKey: string,
  path: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CollectionOutcome<T>> {
  let last = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        headers: { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' },
      });
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      if (attempt === ATTEMPTS) return { kind: 'unreachable', detail: last, attempts: attempt };
      continue;
    }

    if (response.ok) {
      let items: T[] = [];
      try {
        // THE ENVELOPE KEY IS PER-ROUTE ON THIS SERVER. `items` is correct for
        // every route this function is used with, but it is NOT a server-wide
        // convention, and reading it off a neighbour is how this breaks:
        //
        //   /api/workspaces, /api/projects + 5 factory siblings  ->  items
        //   /api/api-keys                                        ->  keys
        //   /api/skills                                          ->  skills
        //
        // Source-corroborated from the server's handlers (the generic,
        // table-driven collection view that registers
        // /api/projects and five siblings), NOT measured on the wire: the Atlas
        // entitlement gate refuses this credential before a body is returned,
        // so `items` has never been exercised against a live 200 from here.
        //
        // Why the warning is worth this much comment: all four official SDKs
        // shipped exactly this bug on /api/api-keys, resolving a page against a
        // hand-kept list of collection keys that omitted `keys`. `list()`
        // returned an EMPTY collection from a successful non-empty response --
        // indistinguishable from an account that has none. 826 tests passed,
        // because every fixture asserted the shape the code expected and that
        // endpoint never returns it. The code and the fixtures were wrong in
        // the same direction, so they agreed.
        //
        // So: when adding a collection, READ ITS ENVELOPE KEY FROM THE HANDLER.
        // `runtime/test/collection-envelope.test.ts` fails if a route whose key
        // is known NOT to be `items` is passed to this function.
        const body = (await response.json()) as { items?: T[] };
        items = Array.isArray(body.items) ? body.items : [];
      } catch {
        items = [];
      }
      return items.length === 0 ? { kind: 'none' } : { kind: 'listed', items };
    }

    const detail = await refusalDetail(response);

    // ONE copy of the classification, shared with the `sessions`-shaped
    // collection. `undefined` means retryable 5xx.
    const refusal = classifyRefusal(response.status, detail, path);
    if (refusal !== undefined) return refusal;

    last = detail || `HTTP ${response.status}`;
    if (attempt === ATTEMPTS) return { kind: 'unreachable', detail: last, attempts: attempt };
  }
  return { kind: 'unreachable', detail: last, attempts: ATTEMPTS };
}
