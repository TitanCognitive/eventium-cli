/**
 * Two builds of the same CLI release must be distinguishable.
 *
 * `VERSION` is `0.1.0` for every build ever made of this release, so a bug
 * report from an external developer, a server-side log line, or an
 * acceptance result attributed to it names nothing. The extension already
 * carried a stamp for exactly this reason — its absence is a real defect
 * rather than a cosmetic one — and the CLI is the deliverable someone
 * installs.
 *
 * It matters more here, because this identity goes ON THE WIRE as the
 * User-Agent.
 *
 * Written with the temporal fix already in it rather than acquiring one
 * later: the stamp is produced at BUILD time and git is read at TEST time, so
 * comparing those two directly fails whenever anything touches the tree
 * between them — `npm install` is exactly such a thing, and it was
 * reproduced on the extension's copy of this test by construction.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { BUILD_COMMIT, BUILD_ID, BUILT_AT, VERSION } from '../src/identity.js';

// DYNAMIC, because this package's test files compile under a module setting
// that will not take a static ES-module import, and `resolution-mode` tells
// the type side which resolution to use.
const generator = (): Promise<
  typeof import('../../scripts/stamp-build.mjs', { with: { 'resolution-mode': 'import' } })
> => import('../../scripts/stamp-build.mjs');

describe('CLI build identity', () => {
  it('names a commit, or admits it does not know one', () => {
    // `unknown` is a legitimate answer outside a repository. What is not
    // legitimate is an identifier that looks like a commit and is not one.
    expect(BUILD_COMMIT).toMatch(/^([0-9a-f]{7}(\+dirty)?|unknown)$/);
  });

  it('agrees with git about whether anything in its artifact is dirty', async () => {
    // Both readings in ONE moment: `stamp()` is the generator, and the git
    // call below is this test's own. It is not auditing the generator using
    // the generator's answer, and nothing can get between the two.
    //
    // Asked of git INDEPENDENTLY rather than conditioned on what the stamp
    // says, because `if (BUILD_COMMIT.includes('+dirty')) expect(...)` cannot
    // tell a correctly-clean build from a dirty one wrongly reported clean.
    //
    // The SCOPE is computed here from `package.json` rather than imported
    // from the generator, which keeps that independence: importing
    // `artifactInputs()` would check the generator's dirtiness against the
    // generator's own idea of where to look.
    const fresh = (await generator()).stamp();
    const status = execFileSync('git', ['status', '--porcelain', '--', ...artifactScope()], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const treeIsDirty = status.trim() !== '';
    expect(fresh.id.includes('+dirty'), `git says dirty=${treeIsDirty}`).toBe(treeIsDirty);
    expect(fresh.dirty).toBe(treeIsDirty);
  });

  it('scopes dirtiness to the DEPENDENCY GRAPH, not the repository', async () => {
    // CORRECTED 2026-11-25. The original reasoning is kept because only half
    // of it was wrong.
    //
    // It said: "a change in the runtime is a different package's identity",
    // and a stamp going `+dirty` for a sibling edit "would make every
    // package's identity depend on every other package's working state".
    //
    // The second half is a real hazard and is still guarded below. The first
    // half was false: the runtime is not a sibling of this package, it is an
    // INPUT to it. `dist/main.js` is a bundle that CONTAINS the runtime's
    // compiled source — asserted directly in the next test — so a runtime
    // edit changes this artifact's bytes. Scoping to `-- .` reported a clean
    // commit for a build that did not match it, which defeats the only thing
    // the stamp is for: attributing evidence to a build.
    //
    // Found from the vscode side, where the same bug let a staleness check
    // pass on a clean stamp with four files uncommitted in the bundled
    // runtime.
    const { artifactInputs } = await generator();
    const inputs = artifactInputs().map((entry) => path.resolve(process.cwd(), entry));

    // A denominator: one entry means every `file:` dependency was missed,
    // which is the old behaviour and would make the inclusion check vacuous.
    expect(inputs.length).toBeGreaterThanOrEqual(2);

    // Included, because it is bundled in.
    const runtime = path.resolve(process.cwd(), '..', 'runtime');
    expect(inputs, 'the bundled runtime is outside the dirtiness scope').toContain(runtime);

    // EXCLUDED, which is the half of the original worry that was right. The
    // extension is not a dependency of the CLI, so editing it must not dirty
    // the CLI's identity. Without this assertion the fix could have been
    // "scope to the repository", which is the failure the original feared.
    const vscode = path.resolve(process.cwd(), '..', 'vscode');
    expect(inputs, 'an unrelated package leaked into the scope').not.toContain(vscode);
  });

  it('really does bundle the runtime, so the scope above is not hypothetical', () => {
    // The premise, measured rather than assumed. If bundling ever stopped,
    // the test above would keep demanding a widened scope for a reason that
    // had quietly become false.
    const bundle = path.join(process.cwd(), 'dist', 'main.js');
    let contents: string;
    try {
      contents = readFileSync(bundle, 'utf8');
    } catch {
      console.warn('[build-id] bundling UNVERIFIED: dist/main.js has not been built');
      return;
    }
    // A string that exists only in the runtime's permission engine.
    expect(contents).toContain('Permitted by the ');
  });

  /**
   * The dirtiness scope, derived here so the agreement check stays
   * independent: it reads `package.json` the way the generator does, without
   * calling the generator.
   */
  function artifactScope(): string[] {
    const manifest = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const paths = ['.'];
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
      for (const specifier of Object.values(manifest[group] ?? {})) {
        if (specifier.startsWith('file:')) {
          paths.push(path.resolve(process.cwd(), specifier.slice('file:'.length)));
        }
      }
    }
    return paths;
  }

  it('either cites a commit it still matches, or cites none', (ctx) => {
    // Staleness, on the one direction that is temporally safe. A BARE commit
    // is the strong claim — this build is the tree at that commit — so if
    // HEAD has moved the claim is false now whatever was true when it was
    // made. `+dirty` and `unknown` cite no commit, so nothing can be
    // concluded and this must SAY it did not run.
    if (!/^[0-9a-f]{7}$/.test(BUILD_COMMIT)) {
      console.warn(
        `[build-id] staleness UNVERIFIABLE: the stamp cites no commit (${BUILD_COMMIT})`,
      );
      ctx.skip();
      return;
    }
    const head = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim();
    expect(BUILD_COMMIT, 'the build names a commit that is no longer HEAD').toBe(head);
  });

  it('records when it was built, as a real timestamp', () => {
    expect(BUILT_AT).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(Number.isNaN(Date.parse(BUILT_AT))).toBe(false);
  });

  it('combines the release and the build, and they are not the same thing', () => {
    expect(BUILD_ID).toBe(`${VERSION}+${BUILD_COMMIT}`);
    // The distinction the whole file exists for.
    expect(BUILD_ID).not.toBe(VERSION);
  });

  it('is regenerated by the build, not committed', () => {
    // A checked-in stamp is stale the moment anyone else builds, which
    // reintroduces exactly the problem it exists to solve.
    const ignored = readFileSync(path.join(process.cwd(), '.gitignore'), 'utf8');
    expect(ignored).toContain('src/build.ts');
  });

  it('puts the build on the wire, where a server log can read it', () => {
    // Asserted against the source because the alternative is a live request.
    // The point of the stamp for THIS package is that the identity leaves the
    // machine: a User-Agent of `eventium-cli/0.1.0` makes every build ever
    // shipped indistinguishable in someone else's logs.
    const agent = readFileSync(path.join(process.cwd(), 'src', 'agent.ts'), 'utf8');
    expect(agent).toContain('eventium-cli/${BUILD_ID}');
    expect(agent).not.toContain('eventium-cli/${VERSION}');
  });
});

