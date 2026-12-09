/**
 * The observation this client hands Phase 5's continuity check.
 *
 * Verified ONCE against the real contract (`f6ada36`) by compiling an
 * assignment of `toObservation`'s output to their `SurfaceObservation`,
 * and by running `inspectContinuity` on the result. Those checks live in
 * another repository on another branch, so they cannot run here — what
 * runs here is everything that would make them fail.
 *
 * What that one-off run established, recorded so a later reader does not
 * have to take it on trust:
 *
 *     client-hosted pair -> unverifiable
 *                           ["client_hosted_runtime_not_comparable",
 *                            "subject_not_comparable"]
 *                           isContinuous(...) === false
 *     server-hosted pair -> continuous, isContinuous(...) === true
 *
 * The second is the control. Without it, "unverifiable" could mean the
 * check says that about everything.
 */

import { describe, expect, it } from 'vitest';

import { toObservation } from '../src/session/observation.js';
import type { SessionMeta } from '../src/types.js';

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: '6f1c0c3e-9f1a-4f2b-8f4e-2b7c9d0a1e55',
    workspaceRoot: '/w',
    model: 'claude-opus-5',
    title: 'a session',
    createdAt: '2026-11-26T00:00:00Z',
    updatedAt: '2026-11-26T00:00:00Z',
    turns: 3,
    usage: { input_tokens: 0, output_tokens: 0 },
    status: 'active',
    surface: 'cli',
    ...overrides,
  } as SessionMeta;
}

describe('the observation this client can honestly produce', () => {
  it('OMITS every field it does not know, rather than filling it', () => {
    // The whole reason Phase 5 narrowed the contract. A fabricated
    // `tenantId` would NOT have failed: two zero-uuids compare equal, so
    // the ownership check would have reported agreement for exactly the
    // surfaces that cannot perform it.
    const observed = toObservation(meta()).session;

    expect('sandboxId' in observed).toBe(false);
    expect('tenantId' in observed).toBe(false);
    expect('userId' in observed).toBe(false);
    // Not merely undefined — ABSENT. `{ tenantId: undefined }` serialises
    // into a document and reads as a declared empty value.
    expect(Object.keys(observed).sort()).toEqual(['sessionId', 'topology', 'turns']);
  });

  it('declares the topology that is true of EV-GW-1', () => {
    // `model-gateway`: the model runs server-side, the tools run in this
    // process. That is what makes a runtime comparison impossible here,
    // and claiming `pi-sandbox` would invite a verdict this surface
    // cannot support.
    expect(toObservation(meta()).session.topology).toBe('model-gateway');
  });

  it('names the surface, and never leaks the test value', () => {
    expect(toObservation(meta({ surface: 'cli' })).surface).toBe('cli');
    expect(toObservation(meta({ surface: 'vscode' })).surface).toBe('vscode');
    // `'test'` is not a surface the contract knows; it maps to `cli` so a
    // fixture value never reaches a cross-service document.
    expect(toObservation(meta({ surface: 'test' })).surface).toBe('cli');
  });

  it('carries the turn count, which is the one thing compared for regression', () => {
    expect(toObservation(meta({ turns: 11 })).session.turns).toBe(11);
  });
});
