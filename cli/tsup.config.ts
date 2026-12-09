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
  // Mappings WITHOUT the source text.
  //
  // `sourcesContent` embedded 63 files and ~512,000 characters -- the
  // complete TypeScript of this package and the bundled runtime -- into
  // `dist/*.map`, which `npm pack` ships. Among it, `auth.ts` states that
  // the production authorization server does not verify the PKCE
  // verifier, names the pin it was measured against, and describes the
  // measurement. That is a live weakness on a running service, and a
  // public registry is the wrong place for it.
  //
  // The comment itself is correct and stays: recording that PKCE is
  // decorative until a fix deploys is what stops this client claiming a
  // protection it does not have. The defect was an internal engineering
  // note reaching a PUBLICATION artifact.
  //
  // Class-level rather than an edit to that one comment, so the notes
  // written next month are covered too. Stack traces keep file and line;
  // only the embedded text goes.
  esbuildOptions(options) {
    options.sourcesContent = false;
  },
});
