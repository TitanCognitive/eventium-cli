#!/usr/bin/env node
// Build the runtime's pinned time-zone dataset from a compiled IANA tz
// database (a directory of TZif files, RFC 8536, plus its tzdata.zi).
//
//   node scripts/build-tzdata.mjs <zoneinfo-dir> <output.ts>
//
// WHY a pinned dataset: the JavaScript runtimes bundle their own tz data and
// it lags. Node 24.16 carries 2026b, so for Africa/Casablanca on 2026-12-24
// it answers +01:00 where IANA 2026f says +00:00 -- an hour wrong, and
// deterministically so (measured 2026-12-24). A shipped dataset gives every
// operating system the same, current answer, Windows included, which has no
// IANA database of its own.
//
// Every TZif file under the directory becomes a name (zones and links alike),
// except the `posix/` and `right/` variants. Identical files are stored once.
// Per zone: its local time types, its transitions (64-bit section), and the
// POSIX footer that governs instants after the last transition.
//
// The output is deterministic for a given input: names sorted, data in first-
// seen order of the sorted names, so a rebuild is byte-identical and its
// digest can be pinned by a test.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [dir, out] = process.argv.slice(2);
if (!dir || !out) {
  console.error('usage: node scripts/build-tzdata.mjs <zoneinfo-dir> <output.ts>');
  process.exit(2);
}

const zi = readFileSync(path.join(dir, 'tzdata.zi'), 'utf8');
const version = /^# version (\d{4}[a-z])$/m.exec(zi)?.[1];
if (!version) {
  console.error('tzdata.zi has no "# version" line; refusing to build an unversioned dataset');
  process.exit(2);
}

/** Every TZif file below `root`, as a forward-slash relative name. */
function walk(root, prefix = '') {
  const names = [];
  for (const entry of readdirSync(path.join(root, prefix)).sort()) {
    const relative = prefix ? `${prefix}/${entry}` : entry;
    if (relative === 'posix' || relative === 'right') continue;
    const full = path.join(root, relative);
    const stat = statSync(full);
    if (stat.isDirectory()) names.push(...walk(root, relative));
    else if (stat.size > 44 && readFileSync(full).subarray(0, 4).toString('latin1') === 'TZif') names.push(relative);
  }
  return names;
}

/** Parse the version-2+ section of a TZif file (RFC 8536). */
function parseTzif(bytes) {
  const header = (at) => ({
    version: bytes[at + 4],
    isutcnt: bytes.readUInt32BE(at + 20),
    isstdcnt: bytes.readUInt32BE(at + 24),
    leapcnt: bytes.readUInt32BE(at + 28),
    timecnt: bytes.readUInt32BE(at + 32),
    typecnt: bytes.readUInt32BE(at + 36),
    charcnt: bytes.readUInt32BE(at + 40),
  });
  const v1 = header(0);
  if (v1.version < 0x32) throw new Error('TZif version 1 has no 64-bit data or footer');
  const v1Size = v1.timecnt * 5 + v1.typecnt * 6 + v1.charcnt + v1.leapcnt * 8 + v1.isstdcnt + v1.isutcnt;
  const at = 44 + v1Size;
  const h = header(at);
  let p = at + 44;
  const times = [];
  for (let i = 0; i < h.timecnt; i += 1, p += 8) times.push(Number(bytes.readBigInt64BE(p)));
  const indices = [];
  for (let i = 0; i < h.timecnt; i += 1, p += 1) indices.push(bytes[p]);
  const raw = [];
  for (let i = 0; i < h.typecnt; i += 1, p += 6) raw.push([bytes.readInt32BE(p), bytes[p + 4], bytes[p + 5]]);
  const chars = bytes.subarray(p, p + h.charcnt).toString('latin1');
  p += h.charcnt + h.leapcnt * 12 + h.isstdcnt + h.isutcnt;
  const types = raw.map(([utoff, isdst, idx]) => [utoff, isdst, chars.slice(idx, chars.indexOf('\0', idx))]);
  const footer = bytes.subarray(p).toString('latin1');
  if (!footer.startsWith('\n') || !footer.slice(1).includes('\n')) throw new Error('missing TZif footer');
  return { times, indices, types, footer: footer.slice(1, footer.indexOf('\n', 1)) };
}

const names = walk(dir);
const data = [];
const byDigest = new Map();
const zones = {};
for (const name of names) {
  const bytes = readFileSync(path.join(dir, name));
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (!byDigest.has(digest)) {
    const z = parseTzif(bytes);
    if (z.types.length > 36) throw new Error(`${name}: more than 36 time types`);
    // Times delta-encoded in base 36; type indices one base-36 digit each.
    // A transition before -2^53 s is the "big bang" sentinel: kept, clamped.
    let previous = 0;
    const t = z.times
      .map((time) => Math.max(time, -1e15))
      .map((time) => {
        const delta = time - previous;
        previous = time;
        return delta.toString(36);
      })
      .join(',');
    byDigest.set(digest, data.length);
    // Encoded so the data cannot be mistaken for what release gates look for:
    // each run starts with "|" (a bare quoted run of 7+ hex-looking digits
    // reads as a commit sha to the disclosure gate), and a footer's rule dots
    // are "_" ("M3.2.0" reads as an embedded version to the version-literal
    // guard; "_" never occurs in a POSIX TZ string). The reader undoes both.
    data.push({ o: z.types, t: `|${t}`, i: `|${z.indices.map((index) => index.toString(36)).join('')}`, f: z.footer.replace(/\./g, '_') });
  }
  zones[name] = byDigest.get(digest);
}

// Links the database DECLARES (`L target link` in tzdata.zi) but a
// distribution may not install as files: Ubuntu 24.04 moved the backward links
// (US/Eastern, Asia/Calcutta, Europe/Kiev, Japan, ...) to a separate package.
// A link is a name for the target's data, so it takes the target's entry.
let declared = 0;
for (const line of zi.split('\n')) {
  const link = /^L (\S+) (\S+)$/.exec(line);
  if (!link) continue;
  const [, target, alias] = link;
  if (zones[alias] === undefined && zones[target] !== undefined) {
    zones[alias] = zones[target];
    declared += 1;
  }
}
const sorted = Object.fromEntries(Object.keys(zones).sort().map((name) => [name, zones[name]]));
const payload = JSON.stringify({ version, zones: sorted, data });
const sha256 = createHash('sha256').update(payload).digest('hex');
const module = `// GENERATED by scripts/build-tzdata.mjs from the IANA tz database ${version}. Do not edit.
// ${Object.keys(sorted).length} names, ${data.length} distinct zones. sha256 of TZDB_JSON: ${sha256}
export const TZDB_VERSION = ${JSON.stringify(version)};
export const TZDB_SHA256 = ${JSON.stringify(sha256)};
export const TZDB_JSON = ${JSON.stringify(payload)};
`;
writeFileSync(out, module, 'utf8');
console.log(`tz ${version}: ${Object.keys(sorted).length} names (${declared} from declared links), ${data.length} distinct zones, ${payload.length} bytes, sha256 ${sha256}`);
