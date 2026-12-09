/**
 * Is this runtime's transcribed `ObservedSession` still compatible with
 * Phase 5's real one?
 *
 *     node devtools/scripts/check-continuity-contract.mjs
 *
 * ## Why a script rather than a note saying "verified on 2026-11-26"
 *
 * `session/observation.ts` declares a local copy of a type that lives in
 * another phase's repository, on another branch. That is the right call —
 * a build-time dependency across two repos would couple this runtime's
 * build to theirs for a shape that transcribes in six lines — and the cost
 * is that nothing notices when the real type moves.
 *
 * I verified it once by hand and that run already caught a mistake: I had
 * written the topology union as `'model-gateway' | 'server-hosted'` when
 * it is `"pi-sandbox" | "model-gateway"`, guessed from the concept rather
 * than read. A check performed once is a check that was true once.
 *
 * ## Both directions, and the second is the one that matters
 *
 * Phase 5 named the failure this exists for:
 *
 *   > "The failure mode to watch is a transcribed type that happens to be
 *   > WIDER than the real one — that compiles clean and admits values the
 *   > server rejects, and no typecheck anywhere will tell you."
 *
 * WHICH DIRECTION CATCHES WHAT — measured by mutation, because the first
 * draft of this comment had it backwards:
 *
 *   MINE -> THEIRS   catches my copy being WIDER. `topology: string`
 *                    against their literal union fails HERE, because a
 *                    string is not assignable to
 *                    `"pi-sandbox" | "model-gateway"`. This is the hazard
 *                    quoted above.
 *
 *   THEIRS -> MINE   catches my copy demanding something theirs does not
 *                    supply — an extra required field, or a narrower one.
 *
 * Verified by mutating this runtime's copy both ways and watching the two
 * assignments fail on DIFFERENT lines. A single direction would have
 * missed one, and I could not have said which without running it.
 *
 * ## When the contract is not present
 *
 * Reports SKIPPED and exits 0. It is not part of `verify.sh`: the package
 * is on a branch that may not be checked out, and a gate that fails
 * because a sibling repository is absent would be turned off within a day.
 * A skip prints loudly and says what it did not check — an unrunnable
 * check is never a pass.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const devtools = path.resolve(here, '..');
const platform = path.resolve(devtools, '..', '..');

const CONTRACT = path.join(
  platform,
  'Eventium_Apex-phase5',
  'contracts',
  'eventium-execution-contracts',
  'src',
  'continuity.ts',
);
const MINE = path.join(devtools, 'runtime', 'src', 'session', 'observation.ts');
// TypeScript's own JS entry, run with this node. Not the `.bin` shim:
// the extensionless one is a shell script `execFileSync` cannot spawn, and
// the `.cmd` is refused with EINVAL unless a shell is involved — and a
// shell would reintroduce quoting over paths containing a space, which
// this tree has.
const TSC = path.join(devtools, 'runtime', 'node_modules', 'typescript', 'bin', 'tsc');

if (!existsSync(CONTRACT)) {
  console.log('SKIPPED: the execution-contracts package is not checked out here.');
  console.log(`  looked for: ${CONTRACT}`);
  console.log('  NOT a pass — the transcribed type in observation.ts is unverified this run.');
  process.exit(0);
}
if (!existsSync(TSC)) {
  console.log('SKIPPED: no local tsc. Run `npm install` in devtools/runtime.');
  console.log('  NOT a pass.');
  process.exit(0);
}

const asUrl = (file) => `${file.replace(/\\/g, '/')}`;

const work = mkdtempSync(path.join(os.tmpdir(), 'ev-contract-'));
try {
  writeFileSync(path.join(work, 'package.json'), '{"type":"module"}');
  writeFileSync(
    path.join(work, 'check.mts'),
    `import type { SurfaceObservation as Theirs } from '${asUrl(CONTRACT).replace(/\.ts$/, '.js')}';
import type { SurfaceObservation as Mine } from '${asUrl(MINE).replace(/\.ts$/, '.js')}';

declare const mine: Mine;
declare const theirs: Theirs;

// MINE -> THEIRS: catches my copy being WIDER than theirs, which is the
// case that admits values the server rejects.
const a: Theirs = mine;

// THEIRS -> MINE: catches my copy demanding something theirs does not
// supply — an extra required field, or a narrower one.
const b: Mine = theirs;

void a;
void b;
`,
  );

  const result = execFileSync(
    process.execPath,
    [
      TSC,
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--module',
      'nodenext',
      '--moduleResolution',
      'nodenext',
      '--target',
      'es2022',
      path.join(work, 'check.mts'),
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  void result;
  console.log('OK: observation.ts is assignable to and from the real contract, both directions.');
} catch (error) {
  const detail = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();

  // COULD NOT RUN is not INCOMPATIBLE. tsc reports type errors on stdout,
  // so silence with a non-zero exit means the compiler never got as far as
  // reading the files. The first version of this script called that
  // "INCOMPATIBLE" — a check that could not run, presented as a check that
  // failed, which is the exact conflation it exists to prevent elsewhere.
  if (detail === '') {
    console.error('COULD NOT RUN the contract check, so nothing was verified.');
    console.error(`  ${error.message ?? 'no output from the compiler'}`);
    console.error('  NOT a failure of the types, and NOT a pass.');
    process.exitCode = 2;
  } else {
    console.error('INCOMPATIBLE: the transcribed type no longer matches the contract.\n');
    console.error(detail);
    console.error(
      '\nFIRST assignment failing  -> this copy is WIDER than the contract, so it' +
        '\n                             admits values the server rejects.' +
        '\nSECOND assignment failing -> this copy demands something the contract' +
        '\n                             does not supply.',
    );
    process.exitCode = 1;
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
