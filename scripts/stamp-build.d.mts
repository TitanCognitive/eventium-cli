/**
 * Types for `stamp-build.mjs`, so the build-identity test can import it.
 *
 * The test calls `stamp()` to read the identity this build WOULD carry right
 * now, which is what closed the gap between stamping at build time and
 * reading git at test time. A plain `.mjs` import is an implicit `any` under
 * `strict`, and `npm test` runs `tsc --noEmit` before vitest — which is how
 * this file came to exist rather than being discovered later.
 */

/** The identity this build would carry if stamped right now. */
export declare function stamp(): {
  /** Short HEAD, or `''` outside a repository. */
  readonly commit: string;
  /**
   * Whether any directory contributing to this package's artifact has
   * uncommitted changes -- this package AND its `file:` dependencies.
   *
   * Not just this subtree. The extension bundles the runtime, so runtime
   * dirt changes the extension's artifact; scoping to the subtree reported
   * a clean commit for a build that did not match it.
   */
  readonly dirty: boolean;
  /** ISO 8601, seconds precision. */
  readonly builtAt: string;
  /** `<commit>`, `<commit>+dirty`, or `unknown`. */
  readonly id: string;
};

/**
 * Every directory whose contents reach this package's artifact.
 *
 * `'.'` plus each `file:` dependency, resolved absolute. Exported so a test
 * can assert the scope covers what the bundle really contains, rather than
 * waiting for a dirty tree to reveal that it does not.
 */
export declare function artifactInputs(): string[];

/**
 * BUILT_AT: SOURCE_DATE_EPOCH when set (so a rebuild is byte-identical),
 * otherwise the current time. Throws on a malformed SOURCE_DATE_EPOCH.
 */
export declare function builtAtFrom(env?: Record<string, string | undefined>, now?: () => Date): string;
