/**
 * `eventium memory init` — IO layer.
 *
 * The pure, correctness-critical merge logic lives in `mcp-config.ts`. This
 * module does the three things that touch the outside world — DETECT which
 * clients are installed, SELECT which config files to act on, and APPLY the
 * merge to disk — and keeps each as a small, separately-testable unit. Path
 * resolution and client selection are pure functions of their inputs; only
 * {@link applyPlan} performs IO, and it writes atomically (temp file + rename)
 * so a crash mid-write can never leave a developer with a half-written config.
 *
 * Nothing here invents a client format. The three supported clients and their
 * file shapes are the VERIFIED set from `mcp-config.ts`; Cursor and a bare
 * "generic MCP client" are recognised by name only, and surfaced to the user
 * with a manual snippet rather than a config this tool is not sure how to write.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  SUPPORTED_CLIENTS,
  type SupportedClient,
  type ClientConfigTarget,
  type ConfigFormat,
  type MergeOutcome,
  type InstallInspection,
  type RemoveOutcome,
  mergeJsonMcpServers,
  mergeCodexToml,
  inspectJsonMcpServer,
  inspectCodexToml,
  removeJsonMcpServer,
  removeCodexToml,
  MalformedConfigError,
  ManagedEntryCollisionError,
} from './mcp-config.js';

/** Clients we recognise by name but deliberately do NOT write from memory. */
export const KNOWN_UNSUPPORTED = ['cursor', 'generic'] as const;

/** Which target(s) of a client to act on. `preferred` = the most natural one. */
export type InitScope = 'preferred' | 'user' | 'all';

/** One config file to act on, and the client(s) that share it. */
export interface PlanEntry {
  readonly clients: readonly SupportedClient[];
  readonly format: ConfigFormat;
  readonly target: ClientConfigTarget;
  readonly absPath: string;
}

export interface Selection {
  readonly plan: readonly PlanEntry[];
  /** Requested ids recognised but not writable (cursor, generic). */
  readonly unsupported: string[];
  /** Requested ids we do not recognise at all. */
  readonly unknown: string[];
}

export interface SelectOptions {
  /** From `--client a,b`; undefined/empty means "use the default set". */
  readonly requested?: readonly string[];
  /** Result of {@link detectInstalledClients}, used only for the default set. */
  readonly detected: ReadonlySet<string>;
  readonly scope: InitScope;
}

/**
 * Resolve a target template to an absolute path. `{project}` becomes the
 * workspace root; a leading `~` becomes the home directory. Everything is
 * passed through `path.normalize` so comparisons and dedupe are stable.
 */
export function resolveConfigPath(template: string, projectDir: string, homeDir: string): string {
  let resolved = template.replace('{project}', projectDir);
  if (resolved === '~') resolved = homeDir;
  else if (resolved.startsWith('~/') || resolved.startsWith('~\\')) resolved = path.join(homeDir, resolved.slice(2));
  return path.normalize(resolved);
}

/**
 * Detect which supported clients are installed, by the presence of their
 * user-level directories/files. Used ONLY to decide the default client set —
 * an explicit `--client` always wins, so a developer can configure a client we
 * failed to detect.
 */
export async function detectInstalledClients(homeDir: string): Promise<Set<string>> {
  const found = new Set<string>();
  const exists = async (p: string): Promise<boolean> => {
    try {
      await fs.stat(p);
      return true;
    } catch {
      return false;
    }
  };
  if ((await exists(path.join(homeDir, '.claude.json'))) || (await exists(path.join(homeDir, '.claude')))) {
    found.add('claude-code');
  }
  if (await exists(path.join(homeDir, '.copilot'))) found.add('vscode');
  if (await exists(path.join(homeDir, '.codex'))) found.add('codex');
  return found;
}

function chooseTargets(client: SupportedClient, scope: InitScope): readonly ClientConfigTarget[] {
  if (scope === 'all') return client.targets;
  if (scope === 'user') {
    const user = client.targets.find((t) => t.scope === 'user');
    return user ? [user] : [];
  }
  // `preferred`: the first target, which SUPPORTED_CLIENTS orders as the most
  // natural one per client — project `.mcp.json` for Claude Code / VS Code,
  // user `~/.codex/config.toml` for Codex (its project file is trusted-only).
  return client.targets.length ? [client.targets[0]!] : [];
}

/**
 * Build the plan: the set of config files to act on, grouped so a file shared
 * by two clients (project `.mcp.json` serves both Claude Code and VS Code) is
 * acted on ONCE, and attributed to both.
 */
