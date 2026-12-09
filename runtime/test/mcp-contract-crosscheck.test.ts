/**
 * Cross-check: the hand-read MCP_MEMORY_CONTRACT must agree with the
 * AUTHORITATIVE generated artifact, now that the artifact has stabilised.
 *
 * tool-contract.ts was deliberately read first-hand from `atlas_mcp/server.py`
 * rather than seeded from the generated artifact, because at the time the
 * artifact was on an unmerged branch, carried 27 entries against 23 callable,
 * and had no execution-match -- an incomplete artifact used as a seed would
 * propagate its gaps into everything validated against it. Phase 2 has since
 * resolved all three (a `callable_by_client` flag; execution-match `62d04b3`;
 * and offline-vendored distribution `4ff0350`). So the move stated in that
 * file's own docblock is now executable: LOAD the artifact and CROSS-CHECK the
 * hand-read entries against it. A divergence is a finding in one or the other,
 * never a silent overwrite.
 *
 * The vendored copy is drift-checked against its lock by `pin_tool_contract.py`
 * in CI (the mcp-contract-drift job) -- that is the content/sha half. THIS test
 * is the other half: that the CLIENT's view of the four memory tools' argument
 * NAMES and SCALAR BOUNDS matches what the server registers. Those are the
 * dimensions the client validator enforces, and the dimensions the six-instance
 * divergence family actually broke ({content} vs text, {limit} vs count,
 * {summary} vs text) -- every one an argument-NAME mismatch.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { MCP_MEMORY_CONTRACT } from '../src/mcp/tool-contract.js';

// devtools/runtime/test -> devtools/runtime -> devtools -> devtools/contract
const ARTIFACT = path.resolve(
  __dirname,
  '..',
  '..',
  'contract',
  'eventium-mcp-tool-contract.v1.json',
);

interface ArtifactArg {
  required?: boolean;
  minimum?: number;
  maximum?: number;
  // Phase 2 split the former overloaded `min_items_or_chars` (896b0f5) into
  // type-specific keys: minLength/maxLength for strings, minItems/maxItems for
  // arrays, minimum/maximum for integers. One key for two meanings was the same
  // name-divergence family this whole effort exists to remove.
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
}
interface ArtifactTool {
  arguments?: Record<string, ArtifactArg>;
  callable_by_client?: boolean;
}
const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8')) as {
  tools: Record<string, ArtifactTool>;
};

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

describe('the hand-read memory contract agrees with the generated artifact', () => {
  // COMPLETENESS, the OTHER direction (added 2026-12-08). The per-tool loop
  // below validates the tools the hand-read KNOWS; it cannot notice one it does
  // NOT know. That is exactly how memory_persist (the server's 5th memory tool)
  // stayed absent from MCP_MEMORY_CONTRACT and from MEMORY_RISK for a while --
  // a tool present in the artifact but missing from the hand-read was never
  // iterated, so every per-tool test passed. This asserts the reverse.
  it('covers every callable memory_* tool the artifact advertises', () => {
    const artifactMemory = Object.keys(artifact.tools).filter(
      (n) => n.startsWith('memory_') && artifact.tools[n]?.callable_by_client === true,
    );
    const missing = artifactMemory.filter((n) => !(n in MCP_MEMORY_CONTRACT));
    expect(
      missing,
      'memory tool(s) advertised + callable in the artifact but missing from MCP_MEMORY_CONTRACT',
    ).toEqual([]);
  });

  for (const toolName of Object.keys(MCP_MEMORY_CONTRACT)) {
    const spec = MCP_MEMORY_CONTRACT[toolName]!;
    const tool = artifact.tools[toolName];

    it(`${toolName}: is in the artifact and a client may call it`, () => {
      expect(
        tool,
        `${toolName} is in the client contract but not in the generated artifact`,
      ).toBeDefined();
      expect(
        tool?.callable_by_client,
        `${toolName} is not callable_by_client in the artifact -- validating ` +
          `against a tool a client cannot call is validating a non-contract`,
      ).toBe(true);
    });

    it(`${toolName}: required/optional argument NAMES match the server`, () => {
      const args = tool?.arguments ?? {};
      const artifactRequired = sorted(
        Object.keys(args).filter((n) => args[n]?.required === true),
      );
      const artifactAll = sorted(Object.keys(args));
      const mineRequired = sorted(spec.required);
      // Dedupe: an array-of-objects arg (e.g. `summaries`) appears in BOTH
      // `required` and `items`, and it is still one argument name.
      const mineAll = sorted([
        ...new Set([
          ...spec.required,
          ...(spec.optional ?? []),
          ...Object.keys(spec.items ?? {}),
        ]),
      ]);
      expect(mineRequired, `${toolName}: required args drifted from the artifact`).toEqual(
        artifactRequired,
      );
      expect(mineAll, `${toolName}: the argument set drifted from the artifact`).toEqual(
        artifactAll,
      );
    });

    it(`${toolName}: scalar numeric bounds match the server, both directions`, () => {
      const args = tool?.arguments ?? {};
      const bounds = spec.bounds ?? {};
      // Every bound the client encodes must match the server.
      for (const arg of Object.keys(bounds)) {
        const b = bounds[arg];
        expect(args[arg]?.minimum, `${toolName}.${arg}: min drifted`).toBe(b?.min);
        expect(args[arg]?.maximum, `${toolName}.${arg}: max drifted`).toBe(b?.max);
      }
      // And every scalar bound the SERVER declares must be one the client
      // encodes -- a server bound the client silently ignores is a gap.
      for (const arg of Object.keys(args)) {
        const meta = args[arg];
        if (typeof meta?.minimum === 'number' || typeof meta?.maximum === 'number') {
          expect(
            bounds[arg],
            `${toolName}.${arg}: the server declares a scalar bound the client does not encode`,
          ).toBeDefined();
        }
      }
    });
  }

  it('the length/item bounds the client does NOT encode are exactly the known set', () => {
    // A documented, ASSERTED scope boundary, not silence. The client validator
    // targets argument-NAME divergence and scalar integer bounds -- the
    // dimensions that broke six times. String length (non-empty text/query, via
    // minLength) and array length (summaries 1..50, via minItems/maxItems) are
    // declared by the server and enforced server-side; the client does not
    // re-encode them. Phase 2 affirmed keeping this boundary rather than
    // widening the validator to chase a class that has never broken. If the
    // server adds a NEW length/item bound to a memory tool, this fails on
    // purpose so a human decides whether the client should enforce it too -- the
    // gap stays visible rather than drifting.
    const lengthBounded: Record<string, Record<string, number>> = {};
    for (const toolName of Object.keys(MCP_MEMORY_CONTRACT)) {
      const args = artifact.tools[toolName]?.arguments ?? {};
      for (const [arg, meta] of Object.entries(args)) {
        const entry: Record<string, number> = {};
        if (meta.minLength !== undefined) entry.minLength = meta.minLength;
        if (meta.maxLength !== undefined) entry.maxLength = meta.maxLength;
        if (meta.minItems !== undefined) entry.minItems = meta.minItems;
        if (meta.maxItems !== undefined) entry.maxItems = meta.maxItems;
        if (Object.keys(entry).length > 0) lengthBounded[`${toolName}.${arg}`] = entry;
      }
    }
    expect(lengthBounded).toEqual({
      'memory_store.text': { minLength: 1 },
      'memory_recall.query': { minLength: 1 },
      'memory_consolidate.summaries': { minItems: 1, maxItems: 50 },
    });
  });
});
