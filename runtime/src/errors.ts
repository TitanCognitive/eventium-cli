/**
 * Error taxonomy and transient-error classification.
 *
 * The distinction between transient and permanent is load-bearing on this
 * platform: a shared edge proxy can return intermittent 502s,
 * so one failed probe is not a verdict about a service. Equally, a 401 is not a
 * transient condition and must not be retried into a lockout, and exhausted
 * provider credits need the account holder to act; retrying forever fixes nothing.
 */

export class EventiumRuntimeError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  /**
   * Whether the server *stated* retryability, or we inferred it from the
   * status. Only the documented error envelope ever states it.
   *
   * The distinction is not pedantry: retrying an agent turn is not free — a
   * non-idempotent turn costs the developer quota twice — so "the server told
   * me to retry" and "I guessed from a 502" must not be the same value. The
   * CLI says which one it was.
   */
  readonly retryableStated: boolean;
  /**
   * What the service actually said, when it said anything, kept separate from
   * {@link retryable}.
   *
   * A service answering `PROVIDER_CREDITS_EXHAUSTED` with `retryable: true` is
   * wrong, and the client declines to retry it. But presenting that as though
   * the service had said `false` hides a service defect from the one party
   * positioned to see it. A developer debugging a credits problem should learn
   * that the gateway claimed the failure was transient.
   */
  readonly serverStatedRetryable?: boolean;
  /**
   * WHERE the retryability value came from, in the service's own account of
   * itself. Three states, because two were not enough:
   *
   * - `observed`       the service stated it and claims to have seen the cause
   * - `server-inferred` the service stated it and says it INFERRED it
   * - `unstated`       the service said nothing; this client inferred it
   *
   * The middle one is new and it exists because of a real defect. The
   * gateway's 503 on a failed usage reservation is produced by a bare
   * `except Exception` that cannot distinguish an unreachable authority from
   * a rejected value — so its `retryable: true` was a guess. The schema
   * REQUIRES the field, so the service cannot honestly omit it; it now labels
   * the provenance beside it (`details.retryable_basis`,
   * `details.cause_observed`).
   *
   * Without this field, {@link retryableStated} would report that the service
   * stated recoverability while the service itself says it did not observe
   * it — **laundering a labelled guess back into an assertion, one layer
   * further out.** A label only helps if the next reader honours it.
   */
  readonly retryableProvenance: 'observed' | 'server-inferred' | 'unstated';
  /** Which error shape the gateway answered in. See {@link normaliseGatewayError}. */
  readonly dialect?: ErrorDialect;
  /**
   * The gateway's own `X-Request-Id`. It is exposed cross-origin, it is the
   * server's identifier rather than the client's, and it is the only thing
   * that correlates a developer's failure with the service's logs — so every
   * error the CLI prints carries it.
   */
  readonly requestId?: string;
  readonly details?: unknown;
  /**
   * The capability an authorization refusal names, when it names one.
   *
   * A first-class field of `eventium.error.v1`, not a corner of `details`.
   * **Conditional where `retryable` is not** — the server emits it only when
   * a capability is in play (`if capability:` in `error_response`), so the
   * field a client naturally reaches for as a discriminator is the one that
   * can be absent. Key on `code` first and treat this as a refinement.
   *
   * Example: `CAPABILITY_DENIED` + `marketplace_browse` is the entitlement
   * gate, while `CAPABILITY_DENIED` with no capability is a different branch
   * of the same code.
   */
  readonly capability?: string;

  constructor(
    message: string,
    options: {
      code: string;
      retryable?: boolean;
      retryableStated?: boolean;
      serverStatedRetryable?: boolean;
      retryableProvenance?: 'observed' | 'server-inferred' | 'unstated';
      status?: number;
      retryAfterMs?: number;
      dialect?: ErrorDialect;
      requestId?: string;
      details?: unknown;
      capability?: string;
      cause?: unknown;
    },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EventiumRuntimeError';
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.retryableStated = options.retryableStated ?? false;
    this.serverStatedRetryable = options.serverStatedRetryable;
    this.retryableProvenance = options.retryableProvenance ?? 'unstated';
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.dialect = options.dialect;
    this.requestId = options.requestId;
    this.details = options.details;
    this.capability = options.capability;
  }

  /**
   * One line for a terminal, carrying what a developer needs to report it.
   *
   * `message` stays the service's own words; the code, the status and the
   * gateway's request id go here, because an error a developer can quote back
   * is the difference between a bug report and a shrug.
   */
  describeForUser(): string {
    const head = this.status === undefined ? this.code : `${this.code} (HTTP ${this.status})`;
    const parts = [`${this.message} [${head}]`];
    if (this.requestId) parts.push(`request id ${this.requestId}`);
    if (this.retryable && this.retryableProvenance === 'server-inferred') {
      // The service stated it AND labelled it an inference. Reporting that as
      // "stated by the service" would re-assert the guess it just disclosed.
      parts.push(
        'the service reported this as retryable but labelled it inferred from the status, ' +
          'not observed',
      );
    } else if (this.retryable && !this.retryableStated) {
      parts.push('treated as transient from the HTTP status, not stated by the service');
    }
    if (this.serverStatedRetryable === true && !this.retryable) {
      // The service's claim is itself a defect worth reporting upstream.
      parts.push(
        'the service stated this was retryable; it was not retried because ' +
          `${this.code} cannot be resolved by retrying`,
      );
    }
    return parts.join(' — ');
  }
}

/**
 * The shapes the gateway answers errors in.
 *
 * Only `eventium.error.v1` is documented. The others exist because different
 * layers answer at different points: the credential layer replies before any
 * handler runs, and the framework replies for an unrouted path. A client that
 * parses only the documented dialect misreads the other three — which is the
 * same class of bug as a caller and a parser each agreeing with a document and
 * not with each other.
 */
export type ErrorDialect = 'eventium.error.v1' | 'flat' | 'framework' | 'opaque' | 'network';

/**
 * The API-key authorization gate's `reason` values, mapped to codes a client
 * can branch on.
 *
 * Two gates can refuse, independently, behind separate environment flags, and
 * the remedy differs: a scope refusal is fixed by minting a key with the right
 * scopes, a contract refusal is not fixable by the developer at all because
 * the route is absent from the published OpenAPI document.
 */
