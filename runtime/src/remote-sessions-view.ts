/**
 * What to SAY about a remote session, shared by every surface.
 *
 * ## Why this is in the runtime and not in each client
 *
 * `collections.ts` established the split and it applies here: the
 * classification lives in one place and the rendering stays per-surface,
 * because a terminal row and a QuickPick item are genuinely different. What
 * must NOT be per-surface is the WORDING, and that is the whole reason this
 * module exists rather than a second copy in the extension.
 *
 * Two wording rules are load-bearing and both were defects before they were
 * rules:
 *
 * * **`ABSENT` renders "not attached"** — never "no execution", "nothing ran"
 *   or "idle". A request with zero durable events is excluded from the
 *   discovery join on both backend paths, so `ABSENT` covers *both* "no request
 *   ever existed" and "one registered and died before persisting anything". One
 *   wording describes the client's relationship to an execution, which is
 *   knowable; the others describe the execution's history, which is not. This
 *   is a published rendering obligation in the `/v1` discovery contract.
 * * **A terminal row renders "ended", not "completed"** — the document carries
 *   no `error` field, so `TERMINAL` with `cancelled: false` is "completed OR
 *   failed". Anything implying success would be an invented one.
 *
 * A second implementation per surface is how one of those gets re-added by
 * someone who only read the other file.
 */

import type { DiscoveredSession } from './project-sessions.js';
import type { ProjectSessionsOutcome } from './project-sessions.js';

/** How prominent a message is, mapped to each surface's own vocabulary. */
export type ViewSeverity = 'dim' | 'warn' | 'danger';

export interface OutcomeVerdict {
  /**
   * Process exit code for a CLI; also the yes/no a GUI needs for "did this
   * work". `0` ONLY for outcomes that are genuinely answers.
   */
  readonly exitCode: number;
  readonly severity: ViewSeverity;
  readonly headline: string;
  readonly detail?: string;
}

/**
 * What to say and what to exit with, for every outcome that is not a list.
 *
 * PURE ON PURPOSE. The exit code attached to each outcome is policy, not
 * rendering, and policy inside a write-interleaved switch is policy no test
 * reaches.
 */
export function describeRemoteOutcome(
  outcome: Exclude<ProjectSessionsOutcome, { kind: 'listed' }>,
): OutcomeVerdict {
  switch (outcome.kind) {
    case 'none':
      // A 200 that genuinely carried `sessions: []`. An authorized project
      // with nothing in it is a successful answer, so this exits 0.
      return { exitCode: 0, severity: 'dim', headline: 'No sessions in this project.' };

    case 'unreadable':
      // A 200 this client could not read, and deliberately NOT exit 0.
      // `none` and `unreadable` both arrive as an empty list and only one is
      // an answer; a script reading the exit code alone would otherwise treat
      // "I could not read the response" as "there is nothing there".
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'The server answered, but this client could not read the response.',
        detail:
          `${outcome.detail} This is NOT the same as an empty project, and is not reported as ` +
          'one. If the API has changed shape, this client needs updating.',
      };

    case 'not-served':
      // Exit 1 and NOT 75: EX_TEMPFAIL means retryable, and no amount of
      // retrying makes a deployment serve a path it does not carry.
      return {
        exitCode: 1,
        severity: 'warn',
        headline: 'This deployment does not serve remote session discovery yet.',
        detail:
          `HTTP ${outcome.status}. The route is registered in a candidate route table and is ` +
          'absent from the deployed API, so there is nothing to configure and nothing to ' +
          'retry. Local sessions still work.',
      };

    case 'method-not-allowed':
      // 🔴 NOT `not-served`. On `/v1` a 405 means the route IS registered and
      // refused the METHOD, so the fault is on this side -- a client calling
      // the wrong verb, or a contract that moved. Reporting it as an absent
      // route would send the developer to look at the deployment, which is
      // the one place the answer is not.
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'Remote session discovery exists here but refused this method.',
        detail:
          `HTTP ${outcome.status}. The route IS registered -- which also means the ` +
          '"absent from the deployed API" reading above does not apply. Either this ' +
          'client is using the wrong verb or the contract moved; retrying will not help.',
      };

    case 'unauthenticated':
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'That credential was not accepted.',
        detail: `${outcome.detail} — check it with 'eventium doctor'.`,
      };

    case 'entitlement':
      // An account grant, not a key problem, so the message must not send
      // anyone to rotate a credential that is working correctly.
      return {
        exitCode: 1,
        severity: 'danger',
        headline: 'This account lacks the entitlement for remote execution.',
        detail: outcome.detail,
      };

    case 'forbidden':
      return { exitCode: 1, severity: 'danger', headline: 'Refused.', detail: outcome.detail };

    case 'unreachable':
      // Retryable, and reported WITH the attempt count: "tried three times"
      // and "tried once" are different claims about this platform, whose
      // shared edge proxy returns intermittent 502s under load.
      return {
        exitCode: 75,
        severity: 'danger',
        headline: `Could not reach the API after ${outcome.attempts} attempts.`,
        detail: outcome.detail,
      };
  }
}

