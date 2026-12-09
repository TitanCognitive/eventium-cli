/**
 * `eventium approvals` — what is waiting on a human, for a session.
 *
 * ## Why this one works today when reattach does not
 *
 * `GET /v1/approvals` is in the **deployed** route table (`13c02c4`), so this
 * is the owner's requirement 5 — pending approval recovery — with a real
 * product path and no prerequisites. No discovery route, no `/v1` execution
 * transport, no new deploy.
 *
 * It needs a session id, and a transferable reattach handle carries one. That
 * is the cross-surface case the requirement is actually about: a developer
 * whose run started elsewhere pastes the handle here and learns what is
 * blocked on them, having never seen the `approval.required` stream event.
 *
 * ## It reads; it does not decide
 *
 * `POST /approvals/{id}/decision` exists and is deployed, and is deliberately
 * not wired. It is an authorization write behind
 * `_require_approval_decision_authority` with an interactive-authority setting.
 * Reading what is pending is the *recovery* half of the requirement; deciding
 * is a separate operation with its own authority, and a recovery command is the
 * wrong place to acquire it.
 */

import { fetchSessionApprovals, parseHandle } from '@eventium/agent-runtime';

import { flagBoolean, flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { requireApiKey } from '../context.js';

export async function runApprovals(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;

  // Either a bare session id or a whole handle, because the handle is what a
  // developer actually has in hand after copying it from another surface.
  const sessionFlag = flagString(args, 'session');
  const handleText = flagString(args, 'handle');

  let sessionId: string | undefined = sessionFlag;
  if (sessionId === undefined && handleText !== undefined) {
    const parsed = parseHandle(handleText);
    if (!parsed.ok) {
      write(`${style.danger('That handle could not be read.')}\n`);
      write(`${style.dim(parsed.reason)}\n`);
      return 2;
    }
    sessionId = parsed.handle.sessionId;
  }

  if (sessionId === undefined || sessionId.trim() === '') {
    write(`${style.danger('No session given.')}\n`);
    write(
      style.dim(
        'Approvals belong to a session. Pass --session <id>, or --handle with the text ' +
          'copied from the VS Code session picker.\n',
      ),
    );
    return 2;
  }

  const apiKey = await requireApiKey(context);
  const outcome = await fetchSessionApprovals(context.endpoint.baseUrl, apiKey, sessionId.trim());

  switch (outcome.kind) {
    case 'none':
      // An empty array at a 200 IS an answer, so this exits 0.
      write(`${style.dim('Nothing is waiting on a decision in this session.')}\n`);
      return 0;

    case 'unreadable':
      // NOT exit 0, and NOT phrased as "nothing pending". A body this client
      // could not read must never be indistinguishable from an empty list --
      // that is the defect that shipped in four SDKs, and here it would tell a
      // developer nothing is blocked when something may be.
      write(`${style.danger('The server answered, but this client could not read the response.')}\n`);
      write(`${style.dim(outcome.detail)}\n`);
      return 1;

    case 'session-required':
      write(`${style.danger('That session id was not accepted.')}\n`);
      write(`${style.dim(outcome.detail)}\n`);
      return 2;

    case 'authority-inconsistent':
      // The server states its own approval authority is inconsistent. Surfaced
      // as the integrity problem it is, never retried into a success.
      write(`${style.danger('The server reports its approval authority is inconsistent.')}\n`);
      write(
        `${style.dim(
          `${outcome.detail} This is the server declining to answer about its own state, ` +
            'not a transient failure. Do not retry; report it.',
        )}\n`,
      );
      return 1;

    case 'unauthenticated':
      write(`${style.danger('That credential was not accepted.')} ${style.dim(outcome.detail)}\n`);
      return 1;

    case 'entitlement':
      write(`${style.danger('This account lacks the entitlement for remote execution.')}\n`);
      write(`${style.dim(outcome.detail)}\n`);
      return 1;

    case 'forbidden':
      write(`${style.danger('Refused.')} ${style.dim(outcome.detail)}\n`);
      return 1;

    case 'not-served':
      write(
        `${style.warn('This deployment does not serve approval recovery.')} ` +
          `${style.dim(`HTTP ${outcome.status}.`)}\n`,
      );
      return 1;

    case 'method-not-allowed':
      // 🔴 NOT the `not-served` message above. `/v1` has no CORS catch-all, so
      // a 405 there means the route IS registered and refused the method — a
      // client or contract mismatch, not a missing feature. Saying "this
      // deployment does not serve it" would send someone to the deployment,
      // which is the one place the fault is not.
      write(
        `${style.danger('Approval recovery exists here but refused this method.')} ` +
          `${style.dim(`HTTP ${outcome.status}. The route is registered, so this is a client or contract mismatch; retrying will not help.`)}\n`,
      );
      return 1;

    case 'unreachable':
      write(
        `${style.danger('Could not reach the API')} after ${outcome.attempts} attempts. ` +
          `${style.dim(outcome.detail)}\n`,
      );
      return 75;

    case 'listed':
      break;
  }

  const waiting = outcome.approvals.filter((approval) => approval.awaitingDecision);
  const decided = outcome.approvals.filter((approval) => !approval.awaitingDecision);

  write(`\n${style.bold('Approvals')}  ${style.dim(sessionId.trim())}\n\n`);

  for (const approval of waiting) {
    write(
      `  ${style.warn('awaiting')}  ${style.bold(approval.approvalId.slice(0, 8))}  ` +
        `${approval.kind ?? style.dim('(no kind)')}  ${approval.title ?? ''}\n`,
    );
    if (approval.requestId !== undefined) {
      // The link back to the execution, so a developer can tell which run is
      // blocked rather than only that something is.
      write(`${style.dim(`            execution ${approval.requestId.slice(0, 8)}`)}\n`);
    }
    if (approval.nonconforming !== undefined) {
      write(`            ${style.warn('contract:')} ${style.dim(approval.nonconforming)}\n`);
    }
  }

  for (const approval of decided) {
    // Shown, because "it was already decided" is the answer to "why is my run
    // not moving" as often as a pending approval is.
    write(
      `  ${style.dim('decided ')}  ${style.dim(approval.approvalId.slice(0, 8))}  ` +
        `${style.dim(approval.status ?? '')}  ${style.dim(approval.decisionNote ?? '')}\n`,
    );
  }

  if (outcome.dropped > 0) {
    write(
      `\n${style.warn(`${outcome.dropped} approval row(s) could not be read`)} ` +
        `${style.dim('and are NOT shown. This list is incomplete.')}\n`,
    );
  }

  // Stated rather than implied by the absence of a decide option: this client
  // reads approvals and cannot answer them.
  if (waiting.length > 0) {
    write(
      `\n${style.dim(
        'Deciding an approval needs interactive authority and is not available from this client. ' +
          'Answer it in Apex or the web console.',
      )}\n`,
    );
  }
  return 0;
}
