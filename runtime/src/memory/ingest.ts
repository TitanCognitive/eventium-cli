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
 * Measured on the product path: no interface reports an Atlas runtime
 * release identity — no engine path exposes version, health, status,
 * release or capability, and the only runtime identifier emitted anywhere is
 * `X-Eventium-Backend-Build`, a digest of the API backend. So nothing here
 * records which Atlas release took the write. Building against that field
 * would be building against something that does not exist.
 */

/** Tool risks that count as a change worth remembering. */
const MEANINGFUL_RISKS: ReadonlySet<string> = new Set(['write', 'exec', 'network', 'memory_write']);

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
  | 'store_failed'
  | 'template_rejected';

export const INGEST_SKIP_REASONS: Readonly<Record<IngestSkipReason, string>> = {
  memory_disabled: 'project memory is turned off for this workspace',
  no_scope_configured: 'no workspace or project is configured, so there is no Atlas scope to write to',
  memory_unavailable: 'the Atlas memory server did not provide a store tool for this credential',
  run_not_completed: 'the run did not complete, so there is no authorized outcome to record',
  nothing_meaningful_changed: 'nothing was changed, so there is nothing durable to record',
  permission_denied: 'storing project memory was not permitted',
  store_failed: 'the store attempt failed',
  template_rejected: 'the run record had a field outside its fixed template, so nothing was stored',
};

/**
 * The closed template, ENFORCED rather than merely followed.
 *
 * This automatic write is allowed to stay automatic (no always-ask prompt)
 * only because the runtime builds it from tool names and integers, never from
 * the model's or a file's text (security review, 2026-12-23, condition 4). A
 * guarantee that rests on nobody adding a field is one edit from false, so the
 * outcome is checked against the template before anything is built: an
 * unknown field, a tool name that is not an identifier, a risk outside the
 * known tiers, a count that is not a non-negative integer, or an end reason
 * outside the closed set REJECTS the record. The reason never repeats the
 * offending value, which may itself be the free text being kept out.
 */
const OUTCOME_FIELDS: ReadonlySet<string> = new Set(['toolsUsed', 'risks', 'denied', 'failed', 'turns', 'endReason']);
const END_REASONS: ReadonlySet<string> = new Set(['complete', 'cancelled', 'error', 'max_steps']);
const KNOWN_RISKS: ReadonlySet<string> = new Set(['read', 'write', 'exec', 'network', 'memory_write']);
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Why this outcome is outside the closed template, or `null` when it is inside it. */
export function closedTemplateViolation(
  outcome: ExecutionOutcome,
  registeredTools: ReadonlySet<string>,
): string | null {
  // Fail closed for a caller the type system does not reach (plain JS, a cast):
  // with no registry, no tool name can be shown to be registered.
  if (typeof (registeredTools as { has?: unknown } | undefined)?.has !== 'function') {
    return 'no tool registry was given, so no tool name can be checked';
  }
  const record = outcome as unknown as Record<string, unknown>;
  if (!isPlainRecord(record)) return 'the outcome is not a record';
  for (const field of Object.keys(record)) {
    if (!OUTCOME_FIELDS.has(field)) return 'the outcome has a field outside the template';
  }
  if (!END_REASONS.has(String(record.endReason))) return 'the end reason is outside the closed set';
  for (const field of ['denied', 'failed', 'turns']) {
    if (!isCount(record[field])) return `${field} is not a non-negative integer`;
  }
  if (!isPlainRecord(record.toolsUsed) || !isPlainRecord(record.risks)) return 'a tool table is not a record';
  const known = (name: string) => TOOL_NAME.test(name) && registeredTools.has(name);
  for (const [name, count] of Object.entries(record.toolsUsed)) {
    if (!known(name)) return 'a tool name is not a registered tool';
    if (!isCount(count)) return 'a tool count is not a non-negative integer';
  }
  for (const [name, risk] of Object.entries(record.risks)) {
    if (!known(name)) return 'a tool name is not a registered tool';
    if (typeof risk !== 'string' || !KNOWN_RISKS.has(risk)) return 'a risk is outside the known tiers';
  }
  return null;
}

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

/**
 * The arguments of the one store this module makes. ONE frozen object is built
 * and handed both to {@link IngestOptions.authorize} (so the prompt shows it) and
 * to {@link IngestOptions.invoke} (so it is what is stored): the approval means
 * something only if the bytes shown are the bytes stored. `text` is the field
 * the server's memory_store requires.
 */
export interface StoreArgs {
  readonly text: string;
}

export type StoreInvoker = (args: StoreArgs) => Promise<{ readonly text: string; readonly isError?: boolean }>;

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
  readonly authorize: (args: StoreArgs) => Promise<boolean>;
  readonly invoke: StoreInvoker;
  /**
   * The names of the tools this session actually has. Every tool name in the
   * outcome must be one of them, not merely identifier-shaped, so the template
   * stays closed even if what gets registered ever widens. REQUIRED, so a caller
   * cannot skip the check by leaving it out; a missing registry rejects every
   * name (security review, 2026-12-23: fail closed).
   */
  readonly registeredTools: ReadonlySet<string>;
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

  // Before anything reads the outcome: a record outside the template is never
  // turned into text, so it can neither be stored nor shown in a prompt.
  if (closedTemplateViolation(options.outcome, options.registeredTools) !== null) return skip('template_rejected');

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
  const args: StoreArgs = Object.freeze({ text: fact });
  if (!(await options.authorize(args))) return skip('permission_denied');

  let response: { text: string; isError?: boolean };
  try {
    response = await options.invoke(args);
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