/**
 * A code this CLIENT synthesises, which the server's `reason` vocabulary does
 * not contain.
 *
 * The server can refuse on the Atlas entitlement WITHOUT saying which of its
 * three causes applied — today's deployed build answers
 * `403 {"error": "Atlas access required"}` with no `reason` at all. A client
 * restricted to server-emitted reasons therefore has nothing to say about the
 * refusal a developer actually hits.
 *
 * So this exists, and it is DECLARED rather than merely present. The
 * advice-coverage test used to assert only one direction — every
 * runtime reason code has advice — so an advice key the server never emits
 * passed silently, although the criterion had been recorded as checked in
 * both directions. `advice-vocabulary.test.ts` closes the missing direction
 * against this list, which turns the synthesis into a reviewed decision
 * instead of an exception nothing measures.
 *
 * Anything added here is a client inventing vocabulary. It needs the same
 * justification: the server cannot say it, and the client would otherwise
 * have to either guess a specific cause or say nothing useful.
 */
export const ATLAS_ENTITLEMENT_UNSPECIFIED = 'ATLAS_ENTITLEMENT_UNSPECIFIED';

/**
 * A second synthesised code, with the same justification: the server sends
 * no code for it. `503 {"error": "Plan limits not configured", "plan": ...}`
 * is a fail-closed REFUSAL. The account has no request allowance configured
 * for the operation, and asking again cannot change that. Left to the status,
 * 503 inferred retryable. Measured against the built CLI: the turn was sent
 * four times with "the gateway did not answer" between the attempts, then
 * "This looked transient. Running the command again may work."
 */
export const PLAN_LIMITS_NOT_CONFIGURED = 'PLAN_LIMITS_NOT_CONFIGURED';

export const CLIENT_SYNTHESISED_CODES: readonly string[] = [
  ATLAS_ENTITLEMENT_UNSPECIFIED,
  PLAN_LIMITS_NOT_CONFIGURED,
];

export const AUTHORIZATION_REASON_CODES: Readonly<Record<string, string>> = {
  // Atlas entitlement, from the server's paid-key limit check. On older
  // server builds the gate returned a bare
  // `{"error": "Atlas access required"}` that
  // collapsed three situations into one answer -- a lookup that raised on
  // ZERO ROWS as well as on failure, so the likeliest genuine cause shared a
  // code path with a database timeout.
  //
  // Three reasons, two remedies, and the split matters more than the wording:
  // two are about the user's entitlement and one is about the database.
  atlas_entitlement_absent: 'ATLAS_ENTITLEMENT_ABSENT',
  atlas_entitlement_inactive: 'ATLAS_ENTITLEMENT_INACTIVE',
  atlas_entitlement_unverified: 'ATLAS_ENTITLEMENT_UNVERIFIED',

  capability_not_in_key_scopes: 'KEY_SCOPE_INSUFFICIENT',

  // These two were one code, and collapsing them produced a false report.
  //
  // They come from different branches of the server's API-key operation
  // decision, behind different flags, and they say different things to a
  // developer:
  //
  //   outside_published_contract  the route classifies as administrative or
  //                               internal. No key is an integration route
  //                               for it, ever. Gated by the ENFORCED flag.
  //   not_in_published_contract   the route IS a developer route; nobody has
  //                               described it. Publishing it is all that is
  //                               needed. Gated by the STRICT flag, a later
  //                               stage.
  //
  // Reading the first name for operations absent from the published set
  // predicts that they break at the earlier stage. They are in
  // the second branch. Nothing failed, because the advice text
  // was defensible for both — which is how a collapsed distinction survives:
  // it is only wrong about something no test asked.
  //
  // A client that erases a server's distinction erases it for everyone who
  // reads the client, including whoever wrote it.
  outside_published_contract: 'OUTSIDE_PUBLISHED_CONTRACT',
  not_in_published_contract: 'OPERATION_NOT_DESCRIBED',
  // Credential management is session-only: no key may create or enumerate keys,
  // or revoke any key but its own (POST joined GET and DELETE in contract
  // 2026-12-24.2). The body is FLAT, `error` a plain string, so this map keyed
  // on `reason` is the only way the code is recovered. Distinct from the two
  // above because neither minting a key nor a platform change is the remedy --
  // signing in is.
  credential_management_requires_session: 'CREDENTIAL_MANAGEMENT_SESSION_ONLY',
};

/** HTTP statuses treated as transient when the service does not say. */
const INFERRED_RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * True when a 429 names a SPENT BUDGET rather than a burst.
 *
 * 429 is in the inferred-retryable set because most of them are rate limits
 * and waiting works. A daily budget is the opposite: measured live on
 * 2026-11-27, the service answered `{"day":"2026-11-27","limit":200,
 * "accounting":"account","error":"Daily limit reached"}`, and retrying that
 * before the day rolls over cannot succeed at any delay. The shipped client
 * called it "transient", which is honest about the PROVENANCE — the service
 * states no `retryable` field — and wrong about the EFFECT.
 *
 * This does NOT claim the service stated retryability. It derives
 * non-retryability from facts the service DID state: a calendar day and a
 * limit. A rate limiter speaks in seconds and never in dates, so the two
 * cannot be confused by this test — and a bare 429 with no such fields still
 * infers retryable, which `retryableProvenance` continues to report as
 * `unstated`.
 *
 * Checked across dialects: the facts arrive at the TOP LEVEL in the flat
 * refusal and under `details` in the envelope, and looking in only one place
 * is how this was missed the first time.
 */
function spentBudget(status: number | undefined, payload: unknown): boolean {
  if (status !== 429) return false;
  if (!isRecord(payload)) return false;

  const fields: Record<string, unknown>[] = [payload];
  const enveloped = isRecord(payload.error) ? payload.error : undefined;
  if (enveloped) {
    fields.push(enveloped);
    if (isRecord(enveloped.details)) fields.push(enveloped.details);
  }

  for (const source of fields) {
    const scope = typeof source.scope === 'string' ? source.scope.toLowerCase() : '';
    if (scope === 'rate') return false; // explicitly a burst; never a budget
    if (scope === 'budget') return true;
    if (typeof source.day === 'string' && source.day.trim() !== '') return true;
    if (typeof source.window_seconds === 'number') return true;
  }
  return false;
}

export interface NormaliseErrorInput {
  status?: number;
  /** The parsed JSON body, or `null` when it was absent or unparseable. */
  payload?: unknown;
  /** The raw body text, used when nothing parsed. */
  fallbackText?: string;
  requestId?: string;
  retryAfterMs?: number;
}

/**
 * Turn any gateway failure into one {@link EventiumRuntimeError}.
 *
 * Mirrors the error normalisation in the Developer Console's API client, read
 * from that implementation rather than reimplemented from a description, so the CLI and
 * the Developer Console read the same service the same way.
 */
