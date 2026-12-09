/**
 * Ingest an authorized execution outcome into Atlas — ATLAS-FIRST §5 item 4.
 *
 * ## The security shape decides the design, not the plumbing
 *
 * This writes to a **shared, durable, cross-session** record, automatically,
 * without a human composing the text. So the governing question is not "what
 * would be useful to store" but **"what is it impossible for this to leak"**.
 *
 * The answer here is structural rather than careful: the stored sentence is
 * assembled from a fixed template, **tool names taken from the registry**, and
 * **integers**. Nothing else reaches it. Not the instruction, not tool output,
 * not file contents, and **not file paths**.
 *
 * Paths are excluded deliberately, and it is the decision most likely to be
 * questioned. A path like
 * `/Users/someone/clients/acme/unannounced-acquisition/...` is itself
 * sensitive, and a path list is exactly the kind of field that looks harmless
 * until it is in a shared store. Excluding them costs some usefulness and buys
 * a guarantee that can be stated in one sentence and tested in one assertion.
 *
 * ## What "meaningful" means here, narrowly
 *
 * The directive says "meaningful **authorized** execution outcomes". Both
 * words do work:
 *
 *  - **authorized** — only a run that COMPLETED is ingested. A cancelled or
 *    errored run is not an outcome, and a denied tool call is the opposite of
 *    an authorization.
 *  - **meaningful** — at least one tool that was not a plain read must have
 *    run. A turn that only read files changed nothing worth remembering, and
 *    ingesting those would fill a shared record with noise, which degrades
 *    recall for everyone in the project.
 *
 * ## What this deliberately does NOT do
 *
 * It does not try to write the interesting fact — "we chose X because Y".
 * That genuinely requires judgement about content, and judgement about content
 * is what the model's own `memory_store` tool is for, where a human sees the
 * proposal. **An automatic writer that summarised the conversation would be
 * exactly the thing that leaks**, and dressing it up as a summary would not
 * change that. So this closes item 4 for OUTCOMES and leaves semantic facts on
 * the model-proposed path, and the distinction is worth stating rather than
 * blurring.
 *
 * ## It must not assert an Atlas release
 *
 * Phase 2 measured it: no product-path interface reports an Atlas runtime
 * release identity — 44 TPS paths, none exposing version, health, status,
 * release or capability, and the only runtime identifier emitted anywhere is
 * `X-Eventium-Backend-Build`, a digest of the API backend. So nothing here
 * records which Atlas release took the write. Building against that field
 * would be building against something that does not exist.
 */

/** Tool risks that count as a change worth remembering. */
const MEANINGFUL_RISKS: ReadonlySet<string> = new Set(['write', 'exec', 'network']);

export interface ExecutionOutcome {
  /** Tool name → how many times it ran and was ALLOWED. Names only. */
  readonly toolsUsed: Readonly<Record<string, number>>;
  /** The risk of each tool that ran, so "meaningful" is decidable here. */
  readonly risks: Readonly<Record<string, string>>;
  /** How many calls the permission engine refused. */
  readonly denied: number;
  /** How many calls failed once allowed. */
  readonly failed: number;
  readonly turns: number;
  readonly endReason: 'complete' | 'cancelled' | 'error' | 'max_steps';
}

export type IngestSkipReason =
  | 'memory_disabled'
  | 'no_scope_configured'
  | 'memory_unavailable'
  | 'run_not_completed'
  | 'nothing_meaningful_changed'
  | 'permission_denied'
  | 'store_failed';

export const INGEST_SKIP_REASONS: Readonly<Record<IngestSkipReason, string>> = {
  memory_disabled: 'project memory is turned off for this workspace',
  no_scope_configured: 'no workspace or project is configured, so there is no Atlas scope to write to',
  memory_unavailable: 'the Atlas memory server did not provide a store tool for this credential',
  run_not_completed: 'the run did not complete, so there is no authorized outcome to record',
  nothing_meaningful_changed: 'nothing was changed, so there is nothing durable to record',
  permission_denied: 'storing project memory was not permitted',
  store_failed: 'the store attempt failed',
};

export type IngestResult =
  | { readonly state: 'ingested'; readonly fact: string }
  | {
      readonly state: 'skipped';
      readonly reason: IngestSkipReason;
      readonly detail: string;
    };