export interface ExecutionLabel {
  /** The word a developer reads. Shared across surfaces deliberately. */
  readonly word: string;
  readonly severity: ViewSeverity;
  /** Whether this session can be reattached to, i.e. carries a request id. */
  readonly reattachable: boolean;
  /** Extra facts worth showing beside the word, already worded. */
  readonly notes: readonly string[];
}

/**
 * The one place a session's state becomes words.
 *
 * All six of the required statuses are covered. `completed` renders **`ended`**
 * and never green, because a discovery row cannot say whether the work
 * succeeded.
 */
export function executionLabel(session: DiscoveredSession): ExecutionLabel {
  const notes: string[] = [];
  if (session.outcomeUnknown) {
    // Stated per row, because "ended" must not be read as "succeeded".
    notes.push('outcome not stated');
  }
  if (session.pendingApprovalId !== undefined) {
    notes.push(`approval ${session.pendingApprovalId.slice(0, 8)}`);
  }
  if (session.nonconforming !== undefined) {
    // Tolerated AND reported. A violation is never normalised into a row that
    // looks plausible.
    notes.push(`contract: ${session.nonconforming}`);
  }

  const reattachable = session.handle !== undefined;

  switch (session.status) {
    case 'running':
      // THE CAVEAT A DEVELOPER CAN ACTUALLY SEE.
      //
      // `running` means "the server has not ended this", NOT "work is in
      // progress". Apex performs no startup reconciliation of requests, so a
      // request orphaned by a broker restart stays PRESENT with no
      // terminal_sequence forever and classifies here.
      //
      // That caveat was already pinned by a test against this package's
      // source -- which protects it from being deleted and shows it to nobody.
      // A developer reading `running` waits, or reattaches, and a test
      // asserting a comment exists does not reach them. Exactly the same
      // correction as `disconnected`: render what the report ESTABLISHES
      // rather than the reading it invites.
      //
      // The word itself is unchanged, because the six statuses are a published
      // vocabulary and renaming one to carry a caveat would break the
      // contract to document a gap. The note is the mechanism for a fact worth
      // showing beside the word, and both surfaces already render notes.
      //
      // WHEN THE SERVER-SIDE STARTUP SWEEP LANDS, this note and the comment above it
      // are deleted together. `request-state.test.ts` is what brings someone
      // back to do it deliberately; this is the second site that sweep must
      // cover, and it is named there so the fix does not land in one place and
      // not its neighbour.
      return {
        word: 'running',
        severity: 'warn',
        reattachable,
        notes: [...notes, 'not ended by the server; not proof work is progressing'],
      };
    case 'awaiting-approval':
      return { word: 'awaiting approval', severity: 'warn', reattachable, notes };
    case 'reconnecting':
      return { word: 'reconnecting', severity: 'warn', reattachable, notes };
    case 'disconnected':
      // THE PUBLISHED RENDERING OBLIGATION. Never "no execution", "nothing
      // ran" or "idle": ABSENT cannot establish the execution's history, only
      // this client's relationship to it.
      return { word: 'not attached', severity: 'dim', reattachable, notes };
    case 'failed':
      return { word: 'failed', severity: 'danger', reattachable, notes };
    case 'completed':
      return session.ending === 'cancelled'
        ? { word: 'cancelled', severity: 'warn', reattachable, notes }
        : { word: 'ended', severity: 'dim', reattachable, notes };
    default:
      return { word: String(session.status), severity: 'dim', reattachable, notes };
  }
}
