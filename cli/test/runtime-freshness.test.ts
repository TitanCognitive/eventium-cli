/**
 * Both clients must REBUILD the runtime they bundle, not inherit whatever
 * `runtime/dist` happens to be on disk.
 *
 * ## The gap this closes, and it is narrow on purpose
 *
 * Owner directive 2026-12-04: verify that the final CLI and VS Code packages
 * contain the corrected runtime rather than stale distribution artifacts.
 *
 * Most of that was already safe, and the parts that were safe are worth
 * stating so nobody "fixes" them again:
 *
 *   - `.gitea/workflows/devtools-suites.yml` builds the runtime FIRST, with a
 *     comment saying why. CI is not the hazard.
 *   - `stamp-build.mjs` scopes dirtiness through `artifactInputs()`, which
 *     resolves `file:` specifiers from the manifest — and both clients DO
 *     declare `@eventium/agent-runtime: file:../runtime`, in
 *     `devDependencies`. So a dirty runtime tree already stamps `+dirty`.
 *   - `vscode/test/build-id.test.ts` already asserts that scope, and that a
 *     bare commit stamp still equals HEAD.
 *
 * What none of those covers is a CLEAN tree with a STALE `runtime/dist`:
 *
 *   1. `runtime/dist` is gitignored, so `git checkout <other-commit>` leaves
 *      the previous build sitting there;
 *   2. the clients resolve `@eventium/agent-runtime` through the runtime's
 *      `exports`, which point at `./dist/index.js` — the BUILT output, not
 *      the source;
 *   3. `build` was `npm run stamp && tsup`, with no runtime prerequisite;
 *   4. git is clean, so the stamp is a bare commit and every existing check
 *      passes.
 *
 * The artifact then contains the runtime from the OLD commit while carrying a
 * confident, correct-looking stamp for the new one. Dirtiness is not
 * freshness: the stamp guards against uncommitted SOURCE, and this is an
 * unrebuilt ARTIFACT.
 *
 * ## Measured, not reasoned
 *
 * Found by rebuilding the runtime and comparing bytes rather than mtimes:
 *
 *     runtime/dist/index.js   before 298_384 B   after rebuild 299_198 B
 *     identifiers the stale bundle lacked:
 *       McpClientOptions, canonicalSessionId, Canonical, scoped
 *
 * So a hand-built VSIX at that moment would have shipped without the MCP
 * client's session-identity work. And CI would not have caught it, because CI
 * does not PRODUCE the shippable artifacts — the workflow runs suites and the
 * publication gate; there is no `vsce package` and no `npm pack` in it. The
 * VSIX and the CLI tarball are built by hand, which is the one path where
 * nothing enforced the ordering.
 *
 * ## Why a `prebuild` hook and not a longer `build` string
 *
 * npm runs `prebuild` before `build` automatically, so `package` — which is
 * `npm run build && …vsce package` — inherits it without being edited. One
 * hook covers every entry point rather than each script remembering.
 *
 * ## Why one test file covers both packages
 *
 * The property is cross-package: the CLI and the extension must agree about
 * it, and a copy of this test in each would be two assertions that can
 * disagree. It reads both manifests from disk.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const DEVTOOLS = path.resolve(__dirname, '..', '..');
const CLIENTS = ['cli', 'vscode'] as const;

function manifest(pkg: string): {
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
} {
  return JSON.parse(readFileSync(path.join(DEVTOOLS, pkg, 'package.json'), 'utf8'));
}

describe('the bundled runtime is rebuilt, not inherited', () => {
  it.each(CLIENTS)('%s builds the runtime before building itself', (pkg) => {
    const scripts = manifest(pkg).scripts ?? {};
    expect(
      scripts.prebuild,
      `${pkg} has no prebuild hook, so \`npm run build\` bundles whatever ` +
        `runtime/dist is on disk. runtime/dist is gitignored, so a checkout ` +
        `leaves the previous build in place and the stamp still reads clean.`,
    ).toBeDefined();
    expect(scripts.prebuild).toContain('../runtime');
  });

  it.each(CLIENTS)('%s still declares the runtime as a file: dependency', (pkg) => {
    // This is what makes `artifactInputs()` cover the runtime, so a dirty
    // runtime tree stamps `+dirty`. The prebuild hook handles freshness; this
    // handles attribution. Both are needed and neither implies the other --
    // and I initially read this as ABSENT by printing only `dependencies`,
    // which is why the test names the group it looks in.
    const m = manifest(pkg);
    const groups = { ...(m.dependencies ?? {}), ...(m.devDependencies ?? {}) };
    expect(
      groups['@eventium/agent-runtime'],
      `${pkg} must declare @eventium/agent-runtime as a file: specifier in ` +
        `dependencies or devDependencies, or stamp-build.mjs cannot scope ` +
        `dirtiness to the runtime it bundles`,
    ).toMatch(/^file:/);
  });

  it('the runtime resolves to its BUILT output, which is why freshness matters', () => {
    // A positive control on this suite's own premise. If the runtime ever
    // exported its source directly, `prebuild` would be unnecessary and these
    // tests would be guarding a property that no longer exists -- passing,
    // and meaningless.
    const runtime = JSON.parse(
      readFileSync(path.join(DEVTOOLS, 'runtime', 'package.json'), 'utf8'),
    ) as { exports?: Record<string, { import?: { default?: string } }> };
    const entry = runtime.exports?.['.']?.import?.default ?? '';
    expect(
      entry,
      'the runtime no longer resolves to dist/; if it now exports source, ' +
        'the prebuild requirement above is obsolete and should be removed ' +
        'rather than left as a guard over nothing',
    ).toContain('dist/');
  });
});
