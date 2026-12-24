/**
 * The runtime's own time-zone reader, over the pinned IANA dataset in
 * `tzdb.generated.ts`.
 *
 * The JavaScript runtimes' bundled tz data lags (Node 24.16 carries 2026b and
 * answers +01:00 for Africa/Casablanca on 2026-12-24, where IANA 2026f says
 * +00:00), so the time tools do not use Intl's zone support at all. One source,
 * the same answer on every operating system.
 *
 * Per zone the dataset holds the local time types, the transitions, and the
 * POSIX TZ string (RFC 8536 footer) that governs instants after the last
 * transition. Before the first transition, type 0 applies (RFC 8536 3.2).
 */

import { TZDB_JSON, TZDB_SHA256, TZDB_VERSION } from './tzdb.generated.js';

export { TZDB_SHA256, TZDB_VERSION };

/** The oldest database the platform accepts (shared contract v2). */
export const MIN_TZDB_VERSION = '2026f';

interface RawZone {
  o: [number, number, string][];
  t: string;
  i: string;
  f: string;
}
interface Zone {
  types: { utoff: number; isdst: boolean; abbr: string }[];
  times: number[];
  indices: number[];
  rule: PosixRule | null;
}
interface PosixRule {
  std: { abbr: string; utoff: number };
  dst?: { abbr: string; utoff: number; start: RuleDate; startTime: number; end: RuleDate; endTime: number };
}
type RuleDate = { kind: 'J'; day: number } | { kind: 'n'; day: number } | { kind: 'M'; month: number; week: number; weekday: number };

let loaded: { names: Record<string, number>; data: RawZone[]; lower: Map<string, string> } | null = null;
const decoded = new Map<number, Zone>();

function load() {
  if (loaded) return loaded;
  const parsed = JSON.parse(TZDB_JSON) as { version: string; zones: Record<string, number>; data: RawZone[] };
  const lower = new Map<string, string>();
  for (const name of Object.keys(parsed.zones)) lower.set(name.toLowerCase(), name);
  loaded = { names: parsed.zones, data: parsed.data, lower };
  return loaded;
}

/** An IANA-shaped name: never an offset such as "+01:00", which V8's Intl would accept. */
const NAME_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

/**
 * The dataset's spelling of a zone or link name, or null. Case is corrected;
 * a link is NOT resolved to its target (contract: the zone as requested).
 */
export function zoneName(requested: string): string | null {
  if (requested.length > 64 || !NAME_SHAPE.test(requested)) return null;
  const { names, lower } = load();
  if (names[requested] !== undefined) return requested;
  return lower.get(requested.toLowerCase()) ?? null;
}

// ── POSIX TZ strings ────────────────────────────────────────────────────────

function parseHms(text: string): number {
  const match = /^([+-]?)(\d{1,3})(?::(\d{2}))?(?::(\d{2}))?$/.exec(text);
  if (!match) throw new Error(`bad time "${text}"`);
  const seconds = Number(match[2]) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0);
  return match[1] === '-' ? -seconds : seconds;
}

function parseRuleDate(text: string): { date: RuleDate; time: number } {
  const [date, time] = text.split('/');
  const at = time === undefined ? 7200 : parseHms(time);
  if (date!.startsWith('J')) return { date: { kind: 'J', day: Number(date!.slice(1)) }, time: at };
  if (date!.startsWith('M')) {
    const [month, week, weekday] = date!.slice(1).split('.').map(Number);
    return { date: { kind: 'M', month: month!, week: week!, weekday: weekday! }, time: at };
  }
  return { date: { kind: 'n', day: Number(date) }, time: at };
}

/** Parse a POSIX TZ string (RFC 8536 3.3), or null for an empty footer. */
export function parsePosix(text: string): PosixRule | null {
  if (text === '') return null;
  let at = 0;
  const name = (): string => {
    if (text[at] === '<') {
      const close = text.indexOf('>', at);
      const value = text.slice(at + 1, close);
      at = close + 1;
      return value;
    }
    const match = /^[A-Za-z]{3,}/.exec(text.slice(at));
    if (!match) throw new Error(`bad TZ name in "${text}"`);
    at += match[0].length;
    return match[0];
  };
  const offset = (): number | null => {
    const match = /^[+-]?\d{1,3}(?::\d{2}){0,2}/.exec(text.slice(at));
    if (!match) return null;
    at += match[0].length;
    return 0 - parseHms(match[0]); // POSIX counts west as positive; 0 - x never yields -0
  };
  const stdAbbr = name();
  const stdOff = offset();
  if (stdOff === null) throw new Error(`no standard offset in "${text}"`);
  const rule: PosixRule = { std: { abbr: stdAbbr, utoff: stdOff } };
  if (at >= text.length) return rule;
  const dstAbbr = name();
  const dstOff = text[at] === ',' || at >= text.length ? stdOff + 3600 : (offset() ?? stdOff + 3600);
  // POSIX's default when a DST name has no rule: the second Sunday of March
  // to the first Sunday of November, both at 02:00.
  const rules = text[at] === ',' ? text.slice(at + 1).split(',') : null;
  const start = rules ? parseRuleDate(rules[0]!) : { date: { kind: 'M' as const, month: 3, week: 2, weekday: 0 }, time: 7200 };
  const end = rules ? parseRuleDate(rules[1]!) : { date: { kind: 'M' as const, month: 11, week: 1, weekday: 0 }, time: 7200 };
  rule.dst = { abbr: dstAbbr, utoff: dstOff, start: start.date, startTime: start.time, end: end.date, endTime: end.time };
  return rule;
}

