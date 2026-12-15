/**
 * `eventium reattach` — requirement 1, reattach to one exact execution.
 *
 * ## What makes this safe, structurally rather than carefully
 *
 * It reads `GET /v1/projects/{p}/sessions/{s}/requests/{r}/events`, whose
 * handler docstring states the property the requirement needs: *"Return one
 * exact request's persisted sequence without redispatching it."* A **GET**
 * cannot have create-if-absent semantics, so it cannot dispatch even when the
 * request id is wrong — where the POST alternative (re-posting the same
 * `client_request_id`) dispatches precisely then.
 *
 * ## EVIDENCE BOUNDARY
 *
 * Implemented against the service's source contract and exercised against
 * controlled fixtures. **No response from this route has been observed**: the
 * Atlas entitlement gate refuses every `/v1` surface for this credential. The
 * command is complete and unexercised against a live server, and those are
 * different claims.
 *
 * ## Three things it reports that a naive reader would miss
 *
 * An INCOMPLETE history is announced **before** the events, for the same
 * reason the fail-open replay warning is: a developer who reads the output
 * first has already concluded it is the whole execution. `ABSENT` is rendered
 * as "nothing recorded", never as "nothing ran". And `PRESENT` means the
 * server has not ended it, which is not a confirmation that work is moving.
 */

import { describeRecovery, parseHandle, recoverRequest } from '@eventium/agent-runtime';

