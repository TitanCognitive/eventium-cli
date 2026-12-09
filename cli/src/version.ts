/**
 * Package version — single source of truth is `package.json`, which
 * `scripts/stamp-build.mjs` reads at build time and emits into the generated
 * `build.ts`. Re-exported here so callers import a stable path and the value
 * can never drift from the published manifest (the defect where the released
 * 0.1.1 reported 0.1.0 from a hand-edited copy).
 */
export { VERSION } from './build.js';
