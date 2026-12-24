/**
 * Write `<package>/src/build.ts` so two builds of one version are distinguishable.
 *
 * ## Why
 *
 * The extension reported `0.1.0` before and after a rebuild that changed its
 * behaviour. An installed `0.1.0` could be any build ever made, so "the
 * installed extension is 0.1.0" answers nothing — and a production
 * verification cannot be attributed to the build that produced it. That
 * is a real defect rather than a cosmetic one:
 * it is the same class as a service advertising a pin it is not running.
 *
 * ## What it records, and what it refuses to guess
 *
 * The commit, whether the tree was dirty, and when. A dirty tree means the
 * build does NOT correspond to any commit, so it is marked `+dirty` rather
 * than labelled with a commit it does not match — an identifier that is
 * confidently wrong is worse than one that admits it.
 *
 * Outside a repository there is no commit to record, and that is reported as
 * `unknown` rather than substituted with a timestamp dressed up as an
 * identity.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The PACKAGE being stamped, which is the cwd: npm runs a script from the
// directory of the package.json that declares it. Taken from the cwd
// rather than from this file's location because one generator now serves
// several packages -- a second copy is the duplication that makes two
// identities disagree.
const root = process.cwd();

function git(args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/**
 * The identity this build would carry if stamped right now.
 *
 * EXPORTED, and the write below is behind a main guard, because the test
 * that checks this logic used to compare a stamp written at BUILD time
 * against git read at TEST time. Anything touching the tree between those
 * two moments failed the test with no defect present, and `npm install` is
 * exactly such a thing: it dirties `package-lock.json`, the stamp records
 * `+dirty`, npm normalises the lockfile back, and git then reads clean.
 * It reproduces one `npm install` away.
 *
 * Calling this from the test puts both readings in the same moment. The
 * comparison keeps its strength -- the test reads git with its own call,
 * not through this function, so it is not auditing this code using this
 * code's own answer.
 */
/**
 * Every directory whose contents end up inside this package's artifact.
 *
 * The package itself, plus each `file:` dependency, resolved from the
 * manifest rather than listed here. A second list would be a copy of
 * `package.json` and would go stale the next time a dependency moves.
 *
 * Why it is not just `.`: the VS Code extension BUNDLES the runtime —
 * `dist/extension.js` contains the runtime's own source, verified by finding
 * the permission engine's strings inside it. So an uncommitted change in
 * `runtime/` changes the extension's artifact while leaving
 * the extension's own package reading clean.
 *
 * That is how it was found: `vscode` moved from "109 passed, 1 skipped" to
 * "110 passed" with nothing in that package touched. The staleness check had
 * been skipping on a `+dirty` stamp, then ran and passed on a clean one —
 * while four files sat uncommitted in the runtime it bundles. A VSIX built at
 * that moment would have been stamped with a clean commit and would not have been the
 * tree at that commit.
 *
 * The old comment — "a change in the runtime is a different package's
 * identity" — was true of the git invocation and false of the artifact. The
 * stamp exists precisely so evidence can be attributed to a build, and the
 * rule is that evidence must come from a clean one, so a clean claim that
 * does not cover the artifact's real inputs defeats the whole mechanism.
 */
export function artifactInputs() {
  const paths = ['.'];
  try {
    const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const specifier of Object.values(manifest[group] ?? {})) {
        if (typeof specifier !== 'string' || !specifier.startsWith('file:')) continue;
        paths.push(path.resolve(root, specifier.slice('file:'.length)));
      }
    }
  } catch {
    // An unreadable manifest leaves `.`, which is the OLD behaviour and
    // therefore no worse than before. It is not silently fine, though: a
    // narrower scope can only under-report dirt, so it fails toward a clean
    // claim. Reported rather than swallowed.
    console.warn('[stamp] could not read package.json; dirtiness covers this package only');
  }
  return paths;
}

/**
 * When the build happened, for BUILT_AT.
 *
 * Honours SOURCE_DATE_EPOCH (https://reproducible-builds.org/specs/source-date-epoch/):
 * with it set, two builds of the same commit are byte-identical. Without it,
 * BUILT_AT was wall-clock time, so a rebuild of a qualified commit differed
 * from the qualified artifact by its timestamp alone (measured on 0.3.15: 7
 * bytes) -- the publisher had to ship the qualified dist rather than a rebuild.
 * For a release: SOURCE_DATE_EPOCH=$(git log -1 --format=%ct).
 *
 * A malformed value FAILS rather than falling back: a silently ignored epoch
 * is a reproducible build that is not.
 */
export function builtAtFrom(env = process.env, now = () => new Date()) {
  const raw = env.SOURCE_DATE_EPOCH;
  if (raw === undefined || raw === '') return now().toISOString().replace(/\.\d+Z$/, 'Z');
  if (!/^\d{1,12}$/.test(raw)) {
    throw new Error(`SOURCE_DATE_EPOCH must be a whole number of seconds since 1970, got ${JSON.stringify(raw)}`);
  }
  return new Date(Number(raw) * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
}

export function stamp() {
  const commit = git(['rev-parse', '--short=7', 'HEAD']);
  // `--porcelain` is empty exactly when the tree is clean, across every
  // directory that contributes to this package's artifact -- not just this
  // one. See `artifactInputs`.
  const dirty = git(['status', '--porcelain', '--', ...artifactInputs()]) !== '';
  return {
    commit,
    dirty,
    builtAt: builtAtFrom(),
    id: commit === '' ? 'unknown' : dirty ? `${commit}+dirty` : commit,
  };
}
const { id, builtAt } = stamp();

// The version is NOT a second hand-maintained copy: it is read from the same
// package.json that npm publishes and emitted into build.ts, so
// `eventium --version` cannot drift from the published manifest — the defect
// where the released 0.1.1 reported 0.1.0 because a hand-edited src/version.ts
// was not kept in step. One source, one truth.
let version = '0.0.0';
try {
  version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? '0.0.0';
} catch {
  console.warn('[stamp] could not read package.json version; using 0.0.0');
}

const contents = `/**
 * Generated by scripts/stamp-build.mjs. Do not edit.
 *
 * Regenerated on every build, so two builds of the same package version are
 * distinguishable. \`+dirty\` means the tree had uncommitted changes and the
 * build therefore matches no commit.
 */

/** Package version, read from package.json at build time (single source). */
export const VERSION = ${JSON.stringify(version)};

/** Short commit this was built from, or \`unknown\` outside a repository. */
export const BUILD_COMMIT = ${JSON.stringify(id)};

/** When it was built. */
export const BUILT_AT = ${JSON.stringify(builtAt)};
`;

// Only when RUN, not when imported. The test imports this file to call
// `stamp()`; a top-level write would mean `npm test` rewriting a source
// file as a side effect of reading it.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'build.ts'), contents, 'utf8');
  process.stdout.write(`build stamp: ${id} at ${builtAt}\n`);
}