export function normaliseGatewayError(input: NormaliseErrorInput): EventiumRuntimeError {
  const status = input.status;
  const payload = input.payload;
  const inferred =
    status !== undefined && INFERRED_RETRYABLE_STATUSES.has(status) && !spentBudget(status, payload);

  const common = {
    ...(status === undefined ? {} : { status }),
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.retryAfterMs === undefined ? {} : { retryAfterMs: input.retryAfterMs }),
  };

  // Dialect 1 — the documented envelope. The only one that states retryability.
  if (isRecord(payload) && isRecord(payload.error)) {
    const error = payload.error;
    const stated = typeof error.retryable === 'boolean';
    const code = typeof error.code === 'string' ? error.code : `HTTP_${status ?? 'UNKNOWN'}`;
    const permanent = PERMANENT_CODES.includes(code);
    // A stated `retryable: true` still loses to a code we know is permanent:
    // exhausted provider credits arrive as a retryable-looking 503 and no
    // amount of retrying will fund the account. The service's claim is kept in
    // `serverStatedRetryable` rather than overwritten, so the override is
    // visible instead of being laundered into a quieter-looking `false`.
    // When nothing stated retryability, a code-specific fact beats a
    // status-shaped guess: a 503 is "try again" whether the sandbox is
    // briefly unavailable or the Pi version will never be supported. Consulted
    // ONLY in the unstated case — a service's own judgement about its own
    // failure is not something this client second-guesses.
    // The `stated ?` guard here is defence in depth, not the primary
    // protection: the ternary below already short-circuits to the stated
    // value, so this is redundant today. It is kept because the ternary is
    // the kind of expression a later refactor reorders, and this makes the
    // intent unmissable at the point the table is read.
    //
    // Worth knowing when mutation-testing this: the redundancy makes a
    // single-point mutation of EITHER line inert, which reads exactly like an
    // uncaught mutation. Only mutating both at once actually overrides a
    // stated value — and that combination IS caught.
    // The service's own account of how it knows. `details` is
    // `additionalProperties: true` in the published schema, so these are
    // additive and their absence is the normal case.
    const details = isRecord(error.details) ? error.details : undefined;
    const basis = typeof details?.retryable_basis === 'string' ? details.retryable_basis : undefined;
    const serverInferred =
      stated && (basis === 'status_inference' || details?.cause_observed === false);

    const fromCode = stated ? undefined : APEX_RETRYABILITY[code];
    const unstated = fromCode === undefined ? inferred : fromCode;
    const retryable = permanent ? false : stated ? Boolean(error.retryable) : unstated;
    return new EventiumRuntimeError(String(error.message ?? `The gateway returned ${status}.`), {
      ...common,
      code,
      retryable,
      // PROVENANCE, read from the service's own label rather than assumed.
      // `retryable_basis: "status_inference"` or an explicit
      // `cause_observed: false` means the service stated the value and says it
      // did not observe the cause. Absent labels keep the previous meaning --
      // a service that states a value and says nothing about how it knows is
      // taken at its word, because downgrading every unlabelled body would
      // discard information this client has always honoured.
      retryableStated: stated && !permanent && !serverInferred,
      retryableProvenance: !stated ? 'unstated' : serverInferred ? 'server-inferred' : 'observed',
      ...(stated ? { serverStatedRetryable: Boolean(error.retryable) } : {}),
      // Not a ternary. This read
      //
      //   typeof error.schema_version === 'string' ? 'eventium.error.v1'
      //                                            : 'eventium.error.v1'
      //
      // — both arms identical, so the test never decided anything while
      // looking exactly like it did. Someone meant to distinguish a
      // versioned envelope from an unversioned one and the distinction was
      // lost, leaving a condition that reads as evidence of care.
      //
      // The value is right either way: `dialect` records HOW THIS CODE
      // PARSED the body, and reaching here means it parsed a nested error
      // object as the v1 envelope, whether or not the server stamped a
      // version on it. So the honest form is the constant plus this note,
      // rather than a branch pretending to check something.
      dialect: 'eventium.error.v1',
      ...(error.details === undefined ? {} : { details: error.details }),
      // Forwarded rather than dropped. The envelope declares it at the top
      // level and a consumer cannot discriminate an entitlement refusal
      // without it.
      ...(typeof error.capability === 'string' ? { capability: error.capability } : {}),
    });
  }

  // Dialect 2 — the credential layer, which answers before any handler and
  // carries no `code` at all.
  if (isRecord(payload) && typeof payload.error === 'string') {
    // The API-key authorization gate answers in this shape and puts the one
    // piece of discriminating information in `reason`:
    //
    //   403 {"error": "API key is not authorized for this operation",
    //        "detail": ..., "reason": "capability_not_in_key_scopes"}
    //
    // The three reasons mean completely different things to a developer --
    // your key lacks a scope, versus this route is not in the published
    // contract -- and collapsing them into one REQUEST_REFUSED would send
    // someone to mint a new key when no key would have worked.
    const reason = typeof payload.reason === 'string' ? payload.reason : undefined;

    // THE BARE ATLAS REFUSAL, WHICH CARRIES NO `reason` AT ALL.
    //
    // Today's deployed build answers `403 {"error": "Atlas access required"}`
    // with no reason field, so the lookup above finds nothing and this fell
    // through to `REQUEST_REFUSED` — a code `authorizationAdvice()` has no
    // case for. The CLI's `doctor` papered over it with a text match of its
    // own; the VS Code extension keys on the CODE, so it showed the raw
    // sentence with no advice and no remedy action.
    //
    // That is the reported acceptance finding exactly — a 403 with no
    // actionable remedy — still present in the extension while the CLI had
    // been fixed. A client-side fallback belongs here rather than in either
    // product, so both get it from one place.
    //
    // Retryability is deliberately left to the status-based inference instead
    // of being pinned in PERMANENT_CODES. A 403 infers permanent, which is
    // right for both live lanes. Pinning it would also be wrong for one case
    // this code cannot rule out: on older server builds all three Atlas
    // causes collapsed into one 403, including the failed LOOKUP that is
    // genuinely retryable. On any current build that case answers 503 and so
    // never reaches here, but the advice says so rather than asserting an
    // entitlement verdict this client cannot see.
    const code =
      (reason ? AUTHORIZATION_REASON_CODES[reason] : undefined) ??
      (status === 403 && /atlas access required/i.test(payload.error)
        ? ATLAS_ENTITLEMENT_UNSPECIFIED
        : undefined) ??
      // Matched on status AND the whole sentence, so a genuine 503 outage is
      // left retryable. The server sends this text only as a 503.
      (status === 503 && /^plan limits not configured$/i.test(payload.error.trim())
        ? PLAN_LIMITS_NOT_CONFIGURED
        : undefined) ??
      // THE SERVER'S OWN `code`, WHICH THIS BRANCH USED TO DISCARD.
      //
      // Found by a test written for the retryability fix above, not by
      // reading this line: the measured webhooks 503 carries
      // `"code": "WEBHOOKS_DISABLED"` at the top level and the client
      // reported `REQUEST_REFUSED`.
      //
      // That is not only a worse label. `flatCode` is what
      // `PERMANENT_CODES` and `APEX_RETRYABILITY` are looked up by, and what
      // `advice.ts` switches on — so with the code discarded, code-specific
      // retryability could never apply in this dialect and no advice keyed
      // on a server code could ever fire. The two gaps compounded: the
      // retryability fix alone would still have looked up the wrong key.
      //
      // Ranked BELOW the reason-derived code deliberately. An authorization
      // `reason` is the more specific statement about why a request was
      // refused, and it was already trusted over everything here; this adds
      // a fallback rather than displacing it.
      (typeof payload.code === 'string' && payload.code.trim() !== ''
        ? payload.code.trim()
        : undefined);

    // `error` is a category; `detail` is the measurement. For a scope refusal
    // the gate sends
    //
    //   error:  "API key is not authorized for this operation"
    //   detail: "This operation requires the 'x' capability, which this key's
    //            scopes do not grant."
    //
    // so the server names the missing capability and the client was showing
    // only the category. The one thing a developer needs in order to act was
    // arriving and being dropped — the same shape as the request id, found the
    // same way, by reading what the server actually sends rather than what the
    // client already displays.
    //
    // Appended rather than substituted: `error` carries the HTTP-level
    // statement and some deployments send a `detail` that only repeats it, so
    // a containment check keeps the message from saying one thing twice.
    // THE REMEDY, appended here too. `refusalDetail` surfaced it and this
    // reader did not, so the same entitlement 403 read differently depending
    // on which call path produced it.
    const guide = remedyLink(payload);
    const merged = mergeDetail(payload.error, payload.detail);
    const message = guide === undefined ? merged : `${merged} (see ${guide})`;

    const flatCode = code ?? (status === 401 ? 'AUTHENTICATION_REQUIRED' : 'REQUEST_REFUSED');

    // "THIS DIALECT STATES NO RETRYABILITY" WAS FALSE, and the sentence is
    // kept here because it is why nobody added the read. The comment asserted
    // a property of the server, nothing tested it, and every later reader
    // took it as settled.
    //
    // Measured against the server implementation and in production. The
    // webhooks-unavailable helper answers:
    //
    //   503 {"error": "<string>", "code": "WEBHOOKS_DISABLED",
    //        "detail": "...not transient: the backing tables are not present...",
    //        "retryable": false}
    //
    // `error` is a STRING, so this flat branch takes it. `WEBHOOKS_DISABLED`
    // is in neither `PERMANENT_CODES` nor `APEX_RETRYABILITY`, so the value
    // fell through to `inferred` -- and 503 is in the inferred-retryable set.
    // The server said `false`; this runtime reported **`retryable: true`**,
    // and `retryableStated: false` claimed the server had said nothing when it
    // had said the opposite. Six published webhook operations route through
    // that helper and webhooks are disabled in production, so the path is
    // live.
    //
    // It failed OPEN, toward retry, on an endpoint whose own `detail` says
    // retrying never helps, against an edge proxy that can already be
    // returning intermittent 502s. And it is acted upon, not merely
    // reported: `isRetryable()` reads this field and the turn loop retries on
    // it.
    //
    // SCOPE, because the measured instance overstates this clients exposure.
    // THIS client never calls a webhook route -- searched across all three
    // packages, where the only occurrences of the word are these comments --
    // so those six operations are protected by whichever client does call
    // them, not by this fix. And the one flat body captured from this client
    // (the Atlas 403) carries no `retryable` field at all. So there is as yet
    // NO measured case of this runtime receiving a flat body that states
    // retryability: the fix is correct and forward-looking, and claiming it
    // currently prevents a live retry loop here would be borrowing another
    // clients exposure.
    //
    // Dialect 1 has always let a code-specific fact beat the status guess;
    // this branch did not, and used `inferred` directly. That half mattered
    // the moment a reason code arrived whose correct answer disagreed with
    // its status: `ATLAS_ENTITLEMENT_UNVERIFIED` is a 403, which infers
    // permanent, and it is the one Atlas refusal where retrying is right.
    const flatPermanent = PERMANENT_CODES.includes(flatCode);
    // The server's own statement, in the same precedence dialect 1 uses:
    // a permanent code still wins, then the stated value, then the code
    // table, then the status guess.
    const flatStated = typeof payload.retryable === 'boolean';
    const flatFromCode = flatStated ? undefined : APEX_RETRYABILITY[flatCode];

    return new EventiumRuntimeError(message, {
      ...common,
      code: flatCode,
      retryable: flatPermanent
        ? false
        : flatStated
          ? Boolean(payload.retryable)
          : (flatFromCode ?? inferred),
      retryableStated: flatStated && !flatPermanent,
      // PROVENANCE IS DELIBERATELY NARROWER HERE THAN IN DIALECT 1.
      //
      // Dialect 1 downgrades a stated value to `server-inferred` when the
      // service labels it `retryable_basis: "status_inference"` or
      // `cause_observed: false`. Those labels live in `error.details` there.
      // No flat response has been OBSERVED carrying an equivalent, so reading
      // one from a guessed location would be encoding an assumption about a
      // contract nobody has measured -- the same mistake as the sentence this
      // block replaced. If a flat body is ever seen labelling its basis, read
      // it then, from where it actually appears.
      retryableProvenance: flatStated ? 'observed' : 'unstated',
      ...(flatStated ? { serverStatedRetryable: Boolean(payload.retryable) } : {}),
      dialect: 'flat',
      // SIBLINGS ARE CARRIED, not just `reason` and `detail`.
      //
      // This branch dropped every other top-level field, and the daily-budget
      // 429 puts the actionable facts exactly there. Measured live on
      // 2026-11-27 against the deployed build, while the account's allowance
      // was genuinely spent:
      //
      //   {"accounting":"account","day":"2026-11-27",
      //    "error":"Daily limit reached","limit":200,"plan":null}
      //
      // `limit`, `day` and `accounting` are SIBLINGS of a string `error`, not
      // members of a `details` object. `quotaDetail` reads `error.details`, so
      // it saw nothing and returned `kind: 'unknown'` -- and `eventium config
      // models` printed "the service did not say whether this is a rate limit
      // or a spent budget" while the service had said precisely that. A client
      // asserting an absence it never looked for.
      //
      // Same flat-versus-envelope split already pinned for the 401 in
      // `live-401-envelope.test.ts`. Handled there, missed here, because the
      // parser was shaped for one dialect and reported the other's content as
      // missing.
      //
      // `error` and `detail` are excluded: both are already in `message`, and
      // repeating them under `details` would make `mergeDetail`'s containment
      // check fight itself.
      ...(() => {
        const carried: Record<string, unknown> = { ...(reason ? { reason } : {}) };
        for (const [key, value] of Object.entries(payload)) {
          if (key === 'error' || key === 'reason') continue;
          carried[key] = value;
        }
        return Object.keys(carried).length > 0 ? { details: carried } : {};
      })(),
    });
  }

  // Dialect 3 — the framework's own. `code` here is an HTTP status, not a
  // symbolic name, so it is deliberately not mapped onto the code field.
  if (isRecord(payload) && typeof payload.message === 'string') {
    const frameworkStatus = typeof payload.code === 'number' ? payload.code : status;
    return new EventiumRuntimeError(payload.message, {
      ...common,
      code: `HTTP_${frameworkStatus ?? 'UNKNOWN'}`,
      retryable: inferred,
      retryableStated: false,
      dialect: 'framework',
    });
  }

  // Not a dialect: no parseable body. Opaque with a status, network without —
  // telling a developer their network is down when the service returned a 502
  // with an HTML error page sends them to debug the wrong thing.
  const opaque = status !== undefined;
  return new EventiumRuntimeError(
    input.fallbackText && input.fallbackText.trim() !== ''
      ? truncate(input.fallbackText.trim())
      : opaque
        ? `The gateway answered ${status} with no readable error body.`
        : 'The gateway could not be reached.',
    {
      ...common,
      code: opaque ? `HTTP_${status}` : 'CONNECTION_FAILED',
      retryable: opaque ? inferred : true,
      retryableStated: false,
      dialect: opaque ? 'opaque' : 'network',
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function truncate(value: string, limit = 400): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** Raised when a tool call is refused by the permission engine. */
export class PermissionDeniedError extends EventiumRuntimeError {
  constructor(message: string) {
    super(message, { code: 'PERMISSION_DENIED', retryable: false });
    this.name = 'PermissionDeniedError';
  }
}

/** Raised when a path escapes the workspace root. */
export class WorkspaceBoundaryError extends EventiumRuntimeError {
  constructor(message: string) {
    super(message, { code: 'WORKSPACE_BOUNDARY', retryable: false });
    this.name = 'WorkspaceBoundaryError';
  }
}

export class CancelledError extends EventiumRuntimeError {
  constructor(message = 'Cancelled') {
    super(message, { code: 'CANCELLED', retryable: false });
    this.name = 'CancelledError';
  }
}

/** HTTP statuses worth retrying. 408 and 425 included; 429 handled with Retry-After. */
export const RETRYABLE_STATUSES: readonly number[] = [408, 425, 429, 500, 502, 503, 504];

/**
 * Error codes that arrive with a retryable *status* but are in fact permanent.
 *
 * `PROVIDER_CREDITS_EXHAUSTED` comes back 503 because the provider is
 * unreachable, but retrying cannot fix it — funding it is an account-holder
 * action. Treating it as transient would spin forever and report a provider
 * outage instead of the real blocker.
 */
export const PERMANENT_CODES: readonly string[] = [
  'PROVIDER_CREDITS_EXHAUSTED',
  // A configuration state of the account, not an outage: no allowance row
  // means fail closed until someone configures one.
  PLAN_LIMITS_NOT_CONFIGURED,
  // An entitlement is not granted by asking again. `_UNVERIFIED` is
  // deliberately ABSENT: there the lookup failed, which is the one case
  // where retrying is the correct response rather than a waste.
  'ATLAS_ENTITLEMENT_ABSENT',
  'ATLAS_ENTITLEMENT_INACTIVE',
  'ENTITLEMENT_REQUIRED',
  'SCOPE_DENIED',
  'QUOTA_EXCEEDED_HARD',
  'MODEL_NOT_AVAILABLE',
  'INVALID_TOOL_SCHEMA',
  'INVALID_MESSAGES',
];

/**
 * Apex's closed `ErrorCode` enum, from the service's contract models.
 *
 * Read from the source rather than transcribed from a description, so the
 * client recognises the same 19 values the service can actually emit.
 *
 * ## Why recognising them is not the same as overriding them
 *
 * Apex's `ErrorEnvelope` **states** `retryable` on every error, exactly as
 * `eventium.error.v1` does. A stated value is the service's own judgement
 * about its own failure, and this client does not second-guess it — the
 * canonical implementation is the authority on what its codes mean.
 *
 * What this table is for is the gap: a code that arrives with **no** stated
 * retryability, through a dialect that carries none. Today the fallback there
 * is the HTTP status, which is a much blunter instrument — a 503 is "try
 * again" whether the sandbox is briefly unavailable or the Pi version will
 * never be supported. A code-specific fact beats a status-shaped guess.
 *
 * Absent from this map means "no opinion", not "not retryable". An unknown
 * code falls through to the status, which is the behaviour that existed
 * before this table and the behaviour a future Apex code must keep getting.
 */
export const APEX_RETRYABILITY: Readonly<Record<string, boolean>> = {
  // A 403 infers NOT retryable, and for this one that inference is wrong:
  // the entitlement lookup failed, so nothing is known about the user at
  // all. Only entries that DIFFER from the inference belong in this table
  // -- one that agrees with it is inert under mutation and reads as an
  // uncaught mutation when it is really a redundant line.
  ATLAS_ENTITLEMENT_UNVERIFIED: true,
  // Permanent for this credential or this request. Retrying changes nothing.
  AUTH_INVALID: false,
  AUTH_FORBIDDEN: false,
  PROJECT_NOT_FOUND: false,
  PI_UNSUPPORTED_VERSION: false,
  PACKAGE_DENIED: false,
  // Deliberate, not a failure: re-running a cancelled turn on the client's
  // own initiative would undo the cancellation the user asked for.
  PI_CANCELLED: false,

  // Transient by nature. These arrive on statuses that would often infer
  // correctly anyway; they are listed so the answer does not depend on which
  // status the service happened to choose.
  SANDBOX_UNAVAILABLE: true,
  SANDBOX_RESTORE_FAILED: true,
  PI_START_FAILED: true,
  PI_TIMEOUT: true,
  MCP_UNAVAILABLE: true,
  ATLAS_WRITE_FAILED: true,
  CHECKPOINT_FAILED: true,
  ARTIFACT_FAILED: true,
  PACKAGE_INSTALL_FAILED: true,
  INTERNAL_ERROR: true,
  // A lock is held by another operation and released when it finishes.
  PROJECT_LOCKED: true,

  // --- EV-GW-1's own codes -------------------------------------------------
  //
  // The gateway states `retryable` on every error, so these are consulted only
  // when something strips the envelope. Listed because the STATUS misreads two
  // of them, and a status is the fallback.

  // 422 already infers non-retryable, but the code is what makes the reason
  // actionable: the gateway refused the turn on SIZE, before calling a provider,
  // so retrying is pointless and a client resending history unboundedly is the
  // thing to go and look at.
  //
  // This comment previously tied that size to what models can accept.
  // Neither operand of that comparison exists in this client -- there is no byte
  // ceiling constant here, and context windows arrive on the server's model
  // descriptor -- so the relation was unguardable and is not restated. Corrected
  // here as well as in advice.ts, because a claim retired in one file and left
  // standing in another is still live.
  TURN_TOO_LARGE: false,

  // A demonstrably transient upstream fault, narrowly classified by the
  // gateway: only 502/503/504 from its own upstream dependencies. Retry.
  SANDBOX_DEPENDENCY_UNAVAILABLE: true,

  // 502 would infer RETRYABLE and be wrong. A step that failed on its merits
  // fails again, and the gateway contract is explicit that this must not be
  // retried on a loop. This is the entry the status cannot supply.
  SANDBOX_STEP_FAILED: false,

  // Deliberately absent, with reasons, because absence here is a decision:
  //
  //   PI_PROTOCOL_ERROR  could be a transient framing fault or a genuine
  //                      incompatibility. Apex knows which; this client does
  //                      not, so it defers to the status rather than guessing.
  //   ATLAS_NO_EVIDENCE  not a failure of the request at all -- the recall
  //                      found nothing. Whether to retry depends on what the
  //                      caller wanted, which is not a transport decision.
};

/**
 * Codes the GATEWAY emits itself, as opposed to Apex's closed enum below.
 *
 * ## Why this list is separate, and why neither existing table would do
 *
 * `IDEMPOTENCY_KEY_REUSED` is raised by the gateway, not by Apex, so putting it in
 * `APEX_ERROR_CODES` would misattribute which service's vocabulary it belongs
 * to. And `APEX_RETRYABILITY` states its own admission rule — only entries
 * that DIFFER from the status inference belong there — and a 409 already
 * infers not-retryable, so an entry would be a redundant line that reads as
 * an uncaught mutation.
 *
 * It lives in the SOURCE rather than in a test's allowlist because two
 * separate guards check that every advised code can actually occur, and a
 * hand-kept exception in one of them is a fact the other cannot see. Two
 * allowlists for one property drift; a table both read does not.
 */
export const GATEWAY_ERROR_CODES: readonly string[] = [
  // 409 on replaying an Idempotency-Key for a turn that was already charged.
  // Reachable only since the runtime began sending that header on every turn
  // -- before that the gateway had nothing to replay and could never emit it.
  'IDEMPOTENCY_KEY_REUSED',
];

/**
 * The remedy link a refusal offers, if it offers one.
 *
 * ## Why this is shared rather than written twice
 *
 * This package has TWO readers of the same envelope: `normaliseGatewayError`
 * here, and `refusalDetail` in `collections.ts`. They serve different call
 * paths — the gateway transport, MCP and the extension use the first; the
 * `/v1` recovery commands use the second — and on 2026-11-28 only ONE of them
 * learned to surface the entitlement 403's `activation_guide`. So the same
 * measured body produced different user-facing text depending on which
 * command happened to make the request, and the half that dropped the remedy
 * left the developer an accurate dead end.
 *
 * The same shape was observed ACROSS clients — two independent readers of
 * one envelope contract, one divergence in the first place anybody looked.
 * This is that, one level in, and it is cheaper to converge than to compare.
 *
 * Left RELATIVE, exactly as the server sends it: resolving it against a base
 * URL would be this client inventing a link, and the host it would invent is
 * the one that just refused the request.
 *
 * AND THE RELATIVE PATH IS CORRECT AGAINST EITHER BASE, measured
 * on 2026-11-29 rather than assumed, because a remedy link that 404s is the
 * same dead end the guide exists to prevent, one layer out:
 *
 *   api.eventium.ai        /docs/guides/plans-and-usage.html  302 -> developer.eventium.ai
 *                          following redirects                200
 *   developer.eventium.ai  /docs/guides/plans-and-usage.html  200
 *
 * The guide lives on the developer site and the CLI talks to the API host, so
 * the question was real: the API host redirects, and a reader resolving
 * against either one arrives.
 */
export function remedyLink(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const value = (payload as { activation_guide?: unknown }).activation_guide;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Every code Apex's closed enum defines, for recognition and testing. */
export const APEX_ERROR_CODES: readonly string[] = [
  'AUTH_INVALID',
  'AUTH_FORBIDDEN',
  'PROJECT_NOT_FOUND',
  'PROJECT_LOCKED',
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_RESTORE_FAILED',
  'PI_UNSUPPORTED_VERSION',
  'PI_START_FAILED',
  'PI_PROTOCOL_ERROR',
  'PI_TIMEOUT',
  'PI_CANCELLED',
  'MCP_UNAVAILABLE',
  'ATLAS_NO_EVIDENCE',
  'ATLAS_WRITE_FAILED',
  'PACKAGE_DENIED',
  'PACKAGE_INSTALL_FAILED',
  'CHECKPOINT_FAILED',
  'ARTIFACT_FAILED',
  'INTERNAL_ERROR',
];

/** Node socket-level errors that mean "try again", not "it is broken". */
const RETRYABLE_SYSCALL_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);

export function isRetryableStatus(status: number, code?: string): boolean {
  if (code && PERMANENT_CODES.includes(code)) return false;
  return RETRYABLE_STATUSES.includes(status);
}

export function isRetryableConnectionError(error: unknown): boolean {
  if (error instanceof CancelledError) return false;
  if (error instanceof EventiumRuntimeError) return error.retryable;

  // AbortError means the caller cancelled; retrying would ignore them.
  if (error && typeof error === 'object' && 'name' in error && (error as { name: unknown }).name === 'AbortError') {
    return false;
  }

  const code = extractSyscallCode(error);
  return code !== undefined && RETRYABLE_SYSCALL_CODES.has(code);
}

function extractSyscallCode(error: unknown): string | undefined {
  let current: unknown = error;
  // Node wraps socket failures in `cause` chains; walk a bounded depth.
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === 'string') return record.code;
    current = record.cause;
  }
  return undefined;
}