/**
 * Whether this outcome is worth recording at all.
 *
 * Exported so the decision is testable on its own, and so a caller can avoid
 * asking for permission to store something that would be skipped anyway —
 * a permission prompt for a no-op is how people learn to dismiss prompts.
 */
export function isMeaningfulOutcome(outcome: ExecutionOutcome): boolean {
  if (outcome.endReason !== 'complete') return false;
  return Object.keys(outcome.toolsUsed).some((name) =>
    MEANINGFUL_RISKS.has(outcome.risks[name] ?? 'read'),
  );
}

/**
 * The sentence that gets stored.
 *
 * **Every component is a template literal, a registry tool name, or an
 * integer.** That is the leak guarantee, and it is why this returns a built
 * string rather than taking one.
 *
 * Tool names are sorted so the same outcome produces the same sentence —
 * an unordered record makes two identical outcomes look like two different
 * facts, which quietly inflates a shared store.
 */
export function describeOutcome(outcome: ExecutionOutcome): string {
  const names = Object.keys(outcome.toolsUsed).sort();
  const used = names.map((name) => `${name}×${outcome.toolsUsed[name]}`).join(', ');
  const parts = [
    `This project ran an authorized agent execution over ${outcome.turns} turn(s)`,
    `using: ${used}.`,
  ];
  if (outcome.denied > 0) parts.push(`${outcome.denied} call(s) were refused by permission rules.`);
  if (outcome.failed > 0) parts.push(`${outcome.failed} call(s) failed.`);
  return parts.join(' ');
}

export type StoreInvoker = (input: {
  readonly content: string;
}) => Promise<{ readonly text: string; readonly isError?: boolean }>;

export interface IngestOptions {
  readonly memoryRequested: boolean;
  readonly storeAvailable: boolean;
  readonly scope: { readonly workspaceId?: string; readonly projectId?: string };
  readonly outcome: ExecutionOutcome;
  /**
   * Ask the permission engine, exactly as any other write would.
   *
   * Injected rather than called directly so this module stays testable, but
   * the point is that it is asked AT ALL: an automatic write that skipped the
   * engine would be trading a security control for a compliance tick. Routed
   * through the engine, a `deny` mode refuses it and a remembered decision
   * means it asks once rather than every run.
   */
  readonly authorize: (fact: string) => Promise<boolean>;
  readonly invoke: StoreInvoker;
}

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/**
 * Record the outcome, or say precisely why not.
 *
 * Never throws, for the same reason recall does not: memory is an
 * enhancement, and a failed write at the end of a successful run must not
 * turn that run into a failure.
 */
export async function ingestOutcome(options: IngestOptions): Promise<IngestResult> {
  const skip = (reason: IngestSkipReason): IngestResult => ({
    state: 'skipped',
    reason,
    detail: INGEST_SKIP_REASONS[reason],
  });

  if (!options.memoryRequested) return skip('memory_disabled');

  // Checked before availability for the same reason as in recall: an
  // unconfigured scope is the developer's own one-command fix and must not be
  // reported as a server problem.
  if (blank(options.scope.workspaceId) && blank(options.scope.projectId)) {
    return skip('no_scope_configured');
  }

  // Meaningfulness BEFORE availability and before authorization, so a turn
  // that changed nothing neither prompts anybody nor reports a server fault.
  if (!isMeaningfulOutcome(options.outcome)) {
    return skip(
      options.outcome.endReason === 'complete'
        ? 'nothing_meaningful_changed'
        : 'run_not_completed',
    );
  }

  if (!options.storeAvailable) return skip('memory_unavailable');

  const fact = describeOutcome(options.outcome);

  // The fact is built BEFORE authorization so the prompt can show exactly
  // what would be written. Asking to "store project memory" without showing
  // the text would be asking someone to approve something they cannot see.
  if (!(await options.authorize(fact))) return skip('permission_denied');

  let response: { text: string; isError?: boolean };
  try {
    response = await options.invoke({ content: fact });
  } catch {
    // The error text is deliberately NOT carried into the result. It can
    // contain the server's echo of the request, and this path exists to
    // protect a shared store rather than to produce a good stack trace;
    // the audit sink gets the detail.
    return skip('store_failed');
  }
  if (response.isError === true) return skip('store_failed');

  return { state: 'ingested', fact };
}
