/**
 * Read and change a developer's external MCP authority.
 *
 * This is the grant that makes the MCP **developer lane** work: an
 * `mcp_user_roles` row plus an `atlas_api_access` row, written together from
 * one grant. Without it, an API key reaches `mcp.eventium.ai` and is refused
 * 401 with nothing in the product explaining why.
 *
 * ## The gap this closes is DISCOVERY, not capability
 *
 * The route, the writer, the auth decorator, the revocation and the tests all
 * already exist — verified against the server implementation on 2026-12-02.
 * The console frontend was
 * measured referencing `external-access` in **zero**
 * files against a control of three referencing `developer/sandbox`, so today
 * the endpoint is reachable only by a developer who already knows the URL.
 *
 * ## The contract, read from the server implementation rather than a fixture
 *
 * ```
 * GET   5 fields + schema_version, EVERY key unconditional
 * POST  the same, PLUS project_id, with the SAME schema_version
 * ```
 *
 * ### 🔴 Trap 1 — absent is `""`, never `null`
 *
 * `authority_kind`, `role` and `plan` are built as
 * `str((row or {}).get(...) or "")`. A developer with no rows gets `""` for
 * each — not `null`, not a missing key. **So `""` means "no row", and a
 * falsy check collapses "not provisioned" into "provisioned with an empty
 * plan".** Every emptiness test here is therefore explicit.
 *
 * ### 🔴 Trap 2 — `project_id` is POST-only and the version does not say so
 *
 * Both responses carry `eventium.developer.external-access.v1`. Caching a
 * POST result and re-rendering it as GET state loses `project_id` with no
 * version change to signal it. Typed as POST-only so that cannot compile.
 */

import { authorizationHeaders } from './transport/credentials.js';

export const EXTERNAL_ACCESS_PATH = '/api/developer/sandbox/external-access';

/**
 * Where a person enables or revokes external MCP access: the API Keys page, signed in.
 * Once the server refuses POST/DELETE from any API key (EXTERNAL_ACCESS_REQUIRES_SESSION),
 * this is the only place it can be changed, so every remedy points here, never at the raw route.
 */
export const EXTERNAL_ACCESS_PORTAL_URL = 'https://developer.eventium.ai/keys';
export const EXTERNAL_ACCESS_SCHEMA = 'eventium.developer.external-access.v1';

/**
 * Which diagnoses can actually occur today — a DATED observation.
 *
 * When this was written no account had yet been registered through this
 * route, which is why the gap was discovery and not capability.
 *
 * The consequence for the code below, stated so nobody mistakes test
 * coverage for production coverage:
 *
 * ```
 * not-provisioned   REACHABLE -- and currently the state for EVERY account
 * partial/access-only  REACHABLE -- atlas_api_access has rows (185 measured)
 * partial/role-only    UNREACHABLE today: needs an mcp_user_roles row
 * kind-mismatch        UNREACHABLE today: needs both rows
 * incomplete           UNREACHABLE today: needs both rows
 * ```
 *
 * The three unreachable branches are tested and correct, and are **not
 * exercised by anything in production**. They exist for the moment the table
 * is non-empty, which is the first thing this flow will cause.
 *
 * **Treat the 0 as expiring.** It is a timestamped reading and the whole
 * point of this flow is to change it: the first successful POST should move
 * the count 0 → 1, which is a concrete acceptance signal for whoever next
 * holds a database read. This client cannot read the database, so it cannot
 * confirm it — recorded as the check to run rather than as a result.
 */
export const EXTERNAL_ACCESS_REACHABILITY_NOTE =
  'mcp_user_roles measured EMPTY platform-wide at 2026-12-02T12:17Z: only ' +
  'not-provisioned and partial/access-only can occur today. DATED — the first ' +
  'successful POST moves the row count 0 -> 1. AND on an unentitled account NO ' +
  'diagnosis is reachable at all: the GET itself is refused 403 by the Atlas ' +
  'entitlement gate (measured on production 2026-12-02), so the five state names ' +
  'are exercised by tests and not yet by any account.';

/** The five fields `GET` always returns, plus the version the route adds. */
export interface ExternalAccessState {
  readonly schemaVersion: string;
  readonly enabled: boolean;
  /** `""` when no `mcp_user_roles` row exists. See Trap 1. */
  readonly authorityKind: string;
  /** `""` when no `mcp_user_roles` row exists. */
  readonly role: string;
  /** `""` when no `atlas_api_access` row exists. */
  readonly plan: string;
  /**
   * Whether both rows carry the same `authority_kind`.
   *
   * **🔴 `false` does NOT mean "they disagree".** The server computes it as
   * `bool(role and access and kind == kind)`, so it is also `false` when
   * **either row is absent** — which is the commonest case, a developer who
   * has never provisioned. Using this field alone to diagnose would report
   * "mismatched authority" to someone who simply has no rows, and send them
   * to the wrong remedy. {@link diagnoseExternalAccess} uses the emptiness
   * pattern instead.
   */
  readonly authorityKindsAgree: boolean;
}

