/**
 * `eventium sessions` — what is resumable here, and what is resumable ANYWHERE.
 *
 * ## Why `--remote` exists, and why it could not be solved locally
 *
 * The local list is keyed on `context.workspaceRoot`: `SessionStore` resolves a
 * session directory from a **sha256 of the local workspace path.** That is the
 * right key for local work and it makes cross-surface continuity structurally
 * impossible — Apex has no local path at all, and a VS Code window opened at a
 * different root hashes to a different store. So a developer who starts a run
 * in Apex, or in a different checkout, cannot see it here however the local
 * listing is widened.
 *
 * `--remote` reads the server's own answer:
 * `GET /v1/projects/{project_id}/sessions`. **This consumes a server-side fix;
 * it does not invent a client-side lifecycle** — the design forbids a
 * second execution lifecycle in the client, so nothing here caches, re-derives
 * or persists execution state. It prints what the server said.
 *
 * ## It is a READ, and that is a safety property
 *
 * Reconnect is a POST of the same `client_request_id`: the server tails an id
 * it already holds but **registers and dispatches** one it has never seen. So
 * this read is how a client learns whether reattaching is safe — a precondition
 * of reattach rather than a convenience, which is why a row shows WHETHER a
 * handle exists instead of offering to reconnect blindly.
 *
 * ## Availability, stated so nobody reads a failure as their own fault
 *
 * The route may be registered in the service's route table and **absent from
 * the deployed build**, in which case `--remote` answers `not-served`. That outcome
 * is rendered as the deploy gap it is, never as a credential or configuration
 * error.
 */

import {
  describeRemoteOutcome,
  executionLabel,
  fetchProjectSessions,
  formatHandle,
  parseHandle,
  SessionStore,
  sessionRequests,
  type DiscoveredSession,
} from '@eventium/agent-runtime';

