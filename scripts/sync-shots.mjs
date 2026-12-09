/**
 * Make the published screenshot figures match what was actually captured.
 *
 * ## Why this exists
 *
 * The capture harness refuses to write a shot whose measurement disagrees
 * with its name — a drag that did not move the panel, or a theme that did
 * not switch. That is the right behaviour, and it means the set of shots
 * VARIES BETWEEN RUNS on a machine someone is using.
 *
 * The guide page listed them by hand, so every varying run needed a manual
 * edit, and I made that edit three times in one session: twice removing
 * figures for shots that declined, once restoring them. A hand-maintained
 * list beside a generated set is the two-lists shape this repository keeps
 * finding, and it had simply arrived in the documentation instead of the
 * code.
 *
 * So the width figures are now GENERATED from `index.json`, and the stale
 * PNGs of shots that are no longer in the manifest are removed. The
 * captions come from the manifest too, which is what keeps a caption
 * saying "measured 200px" honest: the harness wrote that number.
 *
 *     node devtools/scripts/sync-shots.mjs
 *
 * Run after `npm run screenshots`. It is deliberately NOT part of the
 * capture run: capture needs an idle desktop and this does not, so a
 * failed capture should not also leave the page unsynced.
 */

import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const portal = path.resolve(here, '..', 'docs', 'portal');
const shotDir = path.join(portal, 'screenshots');
const pagePath = path.join(portal, 'vscode.html');

/** The width shots, which are the ones that vary. The rest are stable. */
const WIDTH_SHOTS = [
  '07-sidebar-narrow',
  '08-sidebar-wide',
  '09-sidebar-narrow-light',
  '10-sidebar-wide-light',
];

const manifest = JSON.parse(readFileSync(path.join(shotDir, 'index.json'), 'utf8'));
const captured = new Map(manifest.shots.map((shot) => [shot.name, shot.caption]));

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- 1. remove PNGs the manifest no longer accounts for ---------------------
//
// The docs guard checks this directly, and an orphan is a picture of a
// build nobody can name.
let removed = 0;
for (const file of readdirSync(shotDir)) {
  if (!file.endsWith('.png')) continue;
  if (captured.has(file.replace(/\.png$/, ''))) continue;
  rmSync(path.join(shotDir, file));
  removed += 1;
}

// --- 2. regenerate the width figures ----------------------------------------
let page = readFileSync(pagePath, 'utf8');

for (const name of WIDTH_SHOTS) {
  const pattern = new RegExp(
    `<figure class="shot"><img src="/docs/tools/screenshots/${name}\\.png".*?</figure>\\n?`,
    's',
  );
  page = page.replace(pattern, '');
}

const figures = WIDTH_SHOTS.filter((name) => captured.has(name)).map((name) => {
  const caption = escapeHtml(captured.get(name));
  return (
    `<figure class="shot"><img src="/docs/tools/screenshots/${name}.png" alt="${caption}" ` +
    `loading="lazy" width="1600" height="1000"><figcaption>${caption}</figcaption></figure>`
  );
});

// Anchored after the standard-width light shot, which is always captured.
const anchor = '<figure class="shot"><img src="/docs/tools/screenshots/06-sidebar-light.png"';
const anchorAt = page.indexOf(anchor);
if (anchorAt === -1) {
  console.error('Could not find the 06-sidebar-light figure to anchor the width shots to.');
  process.exit(1);
}
const insertAt = page.indexOf('\n', anchorAt) + 1;
page = page.slice(0, insertAt) + figures.join('\n') + (figures.length ? '\n' : '') + page.slice(insertAt);

writeFileSync(pagePath, page, 'utf8');

console.log(
  `sync-shots: ${figures.length} of ${WIDTH_SHOTS.length} width figures published, ` +
    `${removed} orphan PNG(s) removed`,
);
if (figures.length < WIDTH_SHOTS.length) {
  // Named, not silent. A missing width shot is a capture that declined,
  // which is a fact about the run rather than a fault to hide.
  const missing = WIDTH_SHOTS.filter((name) => !captured.has(name));
  console.log(`sync-shots: not captured this run: ${missing.join(', ')}`);
}
