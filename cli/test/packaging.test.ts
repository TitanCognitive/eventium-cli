/**
 * Would this package actually install if it were published?
 *
 * The defect these tests exist for: `@eventium/agent-runtime` was declared as
 * a runtime dependency with a `file:../runtime` specifier, while tsup bundles
 * it into `dist/main.js` so nothing needs it at runtime. Published, that
 * package would have failed on `npm install -g @eventium/cli` — npm would try
 * to resolve `../runtime` on the user's machine, where it does not exist.
 *
 * It passed every other test, built cleanly, ran correctly from the repo, and
 * packed without complaint. The only thing it could not do is the one thing a
 * published package has to do.
 *
 * None of this publishes anything. Publication is a separate, explicitly
 * authorised step.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(
  readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
) as Record<string, any>;

describe('installability', () => {
  it('declares no dependency npm could not resolve from a registry', () => {
    const unresolvable = Object.entries(manifest.dependencies ?? {}).filter(([, spec]) =>
      typeof spec === 'string' &&
      (spec.startsWith('file:') || spec.startsWith('link:') || spec.startsWith('portal:')),
    );

    expect(
      unresolvable,
      `these would break \`npm install\`: ${unresolvable.map(([name]) => name).join(', ')}`,
    ).toEqual([]);
  });

  it('bundles the runtime rather than depending on it', () => {
    const bundle = path.join(packageRoot, 'dist', 'main.js');
    if (!existsSync(bundle)) {
      throw new Error('dist/main.js is missing; run `npm run build` before the packaging tests.');
    }
    const source = readFileSync(bundle, 'utf8');

    // No import of the workspace package survives in the output...
    expect(source).not.toMatch(/from\s+['"]@eventium\/agent-runtime['"]/);
    expect(source).not.toMatch(/require\(\s*['"]@eventium\/agent-runtime['"]\s*\)/);
    // ...and the runtime's own symbols are present, so it really is inlined
    // rather than merely absent.
    expect(source).toContain('EventiumGatewayTransport');
    expect(source).toContain('PermissionEngine');
  });

  it('keeps the workspace runtime as a build-time input', () => {
    expect(manifest.devDependencies?.['@eventium/agent-runtime']).toBeDefined();
  });
});

describe('the published artifact', () => {
  const packed = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: packageRoot,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    }),
  ) as { files: { path: string }[]; name: string; version: string }[];

  const entry = packed[0]!;
  const files = entry.files.map((file) => file.path);

  /**
   * Nothing shipped may carry the source text of this repository.
   *
   * `dist/main.js.map` embedded `sourcesContent`: 63 files and ~512,000
   * characters, the complete TypeScript of this package and the bundled
   * runtime. Apache-2.0 makes source disclosure intentional, so that was
   * not the problem — what the source SAYS was.
   *
   * Source comments are written for whoever maintains this code. They quote
   * measurements, name where a behaviour was read from, and record why an
   * approach was rejected — useful in the repository, and none of it part of
   * the public interface of a downloaded package.
   *
   * So the fix is structural rather than an edit to any one comment:
   * `sourcesContent: false` for the map, and whitespace minification for the
   * bundle, which is the only esbuild option that strips comments. Both cover
   * the notes written next month.
   */
  it('embeds no source text in anything it publishes', () => {
    for (const file of files.filter((name) => name.endsWith('.map'))) {
      const map = JSON.parse(readFileSync(path.join(packageRoot, file), 'utf8')) as {
        sources?: string[];
        sourcesContent?: unknown;
      };
      expect(
        map.sourcesContent,
        `${file} embeds the source text of ${map.sources?.length ?? 0} files`,
      ).toBeUndefined();
      // Still a usable map: a stack trace keeps its file and line, which
      // is the half worth shipping.
      expect(map.sources?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('carries none of the sentence that proved the leak', () => {
    // THE CANARY, not a blocklist. This exact text was demonstrably
    // present in the tarball; naming it is how a regression of the check
    // above fails with a reason rather than with a size. A rule listing
    // phrases to avoid writing would be the wrong instrument — the fix is
    // structural and this is its positive control.
    for (const file of files) {
      const contents = readFileSync(path.join(packageRoot, file), 'utf8');
      expect(
        /it is not verified|not verified on production/i.test(contents),
        `${file} ships an internal note about an unpatched production weakness`,
      ).toBe(false);
    }
  });
  it('ships the executable, its licence and its readme', () => {
    expect(files).toContain('dist/main.js');
    expect(files).toContain('package.json');
    expect(files).toContain('README.md');
    // `files` listed LICENSE while no LICENSE existed, so the field was a
    // statement of intent rather than a description of the tarball.
    expect(files, 'LICENSE is declared in `files` but missing from the package').toContain(
      'LICENSE',
    );
  });

  it('ships no source, tests or configuration', () => {
    for (const file of files) {
      expect(file.startsWith('src/'), `source leaked into the package: ${file}`).toBe(false);
      expect(file.startsWith('test/'), `tests leaked into the package: ${file}`).toBe(false);
      expect(file.endsWith('.ts'), `TypeScript leaked into the package: ${file}`).toBe(false);
    }
  });

  it('ships nothing that looks like a credential', () => {
    for (const file of files) {
      expect(file).not.toMatch(/(^|\/)\.env/);
      expect(file).not.toMatch(/credentials|secret|\.pem$|\.key$/i);
    }
  });

  it('names the binary the documentation promises', () => {
    // Written the way npm publishes it. './dist/main.js' made `npm publish`
    // rewrite the manifest ("bin[eventium] script name was cleaned") and, after
    // a dry run, leave package.json modified in the working tree.
    expect(manifest.bin).toEqual({ eventium: 'dist/main.js' });
  });

  it('starts the binary with a shebang, so it runs on POSIX', () => {
    const first = readFileSync(path.join(packageRoot, 'dist', 'main.js'), 'utf8').split('\n')[0];
    expect(first).toBe('#!/usr/bin/env node');
  });
});

describe('metadata', () => {
  it('declares the Node range it was built for', () => {
    expect(manifest.engines?.node).toBe('>=18.0.0');
  });

  it('carries a licence, an author and a homepage', () => {
    expect(manifest.license).toBe('Apache-2.0');
    expect(manifest.author).toContain('Titan Virtual');
    expect(manifest.homepage).toMatch(/^https:\/\/developer\.eventium\.ai\//);
  });

  it('keeps the version in step with what the CLI reports', async () => {
    const { VERSION } = await import('../src/version.js');
    expect(manifest.version).toBe(VERSION);
  });

  it('carries no committed gitHead', () => {
    // npm's `gitHead` provenance field is STAMPED at publish time
    // (prepublishOnly) and CLEARED at postpublish by scripts/githead.mjs, so it
    // must never live in the committed manifest: it is correct for exactly one
    // commit and silently wrong for every commit after. This catches a stamp a
    // failed publish left behind before it can be committed.
    //
    // Read FRESH rather than reuse the module-level `manifest`, which is frozen
    // at load — otherwise a stamp applied mid-run would not be observed and the
    // guard could not discriminate. And PARSE the value rather than text-search
    // the file: a sentinel can appear in a comment or string and defeat a search.
    const pkg = JSON.parse(
      readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
    ) as { gitHead?: string };
    expect(pkg.gitHead).toBeUndefined();
  });
});