/**
 * Parse a `Retry-After` header. Accepts delta-seconds and HTTP-dates, and
 * refuses absurd values so a hostile or broken header cannot park the client.
 */
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    if (seconds < 0) return undefined;
    return clampDelay(seconds * 1000);
  }

  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  const delta = date - now;
  return delta <= 0 ? 0 : clampDelay(delta);
}

const MAX_RETRY_AFTER_MS = 60_000;

function clampDelay(ms: number): number {
  return Math.min(Math.max(Math.round(ms), 0), MAX_RETRY_AFTER_MS);
}

/** Full-jitter exponential backoff, capped. */
export function backoffMs(attempt: number, base = 500, cap = 15_000, random: () => number = Math.random): number {
  const exponential = Math.min(cap, base * 2 ** Math.max(0, attempt));
  return Math.round(exponential * (0.5 + random() * 0.5));
}

// ---------------------------------------------------------------------------
// Quota refusals
// ---------------------------------------------------------------------------

/**
 * Which kind of 429 this is.
 *
 * There are two, and the advice differs completely: a rate refusal means slow
 * down and try again shortly; a budget refusal means the allowance for the
 * window is spent and trying again now achieves nothing. Collapsing them into
 * one "quota exceeded" would send a developer to wait out a limit that will
 * not lift for hours, or to give up on one that would clear in seconds.
 */
