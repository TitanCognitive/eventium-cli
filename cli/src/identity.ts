/**
 * What this CLI IS, as opposed to which release it belongs to.
 *
 * `VERSION` is `0.1.0` for every build ever made of this release, so a bug
 * report, a server log line or an acceptance result attributed to it names
 * nothing. The extension already carries a stamp for exactly this reason —
 * Phase 2 called it a real defect rather than a cosmetic one — and the CLI is
 * the deliverable an external developer actually installs.
 *
 * It matters more here than there, because this identity goes ON THE WIRE:
 * `agent.ts` sends it as the User-Agent, so a server-side log can tell two
 * builds apart instead of seeing `0.1.0` forever.
 */

import { BUILD_COMMIT, BUILT_AT } from './build.js';
import { VERSION } from './version.js';

/**
 * `0.1.0+abc1234`, or `0.1.0+abc1234+dirty`, or `0.1.0+unknown`.
 *
 * Valid semver: everything after the first `+` is build metadata. A dirty
 * tree corresponds to no commit, so it says so rather than claiming one —
 * an identifier that is confidently wrong is worse than one that admits it.
 */
export const BUILD_ID = `${VERSION}+${BUILD_COMMIT}`;

export { BUILD_COMMIT, BUILT_AT, VERSION };
