# Eventium CLI

Source for the [`@eventium/cli`](https://www.npmjs.com/package/@eventium/cli) npm
package — an agentic coding assistant for the terminal, backed by Eventium's
governed Atlas memory.

## Layout — three packages on purpose

This repository intentionally contains three packages, not one:

- **`cli/`** — the publishable `@eventium/cli` package. **The npm artifact is
  built and published from here**, so do **not** run `npm install` at the
  repository root — run it in `cli/`.
- **`runtime/`** — `@eventium/agent-runtime`, which `cli/` bundles at build
  time (it is not published separately).
- **`scripts/`** — the build stamp the CLI build invokes.

Keeping the three together is deliberate: `cli/`'s `file:../runtime` and
`../scripts` paths resolve from a clean clone with no manifest changes, so the
one source of each path stays single rather than forked.

## Use

```bash
npm install -g @eventium/cli      # the published package
```

Build from source: `cd cli && npm ci && npm run build`.

## Tests

```bash
cd runtime && npm ci && npx vitest run
cd cli && npm ci && npm run build && npx vitest run
```

Both suites run from this repository alone. Tests that compare the CLI with
other Eventium clients or with documentation kept elsewhere are not included
here, because they cannot run without those files.

`node scripts/check-public-source.mjs` checks that nothing in the tree refers
to anything outside it.

Licensed under Apache-2.0 — see [LICENSE](LICENSE).
