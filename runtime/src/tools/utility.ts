/**
 * Deterministic utilities: the current time in any time zone, and arithmetic.
 *
 * ## Why these exist
 *
 * Asked "What is the time in Morocco?", CLI 0.3.15 answered that it could not
 * access real-time information, with no tool activity at all (reproduced
 * 2026-12-24 on the published package). The server adds no tools, so the
 * model had only what this runtime offered: repository tools, and a shell it
 * was never told to use for such a question and that `exec` denies. The time
 * is not "real-time information from the internet" -- it is the computer's
 * own clock plus an IANA time-zone database. A question like that must be
 * answered by a tool, exactly, not estimated by a model and not declined.
 *
 * And from a CURRENT database: the first version of these tools read the one
 * the JavaScript runtime bundles, and answered Morocco an hour wrong, because
 * that data predated Morocco's 2026 change (see the time section below).
 *
 * Both tools are `read` risk: they touch no file, no network and no process,
 * so they run without a permission prompt in `standard` and `trusted`
 * (`strict` asks before any read, by design), and a subtask inherits them.
 */

import { TZDB_VERSION, localType, tzdbUsable, zoneName } from '../tz/reader.js';
import type { Tool, ToolResult } from '../types.js';

// ── time_now / time_convert: the shared platform time contract, v2 ─────────
//
//   time_now({ timezone? })          omitted or blank = UTC
//   time_convert({ at, timezone })   at = RFC 3339 with Z or an offset
//     -> { utc_iso, local_iso, timezone, utc_offset, tzdb_version }
//   errors: UNKNOWN_TIMEZONE | INVALID_INSTANT | TZDB_STALE -- never a guess.
//
// Answered from the runtime's PINNED IANA dataset (src/tz), not from Intl:
// the JavaScript runtimes bundle their own tz data and it lags. Node 24.16
// carries 2026b and puts Africa/Casablanca at +01:00 on 2026-12-24, an hour
// wrong; IANA 2026f has Morocco on permanent UTC+0 since 2026-09-20. A
// database older than the contract's minimum, or one failing the Casablanca
// known-answer check, fails CLOSED rather than answering.
//
// `timezone` is the zone as requested: case corrected to the database's
// spelling, a link NOT resolved to its target, and an offset string such as
// "+01:00" refused.

type TimeAnswer = { utc_iso: string; local_iso: string; timezone: string; utc_offset: string; tzdb_version: string };
type TimeError = { error: { code: 'UNKNOWN_TIMEZONE' | 'INVALID_INSTANT' | 'TZDB_STALE'; message: string } };

const pad = (value: number, width = 2) => String(value).padStart(width, '0');

/** "+01:00"; seconds only when the offset has them (local mean time before 1900). */
function formatOffset(utoff: number): string {
  const sign = utoff < 0 ? '-' : '+';
  const abs = Math.abs(utoff);
  const base = `${sign}${pad(Math.floor(abs / 3600))}:${pad(Math.floor((abs % 3600) / 60))}`;
  return abs % 60 === 0 ? base : `${base}:${pad(abs % 60)}`;
}

