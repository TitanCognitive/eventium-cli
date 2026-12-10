import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  target: 'node18',
  platform: 'node',
  clean: true,
  sourcemap: true,
  banner: { js: '#!/usr/bin/env node' },
  noExternal: ['@eventium/agent-runtime'],
  // Mappings WITHOUT the source text, and the BUNDLE without comments.
  //
  // `sourcesContent` embedded 63 files and ~512,000 characters -- the
  // complete TypeScript of this package and the bundled runtime -- into
  // `dist/*.map`, which `npm pack` ships. Source comments are written for
  // whoever maintains this code: they quote measurements and record why an
  // approach was rejected, none of which is part of the public interface of
  // a downloaded package.
  //
  // Two outlets, one concern, and only the first was closed at first. The
  // map is handled by `sourcesContent = false`. The bundle needs
  // `minifyWhitespace`: esbuild removes comments only when minifying, and
  // `legalComments: 'none'` does not do it, these being ordinary comments
  // rather than legal ones. It is the narrowest option that works -- it
  // collapses whitespace and strips comments but does NOT mangle
  // identifiers, so names stay readable in diagnostics.
  //
  // Collapsing newlines would otherwise cost stack-trace line numbers, so
  // `main.ts` enables source-map support at startup; the map ships with
  // mappings and no source text, which is what makes that safe.
  //
  // Class-level rather than an edit to any one comment, so the notes written
  // next month are covered too. Verified in the published bytes by
  // `scripts/check-no-source-comments.mjs`, because a configured build and a
  // built artifact are different claims.
  esbuildOptions(options) {
    options.sourcesContent = false;
    options.minifyWhitespace = true;
  },
});