export function selectPlan(projectDir: string, homeDir: string, opts: SelectOptions): Selection {
  const unsupported: string[] = [];
  const unknown: string[] = [];

  let clientIds: string[];
  if (opts.requested && opts.requested.length > 0) {
    clientIds = [];
    for (const id of opts.requested) {
      if (SUPPORTED_CLIENTS.some((c) => c.id === id)) clientIds.push(id);
      else if ((KNOWN_UNSUPPORTED as readonly string[]).includes(id)) unsupported.push(id);
      else unknown.push(id);
    }
  } else {
    // Default: Claude Code + VS Code always (they share the harmless project
    // file); Codex only if detected, so we never drop a stray `~/.codex/config.toml` on
    // someone who does not use it.
    clientIds = ['claude-code', 'vscode'];
    if (opts.detected.has('codex')) clientIds.push('codex');
  }

  const byPath = new Map<string, { clients: SupportedClient[]; format: ConfigFormat; target: ClientConfigTarget; absPath: string }>();
  for (const id of clientIds) {
    const client = SUPPORTED_CLIENTS.find((c) => c.id === id)!;
    for (const target of chooseTargets(client, opts.scope)) {
      const absPath = resolveConfigPath(target.path, projectDir, homeDir);
      const key = absPath.toLowerCase(); // Windows paths are case-insensitive.
      const existing = byPath.get(key);
      if (existing) {
        if (!existing.clients.includes(client)) existing.clients.push(client);
      } else {
        byPath.set(key, { clients: [client], format: client.format, target, absPath });
      }
    }
  }

  const plan: PlanEntry[] = [...byPath.values()].map((e) => ({
    clients: e.clients,
    format: e.format,
    target: e.target,
    absPath: e.absPath,
  }));
  return { plan, unsupported, unknown };
}

/** Per-file outcome after applying (or previewing) the plan. */
export interface EntryResult {
  readonly absPath: string;
  readonly clients: readonly string[];
  readonly format: ConfigFormat;
  readonly existed: boolean;
  readonly outcome: MergeOutcome | 'refused';
  /** Error detail when `outcome === 'refused'`. */
  readonly detail?: string;
  /** The merged text (for a dry-run preview); absent when unchanged/refused. */
  readonly text?: string;
  /** Whether bytes were actually written (false for dry-run / unchanged / refused). */
  readonly wrote: boolean;
}

async function readIfExists(absPath: string): Promise<{ text: string | null; existed: boolean }> {
  try {
    return { text: await fs.readFile(absPath, 'utf8'), existed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: null, existed: false };
    throw error;
  }
}

async function writeFileAtomic(absPath: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.eventium-tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, absPath);
}

export interface ApplyOptions {
  /** Overwrite an existing `eventium` entry this tool did not write. */
  readonly force?: boolean;
  /** The resolved MCP endpoint URL to write (from GET /api/public-config). */
  readonly url?: string;
}

/**
 * Apply (or, when `dryRun`, only preview) the plan. An existing file that is
 * malformed, or that already has a `eventium` server this tool did not write,
 * is reported as `refused` — never overwritten — and does not stop the other
 * entries. The merge functions guarantee every other server/table survives.
 */