import { flagBoolean, flagNumber, flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { requireApiKey } from '../context.js';
import { truncate } from '../ui/terminal.js';

export async function runSessions(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const store = new SessionStore();

  const handleText = flagString(args, 'handle');
  if (handleText !== undefined) {
    return inspectHandle(context, handleText, flagBoolean(args, 'json') === true);
  }

  if (flagBoolean(args, 'remote')) return remoteSessions(context);

  const forkOf = flagString(args, 'fork');
  if (forkOf !== undefined) return forkSession(context, store, forkOf, args);

  const renameOf = flagString(args, 'rename');
  if (renameOf !== undefined) return renameSession(context, store, renameOf, args);

  const deleteOf = flagString(args, 'delete');
  if (deleteOf !== undefined) return deleteSession(context, store, deleteOf, args);

  const limit = flagNumber(args, 'limit') ?? 15;
  const sessions = await store.list(context.workspaceRoot, limit);

  if (sessions.length === 0) {
    write(`${style.dim('No sessions for this repository yet.')}\n`);
    return 0;
  }

  write('\n');
  for (const session of sessions) {
    const when = session.updatedAt.slice(0, 16).replace('T', ' ');
    const status =
      session.status === 'complete'
        ? style.dim('done')
        : session.status === 'cancelled'
          ? style.warn('stopped')
          : session.status === 'error'
            ? style.danger('error')
            : style.accent('active');

    write(
      `  ${style.bold(session.id.slice(0, 8))}  ${style.dim(when)}  ${status.padEnd(16)}  ` +
        `${style.dim(`${session.turns}t`)}  ${truncate(session.title, context.width - 46)}\n`,
    );
  }
  write(
    `\n${style.dim('Resume one with: eventium resume <id>')}` +
      `${style.dim('  ·  branch one with: eventium sessions --fork <id> --at <request>')}\n`,
  );
  // Named here because the limitation is otherwise invisible: this list is
  // scoped to THIS checkout by construction, so a developer whose run started
  // in Apex would conclude it was lost.
  write(
    `${style.dim('This list is scoped to this repository. For runs started on another surface: ')}` +
      `${style.dim('eventium sessions --remote')}\n`,
  );
  return 0;
}

/**
 * One row's status word, styled.
 *
 * THE WORDING IS NOT CHOSEN HERE. {@link executionLabel} in the runtime owns
 * it so that this surface and the VS Code one cannot disagree -- and
 * specifically so the published rendering obligation for `ABSENT` ("not
 * attached", never "no execution" / "nothing ran" / "idle") holds on both by
 * construction rather than by each author remembering it. This function maps a
 * severity to a colour and nothing else.
 */
export function statusWord(session: DiscoveredSession, style: Context['style']): string {
  const label = executionLabel(session);
  switch (label.severity) {
    case 'danger':
      return style.danger(label.word);
    case 'warn':
      return style.warn(label.word);
    default:
      return style.dim(label.word);
  }
}

/**
 * `eventium sessions --remote` -- the sessions the SERVER knows about.
 *
 * Every outcome is named. A refusal is never printed as an empty list and an
 * empty list is never printed as a refusal: "this project has no sessions" and
 * "this credential cannot see them" are different facts, and only one of them
 * is ever earned.
 */
async function remoteSessions(context: Context): Promise<number> {
  const { style, write } = context;

  // NO NEW FLAG. `--project-id` is already a registered global value flag and
  // `main.ts` folds it into `config.projectId` before the context is built, so
  // reading `config.projectId` here covers both the flag and the config file.
  //
  // The first version read a `--project` flag of its own. The parser's own guard
  // caught it -- `flagString` on an UNREGISTERED flag means `--project abc`
  // parses `abc` as a POSITIONAL and the value silently vanishes. But the
  // deeper problem was the one the registration error exposed: a second
  // spelling for one concept, which is the same defect the server's
  // `last_event_sequence` field was withdrawn for. One concept, one spelling.
  const projectId = context.config.projectId;
  if (projectId === undefined || projectId.trim() === '') {
    write(`${style.danger('No project selected.')}\n`);
    write(
      style.dim(
        'Remote sessions belong to a project. Pass --project-id <id>, or set one with ' +
          "'eventium config set projectId <id>'. List them with 'eventium projects'.\n",
      ),
    );
    return 2;
  }

  const apiKey = await requireApiKey(context);
  write(`\n${style.bold('Remote sessions')}  ${style.dim(context.endpoint.baseUrl)}\n`);
  write(`${style.dim(`project ${projectId}`)}\n\n`);

  const outcome = await fetchProjectSessions(context.endpoint.baseUrl, apiKey, projectId.trim());

  if (outcome.kind !== 'listed') {
    const verdict = describeRemoteOutcome(outcome);
    const headline =
      verdict.severity === 'danger'
        ? style.danger(verdict.headline)
        : verdict.severity === 'warn'
          ? style.warn(verdict.headline)
          : style.dim(verdict.headline);
    write(`${headline}\n`);
    if (verdict.detail !== undefined) write(`${style.dim(verdict.detail)}\n`);
    // SURFACE-SPECIFIC HINT, appended here rather than carried in the shared
    // verdict. `--remote` is a CLI flag and means nothing in the extension, so
    // putting it in the runtime would have made one surface's message wrong on
    // the other -- the same drift the shared module exists to prevent, arriving
    // from the opposite direction.
    if (outcome.kind === 'not-served') {
      write(`${style.dim("Run 'eventium sessions' without --remote for local sessions.")}\n`);
    }
    return verdict.exitCode;
  }

  for (const session of outcome.sessions) {
    const parts = [
      `  ${style.bold(session.sessionId.slice(0, 8))}`,
      statusWord(session, style).padEnd(20),
    ];
    // The handle is what makes a session reattachable, and its ABSENCE is the
    // load-bearing half: no request id means a POST would dispatch new work.
    parts.push(session.handle ? style.dim(`@${session.handle.cursor ?? '0'}`) : style.dim('--'));
    if (session.outcomeUnknown) {
      // Stated per row, because `ended` must not be read as `succeeded`.
      parts.push(style.dim('outcome not stated'));
    }
    if (session.pendingApprovalId) {
      parts.push(style.warn(`approval ${session.pendingApprovalId.slice(0, 8)}`));
    }
    write(`${parts.join('  ')}\n`);
    if (session.nonconforming) {
      // Tolerated AND reported. A violation is never normalised into a row
      // that looks plausible.
      write(
        `      ${style.warn('contract:')} ` +
          `${style.dim(truncate(session.nonconforming, Math.max(20, context.width - 20)))}\n`,
      );
    }
  }

  if (outcome.dropped > 0) {
    // Counted, never silently skipped: a short list presented as a complete
    // one is the same failure as reading the wrong envelope key.
    write(
      `\n${style.warn(`${outcome.dropped} row(s) could not be read`)} ` +
        `${style.dim('and are NOT shown. This list is incomplete.')}\n`,
    );
  }
  if (outcome.hasMore) {
    write(
      `\n${style.warn('More sessions exist than are shown.')} ` +
        `${style.dim('The server paged this answer.')}\n`,
    );
  }
  return 0;
}

/**
 * Branch a session at a turn.
 *
 * The parent is never modified, so this is safe to try: a developer who forks
 * and regrets it has lost nothing. The new session is a sibling, not a
 * replacement.
 */
async function forkSession(
  context: Context,
  store: SessionStore,
  reference: string,
  args: ParsedArgs,
): Promise<number> {
  const { style, write } = context;

  const resolved = await store.resolveId(context.workspaceRoot, reference);
  if (resolved === null) {
    write(`${style.danger('No session matches')} ${style.bold(reference)}\n`);
    write(style.dim('Run ‘eventium sessions’ to see what exists for this repository.\n'));
    return 1;
  }

  const source = await store.load(context.workspaceRoot, resolved);
  if (source === null) {
    write(`${style.danger('That session could not be read.')}\n`);
    return 1;
  }

  // Default to one turn before the end, because forking at the LAST turn
  // produces a copy rather than a branch — which is almost never what someone
  // asking to fork wants, and is confusing when it silently happens.
  //
  // `--at` counts REQUESTS, which is what `fork` keeps. A session's `turns`
  // counts model calls (a request that uses a tool is several), and taking
  // the default from it kept later requests in the branch (measured
  // 2026-12-23).
  const requests = sessionRequests(source.messages).length;
  const requested = flagNumber(args, 'at');
  const atTurn = requested ?? Math.max(0, requests - 1);

  if (requested !== undefined && requested > requests) {
    write(
      `${style.danger(`That session has ${requests} request${requests === 1 ? '' : 's'}.`)} ` +
        `${style.dim(`--at ${requested} is past the end.`)}\n`,
    );
    return 2;
  }

  let forked;
  try {
    forked = await store.fork(context.workspaceRoot, resolved, atTurn);
  } catch (error) {
    write(`${style.danger('Could not fork')} ${error instanceof Error ? error.message : ''}\n`);
    return 2;
  }
  if (forked === null) {
    write(`${style.danger('That session could not be forked.')}\n`);
    return 1;
  }

  write(
    `${style.ok(context.glyphs.check)} Branched ${style.bold(resolved.slice(0, 8))} ` +
      `after request ${atTurn} → ${style.bold(forked.meta.id.slice(0, 8))}\n`,
  );
  // Said explicitly, because "branched" could reasonably be read as having
  // moved or truncated the original.
  write(style.dim(`  ${style.bold(resolved.slice(0, 8))} is unchanged.\n`));
  write(style.dim(`  Continue the branch with: eventium resume ${forked.meta.id.slice(0, 8)}\n`));
  return 0;
}

/**
 * `eventium sessions --rename <id> --title "..."`.
 *
 * Titles are derived from the first instruction, so they are often a
 * fragment of a sentence that made sense at the time.
 */
async function renameSession(
  context: Context,
  store: SessionStore,
  idOrPrefix: string,
  args: ParsedArgs,
): Promise<number> {
  const { style, write } = context;
  const title = flagString(args, 'title');
  if (title === undefined || title.trim() === '') {
    write(`${style.danger('A title is required.')} eventium sessions --rename <id> --title "..."\n`);
    return 2;
  }

  const resolved = await store.resolveId(context.workspaceRoot, idOrPrefix);
  if (!resolved) {
    write(`${style.danger(`No session in this repository starts with \u2018${idOrPrefix}\u2019.`)}\n`);
    return 1;
  }

  if (!(await store.rename(context.workspaceRoot, resolved, title))) {
    write(`${style.danger('That session could not be renamed.')}\n`);
    return 1;
  }
  write(`${style.ok(context.glyphs.check)} Renamed ${resolved.slice(0, 8)} to \u201c${title.trim()}\u201d.\n`);
  return 0;
}

/**
 * `eventium sessions --delete <id> [--yes]`.
 *
 * Irreversible: the directory holds the conversation, the audit trail and
 * the undo baselines.
 */
async function deleteSession(
  context: Context,
  store: SessionStore,
  idOrPrefix: string,
  args: ParsedArgs,
): Promise<number> {
  const { style, write } = context;

  const resolved = await store.resolveId(context.workspaceRoot, idOrPrefix);
  if (!resolved) {
    write(`${style.danger(`No session in this repository starts with \u2018${idOrPrefix}\u2019.`)}\n`);
    return 1;
  }

  // NAMED, not just identified. Confirming the deletion of a bare id prefix is
  // not consent to deleting anything in particular.
  const listed = await store.list(context.workspaceRoot, 500);
  const meta = listed.find((entry) => entry.id === resolved);
  const describe = meta
    ? `\u201c${meta.title || 'untitled'}\u201d (${meta.turns} turns, updated ${meta.updatedAt.slice(0, 16).replace('T', ' ')})`
    : resolved.slice(0, 8);

  const hasBaselines = await store.hasUndoBaselines(context.workspaceRoot, resolved);

  if (flagBoolean(args, 'yes') !== true) {
    write(`\n${style.bold('Delete')} ${describe}\n`);
    write(style.dim('  The conversation, its audit trail and its undo baselines go with it.\n'));
    if (hasBaselines) {
      // The consequence someone would not think of while deleting
      // something they believe is finished.
      write(
        style.warn(
          `  ${context.glyphs.warn} This session can still undo its file changes. Deleting it ` +
            'makes those edits permanent.\n',
        ),
      );
    }
    const confirmed = await context.prompter.confirm('  Delete it?');
    if (!confirmed) {
      write(`${style.dim('Left alone.')}\n`);
      return 0;
    }
  }

  if (!(await store.delete(context.workspaceRoot, resolved))) {
    write(`${style.danger('That session could not be deleted.')}\n`);
    return 1;
  }
  write(`${style.ok(context.glyphs.check)} Deleted ${describe}.\n`);
  return 0;
}


/**
 * `eventium sessions --handle "<text>"` — read a handle carried from elsewhere.
 *
 * ## The gap this closes
 *
 * The VS Code picker copies a reattach handle to the clipboard. Until this
 * existed there was nothing that could consume it: a format with one producer
 * and no parser is a string, not an interchange format, and cross-surface
 * continuity was a claim with no exercisable path.
 *
 * ## It validates and reports; it does not reattach
 *
 * Deliberately. An unknown `client_request_id` makes the reconnect POST
 * **dispatch a fresh execution** rather than tail, and this client has no `/v1`
 * execution transport to tail with. So the useful thing it CAN do today is tell
 * a developer whether the thing they are holding is a well-formed handle, and
 * refuse the ones that would silently start a second run.
 */
async function inspectHandle(
  context: Context,
  text: string,
  json: boolean,
): Promise<number> {
  const { style, write } = context;
  const parsed = parseHandle(text);

  if (!parsed.ok) {
    // REFUSED, not repaired, and the reason says why that matters. A handle
    // that is almost right fails by running the user's work twice.
    if (json) {
      // The refusal is machine-readable too, and carries `ok: false` rather
      // than an absent field: a consumer checking only for a handle would
      // otherwise read a refusal as an empty success.
      write(`${JSON.stringify({ ok: false, reason: parsed.reason })}\n`);
      return 2;
    }
    write(`${style.danger('That is not a usable reattach handle.')}\n`);
    write(`${style.dim(parsed.reason)}\n`);
    return 2;
  }

  const { handle } = parsed;

  if (json) {
    // CANONICAL RE-EMISSION, which is what makes the CLI -> VS Code direction
    // exercisable at all: `transfer` comes from the SAME `formatHandle` the
    // extension's picker uses, so a handle leaving the CLI here is already in
    // the form the extension's parser accepts.
    //
    // `cursor` is null rather than omitted when absent, because absent and 0
    // are DIFFERENT positions -- absent means "from the beginning", 0 means
    // "no events" -- and a missing JSON key invites a `?? 0` on the far side.
    write(
      `${JSON.stringify({
        ok: true,
        session: handle.sessionId,
        request: handle.clientRequestId,
        cursor: handle.cursor ?? null,
        transfer: formatHandle(handle),
      })}\n`,
    );
    return 0;
  }

  write(`\n${style.bold('Reattach handle')}\n\n`);
  write(`  ${style.dim('session')}  ${handle.sessionId}\n`);
  write(`  ${style.dim('request')}  ${handle.clientRequestId}\n`);
  write(
    `  ${style.dim('cursor ')}  ${
      handle.cursor === undefined
        ? style.dim('(none — a reattach would start from the beginning)')
        : handle.cursor
    }\n`,
  );

  // Stated plainly rather than implied by the absence of a reconnect option:
  // this is a well-formed handle and this client still cannot act on it.
  write(
    `\n${style.warn('Well-formed, and not yet actionable.')} ` +
      `${style.dim(
        'Reattaching needs a /v1 execution transport, which this client does not have. ' +
          'The handle is valid and safe to keep.',
      )}\n`,
  );
  return 0;
}
