#!/usr/bin/env node
/**
 * Stamp or clear npm's `gitHead` provenance field at publish time.
 *
 * WHY. npm's own normalizer (`@npmcli/package-json/lib/normalize.js`) resolves
 * `.git/HEAD` as a FILE PATH and swallows any failure with a literal `// do
 * nothing`; it never shells out to git. In a linked git WORKTREE `.git` is a
 * pointer file, not a directory, so that read fails and `gitHead` is dropped
 * SILENTLY -- npm cannot tell a non-git directory from a worktree. Published
 * `@eventium/cli` 0.3.2 AND 0.3.3 both shipped `gitHead: ABSENT` for exactly
 * this reason (published from a detached worktree), so no consumer could tie
 * the published bytes to a source commit.
 *
 * FIX. The normalizer's guard is `if (... && !data.gitHead)`, so it HONOURS a
 * value already present, and `git rev-parse HEAD` works fine in a worktree --
 * exactly where npm's own reader fails. So compute it at publish time:
 *   prepublishOnly: ...verifies... && node scripts/githead.mjs stamp
 *   postpublish:    node scripts/githead.mjs clear
 * Recomputed per publish, correct by construction, and NEVER committed (a stored
 * gitHead is right for one commit and silently wrong for every commit after --
 * which is why it is stamped-then-cleared, and a guard test asserts the committed
 * package.json carries none).
 *
 * Safe to stamp UNCONDITIONALLY here because `npm publish` ships the directory as
 * it stands. It would NOT be safe in a flow that rebuilds from a packed
 * intermediate with no git (e.g. `python -m build`'s sdist->wheel), where the
 * second run would overwrite the real sha with a placeholder; a plain npm publish
 * has no such step, so no don't-downgrade guard is needed.
 *
 * Ported verbatim from the typescript SDK's version.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const mode = process.argv[2];
if (mode !== 'stamp' && mode !== 'clear') {
  console.error('usage: githead.mjs stamp|clear');
  process.exit(2);
}

const path = new URL('../package.json', import.meta.url);
const raw = readFileSync(path, 'utf8');
const pkg = JSON.parse(raw);
// preserve the file's own trailing newline convention
const trailing = raw.endsWith('\n') ? '\n' : '';

if (mode === 'clear') {
  if ('gitHead' in pkg) {
    delete pkg.gitHead;
    writeFileSync(path, JSON.stringify(pkg, null, 2) + trailing);
    console.log('githead: cleared from package.json');
  } else {
    console.log('githead: nothing to clear');
  }
  process.exit(0);
}

let head;
try {
  head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
} catch (err) {
  // FAIL CLOSED. Publishing an artifact nobody can tie to a commit is the defect this
  // script exists to prevent, so a missing commit is a refusal rather than a warning.
  console.error('githead: FAILED to read git HEAD, refusing to publish without provenance');
  console.error(String(err && err.message ? err.message : err));
  process.exit(1);
}
if (!/^[0-9a-f]{40}$/.test(head)) {
  console.error(`githead: refusing to stamp a value that is not a 40-char sha: ${head}`);
  process.exit(1);
}
pkg.gitHead = head;
writeFileSync(path, JSON.stringify(pkg, null, 2) + trailing);
console.log(`githead: stamped ${head}`);
