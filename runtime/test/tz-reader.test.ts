/**
 * The pinned time-zone dataset and its reader, against an independent oracle.
 *
 * The oracle (fixtures/tz-2026f-oracle.json) was computed by Python's zoneinfo
 * -- a separate implementation -- over the system IANA database 2026f in WSL,
 * for every name the dataset carries, at 48 instants from 1900 to 2100:
 * fixed edge cases (Casablanca's 2026 transitions, the 2038 boundary, years
 * reached only through the POSIX footer) and 29 seeded random instants.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { MIN_TZDB_VERSION, TZDB_SHA256, TZDB_VERSION, localType, parsePosix, tzdbUsable, zoneName } from '../src/tz/reader.js';
import { TZDB_JSON } from '../src/tz/tzdb.generated.js';

const oracle = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'tz-2026f-oracle.json'), 'utf8')) as {
  instants: number[];
  offsets: Record<string, string>;
  abbreviations: Record<string, string[]>;
  via_target: Record<string, string>;
};

describe('the pinned dataset', () => {
  it('is IANA 2026f, and its bytes are the ones the generator produced (digest pinned)', () => {
    expect(TZDB_VERSION).toBe('2026f');
    expect(createHash('sha256').update(TZDB_JSON).digest('hex')).toBe(TZDB_SHA256);
    expect(TZDB_SHA256).toBe('3d555ae6345ccd7edbca8bbd71a2763b746c9468996d48be5c3c089cce033b31');
  });

  it('KNOWN ANSWER (contract v2 gate): Africa/Casablanca on 2026-12-24 is +00:00', () => {
    expect(localType('Africa/Casablanca', Date.UTC(2026, 11, 24, 1, 11, 34) / 1000)).toMatchObject({ utoff: 0, abbr: '+00' });
    // ...and +01:00 before the 2026-09-20 01:00 UT change, which is what a stale database still says after it.
    expect(localType('Africa/Casablanca', Date.UTC(2026, 8, 20, 0, 59, 59) / 1000).utoff).toBe(3600);
    expect(localType('Africa/Casablanca', Date.UTC(2026, 8, 20, 1, 0, 0) / 1000).utoff).toBe(0);
    expect(tzdbUsable()).toEqual({ ok: true });
  });

  it('fails closed on a database older than the minimum', () => {
    expect(MIN_TZDB_VERSION).toBe('2026f');
    expect(tzdbUsable('2026b')).toMatchObject({ ok: false, reason: expect.stringContaining('2026b') });
  });
});

describe('agrees with the independent oracle', () => {
  it('on every name and every instant', () => {
    let compared = 0;
    const wrong: string[] = [];
    for (const [name, row] of Object.entries(oracle.offsets)) {
      const expected = row.split(',').map(Number);
      oracle.instants.forEach((t, i) => {
        const got = localType(name, t).utoff;
        compared += 1;
        if (got !== expected[i]) wrong.push(`${name} @ ${new Date(t * 1000).toISOString()}: ${got} != ${expected[i]}`);
      });
    }
    expect(wrong.slice(0, 20)).toEqual([]);
    // Vacuity guard: the whole population was compared.
    expect(Object.keys(oracle.offsets).length).toBe(600);
    expect(compared).toBe(600 * 48);
  });

  it('on the abbreviation as well, for a sample with DST, half hours and southern seasons', () => {
    for (const [name, expected] of Object.entries(oracle.abbreviations)) {
      oracle.instants.forEach((t, i) => expect(localType(name, t).abbr, `${name} ${t}`).toBe(expected[i]));
    }
  });
});

describe('names', () => {
  it('keeps the requested name: case corrected, links not resolved', () => {
    expect(zoneName('africa/casablanca')).toBe('Africa/Casablanca');
    expect(zoneName('Asia/Calcutta')).toBe('Asia/Calcutta');
    expect(zoneName('US/Eastern')).toBe('US/Eastern');
    expect(zoneName('UTC')).toBe('UTC');
    expect(zoneName('Etc/GMT+5')).toBe('Etc/GMT+5');
  });

  it('refuses offsets and anything not in the database', () => {
    for (const bad of ['+01:00', 'GMT+1', 'Morocco', 'Mars/Olympus', '', 'a'.repeat(65), '../etc/passwd', 'Africa/Casablanca/']) {
      expect(zoneName(bad), bad).toBeNull();
    }
  });
});

describe('POSIX footers', () => {
  it('parses quoted names, signs, rules and the RFC 8536 hour extension', () => {
    expect(parsePosix('<+00>0')).toEqual({ std: { abbr: '+00', utoff: 0 } });
    const paris = parsePosix('CET-1CEST,M3.5.0,M10.5.0/3')!;
    expect(paris.std.utoff).toBe(3600);
    expect(paris.dst).toMatchObject({ abbr: 'CEST', utoff: 7200, startTime: 7200, endTime: 10800 });
    expect(parsePosix('<-03>3<-02>,M3.5.0/-2,M10.5.0/-1')!.dst).toMatchObject({ utoff: -7200, startTime: -7200 });
    expect(parsePosix('')).toBeNull();
  });
});