/** `POST` returns everything `GET` does, plus the project it provisioned. */
export interface ExternalAccessGrant extends ExternalAccessState {
  /** POST-only. `GET` never sends it, at the same `schema_version`. */
  readonly projectId: string;
}

export type ExternalAccessDiagnosis =
  | { readonly state: 'enabled'; readonly detail: string }
  /** Neither row exists. The ordinary state for a new developer. */
  | { readonly state: 'not-provisioned'; readonly detail: string; readonly remedy: string }
  /**
   * Exactly one row exists.
   *
   * Where this comes from in practice: a billing webhook
   * writes `atlas_api_access` **alone**, so a paying customer who never
   * enabled external access sits here rather than in `not-provisioned` —
   * same 401, different remedy.
   */
  | {
      readonly state: 'partial';
      readonly present: 'access-only' | 'role-only';
      readonly detail: string;
      readonly remedy: string;
    }
  /** Both rows exist and carry different kinds. MCP treats this as INVALID. */
  | { readonly state: 'kind-mismatch'; readonly detail: string; readonly remedy: string }
  /**
   * Every condition the GET exposes is satisfied, so the failure is
   * necessarily one of the two `active` flags — **derived by elimination**,
   * not guessed.
   *
   * The server's `enabled` is seven conjuncts; five are visible in the
   * response (both rows present, `role` in the allowed set, kind `durable`,
   * kinds agreeing) and two are not (`role.active`, `access.active`). If all
   * five hold and `enabled` is still false, an `active` flag is the only
   * thing left.
   *
   * **This is the state a deliberate revocation leaves.** `DELETE`
   * *deactivates* the role row rather than deleting it, so `role` stays
   * non-empty and the pair still agrees — which is why this is not the
   * `partial` shape. Reporting "one of three conditions is unmet" to someone
   * who revoked ten seconds ago would be a puzzle where an answer exists.
   *
   * Which of the two rows is inactive is **not knowable client-side** — the
   * GET does not expose either flag — so it is left unguessed.
   */
  | { readonly state: 'inactive'; readonly detail: string; readonly remedy: string }
  /** A condition the GET DOES expose has failed, and is named. */
  | { readonly state: 'incomplete'; readonly detail: string; readonly remedy: string };

/**
 * Which of the materially different disabled conditions this is.
 *
 * `enabled` is derived server-side from five inputs, so a bare `false` says
 * nothing about which one failed — and the remedies are completely
 * different. This is the same discipline as four distinct ungrounded reasons
 * rather than one: a single message for several conditions sends most readers
 * to the wrong fix.
 */
