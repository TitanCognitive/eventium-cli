/**
 * Client-side MCP tool-call argument contract + validator.
 *
 * ## Why this exists
 *
 * Six times in one day a producer and a consumer named the same field
 * differently and nothing caught it: the CLI sent `memory_store {content}` where
 * the broker requires `text`; `memory list` sent `{limit}` for `count`; the
 * runtime auto-ingest sent `{content}`; and three more on other surfaces. Each
 * client hardcodes argument names against a schema that exists only inside the
 * server, so every client is a separate uncontrolled copy and every divergence
 * is silent. This is the client-side half of the structural fix: ONE contract,
 * and a validator every surface can assert its tool-call arguments against.
 *
 * ## Provenance — and why this is NOT the generated artifact
 *
 * These entries are verified FIRST-HAND against the deployed broker
 * `atlas_mcp/server.py` (the `@mcp.tool()` signatures: `memory_store`,
 * `memory_recall`, `memory_recent`, `memory_consolidate`). They are deliberately
 * NOT seeded from Phase 2's generated artifact
 * `eventium-mcp-tool-contract.v1.json` (`7057302`), which at the time of writing
 * is (a) on an unmerged branch, (b) carries 27 capability entries against a live
 * `server_tool_count` of 23 — so presence in it does not mean a client may call
 * the tool (four gated-unadvertised, filter unresolved), and (c) lacks the
 * server-side execution-match half (advertised-vs-actual) that alone catches a
 * LYING contract such as `atlas.recall`'s inert `max_results`.
 *
 * An incomplete artifact used as a seed propagates its gaps into everything
 * validated against it. So the authoritative source here is the server source,
 * read by hand. When the generated artifact stabilizes (27-vs-23 resolved with a
 * `callable` flag, execution-match established), the intended move is to LOAD it
 * as the source and CROSS-CHECK these hand-read entries against it — a
 * divergence is then a finding in one or the other, not a silent overwrite.
 *
 * ## What a client-side validator can and cannot catch
 *
 * It catches every CLIENT-side divergence — a call site, or an advertised
 * catalogue EXAMPLE, that names an argument the contract does not. It does NOT
 * catch a lying contract: if the server advertises `max_results` and ignores it,
 * a faithful client sends what was advertised and nothing here is wrong. That
 * class needs the server-side execution-match tests, which are Phase 2's lane.
 */

/** The argument contract for one tool. */
export interface ToolArgSpec {
  /** Argument names that MUST be present. */
  readonly required: readonly string[];
  /** Argument names that MAY be present. Anything else is an unknown arg. */
  readonly optional?: readonly string[];
  /** Inclusive numeric bounds for scalar args, when the server states them. */
  readonly bounds?: Readonly<Record<string, { readonly min?: number; readonly max?: number }>>;
  /**
   * For an arg that is an ARRAY OF OBJECTS, the per-element contract, keyed by
   * that arg's name. Each element of the named array is validated against it.
   * This is what lets the validator catch a catalogue example whose list items
   * carry the wrong field (e.g. `summaries: [{ summary }]` where each item
   * requires `text`).
   */
  readonly items?: Readonly<Record<string, ToolArgSpec>>;
}

export type ToolContract = Readonly<Record<string, ToolArgSpec>>;

/**
 * The governed Atlas memory tools, verified first-hand from `atlas_mcp/server.py`.
 *
 * - memory_store      : `text` required; `payload`, `index_phrasings` optional.
 * - memory_recall     : `query` required; `max_results` (1..50), `alt_phrasings` optional.
 * - memory_recent     : `count` (1..50, server default 10) optional — no required args.
 * - memory_consolidate: `summaries` required (a list, 1..50); each item requires
 *                       non-empty `text`, with `sources`/`entities`/`supersedes`
 *                       as optional provenance. NOTE the top-level arg is
 *                       `summaries`, not `items`, and the item field is `text`,
 *                       not `summary` — the Playground's advertised example sends
 *                       `{summary}` and the server raises "Each summary requires
 *                       non-empty text".
 * - memory_persist    : NO arguments. Forces an immediate durable save of project
 *                       memory + rules (atlas.memory.write + atlas.rule.write),
 *                       callable_by_client. ADDED 2026-12-08 from the authoritative
 *                       generated artifact (eventium-mcp-tool-contract.v1.json): the
 *                       hand-read list above had only FOUR and missed the server's
 *                       fifth memory tool, and MEMORY_RISK in memory/tools.ts dropped
 *                       it from registration entirely. Caught by Phase 7 / Phase 2's
 *                       two-count correction (tool_count 27 vs callable 23; five
 *                       memory tools, not four).
 */
export const MCP_MEMORY_CONTRACT: ToolContract = {
  memory_store: { required: ['text'], optional: ['payload', 'index_phrasings'] },
  memory_recall: {
    required: ['query'],
    optional: ['max_results', 'alt_phrasings'],
    bounds: { max_results: { min: 1, max: 50 } },
  },
  memory_recent: { required: [], optional: ['count'], bounds: { count: { min: 1, max: 50 } } },
  memory_consolidate: {
    required: ['summaries'],
    items: { summaries: { required: ['text'], optional: ['sources', 'entities', 'supersedes'] } },
  },
  memory_persist: { required: [], optional: [] },
};

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

function validateObject(spec: ToolArgSpec, obj: Record<string, unknown>, where: string): string[] {
  const errors: string[] = [];
  const allowed = new Set<string>([...spec.required, ...(spec.optional ?? []), ...Object.keys(spec.items ?? {})]);

  for (const name of spec.required) {
    if (!(name in obj)) errors.push(`${where}: missing required arg '${name}'`);
  }
  for (const name of Object.keys(obj)) {
    if (!allowed.has(name)) {
      errors.push(`${where}: unknown arg '${name}' (allowed: ${[...allowed].join(', ') || 'none'})`);
    }
  }
  for (const [name, b] of Object.entries(spec.bounds ?? {})) {
    const value = obj[name];
    if (typeof value === 'number') {
      if (b.min !== undefined && value < b.min) errors.push(`${where}: '${name}'=${value} below min ${b.min}`);
      if (b.max !== undefined && value > b.max) errors.push(`${where}: '${name}'=${value} above max ${b.max}`);
    }
  }
  for (const [arrayArg, itemSpec] of Object.entries(spec.items ?? {})) {
    const value = obj[arrayArg];
    if (Array.isArray(value)) {
      value.forEach((element, index) => {
        if (element !== null && typeof element === 'object' && !Array.isArray(element)) {
          errors.push(...validateObject(itemSpec, element as Record<string, unknown>, `${where}.${arrayArg}[${index}]`));
        } else {
          errors.push(`${where}.${arrayArg}[${index}]: expected an object`);
        }
      });
    }
  }
  return errors;
}

/**
 * Validate a tool-call's arguments against a contract.
 *
 * Deliberately exact about unknown args: an unknown argument is the exact shape
 * of this whole defect family ( `content` where `text` is required ), so it is
 * an error, not a shrug. Returns every problem, not just the first, so a caller
 * sees the full divergence in one pass.
 */
export function validateToolCall(
  contract: ToolContract,
  toolName: string,
  args: Record<string, unknown>,
): ValidationResult {
  const spec = contract[toolName];
  if (!spec) {
    return { ok: false, errors: [`unknown tool '${toolName}' — not in this client contract`] };
  }
  const errors = validateObject(spec, args, toolName);
  return { ok: errors.length === 0, errors };
}