export type QuotaKind = 'rate' | 'budget' | 'unknown';

export interface QuotaDetail {
  kind: QuotaKind;
  /** Requests permitted in the window, when the service says. */
  limit?: number;
  /** Window length in seconds, when the service says. */
  windowSeconds?: number;
  remaining?: number;
  /** When the allowance next resets, ISO-8601, when the service says. */
  resetsAt?: string;
  /** The calendar day a daily budget is counted against, when named. */
  day?: string;
  /** What the allowance is counted across — `"account"` on this platform. */
  accounting?: string;
  /**
   * The named window that refused: `account`, `platform` or `concurrency` on
   * the model-allowance refusal. Distinct from `windowSeconds`.
   */
  window?: string;
  /** What `limit` counts, e.g. `tokens` or `requests_in_flight`. */
  unit?: string;
}

/**
 * Join a refusal's category sentence to its specific one.
 *
 * Returns `error` alone when `detail` is absent, empty, not a string, or says
 * nothing new. The containment test is deliberately crude -- normalised
 * whitespace and case, each contained in the other -- because the failure it
 * guards against is a developer reading the same sentence twice, and a crude
 * test that errs towards printing both is the safer direction.
 */
export function mergeDetail(error: string, detail: unknown): string {
  if (typeof detail !== 'string') return error;
  const trimmed = detail.trim();
  if (trimmed === '') return error;

  const flatten = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();
  const a = flatten(error);
  const b = flatten(trimmed);
  if (a.includes(b) || b.includes(a)) {
    // When the detail is the longer of the two, it is the one worth showing.
    return b.length > a.length ? trimmed : error;
  }

  const separator = /[.!?]$/.test(error.trim()) ? ' ' : '. ';
  return `${error.trim()}${separator}${trimmed}`;
}

