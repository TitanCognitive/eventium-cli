import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node18',
  platform: 'node',
  splitting: false,
  treeshake: true,
  // Mappings WITHOUT the source text -- the same remediation cli/tsup.config.ts
  // already carries, which this package was missing.
  //
  // Measured on dist/index.cjs.map: `sourcesContent` embedded 56 files and
  // ~641,000 characters -- the complete TypeScript of @eventium/agent-runtime --
  // into the sourcemaps, which `npm pack` ships because `files: [dist]` carries
  // every file in dist including *.map. The CLI bundles this runtime with
  // `noExternal`, so its own stripped map covered the bundled copy; but this
  // package publishes independently, and its maps re-exposed the whole source
  // (every mcp/transport/memory internal comment, not just a couple) on a public
  // registry. The embedded source TEXT goes here; comments and line numbers are
  // handled by minifyWhitespace below.
  esbuildOptions(options) {
    options.sourcesContent = false;
    // Strip comments from the published bundle. Internal engineering notes --
    // phase attributions and a short commit sha -- reached dist/index.cjs/.js;
    // esbuild removes them as part of whitespace minification. Line numbers
    // collapse, but dist/*.map ships (sourcesContent is false, so no source
    // text), so file:line is restored for a consumer. This does NOT reach the
    // .d.ts declarations (tsup generates those separately); those are cleaned at
    // source so the 553 real doc blocks survive. The disclosure gate enforces both.
    options.minifyWhitespace = true;
  },
});
