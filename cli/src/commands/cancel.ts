/**
 * `eventium cancel` — stop a remote execution, explicitly.
 *
 * ## Why this is the explicit half of requirement 6
 *
 * The owner's requirement is that **explicit cancellation be distinguished from
 * transport disconnection.** Those are now two different things in two places:
 *
 * * dropping the transport no longer ends the work (Apex Option A), and the
 *   local loop reports a disconnect as `error` rather than `cancelled`;
 * * this command is the explicit one, and it says so in the result.
 *
 * `POST /v1/requests/{id}/cancel` is in the deployed route table, and a
 * transferable handle carries the `request_id` — so this works today, with no
 * discovery route and no `/v1` execution transport.
 *
 * ## It is the ONE write this client makes on /v1
 *
 * Acceptable because it creates nothing — there is no create-if-absent path on
 * a cancel — and because `_bound_request` is lookup-plus-authorize, so a caller
 * can only cancel an execution they already hold. Declared as such in the
 * `/v1` method guard, which refuses a POST that does not state it.
 *
 * ## Two things it refuses to overclaim
 *
 * A replay answers `cancelled` identically to a first cancellation, so this
 * command never says *it* stopped the work. And `completed` means the execution
 * had already finished successfully — **nothing was cancelled** — which is
 * reported as such rather than as a success, because the reassuring reading is
 * the one to distrust.
 */

import { cancelRequest, describeCancelOutcome, parseHandle } from '@eventium/agent-runtime';

import { flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { requireApiKey } from '../context.js';

export async function runCancel(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;

  // A bare request id, or the whole handle — which is what a developer has in
  // hand after copying it from another surface.
  const requestFlag = flagString(args, 'request');
  const handleText = flagString(args, 'handle');

  let requestId: string | undefined = requestFlag;
  if (requestId === undefined && handleText !== undefined) {
    const parsed = parseHandle(handleText);
    if (!parsed.ok) {
      write(`${style.danger('That handle could not be read.')}\n`);
      write(`${style.dim(parsed.reason)}\n`);
      return 2;
    }
    requestId = parsed.handle.clientRequestId;
  }

  if (requestId === undefined || requestId.trim() === '') {
    write(`${style.danger('No execution given.')}\n`);
    write(
      style.dim(
        'Pass --request <id>, or --handle with the text copied from the VS Code session ' +
          'picker. Cancelling needs the execution id, which is what the handle carries.\n',
      ),
    );
    return 2;
  }

  const apiKey = await requireApiKey(context);
  const outcome = await cancelRequest(context.endpoint.baseUrl, apiKey, requestId.trim());
  const verdict = describeCancelOutcome(outcome);

  const headline =
    verdict.severity === 'danger'
      ? style.danger(verdict.headline)
      : verdict.severity === 'warn'
        ? style.warn(verdict.headline)
        : style.ok(verdict.headline);
  write(`\n${headline}\n`);
  if (verdict.detail !== undefined) write(`${style.dim(verdict.detail)}\n`);

  // Named explicitly on success, because the distinction the requirement is
  // about is invisible in the result otherwise: this was a cancellation, not a
  // dropped connection.
  if (outcome.kind === 'cancelled') {
    write(
      `${style.dim(
        'This was an EXPLICIT cancellation. Losing the connection does not do this — ' +
          'a disconnected execution keeps running and can be reattached.',
      )}\n`,
    );
  }
  return verdict.exitCode;
}
