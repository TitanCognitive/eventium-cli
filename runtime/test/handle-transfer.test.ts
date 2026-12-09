/**
 * The handle as an interchange format: round-trip, and refusal over repair.
 *
 * A handle gets carried between surfaces by whatever is to hand — a clipboard,
 * a chat message, a commit body, a screenshot read back by eye. So the format
 * must survive what transport does to text, and must REFUSE anything that
 * changed meaning rather than repair it.
 *
 * Refusal over repair is not fastidiousness here. An unknown
 * `client_request_id` makes the reconnect POST **dispatch a fresh execution**
 * instead of tailing, and nothing in the response distinguishes the two. So a
 * handle that is *almost* right is more dangerous than one that is obviously
 * wrong: the failure mode of the first is running the user's work twice, and of
 * the second an error message.
 */

import { describe, expect, it } from 'vitest';
import { formatHandle, parseHandle } from '../src/handle-transfer.js';
import type { ReattachHandle } from '../src/execution-view.js';

const SESSION = '22222222-2222-4222-8222-222222222222';
const REQUEST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function handle(over: Partial<ReattachHandle> = {}): ReattachHandle {
  return { sessionId: SESSION, clientRequestId: REQUEST, ...over };
}

describe('round-trip', () => {
  it('survives format then parse, with a cursor', () => {
    const original = handle({ cursor: '1234' });
    const parsed = parseHandle(formatHandle(original));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handle).toEqual(original);
  });

  it('survives without a cursor, and does not invent one', () => {
    // A missing cursor means "start from the beginning", which the fail-open
    // cursor answers with the whole history. Inventing `0` would be the same
    // request with a false precision attached.
    const parsed = parseHandle(formatHandle(handle()));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handle.cursor).toBeUndefined();
  });

  it('keeps a ZERO cursor, which is a legitimate position', () => {
    // `last_sequence` is ge=0 and 0 means "no events". A truthiness check in
    // either direction would drop it.
    const text = formatHandle(handle({ cursor: '0' }));
    expect(text).toContain('cursor=0');
    const parsed = parseHandle(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handle.cursor).toBe('0');
  });

  it('carries a 19-digit cursor as TEXT, unchanged', () => {
    // THE PRECISION CASE. Cursor ids run to 19 digits against a 16-digit safe
    // integer limit, and Number('9007199254740993') === Number('9007199254740992')
    // is true -- so a handle that round-tripped through a number could name a
    // position the server never issued.
    const big = '9007199254740993';
    const parsed = parseHandle(formatHandle(handle({ cursor: big })));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handle.cursor).toBe(big);
    // Proof the hazard is real rather than theoretical.
    expect(Number(big)).toBe(Number('9007199254740992'));
  });
});

describe('what transport does to text, tolerated', () => {
  const BASE = `session=${SESSION} request=${REQUEST} cursor=42`;

  it('tolerates surrounding whitespace and newlines', () => {
    for (const input of [`  ${BASE}  `, `\n${BASE}\n`, `\t${BASE}`]) {
      const parsed = parseHandle(input);
      expect(parsed.ok, JSON.stringify(input)).toBe(true);
    }
  });

  it('tolerates a line wrap inside the handle', () => {
    // Copied out of a terminal that wrapped, or out of a commit body.
    const parsed = parseHandle(`session=${SESSION}\nrequest=${REQUEST}\ncursor=42`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handle.cursor).toBe('42');
  });

  it('tolerates reordered fields and odd spacing', () => {
    const parsed = parseHandle(`cursor=42    request=${REQUEST}  session=${SESSION}`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handle.sessionId).toBe(SESSION);
  });

  it('tolerates case in the field NAMES but not in the values', () => {
    const parsed = parseHandle(`SESSION=${SESSION} Request=${REQUEST}`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // The ids are opaque and case-significant; only the keys are normalised.
    expect(parsed.handle.sessionId).toBe(SESSION);
  });
});

describe('what changes meaning, REFUSED rather than repaired', () => {
  it('refuses a missing request id, naming the consequence', () => {
    // The load-bearing refusal: a POST without the same client_request_id
    // registers a new id and DISPATCHES.
    const parsed = parseHandle(`session=${SESSION}`);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toMatch(/dispatches a NEW execution/);
  });

  it('refuses a missing session id', () => {
    const parsed = parseHandle(`request=${REQUEST}`);
    expect(parsed.ok).toBe(false);
  });

  it('refuses a cursor that is not a cursor id, rather than rounding it', () => {
    for (const bad of ['1.5', '-1', '1e3', '00', '12345678901234567890', 'abc', '1_000']) {
      const parsed = parseHandle(`session=${SESSION} request=${REQUEST} cursor=${bad}`);
      expect(parsed.ok, `cursor=${bad} must be refused`).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.reason).toMatch(/not a valid cursor id/);
    }
  });

  it('refuses two different values for one field', () => {
    // Text assembled from two handles. Picking either would be a guess, and the
    // wrong guess dispatches a second execution.
    const parsed = parseHandle(`session=${SESSION} session=other request=${REQUEST}`);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toMatch(/conflicting values/);
  });

  it('ACCEPTS a harmless exact repeat, because that is not ambiguity', () => {
    // The inverse control: a rule that refused every repeat would reject a
    // handle someone pasted twice, which is unambiguous.
    const parsed = parseHandle(`session=${SESSION} session=${SESSION} request=${REQUEST}`);
    expect(parsed.ok).toBe(true);
  });

  it('refuses an unexpected field instead of ignoring it', () => {
    // An unknown field means the format changed. Dropping it would consume a
    // handle whose meaning this build does not know.
    const parsed = parseHandle(`session=${SESSION} request=${REQUEST} tenant=acme`);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toMatch(/unexpected field/);
  });

  it('refuses empty and junk input', () => {
    for (const bad of ['', '   ', 'not a handle at all', '=', 'session=']) {
      expect(parseHandle(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('never returns a PARTIAL handle on refusal', () => {
    // A refusal must carry no handle at all. Returning a half-built one is how
    // a caller ends up posting with a missing field.
    const parsed = parseHandle(`session=${SESSION}`);
    expect(parsed.ok).toBe(false);
    expect('handle' in parsed).toBe(false);
  });
});