/**
 * Read a quota refusal's details.
 *
 * Returns `kind: 'unknown'` rather than guessing when the service did not say
 * — an invented classification is worse than an honest absence, because the
 * advice that follows would be confident and wrong.
 */
export function quotaDetail(
  error: Pick<EventiumRuntimeError, 'code' | 'status' | 'details'>,
): QuotaDetail | null {
  if (error.status !== 429 && error.code !== 'QUOTA_EXCEEDED' && error.code !== 'RATE_LIMITED') {
    return null;
  }

  const details =
    error.details !== null && typeof error.details === 'object'
      ? (error.details as Record<string, unknown>)
      : {};

  const scope = typeof details.scope === 'string' ? details.scope.toLowerCase() : '';
  // `day` is the live daily-budget shape, measured 2026-11-27. A refusal
  // naming a CALENDAR DAY plus a limit is a budget by construction: a rate
  // limiter speaks in seconds, never in dates. Without this, the real
  // production refusal classified as `unknown` and the client told the
  // developer the service had been silent.
  const hasDayShape = typeof details.day === 'string' && details.day.trim() !== '';
  const hasBudgetShape =
    details.limit !== undefined || details.window_seconds !== undefined || hasDayShape;

  // A CONCURRENCY window is a wait-seconds refusal even though it carries a
  // `limit` (calls in flight): read as a budget, it told the developer the
  // allowance was spent until the window reset, when one call finishing was
  // enough.
  const namedWindow = typeof details.window === 'string' ? details.window.trim().toLowerCase() : '';

  let kind: QuotaKind = 'unknown';
  if (scope === 'rate' || error.code === 'RATE_LIMITED' || namedWindow === 'concurrency') kind = 'rate';
  else if (scope === 'budget' || hasBudgetShape) kind = 'budget';

  const detail: QuotaDetail = { kind };
  if (typeof details.limit === 'number') detail.limit = details.limit;
  if (typeof details.window_seconds === 'number') detail.windowSeconds = details.window_seconds;
  if (typeof details.remaining === 'number') detail.remaining = details.remaining;
  if (typeof details.window_end === 'string') detail.resetsAt = details.window_end;
  else if (typeof details.resets_at === 'string') detail.resetsAt = details.resets_at;

  // The day the budget is counted against, when the service names one, and
  // what the allowance is counted ACROSS. `accounting: "account"` is the fact
  // that makes revoking a key pointless as a remedy: usage sums over every
  // key the account holds, including revoked ones, so a developer who reads
  // "limit reached" and mints a fresh key gets refused again immediately.
  if (hasDayShape) detail.day = (details.day as string).trim();
  if (typeof details.accounting === 'string') detail.accounting = details.accounting;
  if (namedWindow !== '') detail.window = namedWindow;
  if (typeof details.unit === 'string' && details.unit.trim() !== '') detail.unit = details.unit.trim();

  // NOT set from `day`. A date plus a limit does not say when the window
  // rolls -- that needs the service's timezone, and assuming UTC midnight
  // would be a guess rendered as a fact. `resetsAt` stays absent and the
  // advice says "when the day rolls over" rather than naming a clock time
  // nobody measured. The live refusal carried no Retry-After and no
  // X-RateLimit-Reset, so there was nothing to read.
  return detail;
}

