/**
 * The reattach handle as a transferable artifact.
 *
 * ## Why this exists
 *
 * Cross-surface continuity means a developer who starts work in one place can
 * pick it up in another. The server side of that is session discovery; the
 * client side is a handle that survives being carried between surfaces — copied
 * from a VS Code picker into a terminal, pasted into a message, read off a
 * screen.
 *
 * Before this, the VS Code command copied a handle to the clipboard and
 * **nothing could consume it.** A format with one producer and no parser is not
 * an interchange format, it is a string.
 *
 * ## What a handle is, and what it is not
 *
 * `(session_id, client_request_id, cursor)`. The cursor is carried as TEXT
 * throughout: cursor ids run to 19 digits against a 16-digit safe-integer
 * limit, and `Number('9007199254740993') === Number('9007199254740992')` is
 * true — so a handle that round-tripped through a JavaScript number could name
 * a position the server never issued. A mangled cursor reads as an unknown id,
 * and an unknown `client_request_id` makes the reconnect POST **dispatch a
 * fresh execution** rather than tail.
 *
 * That is why parsing here is strict and refuses rather than repairs. A handle
 * that is almost right is more dangerous than one that is obviously wrong,
 * because the failure is a second execution rather than an error.
 */

import type { ReattachHandle } from './execution-view.js';
import { isCursorId } from './cursor.js';

/** The wire form. Stable, greppable, and safe to read aloud. */
const FIELD_ORDER = ['session', 'request', 'cursor', 'project'] as const;

/**
 * Render a handle for transfer.
 *
 * Deliberately not JSON: this gets copied into terminals, chat messages and
 * commit bodies, and a quoted JSON blob does not survive that. `key=value`
 * pairs survive a line wrap and a double-click.
 */
export function formatHandle(handle: ReattachHandle): string {
  const parts = [`session=${handle.sessionId}`, `request=${handle.clientRequestId}`];
  // The cursor is OPTIONAL and 0 is a legitimate value meaning "no events", so
  // this tests for undefined rather than truthiness -- a falsy check here would
  // silently drop a valid position and restart the reattach from the beginning,
  // which the fail-open cursor answers with the entire history.
  if (handle.cursor !== undefined) parts.push(`cursor=${handle.cursor}`);
  // Emitted LAST and only when known, so a handle minted before this field
  // existed is byte-identical to one minted now for the same execution --
  // which keeps every handle already copied into a terminal or a chat
  // message valid.
  if (handle.projectId !== undefined) parts.push(`project=${handle.projectId}`);
  return parts.join(' ');
}

export type HandleParse =
  | { readonly ok: true; readonly handle: ReattachHandle }
  /** Why it was refused. Never a repaired handle. */
  | { readonly ok: false; readonly reason: string };

/**
 * Parse a transferred handle, refusing anything doubtful.
 *
 * Tolerant of what transport does to text — surrounding whitespace, line
 * breaks, repeated spaces, and field order — and intolerant of anything that
 * changes meaning.
 */
export function parseHandle(input: string): HandleParse {
  if (typeof input !== 'string' || input.trim() === '') {
    return { ok: false, reason: 'empty input: nothing to parse' };
  }

  const found = new Map<string, string>();
  // Split on any whitespace so a handle that survived a line wrap still parses.
  for (const token of input.trim().split(/\s+/)) {
    const at = token.indexOf('=');
    if (at <= 0) continue;
    const key = token.slice(0, at).toLowerCase();
    const value = token.slice(at + 1);
    // FIRST occurrence wins, and a repeat is a refusal rather than a
    // last-one-wins: two different session ids in one handle means the text was
    // assembled from two handles, and picking either would be a guess.
    if (found.has(key) && found.get(key) !== value) {
      return { ok: false, reason: `conflicting values for \`${key}\`: this is not one handle` };
    }
    found.set(key, value);
  }

  const unknown = [...found.keys()].filter(
    (key) => !(FIELD_ORDER as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    // Reported rather than ignored: an unexpected field means this came from a
    // format this build does not know, and silently dropping it would consume a
    // handle whose meaning has changed.
    return { ok: false, reason: `unexpected field(s): ${unknown.join(', ')}` };
  }

  const sessionId = found.get('session');
  const clientRequestId = found.get('request');
  if (sessionId === undefined || sessionId === '') {
    return { ok: false, reason: 'no `session=` field: a handle needs a session id' };
  }
  if (clientRequestId === undefined || clientRequestId === '') {
    // The load-bearing half. Reconnect is a POST of the same
    // client_request_id; without it there is nothing to tail and a POST would
    // register a new id and dispatch.
    return {
      ok: false,
      reason:
        'no `request=` field: reconnect is a POST of the SAME client_request_id, ' +
        'and posting without one dispatches a NEW execution',
    };
  }

  const cursor = found.get('cursor');
  if (cursor !== undefined && !isCursorId(cursor)) {
    // Refused, not rounded. A cursor that is not a valid id would be sent as a
    // position the server never issued.
    return {
      ok: false,
      reason:
        `cursor \`${cursor}\` is not a valid cursor id (0 or a 1-19 digit integer, no sign, ` +
        'no decimal point). Refused rather than corrected: a wrong position is not a safe guess',
    };
  }

  // A project is OPTIONAL, and an EMPTY one is refused rather than carried:
  // `project=` with nothing after it would reach the recovery route as an
  // empty path segment, collapsing the URL into a different route entirely.
  // Absent and empty are not the same absent.
  const projectId = found.get('project');
  if (projectId !== undefined && projectId === '') {
    return {
      ok: false,
      reason: 'the `project=` field is present but empty; omit it or give a project id',
    };
  }

  return {
    ok: true,
    handle: {
      sessionId,
      clientRequestId,
      ...(cursor === undefined ? {} : { cursor }),
      ...(projectId === undefined ? {} : { projectId }),
    },
  };
}
