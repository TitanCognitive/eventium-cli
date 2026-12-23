/**
 * `eventium feedback good|poor [--turn N] [--note "…"]`
 *
 * The CLI's half of a control I first declined to build. The panel had
 * thumbs that set a CSS class and nothing else, and I argued a terminal
 * should not imitate a button wired to nowhere — which was right about the
 * control and wrong about the remedy, because the same objection applied
 * to the thumbs already shipped.
 *
 * Both now write to the session's audit trail, which persists and already
 * has a viewer on each surface. `eventium feedback poor --note "invented a
 * flag"` is readable later by the person who wrote it, which is what makes
 * it a record rather than a gesture.
 *
 * It is NOT sent anywhere, and the command says so on every run rather
 * than in a document nobody opens.
 */

import {
  FileAuditSink,
  SessionStore,
  isFeedbackRating,
  lastModelTurnOfRequest,
  recordFeedback,
  sessionRequests,
} from '@eventium/agent-runtime';

import { flagNumber, flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';

export async function runFeedback(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write, glyphs } = context;

  const rating = (args.positionals[0] ?? '').toLowerCase();
  if (!isFeedbackRating(rating)) {
    write(
      `${style.danger('A rating is required.')} eventium feedback good|poor [--turn N] [--note "…"]\n`,
    );
    return 2;
  }

  const store = new SessionStore();
  const requested = flagString(args, 'session');
  const resolved = requested
    ? await store.resolveId(context.workspaceRoot, requested)
    : (await store.latest(context.workspaceRoot))?.id;

  if (!resolved) {
    write(
      `${style.danger(
        requested
          ? `No session in this repository starts with ‘${requested}’.`
          : 'There are no sessions in this repository yet.',
      )}\n`,
    );
    return 1;
  }

  const checkpoint = await store.load(context.workspaceRoot, resolved);
  if (!checkpoint) {
    write(`${style.danger(`Session ${resolved.slice(0, 8)} has no checkpoint.`)}\n`);
    return 1;
  }

  // `--turn N` is the Nth REQUEST, the count `sessions --fork --at` uses,
  // because that is what a person means by "my third question". It used to
  // be the model-call counter, so after a request that used a tool it rated a
  // different step (measured 2026-12-23). The LAST request by default, which
  // is the answer someone has just read. A request beyond the session is
  // refused rather than recorded against one that does not exist.
  const requests = sessionRequests(checkpoint.messages);
  const request = flagNumber(args, 'turn') ?? requests.length;
  if (!Number.isInteger(request) || request < 1 || request > requests.length) {
    write(
      `${style.danger(
        requests.length === 0
          ? 'This session has no requests to rate yet.'
          : `Request ${request} is not in this session; it has ${requests.length}.`,
      )}\n`,
    );
    return 2;
  }
  const turn = lastModelTurnOfRequest(checkpoint.messages, request);
  if (turn === null) {
    write(`${style.danger(`Request ${request} has no answer to rate.`)}\n`);
    return 2;
  }

  // (sessionId, filePath) — that order, read off the constructor rather
  // than assumed from how the call site reads.
  //
  // Reversed, this does not fail: `FileAuditSink` happily opens a write
  // stream at a path that is actually a session id, so the command wrote a
  // file named `59d0d57a-…` into the developer's WORKING DIRECTORY and
  // reported success. Two wrong strings of the same type, and the only
  // symptom was a record that could not be found afterwards.
  const audit = new FileAuditSink(resolved, store.auditPath(context.workspaceRoot, resolved));
  try {
    const written = recordFeedback(audit, {
      turn,
      exchange: request,
      rating,
      ...(flagString(args, 'note') === undefined ? {} : { note: flagString(args, 'note')! }),
    });

    // The RECORDED value, not the requested one. They differ when a note is
    // truncated, and echoing the input would hide that.
    write(
      `${style.ok(glyphs.check)} Request ${written.exchange ?? request} marked ${style.bold(written.rating)}` +
        `${written.note ? ` — ${written.note}` : ''}.\n`,
    );
    write(
      style.dim(
        // Points at `/audit` INSIDE an interactive session, which is the
        // command that exists. The first draft said `eventium audit`, which
        // does not — telling someone to run a command that is not there is
        // worse than saying nothing.
        `  Recorded in this session's activity trail. Nothing is sent anywhere; ` +
          `read it back with ‘/audit’ inside ‘eventium resume’.\n`,
      ),
    );
    return 0;
  } finally {
    await audit.close();
  }
}