import { flagBoolean, flagNumber, flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { requireApiKey } from '../context.js';
import { latestExecution } from '../execution-store.js';

export async function runReattach(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;

  let sessionId = flagString(args, 'session');
  let requestId = flagString(args, 'request');
  let projectId = flagString(args, 'project');
  let since = flagNumber(args, 'since');

  const handleText = flagString(args, 'handle');
  if (handleText !== undefined) {
    const parsed = parseHandle(handleText);
    if (!parsed.ok) {
      write(`${style.danger('That handle could not be read.')}\n`);
      write(`${style.dim(parsed.reason)}\n`);
      return 2;
    }
    sessionId = sessionId ?? parsed.handle.sessionId;
    requestId = requestId ?? parsed.handle.clientRequestId;
    projectId = projectId ?? parsed.handle.projectId;
  }

  // No ids given anywhere — fall back to the most recent remote execution this
  // machine persisted before dispatch. A crash between the POST and the first
  // event leaves exactly that handle, so `eventium reattach` with no arguments
  // recovers it rather than needing the id copied from output that may never
  // have printed. Explicit flags and --handle still win; this only fills gaps.
  if (
    (sessionId === undefined || sessionId.trim() === '') &&
    (requestId === undefined || requestId.trim() === '')
  ) {
    const latest = await latestExecution();
    if (latest) {
      sessionId = sessionId ?? latest.sessionId;
      requestId = requestId ?? latest.clientRequestId;
      projectId = projectId ?? latest.projectId;
    }
  }

  // A project is required by the route and is the field a handle may not
  // carry, so it falls back to configuration before being refused.
  projectId = projectId ?? (context.config.projectId || undefined);

  const missing: string[] = [];
  if (sessionId === undefined || sessionId.trim() === '') missing.push('--session');
  if (requestId === undefined || requestId.trim() === '') missing.push('--request');
  if (projectId === undefined || projectId.trim() === '') missing.push('--project');
  if (missing.length > 0) {
    write(`${style.danger(`Missing ${missing.join(', ')}.`)}\n`);
    write(
      style.dim(
        'Reattach addresses ONE exact execution, so it needs all three ids: the route is ' +
          '/v1/projects/{project}/sessions/{session}/requests/{request}/events and the server ' +
          'checks them against each other before any lookup.\n' +
          'Paste a handle with --handle "<text>" to supply them at once. A handle minted ' +
          'before projects were carried has no project in it; set one with ' +
          '`eventium config set projectId <id>` or pass --project.\n',
      ),
    );
    return 2;
  }

  // A VALUE FLAG GIVEN WITHOUT A VALUE IS NOT AN ABSENT FLAG.
  //
  // `readFlag` will not consume a value beginning with "-", so `--since -1`
  // leaves `since` set to `true` and reads the `-1` as another flag. Without
  // this the developer input is silently discarded and the command proceeds
  // as though no resume point was given -- the worst of the three possible
  // answers, because it looks like it worked.
  if (args.flags.get('since') === true) {
    write(`${style.danger('--since needs a value.')}\n`);
    write(
      style.dim(
        'A value beginning with "-" is not consumed as one, so a negative sequence is read ' +
          'as another flag. Sequences start at 1 and 0 means the beginning, so a negative ' +
          'resume point has no meaning here.\n',
      ),
    );
    return 2;
  }

  if (since !== undefined && (!Number.isInteger(since) || since < 0)) {
    // A usage error, distinct from the runtime's `unreadable`: the developer
    // typed this, and exit 2 is where typed-wrong lives.
    write(`${style.danger('--since must be a whole number of 0 or more.')}\n`);
    write(
      style.dim(
        'It is a SEQUENCE, not a cursor id. Request recovery pages on `after_sequence`, ' +
          'while `eventium events` resumes on a `Last-Event-ID` cursor — two different ' +
          'mechanisms, and a value from one is meaningless to the other.\n',
      ),
    );
    return 2;
  }

  const apiKey = await requireApiKey(context);
  const outcome = await recoverRequest(
    context.endpoint.baseUrl,
    apiKey,
    {
      projectId: projectId!.trim(),
      sessionId: sessionId!.trim(),
      requestId: requestId!.trim(),
    },
    {
      ...(since === undefined ? {} : { since }),
      ...(flagNumber(args, 'limit') === undefined ? {} : { limit: flagNumber(args, 'limit')! }),
    },
  );

  const said = describeRecovery(outcome);

  if (outcome.kind !== 'recovered') {
    // CALLED THROUGH THE OBJECT, not stored as a bare reference.
    //
    // This was `const paint = ... ? style.danger : style.warn`, which detaches
    // the method from its receiver — `danger(text)` is `this.wrap(RED, text)`,
    // so `this` was undefined and EVERY non-recovered outcome crashed with
    // "Cannot read properties of undefined (reading 'wrap')" instead of
    // reporting the refusal. Every refusal: entitlement, binding drift,
    // unreachable, unreadable. The runtime tests could not see it, because
    // they assert the outcome and the crash is in the rendering of it.
    const paint = (text: string): string =>
      said.severity === 'danger'
        ? style.danger(text)
        : said.severity === 'warn'
          ? style.warn(text)
          : style.dim(text);
    write(`${paint(said.headline)}\n`);
    if (said.detail !== undefined) write(`${style.dim(said.detail)}\n`);
    return said.exitCode;
  }

  // THE INCOMPLETENESS WARNING, BEFORE THE EVENTS. A history read as whole
  // when it is partial is the same failure as a short list shown as a
  // complete one, and the developer acts on what they read first.
  if (outcome.incomplete !== undefined) {
    write(`${style.warn('This is NOT the whole history.')} ${style.dim(outcome.incomplete)}\n\n`);
  }

  write(`${said.severity === 'warn' ? style.warn(said.headline) : style.dim(said.headline)}\n`);
  if (said.detail !== undefined && outcome.incomplete === undefined) {
    write(`${style.dim(said.detail)}\n`);
  }

  write('\n');
  for (const item of outcome.events) {
    write(
      `  ${style.dim(String(item.sequence).padStart(5))} ${style.bold(item.type)}` +
        `${item.source === undefined ? '' : style.dim(` [${item.source}]`)}\n`,
    );
  }

  const notes: string[] = [`${outcome.events.length} event(s) read`, `${outcome.pages} page(s)`];
  if (outcome.dropped > 0) {
    // Counted, never silent: a short history shown as a complete one is the
    // same failure as reading the wrong envelope key.
    notes.push(`${outcome.dropped} row(s) UNREADABLE and not shown`);
  }
  if (outcome.lastSequence > 0) notes.push(`server holds up to ${outcome.lastSequence}`);
  write(`\n${style.dim(notes.join(' · '))}\n`);

  if (outcome.events.length > 0 && outcome.incomplete !== undefined) {
    const last = outcome.events[outcome.events.length - 1]!.sequence;
    write(`\n${style.dim(`Continue from here with: --since ${last}`)}\n`);
  }

  if (flagBoolean(args, 'json') === true) {
    write(
      `${JSON.stringify({
        ok: true,
        state: outcome.state,
        events: outcome.events.length,
        lastSequence: outcome.lastSequence,
        terminalSequence: outcome.terminalSequence ?? null,
        dropped: outcome.dropped,
        incomplete: outcome.incomplete ?? null,
      })}\n`,
    );
  }
  return said.exitCode;
}
