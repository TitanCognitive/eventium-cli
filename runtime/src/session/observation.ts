/**
 * This client's session, in the shape the execution-continuity check reads.
 *
 * `inspectContinuity(before, after)` decides whether ONE runtime served a
 * session across two surfaces. The failure it exists to catch is silent
 * from the client that initiated the handoff: "continuity worked" and
 * "continuity duplicated execution" look identical from there, so only a
 * comparison of two observations can tell.
 *
 * ## What this surface can honestly supply, and what it cannot
 *
 * The contract's first version required `tenantId`, `userId` and
 * `projectId`. This client holds none of them as IDENTITY — a CLI or VS
 * Code session is bound to a workspace PATH, and the server derives
 * identity from the credential without sending it back. So the only way to
 * call the function was to invent three UUIDs, and the answer it would have
 * returned for this surface is "cannot tell".
 *
 * **Since 2026-11-27 a developer MAY configure a `projectId`**, which the
 * transport sends as `X-Eventium-Project-Id` to select a scope. Do not
 * reach for it here. It is optional, so it is present for some sessions and
 * absent for others, and a sometimes-present identifier in an evidence path
 * is worse than an absent one: the comparison would succeed for whoever
 * happened to have configured one and stay `unverifiable` for everyone
 * else, which reads as a difference between surfaces rather than a
 * difference in configuration. A scope selector is not a tenancy claim.
 *
 * The check was narrowed rather than this client adapting to it. The
 * reason that mattered is worth keeping: a fabricated `tenantId` would NOT
 * have failed — two zero-uuids compare equal, so the ownership check would
 * have reported agreement for exactly the surfaces that cannot perform it.
 * Made-up data entering an evidence path is a vacuous pass one step
 * earlier than usual.
 *
 * ## What the verdict will be, and why that is correct
 *
 * `unverifiable`, with `client_hosted_runtime_not_comparable`. EV-GW-1 runs
 * the model server-side and the TOOLS in this process, so there is no
 * sandbox id to match against anything. **That is not a defect and it is
 * not a pass** — `isContinuous()` returns false for it, deliberately.
 *
 * Directions 1–2 (CLI ↔ VS Code) are verified by `cross-surface.test.ts`
 * instead, which checks the thing that is actually true of them: one store,
 * one machine, same workspace. The server-hosted handoff is where
 * `inspectContinuity` earns its keep.
 */

import type { SessionMeta } from '../types.js';

/**
 * Structurally identical to `ObservedSession` in
 * `@eventium/execution-contracts`, declared here rather than imported.
 *
 * Not a copy for its own sake: that package lives in a separate
 * repository, and taking a build-time dependency on it
 * would couple this runtime's build to that one. The shape is small, it is
 * checked against the real type by a one-off assignment during review, and
 * a drift shows up the moment a real observation is exchanged.
 */
export interface ObservedSession {
  readonly sessionId: string;
  // `pi-sandbox`, not `server-hosted`. The second half of this
  // union was first guessed from the concept rather than read from the
  // contract's topology definition, and a
  // typecheck against the real contract rejected it. A locally declared
  // copy of someone else's type is only as good as the reading that
  // produced it, which is why it was checked rather than assumed.
  readonly topology: 'model-gateway' | 'pi-sandbox';
  readonly turns: number;
  readonly sandboxId?: string;
  readonly tenantId?: string;
  readonly userId?: string;
}

export interface SurfaceObservation {
  readonly surface: string;
  readonly session: ObservedSession;
}

/**
 * Describe a local session the way the continuity check reads one.
 *
 * Every optional field is OMITTED rather than filled with a placeholder.
 * That is the whole point of the contract change: `sandboxId: undefined`
 * and `sandboxId: '00000000-…'` produce different verdicts, and only the
 * first is true of a client-hosted session.
 */
export function toObservation(meta: SessionMeta): SurfaceObservation {
  return {
    // `'test'` is not a surface the contract knows; it maps to `cli`, the
    // same way `toPortable` handles it, so a fixture value never reaches a
    // cross-service document.
    surface: meta.surface === 'vscode' ? 'vscode' : 'cli',
    session: {
      sessionId: meta.id,
      // EV-GW-1: the model runs server-side, the tools run here. There is
      // no sandbox, which is exactly why a comparison cannot settle
      // anything for this surface.
      topology: 'model-gateway',
      turns: meta.turns,
    },
  };
}
