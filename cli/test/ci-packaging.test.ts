/**
 * The shippable artifacts must be PRODUCED in CI, not only by hand.
 *
 * cd0ac51 added a prebuild hook so a local hand-build rebuilds the runtime it
 * bundles. That GUARDS the hand path; it does not remove it. The path with no
 * enforced ordering was always the hand build of the VSIX and the CLI tarball,
 * because `.gitea/workflows/devtools-suites.yml` ran the three suites and the
 * publication gate but never `vsce package` or `npm pack`. So the only machine
 * that produced shippable bytes was a developer's, and Dec 12 / Dec 15 both
 * ship from there.
 *
 * Producing them in CI closes the class BY CONSTRUCTION rather than guarding
 * it: runtime/dist is gitignored, so a CI checkout has no dist to be stale.
 *
 * This test asserts the packaging job exists and still PACKAGES WITHOUT
 * PUBLISHING. If packaging ever moves out of this workflow, point this test at
 * the new home rather than deleting it -- a silently dropped packaging job is
 * the original gap returning, and it returns looking green.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

// devtools/cli/test -> devtools/cli -> devtools -> <repo root>
const WORKFLOW = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  '.gitea',
  'workflows',
  'devtools-suites.yml',
);
const yml = readFileSync(WORKFLOW, 'utf8');

// Full-line comments are stripped for the "never publishes" check below: this
// file DOCUMENTS the absence of a publish command in prose, so a raw search
// matches the documentation and not an actual command. A real publish would be
// a `run:` line, never a comment -- so dropping comment-only lines leaves
// exactly the commands that would run.
const runnable = yml
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

describe('CI produces the shippable artifacts, not only a developer', () => {
  it('declares a package-artifacts job', () => {
    expect(
      yml,
      'the workflow has no package-artifacts job, so the VSIX and CLI tarball ' +
        'are built only by hand -- the one path where nothing enforces that the ' +
        'bundled runtime was rebuilt first',
    ).toContain('package-artifacts:');
  });

  it('packs the CLI tarball and packages the VSIX', () => {
    expect(yml).toContain('npm pack');
    expect(yml).toContain('npm run package');
  });

  it('attests the packaged bytes with a content hash', () => {
    expect(
      yml,
      'the packaging job produces artifacts but does not attest them; a hash ' +
        'is what lets a later step or a human say which bytes were shipped',
    ).toMatch(/sha256sum/);
  });

  it('PACKAGES but never PUBLISHES -- publication stays owner-gated', () => {
    expect(
      runnable,
      'a publish command appeared in a runnable line of the devtools workflow; ' +
        'publication is owner-gated and must never run from CI',
    ).not.toMatch(/vsce\s+publish|npm\s+publish/);
  });
});
