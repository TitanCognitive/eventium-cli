/**
 * Step 3 of the onboarding sequence — "select execution environment" — has no
 * remote option, and this is the guard that will tell someone when it does.
 *
 * ## The measured dependency
 *
 * §2 of the onboarding directive forbids using its deferral provision for
 * remote execution, so this is NOT a deferral by choice. It is architecturally
 * unavailable, and the measurement says so:
 *
 * The published contract carries **42 operations** (read live and
 * unauthenticated from `https://api.eventium.ai/api/openapi.json`,
 * 127,743 bytes, on 2026-11-28 — an identical operation set to the
 * `contract/published/` snapshot taken 2026-11-21, so no drift). **None of them
 * is a remote execution target.** No Apex provisioning, no workspace runtime,
 * no remote filesystem, shell or pty, no sandbox operation.
 *
 * The only server-side execution primitive published is
 * `POST /api/mcp/tools/invoke`, which invokes an installed MCP tool. **That is
 * remote tool invocation, not a remote engineering workflow.** A developer
 * cannot get a checkout, a filesystem or a shell through it, so presenting it
 * as remote execution would be precisely the misrepresentation §7 forbids —
 * "do not misrepresent remote agent execution as full remote IDE support".
 *
 * §12 closes the other route: "do not create another remote execution engine".
 * Building a transport to an unpublished Apex path would be exactly that, and
 * the contract gate would refuse the spelling anyway.
 *
 * So the honest position is: both clients execute locally, they can *scope* a
 * remote workspace and project which the service authorizes, and that is
 * attribution rather than remote execution. The directive's "developers must not
 * be required to clone locally" holds today only through Apex in a browser, not
 * through these clients.
 *
 * ## Why a test and not a note
 *
 * A comment saying "revisit when a remote execution operation is published"
 * stops applying silently. This fails the moment one appears in the snapshot,
 * which forces someone back to step 3 instead of leaving a stale paragraph in
 * a status document. Same shape as the forward guard in
 * `runtime/test/r1x-089-ceiling-claim.test.ts`.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

interface OperationSnapshot {
  readonly source?: string;
  readonly fetched?: string;
  readonly operations: readonly string[];
}

const SNAPSHOT: OperationSnapshot = JSON.parse(
  readFileSync(new URL('../../contract/published/openapi-operations.json', import.meta.url), 'utf8'),
) as OperationSnapshot;

/**
 * Shapes a remote execution target would plausibly take. Deliberately broad:
 * a narrow list built only from spellings already seen would generalise exactly
 * as far as those spellings — the mistake that let a third copy of an
 * unsubstantiated claim survive a guard earlier tonight.
 */
const REMOTE_EXECUTION = [
  /remote/i,
  /\/exec\b/i,
  /\/run\b/i,
  /apex/i,
  /provision/i,
  /\/(files?|fs|shell|terminal|pty)\b/i,
  /sandbox/i,
  /workspaces\/[^/]+\/(runtime|environment|session)/i,
];

describe('step 3 has no remote execution option, and will say when it does', () => {
  it('reads a real snapshot with a known operation in it', () => {
    // THE POSITIVE CONTROL, and it is not ceremonial here: the first version of
    // this scan iterated the snapshot's five metadata keys instead of its
    // operations, so EVERY pattern returned zero — including the control. The
    // conclusion "no remote execution exists" would have been confidently
    // wrong, produced by scanning the wrong object.
    expect(SNAPSHOT.operations.length).toBeGreaterThanOrEqual(40);
    expect(SNAPSHOT.operations).toContain('POST /api/mcp/tools/invoke');
    expect(SNAPSHOT.operations).toContain('POST /api/dev/agent/turn');
  });

  it('publishes NO remote execution target', () => {
    // THE CRITERION. Offending operations are named, not counted, so a failure
    // says which route appeared and sends the reader to step 3.
    const offending = SNAPSHOT.operations.filter((operation) =>
      REMOTE_EXECUTION.some((pattern) => pattern.test(operation)),
    );
    expect(offending).toEqual([]);
  });

  it('keeps `tools/invoke` distinct from remote execution, deliberately', () => {
    // It IS a server-side execution primitive, and it is NOT a remote
    // engineering workflow: no checkout, no filesystem, no shell. The
    // distinction is the whole of §7's warning, so it is asserted rather than
    // left to a reader's judgement -- and if the criterion above ever starts
    // matching it, that is a bug in the patterns, not a new capability.
    expect(SNAPSHOT.operations).toContain('POST /api/mcp/tools/invoke');
    expect(
      REMOTE_EXECUTION.some((pattern) => pattern.test('POST /api/mcp/tools/invoke')),
    ).toBe(false);
  });

  it('records where and when the snapshot came from', () => {
    // A dependency claim bound to an undated file is a claim nobody can expire.
    // The live spec was re-read on 2026-11-28 and matched this set exactly.
    expect(SNAPSHOT.source).toContain('api.eventium.ai');
    expect(SNAPSHOT.fetched).toMatch(/^\d{4}-\d{2}-\d{2}/);
  });
});