function wallIso(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const year = d.getUTCFullYear();
  return `${year < 0 ? '-' : ''}${pad(Math.abs(year), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** The contract's answer for `timezone` at `epochSeconds`. */
function answer(timezone: string | undefined, epochSeconds: number, tzdbVersion = TZDB_VERSION): TimeAnswer | TimeError {
  const usable = tzdbUsable(tzdbVersion);
  if (!usable.ok) return { error: { code: 'TZDB_STALE', message: `Not answering: ${usable.reason}.` } };
  const requested = timezone === undefined || timezone.trim() === '' ? 'UTC' : timezone.trim();
  const zone = zoneName(requested);
  if (zone === null) {
    return {
      error: {
        code: 'UNKNOWN_TIMEZONE',
        message: `"${requested}" is not an IANA time zone. Use a name such as Africa/Casablanca, Europe/Paris or America/New_York.`,
      },
    };
  }
  const { utoff } = localType(zone, epochSeconds);
  const offset = formatOffset(utoff);
  return {
    utc_iso: `${wallIso(epochSeconds)}Z`,
    local_iso: `${wallIso(epochSeconds + utoff)}${offset}`,
    timezone: zone,
    utc_offset: offset,
    tzdb_version: tzdbVersion,
  };
}

/** time_now. `instant` and `tzdbVersion` are injected in tests only. */
export function timeNow(timezone: string | undefined, instant: Date = new Date(), tzdbVersion?: string): TimeAnswer | TimeError {
  return answer(timezone, Math.floor(instant.getTime() / 1000), tzdbVersion);
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

/**
 * Seconds since the epoch for an RFC 3339 instant, or null. Every field is
 * range-checked: V8's Date would roll "2026-02-30" over to 2 March, and Python
 * refuses it, so the surfaces would otherwise disagree. A zone-less time is
 * refused (JavaScript would read it as the machine's LOCAL time), and so is
 * second 60, which Python's datetime does not accept either.
 */
export function parseInstant(text: string): number | null {
  const m = RFC3339.exec(text.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59) return null;
  let offset = 0;
  if (!m[8]) {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return null;
    offset = (m[9] === '-' ? -1 : 1) * (oh * 3600 + om * 60);
  }
  return Date.UTC(year, month - 1, day, hour, minute, second) / 1000 - offset;
}

/** time_convert. `tzdbVersion` is injected in tests only. */
export function timeConvert(at: string, timezone: string, tzdbVersion?: string): TimeAnswer | TimeError {
  const text = String(at ?? '').trim();
  const epoch = parseInstant(text);
  if (epoch === null) {
    return {
      error: {
        code: 'INVALID_INSTANT',
        message: `"${text}" is not an RFC 3339 instant. Give a real date, a time and an offset, e.g. 2026-12-24T09:30:00Z or 2026-12-24T10:30:00+01:00.`,
      },
    };
  }
  return answer(timezone, epoch, tzdbVersion);
}

function toolResult(result: TimeAnswer | TimeError): ToolResult {
  if ('error' in result) return { output: JSON.stringify(result), isError: true };
  return { output: JSON.stringify(result), detail: { ...result } };
}

export const timeNowTool: Tool = {
  name: 'time_now',
  description:
    'The current date and time, authoritative: this computer\u2019s clock and a pinned IANA time-zone database ' +
    'shipped with Eventium, so the same, current answer on every system, with no network and no estimate. ' +
    'Use it for any question about the current time or date anywhere, instead of web search or guessing. ' +
    '`timezone` is an IANA zone (e.g. Africa/Casablanca for Morocco, Asia/Tokyo); omitted means UTC. Call it ' +
    'once per zone. The answer names the database version it used.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      timezone: { type: 'string', description: 'IANA time zone, e.g. "Africa/Casablanca". Omitted = UTC.' },
    },
  },
  describe(input) {
    const zone = typeof input.timezone === 'string' && input.timezone.trim() !== '' ? ` in ${input.timezone.trim()}` : '';
    return `Checking the current time${zone}`;
  },
  async run(input): Promise<ToolResult> {
    return toolResult(timeNow(typeof input.timezone === 'string' ? input.timezone : undefined));
  },
};

export const timeConvertTool: Tool = {
  name: 'time_convert',
  description:
    'Convert an exact instant into an IANA time zone: what the clock reads there at that moment, with the ' +
    'offset in effect (daylight saving and rule changes included), from the same pinned database as ' +
    'time_now. `at` is RFC 3339 with an offset or Z, e.g. 2026-12-24T09:30:00Z. Use it for "when is X in Y" ' +
    'and time-difference questions instead of computing offsets yourself.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      at: { type: 'string', description: 'RFC 3339 instant, e.g. "2026-12-24T09:30:00Z".' },
      timezone: { type: 'string', description: 'IANA time zone, e.g. "Asia/Tokyo".' },
    },
    required: ['at', 'timezone'],
  },
  describe(input) {
    return `Converting ${String(input.at ?? '')} to ${String(input.timezone ?? '')}`;
  },
  async run(input): Promise<ToolResult> {
    return toolResult(timeConvert(String(input.at ?? ''), String(input.timezone ?? '')));
  },
};

// ── calculate ───────────────────────────────────────────────────────────────

const MAX_EXPRESSION = 500;

const FUNCTIONS: Readonly<Record<string, { arity: [number, number]; fn: (...args: number[]) => number }>> = {
  sqrt: { arity: [1, 1], fn: Math.sqrt },
  abs: { arity: [1, 1], fn: Math.abs },
  round: { arity: [1, 1], fn: Math.round },
  floor: { arity: [1, 1], fn: Math.floor },
  ceil: { arity: [1, 1], fn: Math.ceil },
  ln: { arity: [1, 1], fn: Math.log },
  log10: { arity: [1, 1], fn: Math.log10 },
  log2: { arity: [1, 1], fn: Math.log2 },
  exp: { arity: [1, 1], fn: Math.exp },
  sin: { arity: [1, 1], fn: Math.sin },
  cos: { arity: [1, 1], fn: Math.cos },
  tan: { arity: [1, 1], fn: Math.tan },
  min: { arity: [1, 64], fn: Math.min },
  max: { arity: [1, 64], fn: Math.max },
};
const CONSTANTS: Readonly<Record<string, number>> = { pi: Math.PI, e: Math.E };

class CalcError extends Error {}

/**
 * Evaluate an arithmetic expression. A recursive-descent parser over a closed
 * grammar -- numbers, + - * / % ^, parentheses, the functions above and pi/e
 * -- so nothing in the text is ever executed as code.
 */
export function evaluateExpression(source: string): number {
  const text = source.replace(/\s+/g, '');
  let at = 0;
  const peek = () => text[at];
  const fail = (message: string): never => {
    throw new CalcError(message);
  };

  function expression(): number {
    let value = term();
    while (peek() === '+' || peek() === '-') {
      const op = text[at++];
      const right = term();
      value = op === '+' ? value + right : value - right;
    }
    return value;
  }
  function term(): number {
    let value = power();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = text[at++];
      const right = power();
      if ((op === '/' || op === '%') && right === 0) fail('division by zero');
      value = op === '*' ? value * right : op === '/' ? value / right : value % right;
    }
    return value;
  }
  function power(): number {
    const base = unary();
    if (peek() === '^') {
      at += 1;
      return base ** power(); // right-associative: 2^3^2 = 2^9
    }
    return base;
  }
  function unary(): number {
    if (peek() === '-') {
      at += 1;
      return -unary();
    }
    if (peek() === '+') {
      at += 1;
      return unary();
    }
    return primary();
  }
  function primary(): number {
    if (peek() === '(') {
      at += 1;
      const value = expression();
      if (peek() !== ')') fail('a closing parenthesis is missing');
      at += 1;
      return value;
    }
    const number = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(text.slice(at));
    if (number) {
      at += number[0].length;
      return Number(number[0]);
    }
    const name = /^[a-z][a-z0-9]*/i.exec(text.slice(at));
    if (name) {
      const id = name[0].toLowerCase();
      at += name[0].length;
      if (peek() === '(') {
        const spec = FUNCTIONS[id];
        if (!spec) fail(`unknown function ${name[0]}`);
        at += 1;
        const args = [expression()];
        while (peek() === ',') {
          at += 1;
          args.push(expression());
        }
        if (peek() !== ')') fail(`${id}( is not closed`);
        at += 1;
        if (args.length < spec!.arity[0] || args.length > spec!.arity[1]) fail(`${id} takes ${spec!.arity[0]} argument(s)`);
        return spec!.fn(...args);
      }
      if (id in CONSTANTS) return CONSTANTS[id]!;
      fail(`unknown name ${name[0]}`);
    }
    return fail(peek() === undefined ? 'the expression ends early' : `unexpected "${peek()}"`);
  }

  if (text === '') fail('the expression is empty');
  const value = expression();
  if (at < text.length) fail(`unexpected "${text[at]}"`);
  if (!Number.isFinite(value)) fail('the result is not a finite number');
  return value;
}

/** 15 significant digits: 0.1+0.2 reads 0.3, as the person meant. */
export function formatNumber(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return String(value);
  return String(Number(value.toPrecision(15)));
}

export const calculateTool: Tool = {
  name: 'calculate',
  description:
    'Evaluate an arithmetic expression exactly, instead of doing arithmetic in your head: + - * / % ^, ' +
    'parentheses, sqrt abs round floor ceil ln log10 log2 exp sin cos tan min max, and the constants pi ' +
    'and e. Results are shown to 15 significant digits.',
  risk: 'read',
  inputSchema: {
    type: 'object',
    properties: { expression: { type: 'string', description: 'e.g. (1250 * 1.2) / 7 or sqrt(2)^2' } },
    required: ['expression'],
  },
  describe(input) {
    return `calculate ${String(input.expression ?? '').slice(0, 80)}`;
  },
  async run(input): Promise<ToolResult> {
    const expression = String(input.expression ?? '');
    if (expression.length > MAX_EXPRESSION) {
      return { output: `The expression is longer than ${MAX_EXPRESSION} characters.`, isError: true };
    }
    try {
      const value = evaluateExpression(expression);
      return { output: `${expression.trim()} = ${formatNumber(value)}` };
    } catch (error) {
      if (error instanceof CalcError) return { output: `Could not evaluate: ${error.message}.`, isError: true };
      throw error;
    }
  },
};

export const utilityTools: readonly Tool[] = [timeNowTool, timeConvertTool, calculateTool];