const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** Seconds since the epoch of 00:00 on the rule's day in `year`, as if UTC. */
function ruleDay(date: RuleDate, year: number): number {
  const jan1 = Date.UTC(year, 0, 1) / 1000;
  if (date.kind === 'J') return jan1 + (date.day - 1 + (isLeap(year) && date.day >= 60 ? 1 : 0)) * 86400;
  if (date.kind === 'n') return jan1 + date.day * 86400;
  const first = new Date(Date.UTC(year, date.month - 1, 1)).getUTCDay();
  let day = 1 + ((date.weekday - first + 7) % 7) + (date.week - 1) * 7;
  const length = new Date(Date.UTC(year, date.month, 0)).getUTCDate();
  while (day > length) day -= 7;
  return Date.UTC(year, date.month - 1, day) / 1000;
}

function posixType(rule: PosixRule, t: number): { utoff: number; isdst: boolean; abbr: string } {
  const std = { utoff: rule.std.utoff, isdst: false, abbr: rule.std.abbr };
  const dst = rule.dst;
  if (!dst) return std;
  const year = new Date((t + rule.std.utoff) * 1000).getUTCFullYear();
  const start = ruleDay(dst.start, year) + dst.startTime - rule.std.utoff;
  const end = ruleDay(dst.end, year) + dst.endTime - dst.utoff;
  const inDst = start < end ? t >= start && t < end : !(t >= end && t < start);
  return inDst ? { utoff: dst.utoff, isdst: true, abbr: dst.abbr } : std;
}

// ── lookup ──────────────────────────────────────────────────────────────────

function zone(index: number): Zone {
  const cached = decoded.get(index);
  if (cached) return cached;
  const raw = load().data[index]!;
  let previous = 0;
  // Encoded runs carry a leading "|" (see the generator).
  const t = raw.t.slice(1);
  const times = t === '' ? [] : t.split(',').map((delta) => (previous += parseInt(delta, 36)));
  const result: Zone = {
    types: raw.o.map(([utoff, isdst, abbr]) => ({ utoff, isdst: isdst === 1, abbr })),
    times,
    indices: [...raw.i.slice(1)].map((c) => parseInt(c, 36)),
    rule: parsePosix(raw.f.replace(/_/g, '.')), // rule dots are stored as "_" (see the generator)
  };
  decoded.set(index, result);
  return result;
}

/** The local time type in effect at `epochSeconds` in the named zone (as `zoneName` returned it). */
export function localType(name: string, epochSeconds: number): { utoff: number; isdst: boolean; abbr: string } {
  const index = load().names[name];
  if (index === undefined) throw new RangeError(`unknown zone ${name}`);
  const z = zone(index);
  const { times } = z;
  if (times.length === 0 || epochSeconds < times[0]!) {
    return times.length === 0 && z.rule ? posixType(z.rule, epochSeconds) : z.types[0]!;
  }
  if (epochSeconds >= times[times.length - 1]! && z.rule) return posixType(z.rule, epochSeconds);
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid]! <= epochSeconds) lo = mid;
    else hi = mid - 1;
  }
  return z.types[z.indices[lo]!]!;
}

/**
 * The known answer every build must give (contract v2): Africa/Casablanca on
 * 2026-12-24 is +00:00. Checked once, on first use; a dataset that fails it is
 * not used.
 */
let selfCheck: boolean | null = null;
export function tzdbUsable(version: string = TZDB_VERSION): { ok: true } | { ok: false; reason: string } {
  if (version < MIN_TZDB_VERSION) {
    return { ok: false, reason: `the time-zone database is ${version}; at least ${MIN_TZDB_VERSION} is required` };
  }
  selfCheck ??= localType('Africa/Casablanca', Date.UTC(2026, 11, 24, 12) / 1000).utoff === 0;
  return selfCheck ? { ok: true } : { ok: false, reason: 'the time-zone database failed its known-answer check' };
}
