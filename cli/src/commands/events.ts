/**
 * `eventium events` — replay a session's durable events from a cursor.
 *
 * ## Requirement 4, and why a GET is the whole safety argument
 *
 * The owner's requirement is "durable event replay and deduplication **without
 * starting duplicate execution**". `GET /v1/sessions/{id}/events` is deployed
 * and proxied, reads `Last-Event-ID`, and streams SSE.
 *
 * The "without starting duplicate execution" half is guaranteed by the
 * **method**: a GET cannot have create-if-absent semantics, so no replay can
 * dispatch. That is why this works from a client with no execution transport —
 * and it is the same structural property that makes session discovery safe.
 *
 * ## The hazard this command exists to surface
 *
 * The server's cursor **fails open**: an unknown `Last-Event-ID` returns the
 * entire history with no field saying so. A client that does not check presents
 * a screenful of already-seen output as progress. There is nothing to ask, so
 * it is inferred — if the first event is not beyond the cursor, the cursor was
 * ignored — and reported rather than corrected, because the events are real.
 * They are simply not new.
 */

import { isCursorId, replaySessionEvents, parseHandle } from '@eventium/agent-runtime';

import { flagBoolean, flagNumber, flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { requireApiKey } from '../context.js';

export async function runEvents(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;

  const sessionFlag = flagString(args, 'session');
  const handleText = flagString(args, 'handle');

  let sessionId: string | undefined = sessionFlag;
  // A handle carries both ids; this command needs the session one. Taking the
  // cursor from the handle too is what makes "carry on from where I was"
  // work across surfaces without anyone copying two values.
  let since = flagString(args, 'since');

  if (handleText !== undefined) {
    const parsed = parseHandle(handleText);
    if (!parsed.ok) {
      write(`${style.danger('That handle could not be read.')}\n`);
      write(`${style.dim(parsed.reason)}\n`);
      return 2;
    }
    sessionId = sessionId ?? parsed.handle.sessionId;
    // An explicit --since wins, because a developer naming one means it.
    since = since ?? parsed.handle.cursor;
  }

  if (sessionId === undefined || sessionId.trim() === '') {
    write(`${style.danger('No session given.')}\n`);
    write(
      style.dim(
        'Pass --session <id>, or --handle with the text copied from the VS Code session ' +
          'picker. With a handle, the cursor comes along too unless --since overrides it.\n',
      ),
    );
    return 2;
  }

  // VALIDATED HERE AS A USAGE ERROR, not left to the transport.
  //
  // The runtime also refuses a malformed cursor -- it must, since it is the
  // layer that would otherwise send one -- but it reports `unreadable`, which
  // this command maps to exit 1 meaning "the server's answer could not be
  // read". A cursor the developer typed wrong is a different fact and belongs
  // at exit 2, beside the malformed-handle refusal above. The harness caught
  // the two collapsed into one code.
  if (since !== undefined && since.trim() !== '' && !isCursorId(since.trim())) {
    write(`${style.danger('That --since cursor is not usable.')}\n`);
    write(
      style.dim(
        `${since} is not a cursor id (0 or a 1-19 digit integer). Sending it would be ` +
          'answered with the entire history and nothing saying the cursor was ignored.\n',
      ),
    );
    return 2;
  }

  const apiKey = await requireApiKey(context);
  const outcome = await replaySessionEvents(context.endpoint.baseUrl, apiKey, sessionId.trim(), {
    ...(since === undefined ? {} : { since }),
  });

  switch (outcome.kind) {
    case 'unreadable':
      write(`${style.danger('The event stream could not be read.')}\n`);
      write(`${style.dim(outcome.detail)}\n`);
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
        `${style.warn('This deployment does not serve session event replay.')} ` +
          `${style.dim(`HTTP ${outcome.status}.`)}\n`,
      );
      return 1;
    case 'unreachable':
      write(
        `${style.danger('Could not reach the event stream.')} ${style.dim(outcome.detail)}\n`,
      );
      return 75;
    case 'method-not-allowed':
      // 🔴 NOT the `not-served` message above: `/v1` has no CORS catch-all, so
      // a 405 there means the route IS registered and refused the method. A
      // client or contract mismatch, not a missing feature — and saying the
      // deployment lacks it would send someone to look in the wrong place.
      write(
        `${style.danger('Session event replay exists here but refused this method.')} ` +
          `${style.dim(`HTTP ${outcome.status}. The route is registered; retrying will not help.`)}\n`,
      );
      return 1;
    case 'replayed':
      break;
  }

  // THE FAIL-OPEN WARNING, printed BEFORE the events so it is not scrolled
  // past. A developer who reads the output first and the warning second has
  // already acted on the assumption that these are new.
  if (outcome.cursorIgnored !== undefined) {
    write(`\n${style.warn('These events are NOT new.')} ${style.dim(outcome.cursorIgnored)}\n`);
  }

  const limit = flagNumber(args, 'limit');
  const shown = limit === undefined ? outcome.events : outcome.events.slice(-limit);

  write('\n');
  for (const event of shown) {
    const id = event.id ?? style.dim('(no id)');
    const name = event.event ?? 'message';
    write(`  ${style.dim(String(id).padEnd(8))} ${style.bold(name)}  ${event.data}\n`);
  }

  // Counted, never silent. Each of these is a fact about the stream that a
  // developer debugging a stalled session needs.
  const notes: string[] = [];
  if (outcome.duplicates > 0) notes.push(`${outcome.duplicates} duplicate(s) dropped`);
  if (outcome.outOfOrder > 0) {
    // Reported loudly: the server orders its durable history, so this means
    // something upstream is wrong.
    notes.push(`${outcome.outOfOrder} OUT OF ORDER`);
  }
  if (outcome.unusableIds > 0) {
    notes.push(`${outcome.unusableIds} without an id (cannot be deduplicated)`);
  }
  if (shown.length !== outcome.events.length) {
    notes.push(`showing the last ${shown.length} of ${outcome.events.length}`);
  }
  if (notes.length > 0) write(`\n${style.dim(notes.join(' · '))}\n`);

  // A SNAPSHOT, SAID SO, because the opposite is the natural assumption.
  //
  // Measured in the handler rather than assumed: `get_session_events` is a
  // `fetchall()` returning a finite list, and the StreamingResponse iterates
  // that list and closes. So this replays durable history and ENDS -- it does
  // not follow a running execution. A developer watching a live session would
  // otherwise reasonably read a quiet exit as "nothing more is happening",
  // which is the same reassuring-half error as rendering ABSENT as "idle".
  write(
    `\n${style.dim(
      'This is a point-in-time replay, not a live feed: the server closes the ' +
        'stream after the durable history. Re-run to see anything newer.',
    )}\n`,
  );

  if (outcome.lastId !== undefined) {
    // The cursor for next time, printed so continuing is a copy rather than a
    // guess.
    write(`\n${style.dim(`Continue from here with: --since ${outcome.lastId}`)}\n`);
  }

  if (flagBoolean(args, 'json') === true) {
    write(`${JSON.stringify({ ok: true, lastId: outcome.lastId ?? null, count: outcome.events.length })}\n`);
  }
  return 0;
}
