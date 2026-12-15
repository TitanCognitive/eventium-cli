#!/usr/bin/env node
// Publish guard: refuse to publish when the BUILT bundle's version does not equal
// package.json. The version is baked into dist/ at build time (stamp-build.mjs),
// so a `npm version` bump followed by `npm publish` WITHOUT a rebuild ships a
// stale bundle whose --version misleads. @eventium/cli@0.1.1 shipped reporting
// 0.1.0 exactly this way — and it is self-concealing, because the one string you
// would check to catch it is the one that is wrong. This makes the failure loud
// at publish instead of silent in the registry.
//
// Wired as `prepublishOnly`, so it runs on `npm publish` (not on install/pack).
// It VERIFIES rather than rebuilds: it must stay publish-environment-agnostic
// (the published slice may not carry ../runtime for a prebuild), and a verify
// that refuses a stale bundle forces the releaser to `npm run build` first.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const declared = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;

const bundle = join(pkgDir, 'dist', 'main.js');
if (!existsSync(bundle)) {
  console.error('verify:version — no built bundle at dist/main.js. Run `npm run build` before publishing.');
  process.exit(1);
}

let out;
try {
  out = execFileSync(process.execPath, [bundle, '--version'], { encoding: 'utf8' }).trim();
} catch (err) {
  const reason = err instanceof Error ? err.message : String(err);
  console.error('verify:version — could not run the bundle’s --version: ' + reason);
  process.exit(1);
}

// --version prints e.g. "0.2.0+ab1234c" (version + build sha); compare the base.
const built = out.split('+')[0].trim();
if (built !== declared) {
  console.error(
    'verify:version — MISMATCH: package.json is ' + declared + ' but the built bundle reports ' + out +
      ' (base ' + built + ').\n' +
      'The bundle is stale. Run `npm run build` so the embedded version matches, then publish.\n' +
      'Refusing to publish a package whose --version would mislead every support interaction.',
  );
  process.exit(1);
}
console.log('verify:version — ok: bundle reports ' + out + ', base matches package.json ' + declared + '.');
