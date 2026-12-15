/**
 * Durable record of in-flight remote executions.
 *
 * ## Why this exists
 *
 * `eventium exec --remote` dispatches a turn with `POST /v1/chat/stream`, keyed
 * on a caller-minted id. Apex REQUIRES that id (a bare UUID, with no default)
 * and adopts it verbatim, so the id this client mints IS the execution identity.
 * An UNKNOWN id on a reconnect POST makes Apex dispatch a FRESH execution rather
 * than tail — silently, as a duplicate run. So the id must be
 * persisted BEFORE the POST: the case this protects is the client dying between
 * send and the first event, and an id written only after a response is written
 * too late to recover that case.
 *
 * ## The store's PRESENCE is the signal
 *
 * A handle is written before dispatch and removed on a terminal the client
 * actually SAW (answered / errored / completed-empty). It is deliberately KEPT
 * on a dropped stream or an approval pause — both are states where the run is
 * still the recovery target — so a leftover handle *is* a possibly-incomplete
 * execution, with no status field to fall out of sync.
 *
 * Stored at `~/.eventium/remote-executions.json`, mode 0600 — the same directory
 * and no more readable than the credential beside it.
 */

import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/**
 * A reattach handle persisted before dispatch.
 *
 * There is deliberately NO cursor here — excluded, not merely absent. The cursor
 * is the SSE `Last-Event-ID`, maintained by the stream READER as events arrive;
 * before the first event there is none, and persisting a fabricated or stale one
 * is actively harmful. Apex answers "does this request exist?" truthfully only at
 * cursor 0 (200 vs 503); at cursor > 0 absent and cross-tenant are both 503 and
 * indistinguishable, and a cursor ahead of history is a 422. So
 * a received cursor is a reader-side optimisation only, never stored; on any doubt
 * recovery re-asks at cursor 0, which is always safe and truthful. (Field named
 * `clientRequestId`, camelCase, so it is never read as the wire form.)
 */
export interface PersistedExecution {
  readonly clientRequestId: string;
  readonly sessionId: string;
  readonly projectId: string;
  /** ms since epoch at mint; used only to pick the most recent for a no-id reattach. */
  readonly startedAt: number;
}

/** The handle a caller supplies; `startedAt` is stamped on persist. */
export type ExecutionHandle = Omit<PersistedExecution, 'startedAt'>;

const MAX_ENTRIES = 20;

/** The default store location. Overridable per call for test isolation. */
export function defaultStorePath(): string {
  return path.join(os.homedir(), '.eventium', 'remote-executions.json');
}

/**
 * Mint a fresh execution id.
 *
 * A named seam, not a bare `randomUUID()` at the call site, so the `/v1`
 * execution-identity guard can see that an id is minted rather than captured
 * from a server response.
 */
export function mintExecutionId(): string {
  return randomUUID();
}

function isEntry(value: unknown): value is PersistedExecution {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.clientRequestId === 'string' &&
    typeof v.sessionId === 'string' &&
    typeof v.projectId === 'string' &&
    typeof v.startedAt === 'number'
  );
}

async function readStore(storePath: string): Promise<PersistedExecution[]> {
  try {
    const raw = await fs.readFile(storePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    // Missing, unreadable or corrupt: treat as empty. A recovery store that
    // throws on a bad file would block a dispatch over a hygiene problem.
    return [];
  }
}

async function writeStore(storePath: string, entries: PersistedExecution[]): Promise<void> {
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  // Keep only the most recent, so a long run of dispatches cannot grow the file
  // without bound. 0600 so a handle is no more readable than the credential.
  const trimmed = entries.slice(-MAX_ENTRIES);
  await fs.writeFile(storePath, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Persist a handle BEFORE the POST.
 *
 * Call this before dispatch, never after a response — the case it exists for is
 * the client dying between send and the first event. Replaces any existing entry
 * for the same id, so a retried dispatch does not accumulate duplicates.
 */
export async function persistExecutionId(
  handle: ExecutionHandle,
  storePath: string = defaultStorePath(),
): Promise<void> {
  const entries = await readStore(storePath);
  const kept = entries.filter((e) => e.clientRequestId !== handle.clientRequestId);
  kept.push({ ...handle, startedAt: Date.now() });
  await writeStore(storePath, kept);
}

/**
 * Remove a handle on a terminal the client SAW.
 *
 * A no-op (no write) when the id is not present, so calling it on a dropped or
 * never-persisted run is harmless.
 */
export async function clearExecutionId(
  clientRequestId: string,
  storePath: string = defaultStorePath(),
): Promise<void> {
  const entries = await readStore(storePath);
  const kept = entries.filter((e) => e.clientRequestId !== clientRequestId);
  if (kept.length !== entries.length) await writeStore(storePath, kept);
}

/**
 * The most recently started persisted execution, for a no-id `eventium reattach`.
 * Null when the store is empty — the ordinary state after a clean run.
 */
export async function latestExecution(
  storePath: string = defaultStorePath(),
): Promise<PersistedExecution | null> {
  const entries = await readStore(storePath);
  if (entries.length === 0) return null;
  return entries.reduce((a, b) => (b.startedAt >= a.startedAt ? b : a));
}