describe('BUILT_AT honours SOURCE_DATE_EPOCH, so a rebuild can be byte-identical', () => {
  // Without it, a rebuild of the qualified 0.3.15 commit differed from the
  // qualified artifact by its timestamp alone (7 bytes), and the publisher had
  // to ship the qualified dist instead of a rebuild.
  it('uses the epoch when set, identically on every call', async () => {
    const { builtAtFrom } = await generator();
    const fixed = { SOURCE_DATE_EPOCH: '1766534400' };
    expect(builtAtFrom(fixed)).toBe('2025-12-24T00:00:00Z');
    expect(builtAtFrom(fixed, () => new Date(0))).toBe(builtAtFrom(fixed, () => new Date(9e12)));
  });

  it('control: without it, the clock is used', async () => {
    const { builtAtFrom } = await generator();
    expect(builtAtFrom({}, () => new Date('2026-01-02T03:04:05.678Z'))).toBe('2026-01-02T03:04:05Z');
  });

  it('refuses a malformed epoch rather than falling back to the clock', async () => {
    const { builtAtFrom } = await generator();
    for (const bad of ['12a', '-1', '1.5', ' 1']) {
      expect(() => builtAtFrom({ SOURCE_DATE_EPOCH: bad }), bad).toThrow(/SOURCE_DATE_EPOCH/);
    }
  });
});