export function diagnoseExternalAccess(state: ExternalAccessState): ExternalAccessDiagnosis {
  if (state.enabled) {
    return {
      state: 'enabled',
      detail:
        `external MCP authority is active` +
        (state.plan === '' ? '' : ` on the ${state.plan} plan`) +
        (state.role === '' ? '' : ` with role ${state.role}`),
    };
  }

  // EXPLICIT emptiness, never falsiness — see Trap 1. `role` is empty exactly
  // when the `mcp_user_roles` row is absent; `plan` likewise for
  // `atlas_api_access`.
  const hasRole = state.role !== '';
  const hasAccess = state.plan !== '';

  if (!hasRole && !hasAccess) {
    return {
      state: 'not-provisioned',
      detail: 'no external MCP authority has been granted for this account',
      remedy: `enable it on the API Keys page, signed in: ${EXTERNAL_ACCESS_PORTAL_URL}`,
    };
  }

  if (hasRole !== hasAccess) {
    return {
      state: 'partial',
      present: hasAccess ? 'access-only' : 'role-only',
      detail: hasAccess
        ? 'an Atlas access row exists but the MCP role row does not, so MCP ' +
          'authority is incomplete — this is the shape a billing event leaves ' +
          'when it writes Atlas access alone'
        : 'an MCP role row exists but the Atlas access row does not',
      remedy: `enable external access on the API Keys page, signed in, to write both rows: ${EXTERNAL_ACCESS_PORTAL_URL}`,
    };
  }

  if (!state.authorityKindsAgree) {
    return {
      state: 'kind-mismatch',
      detail:
        'both authority rows exist but carry different kinds, which the MCP ' +
        'server treats as INVALID authority rather than partial — the refusal ' +
        'looks identical to having no access at all',
      remedy: `re-enable it on the API Keys page, signed in, to rewrite both rows from one grant: ${EXTERNAL_ACCESS_PORTAL_URL}`,
    };
  }

  // NAME THE VISIBLE FAILURE when there is one, rather than listing
  // candidates. These two conditions ARE in the response, so a reader should
  // not be asked to guess which applies.
  const failures: string[] = [];
  if (state.role !== 'developer' && state.role !== 'admin') {
    failures.push(`the role must be "developer" or "admin" and is "${state.role}"`);
  }
  if (state.authorityKind !== 'durable') {
    failures.push(`the authority kind must be "durable" and is "${state.authorityKind}"`);
  }

  if (failures.length > 0) {
    return {
      state: 'incomplete',
      detail: `both authority rows exist and agree, but ${failures.join(', and ')}`,
      remedy: `re-enable it on the API Keys page, signed in, to rewrite both rows from one grant: ${EXTERNAL_ACCESS_PORTAL_URL}`,
    };
  }

  // BY ELIMINATION. Every conjunct the GET exposes is satisfied, so the only
  // remaining causes are the two `active` flags, which it does not expose.
  // This is what a deliberate DELETE leaves behind: it DEACTIVATES the role
  // row rather than removing it, so the pair still exists and still agrees.
  return {
    state: 'inactive',
    detail:
      'both authority rows exist, agree, and carry the right role and kind — ' +
      'so the only remaining cause is that one of them is inactive, which is ' +
      'what revoking external access leaves behind (it deactivates the MCP ' +
      'role row and deliberately keeps Atlas access, because that row governs ' +
      'the REST surface too). Which row is inactive is not visible in this ' +
      'response',
    remedy: `re-enable it on the API Keys page, signed in, to reactivate both rows from one grant: ${EXTERNAL_ACCESS_PORTAL_URL}`,
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseState(body: unknown): ExternalAccessState {
  const record = (body ?? {}) as Record<string, unknown>;
  return {
    schemaVersion: text(record.schema_version),
    enabled: record.enabled === true,
    authorityKind: text(record.authority_kind),
    role: text(record.role),
    plan: text(record.plan),
    authorityKindsAgree: record.authority_kinds_agree === true,
  };
}

export interface ExternalAccessOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

/**
 * Read the current state. **Writes nothing**, which is what makes it safe to
 * call on load.
 *
 * That is not an assumption: the server's own test suite pins the property
 * that reading writes no authority, and that test is what licenses it.
 * Cited rather than trusted, because if that test ever goes the call site
 * here becomes a silent write.
 */
export async function readExternalAccess(
  options: ExternalAccessOptions,
): Promise<ExternalAccessState> {
  return parseState(await request(options, 'GET'));
}

/**
 * A refusal, carrying WHICH GATE said no rather than only that something did.
 *
 * Three gates stand in front of this route and their remedies are completely
 * different — read from the server implementation rather than inferred:
 *
 * ```
 * 401  the identity check           no usable credential was presented
 * 403  reason: outside_published_   the API-KEY CONTRACT gate: this operation
 *      contract / not_in_published_ is withheld from keys. Nothing to do with
 *      contract                     the account's MCP authority.
 * 403  reason: capability_not_in_   the SCOPE gate: the key is recognised and
 *      key_scopes                   this operation is outside its scopes.
 * 403  atlas_entitlement_*          the ENTITLEMENT gate, which runs BEFORE
 *                                   authorization and is a different object
 *                                   again.
 * ```
 *
 * Collapsing these into "forbidden" is the mistake this codebase has already
 * paid for once in `explainMcpRefusal`: a confident wrong cause sends a
 * developer to fix something that was never the problem. So the gate's own
 * `reason`/`code` is preserved verbatim and the caller decides what to say.
 */
export class ExternalAccessRefusal extends Error {
  constructor(
    readonly method: 'GET' | 'POST' | 'DELETE',
    readonly status: number,
    /** The server's structured `reason` or `error.code`, when it sent one. */
    readonly reason: string | undefined,
    /** The server's own sentence, for display only — never parsed to route. */
    readonly said: string | undefined,
  ) {
    super(
      `external access ${method} refused (HTTP ${status})` +
        (reason === undefined ? '' : `: ${reason}`),
    );
    this.name = 'ExternalAccessRefusal';
  }
}

/** The envelope is two shapes on this stack, so both are read. */
function refusalReason(body: unknown): { reason?: string; said?: string } {
  const record = (body ?? {}) as Record<string, unknown>;
  // `_refuse` sends a FLAT `error` string with a sibling `reason`; the
  // canonical `error_response` sends `error` as an OBJECT carrying `code`.
  // One function answers one condition in two shapes here, which is a
  // measured property of this server rather than a defensive guess.
  const envelope = (record.error ?? {}) as Record<string, unknown>;
  //
  // `detail` is deliberately NOT read as a reason. It is prose for a human,
  // and routing on prose is what `namesBothLanes` exists to avoid; it is
  // carried as the sentence instead.
  const reason = text(record.reason) || text(envelope.code);
  const said =
    text(record.detail) ||
    (typeof record.error === 'string' ? record.error : text(envelope.message));
  return {
    ...(reason === '' ? {} : { reason }),
    ...(said === '' ? {} : { said }),
  };
}

async function request(
  options: ExternalAccessOptions,
  method: 'GET' | 'POST' | 'DELETE',
): Promise<unknown> {
  const impl = options.fetchImpl ?? fetch;
  const response = await impl(`${options.baseUrl}${EXTERNAL_ACCESS_PATH}`, {
    method,
    headers: { ...authorizationHeaders(options.apiKey, 'api-key'), Accept: 'application/json' },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  // The body is read even on failure, because the refusal's `reason` is the
  // only thing that names the gate. A body that will not parse is absence of
  // a reason, not absence of a refusal.
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const { reason, said } = refusalReason(body);
    throw new ExternalAccessRefusal(method, response.status, reason, said);
  }
  return body;
}

/**
 * `POST` — grant durable MCP developer authority.
 *
 * ## 🔴 This is a WRITE, and the server argues in writing that it must be
 *
 * The server's implementation is explicit: the grant is *"an EXPLICIT
 * developer action, never a side effect of loading a page… granting it on page
 * load would hand out standing authority to people who never asked for an
 * external integration."* That is why {@link readExternalAccess} is the only
 * call any surface may make unprompted, and why every caller of this function
 * must have obtained consent first. The discovery gap is real, but closing it
 * by making the grant automatic is the change the author rejected.
 *
 * ## What "durable" does and does not mean
 *
 * A durable grant removes the **expiry**, not the checks: the MCP server
 * re-reads the key, the Atlas entitlement and the MCP registration and re-verifies
 * project membership on **every request**, with no cache in the path. So the
 * authority this hands out is standing but revocable, and
 * {@link revokeExternalAccess} takes effect on the next request rather than
 * after a propagation delay. Durable is not irrevocable.
 *
 * ## Trap 2, enforced rather than documented
 *
 * `POST` returns the five `GET` fields **plus `project_id`**, under the *same*
 * `schema_version` — verified against the server implementation, where
 * `project_id` is added after the state is read. A
 * missing `project_id` is therefore a contract violation and **throws**: a
 * grant object carrying `projectId: ''` would hand a consumer a project id
 * that is not one, which is worse than no answer.
 */
export async function enableExternalAccess(
  options: ExternalAccessOptions,
): Promise<ExternalAccessGrant> {
  const body = await request(options, 'POST');
  const state = parseState(body);
  const projectId = text((body as Record<string, unknown>).project_id);
  if (projectId === '') {
    throw new Error(
      `the grant succeeded but returned no project_id, which ${EXTERNAL_ACCESS_SCHEMA} ` +
        'requires on POST — treat the grant as unconfirmed and re-read the state',
    );
  }
  return { ...state, projectId };
}

/**
 * `DELETE` — revoke external MCP authority.
 *
 * Immediate, with no propagation step: the MCP server re-reads the role row on
 * every request, so deactivating it *is* the revocation.
 *
 * **Returns the `GET` shape, with no `project_id`** — read from the server
 * implementation rather than assumed symmetric with `POST`. The server's
 * disable handler returns the current state directly, without the extra
 * assignment the enable handler makes.
 *
 * ## 🔴 The state it leaves is `inactive`, not `not-provisioned`
 *
 * It deactivates the **role** row and deliberately leaves `atlas_api_access`
 * alone, because that row governs the REST surface too — clearing it would
 * switch off a developer's REST integration because they turned MCP off. So
 * after a revocation both rows still exist and still agree, and
 * {@link diagnoseExternalAccess} reports `inactive`. A caller that renders the
 * returned state must not describe it as "never granted".
 */
export async function revokeExternalAccess(
  options: ExternalAccessOptions,
): Promise<ExternalAccessState> {
  return parseState(await request(options, 'DELETE'));
}