/** One line of advice for a quota refusal, or null when it is not one. */
export function quotaAdvice(error: EventiumRuntimeError): string | null {
  const detail = quotaDetail(error);
  if (!detail) return null;

  switch (detail.kind) {
    case 'rate':
      if (detail.window === 'concurrency') {
        const atOnce = detail.limit !== undefined ? ` (at most ${detail.limit} at once)` : '';
        const stopped = ' A request you just stopped can keep its place for a few seconds.';
        return error.retryAfterMs !== undefined
          ? `Another model call on this account is still running${atOnce}. Try again in about ${Math.ceil(error.retryAfterMs / 1000)}s.${stopped}`
          : `Another model call on this account is still running${atOnce}. Try again when it finishes.${stopped}`;
      }
      return error.retryAfterMs !== undefined
        ? `Rate limit. Try again in about ${Math.ceil(error.retryAfterMs / 1000)}s.`
        : 'Rate limit — requests are arriving too quickly. Wait a moment and retry.';
    case 'budget': {
      const parts = ['Budget limit — the allowance for this window is spent, so retrying now will not help.'];
      if (detail.limit !== undefined) {
        const window =
          detail.windowSeconds !== undefined
            ? ` per ${describeWindow(detail.windowSeconds)}`
            : detail.day !== undefined
              ? ' per day'
              : '';
        const unit = detail.unit ? ` ${detail.unit.replace(/_/g, ' ')}` : '';
        parts.push(`Limit: ${detail.limit}${unit}${window}.`);
      }
      if (detail.window === 'platform') {
        // Not the developer's own allowance, so not something their plan or
        // a new key changes.
        parts.push("This is the platform-wide allowance, shared by every account, not your account's own limit.");
      }
      if (detail.day !== undefined) {
        // The day, not a clock time. The service named a date and sent no
        // Retry-After and no reset header, so "when the day rolls over" is
        // the strongest honest statement — naming a time would require a
        // timezone nobody measured.
        parts.push(`Counted against ${detail.day}; it clears when that day rolls over.`);
      }
      if (detail.accounting === 'account') {
        // The remedy a developer would otherwise reach for, pre-empted. Usage
        // sums across every key the account holds, including revoked ones, so
        // minting a fresh key is refused immediately.
        parts.push('Counted across the whole account, so a new API key gets the same refusal.');
      }
      if (detail.resetsAt) parts.push(`Resets at ${detail.resetsAt}.`);
      return parts.join(' ');
    }
    default:
      // The service did not say which. Say that, rather than guessing.
      return 'Quota refused, and the service did not say whether this is a rate limit or a spent budget.';
  }
}