export async function applyPlan(
  plan: readonly PlanEntry[],
  dryRun: boolean,
  opts: ApplyOptions = {},
): Promise<EntryResult[]> {
  const results: EntryResult[] = [];
  for (const entry of plan) {
    const { text: existing, existed } = await readIfExists(entry.absPath);

    let merged;
    try {
      merged =
        entry.format === 'toml-codex'
          ? mergeCodexToml(existing, entry.absPath, { force: opts.force === true, ...(opts.url ? { url: opts.url } : {}) })
          : mergeJsonMcpServers(existing, entry.absPath, undefined, { force: opts.force === true, ...(opts.url ? { url: opts.url } : {}) });
    } catch (error) {
      if (error instanceof MalformedConfigError || error instanceof ManagedEntryCollisionError) {
        results.push({
          absPath: entry.absPath,
          clients: entry.clients.map((c) => c.label),
          format: entry.format,
          existed,
          outcome: 'refused',
          detail:
            error instanceof MalformedConfigError
              ? error.detail
              : `a server named "${error.serverKey}" that Eventium did not create already exists — re-run with --force to replace it`,
          wrote: false,
        });
        continue;
      }
      throw error;
    }

    const shouldWrite = !dryRun && merged.text !== undefined && merged.outcome !== 'unchanged';
    if (shouldWrite) await writeFileAtomic(entry.absPath, merged.text!);

    results.push({
      absPath: entry.absPath,
      clients: entry.clients.map((c) => c.label),
      format: entry.format,
      existed,
      outcome: merged.outcome,
      ...(merged.text === undefined ? {} : { text: merged.text }),
      wrote: shouldWrite,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Inspection (for `eventium memory clients` and the status summary)
// ---------------------------------------------------------------------------

/** Per-file inspection result — read-only, never writes, never throws on parse. */
export interface InspectResult {
  readonly absPath: string;
  readonly clients: readonly string[];
  readonly format: ConfigFormat;
  readonly existed: boolean;
  readonly inspection: InstallInspection;
}

/**
 * Inspect every file in the plan, reading each once. A missing file is reported
 * `existed: false` with an `absent` inspection; a malformed one is reported, not
 * thrown. Used by the status view and as the pre-filter for {@link repairPlan}.
 */
export async function inspectInstalls(plan: readonly PlanEntry[]): Promise<InspectResult[]> {
  const results: InspectResult[] = [];
  for (const entry of plan) {
    const { text: existing, existed } = await readIfExists(entry.absPath);
    const inspection =
      entry.format === 'toml-codex' ? inspectCodexToml(existing) : inspectJsonMcpServer(existing);
    results.push({
      absPath: entry.absPath,
      clients: entry.clients.map((c) => c.label),
      format: entry.format,
      existed,
      inspection,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Repair (criterion 13) — re-merge, but ONLY where an entry already exists
// ---------------------------------------------------------------------------

/**
 * Repair the eventium entry in-place everywhere it already exists. Repair does
 * NOT create new installs — a file with no eventium entry is left untouched and
 * not reported (that is what `init` is for). This is implemented by inspecting
 * first and then running the ordinary, already-verified merge only on the files
 * that carry an entry (managed, foreign or malformed): a managed-but-stale entry
 * is restored to canonical (`updated`), an already-correct one is a no-op
 * (`unchanged`), a foreign or malformed one is `refused` — never silently
 * rewritten. Every other server/table in each file is preserved by the merge.
 */
export async function repairPlan(
  plan: readonly PlanEntry[],
  dryRun: boolean,
  opts: ApplyOptions = {},
): Promise<EntryResult[]> {
  const inspected = await inspectInstalls(plan);
  const toRepair = plan.filter((_, i) => inspected[i]!.inspection.state !== 'absent');
  return applyPlan(toRepair, dryRun, opts);
}

// ---------------------------------------------------------------------------
// Removal (criterion 13) — the inverse of init, same never-clobber discipline
// ---------------------------------------------------------------------------

/** Per-file outcome after removing (or previewing the removal of) the entry. */
export interface RemoveEntryResult {
  readonly absPath: string;
  readonly clients: readonly string[];
  readonly format: ConfigFormat;
  readonly existed: boolean;
  readonly outcome: RemoveOutcome;
  readonly detail?: string;
  /** The rewritten text (for a dry-run preview); absent unless `removed`. */
  readonly text?: string;
  readonly wrote: boolean;
}

/**
 * Remove the eventium entry from every file in the plan, preserving all other
 * servers/tables/keys. A file with no entry exits cleanly (`absent`, nothing
 * written); an unmanaged same-named entry is `refused-foreign` unless `force`;
 * a malformed file is `refused-malformed` and never rewritten. Writes are
 * atomic (temp + rename), and `dryRun` writes nothing while still reporting what
 * would change.
 */
export async function removePlan(
  plan: readonly PlanEntry[],
  dryRun: boolean,
  opts: ApplyOptions = {},
): Promise<RemoveEntryResult[]> {
  const results: RemoveEntryResult[] = [];
  for (const entry of plan) {
    const { text: existing, existed } = await readIfExists(entry.absPath);
    const removed =
      entry.format === 'toml-codex'
        ? removeCodexToml(existing, entry.absPath, { force: opts.force === true })
        : removeJsonMcpServer(existing, entry.absPath, { force: opts.force === true });

    const shouldWrite = !dryRun && removed.outcome === 'removed' && removed.text !== undefined;
    if (shouldWrite) await writeFileAtomic(entry.absPath, removed.text!);

    results.push({
      absPath: entry.absPath,
      clients: entry.clients.map((c) => c.label),
      format: entry.format,
      existed,
      outcome: removed.outcome,
      ...(removed.detail === undefined ? {} : { detail: removed.detail }),
      ...(removed.text === undefined ? {} : { text: removed.text }),
      wrote: shouldWrite,
    });
  }
  return results;
}