/**
 * What kind of refusal this is, for a caller that has to ACT on it: a script
 * branching on the CLI's exit code, or an editor control showing its reason.
 *
 * Three classes, kept apart because they need different responses:
 *
 *   not_permitted     the credential was refused, or the action is not granted
 *                     for this scope. Fix the credential or the grant.
 *   allowance_spent   a counted allowance refused the call, and it resets on its
 *                     own window. Waiting until it resets works.
 *   no_allowance      the account has no allowance for this at all, and nothing
 *                     resets it. The account has to change.
 *
 * Read from the CODE and the refusal's shape (scope, day, limit), never from
 * the text. The one sentence match is the client-named
 * PLAN_LIMITS_NOT_CONFIGURED, which the error reader already pinned to its
 * status and whole sentence.
 *
 * Deliberately NOT classified, so they keep their exit status:
 * - a RATE refusal (RATE_LIMITED, scope "rate", the concurrency window), or a
 *   429 that says neither rate nor budget. Waiting seconds is the remedy, or the
 *   client cannot tell, and it must not guess "financial";
 * - PROVIDER_CREDITS_EXHAUSTED, the PLATFORM's provider credits. It is not
 *   the caller's allowance, and a script must not tell a customer to pay for it;
 * - SUBSCRIPTION_REQUIRED as a financial class. The server returns it alike for
 *   a role, a deployment that is not ready, or the plan, so it is not_permitted
 *   until the causes have distinct codes;
 * - QUOTA_EXCEEDED_HARD, which nothing in the service emits today.
 */
export type RefusalClass = 'not_permitted' | 'allowance_spent' | 'no_allowance';

/** Codes meaning the credential was refused, or the action is not granted for this scope. */
export const NOT_PERMITTED_CODES: readonly string[] = [
  'AUTHENTICATION_REQUIRED',
  'NOT_AUTHENTICATED',
  'SIGN_IN_EXPIRED',
  'ACCOUNT_EXECUTION_NOT_ENABLED',
  'KEY_SCOPE_INSUFFICIENT',
  'SCOPE_DENIED',
  'CAPABILITY_DENIED',
  'SUBSCRIPTION_REQUIRED',
  'ENTITLEMENT_REQUIRED',
  'ATLAS_ENTITLEMENT_ABSENT',
  'ATLAS_ENTITLEMENT_INACTIVE',
  'CREDENTIAL_MANAGEMENT_SESSION_ONLY',
  'EXTERNAL_ACCESS_REQUIRES_SESSION',
  'SANDBOX_CREDENTIAL_NOT_ACCEPTED',
  'AUTH_FORBIDDEN',
];

/** Codes meaning the account has no allowance for the operation, and nothing resets it. */
export const NO_ALLOWANCE_CODES: readonly string[] = [PLAN_LIMITS_NOT_CONFIGURED];

export function refusalClass(
  error: Pick<EventiumRuntimeError, 'code' | 'status' | 'details'>,
): RefusalClass | null {
  if (NO_ALLOWANCE_CODES.includes(error.code)) return 'no_allowance';
  if (NOT_PERMITTED_CODES.includes(error.code)) return 'not_permitted';
  if (quotaDetail(error)?.kind === 'budget') return 'allowance_spent';
  return null;
}

function describeWindow(seconds: number): string {
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    return days === 1 ? 'day' : `${days} days`;
  }
  if (seconds % 3_600 === 0) {
    const hours = seconds / 3_600;
    return hours === 1 ? 'hour' : `${hours} hours`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return minutes === 1 ? 'minute' : `${minutes} minutes`;
  }
  return `${seconds}s`;
}
