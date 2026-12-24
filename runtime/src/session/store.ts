/**
 * Session persistence, checkpoints and resume.
 *
 * A session is one directory holding two files: `meta.json` (small, rewritten
 * atomically) and `checkpoint.json` (the full conversation). Checkpoints are
 * written after every turn, so a session survives a crash, a context limit or
 * the machine going away mid-task — which the Eventium programme treats as a
 * normal event rather than an exception.
 *
 * Atomic write means write-to-temp-then-rename: a half-written checkpoint that
 * replaced a good one would lose the whole session, and a crash during a write
 * is exactly when you need the previous checkpoint intact.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { ATTACHMENTS_OPEN } from '../attachments.js';
import { writeFileAtomic } from '../util/atomic-write.js';
import type { AgentMessage, SessionCheckpoint, SessionMeta } from '../types.js';

export interface SessionStoreOptions {
  /** Root for all sessions. Defaults to `~/.eventium/sessions`. */
  root?: string;
}

export function defaultSessionRoot(): string {
  const override = process.env.EVENTIUM_HOME;
  const base = override && override.trim() !== '' ? override : path.join(os.homedir(), '.eventium');
  return path.join(base, 'sessions');
}

/**
 * Sessions are grouped per workspace so `eventium resume` in one repository
 * does not offer sessions from another. The key is a hash of the real path:
 * a readable slug would collide between `~/work/api` and `~/play/api`.
 */
export function workspaceKey(workspaceRoot: string): string {
  const normalised = path.resolve(workspaceRoot).toLowerCase();
  return createHash('sha256').update(normalised).digest('hex').slice(0, 16);
}

export class SessionStore {
  private readonly root: string;

  constructor(options: SessionStoreOptions = {}) {
    this.root = options.root ?? defaultSessionRoot();
  }

  sessionDirectory(workspaceRoot: string, sessionId: string): string {
    return path.join(this.root, workspaceKey(workspaceRoot), sessionId);
  }

  auditPath(workspaceRoot: string, sessionId: string): string {
    return path.join(this.sessionDirectory(workspaceRoot, sessionId), 'audit.jsonl');
  }

  /** Create a new session record on disk and return its metadata. */
  async create(input: {
    workspaceRoot: string;
    model: string;
    title: string;
    surface: SessionMeta['surface'];
    /** Branch from this session, recording the lineage on the new one. */
    forkedFrom?: string;
    forkedAtTurn?: number;
  }): Promise<SessionMeta> {
    const now = new Date().toISOString();
    const meta: SessionMeta = {
      id: randomUUID(),
      workspaceRoot: path.resolve(input.workspaceRoot),
      model: input.model,
      title: input.title,
      createdAt: now,
      updatedAt: now,
      turns: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      status: 'active',
      surface: input.surface,
      // Omitted entirely rather than written as undefined, so a session that
      // is not a fork has no lineage keys at all and round-trips through JSON
      // identically to one written before these fields existed.
      ...(input.forkedFrom === undefined ? {} : { forkedFrom: input.forkedFrom }),
      ...(input.forkedAtTurn === undefined ? {} : { forkedAtTurn: input.forkedAtTurn }),
    };

    const directory = this.sessionDirectory(meta.workspaceRoot, meta.id);
    await fs.mkdir(directory, { recursive: true });
    await writeAtomic(path.join(directory, 'meta.json'), JSON.stringify(meta, null, 2));
    return meta;
  }

  async saveCheckpoint(checkpoint: SessionCheckpoint): Promise<void> {
    const directory = this.sessionDirectory(checkpoint.meta.workspaceRoot, checkpoint.meta.id);
    await fs.mkdir(directory, { recursive: true });
    await writeAtomic(path.join(directory, 'meta.json'), JSON.stringify(checkpoint.meta, null, 2));
    await writeAtomic(path.join(directory, 'checkpoint.json'), JSON.stringify(checkpoint, null, 2));
  }

  /**
   * Branch a session at a turn, as a new session that records its lineage.
   *
   * Adopted from Apex's `CheckpointManifest.parent_checkpoint_id`: without a
   * parent link a checkpoint can be resumed but never branched, so trying a
   * different approach from turn three means losing what came after it.
   *
   * **The parent is never modified.** A fork writes a new session directory
   * and leaves the original byte-identical, which is the property that makes
   * this safe to offer — a developer who forks and regrets it has lost
   * nothing.
   *
   * `atTurn` is the number of turns to KEEP. The conversation is truncated at
   * the user message that opened the next turn, so the fork begins where that
   * turn began rather than mid-exchange with a dangling tool call the model
   * never answered.
   */
  async fork(
    workspaceRoot: string,
    sessionId: string,
    atTurn: number,
  ): Promise<SessionCheckpoint | null> {
    const source = await this.load(workspaceRoot, sessionId);
    if (source === null) return null;
    if (!Number.isInteger(atTurn) || atTurn < 0) {
      throw new RangeError(`atTurn must be a non-negative integer, got ${String(atTurn)}`);
    }

    const messages = truncateToTurn(source.messages, atTurn);
    const meta = await this.create({
      workspaceRoot,
      model: source.meta.model,
      title: source.meta.title,
      surface: source.meta.surface,
      forkedFrom: source.meta.id,
      forkedAtTurn: atTurn,
    });

    const forked: SessionCheckpoint = {
      meta: { ...meta, turns: countTurns(messages) },
      messages,
      // The plan and remembered permissions are not carried across. A plan
      // describes work the fork has not done, and a remembered permission is
      // an answer given in a conversation that no longer exists past this
      // point — inheriting either would let a fork act on consent from a
      // branch the developer abandoned.
      plan: [],
      rememberedPermissions: [],
    };
    await this.saveCheckpoint(forked);
    return forked;
  }

  async load(workspaceRoot: string, sessionId: string): Promise<SessionCheckpoint | null> {
    const file = path.join(this.sessionDirectory(workspaceRoot, sessionId), 'checkpoint.json');
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as SessionCheckpoint;
      if (!parsed.meta || !Array.isArray(parsed.messages)) return null;
      // A checkpoint carrying a different workspace is a corrupt or copied
      // directory; refusing it is safer than running against the wrong tree.
      if (path.resolve(parsed.meta.workspaceRoot).toLowerCase() !== path.resolve(workspaceRoot).toLowerCase()) {
        return null;
      }
      return {
        meta: parsed.meta,
        messages: parsed.messages,
        plan: parsed.plan ?? [],
        rememberedPermissions: parsed.rememberedPermissions ?? [],
      };
    } catch {
      return null;
    }
  }

  /** Sessions for one workspace, most recently updated first. */
  async list(workspaceRoot: string, limit = 25): Promise<SessionMeta[]> {
    const directory = path.join(this.root, workspaceKey(workspaceRoot));
    let entries: string[];
    try {
      entries = await fs.readdir(directory);
    } catch {
      return [];
    }

    const metas: SessionMeta[] = [];
    for (const entry of entries) {
      try {
        const raw = await fs.readFile(path.join(directory, entry, 'meta.json'), 'utf8');
        metas.push(JSON.parse(raw) as SessionMeta);
      } catch {
        continue; // a partially created session is skipped, not fatal
      }
    }

    metas.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return metas.slice(0, limit);
  }

  /** The most recent session for a workspace, for `eventium resume` with no id. */
  async latest(workspaceRoot: string): Promise<SessionMeta | null> {
    const [first] = await this.list(workspaceRoot, 1);
    return first ?? null;
  }

  /**
   * Give a session a different title.
   *
   * Titles are DERIVED from the first instruction, so they are often a
   * fragment of a sentence that made sense at the time — and the panel
   * header shows the title on every turn, which makes a wrong one a
   * permanent small irritation.
   *
   * Writes `meta.json` only. The checkpoint carries its own copy of the
   * meta, so both are updated: leaving the checkpoint stale would make the
   * title revert the moment the session was resumed, which looks like the
   * rename silently failing.
   */
  async rename(workspaceRoot: string, sessionId: string, title: string): Promise<boolean> {
    const trimmed = title.trim();
    if (trimmed === '') return false;

    const directory = this.sessionDirectory(workspaceRoot, sessionId);
    const metaPath = path.join(directory, 'meta.json');
    let meta: SessionMeta;
    try {
      meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as SessionMeta;
    } catch {
      return false;
    }

    meta.title = trimmed;
    meta.updatedAt = new Date().toISOString();
    await writeAtomic(metaPath, JSON.stringify(meta, null, 2));

    // The checkpoint's embedded meta too, or the title reverts on resume.
    const checkpointPath = path.join(directory, 'checkpoint.json');
    try {
      const checkpoint = JSON.parse(
        await fs.readFile(checkpointPath, 'utf8'),
      ) as SessionCheckpoint;
      checkpoint.meta.title = trimmed;
      checkpoint.meta.updatedAt = meta.updatedAt;
      await writeAtomic(checkpointPath, JSON.stringify(checkpoint, null, 2));
    } catch {
      // A session with no checkpoint yet is renamed by `meta.json` alone,
      // which is correct rather than a partial failure.
    }
    return true;
  }

  /**
   * Whether deleting this session would make its file edits permanent.
   *
   * A session directory holds the undo baselines, so removing it is what
   * takes `undo` away. A caller that asks before deleting can say so; one
   * that does not will delete the only route back.
   */
  async hasUndoBaselines(workspaceRoot: string, sessionId: string): Promise<boolean> {
    const directory = this.sessionDirectory(workspaceRoot, sessionId);
    try {
      const entries = await fs.readdir(directory);
      return entries.includes('baselines');
    } catch {
      return false;
    }
  }

  async delete(workspaceRoot: string, sessionId: string): Promise<boolean> {
    const directory = this.sessionDirectory(workspaceRoot, sessionId);
    try {
      await fs.rm(directory, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolve a possibly abbreviated session id, the way git resolves a short
   * sha. Returns `null` when nothing matches and throws when the prefix is
   * ambiguous — guessing which session the user meant is worse than asking.
   */
  async resolveId(workspaceRoot: string, prefix: string): Promise<string | null> {
    const metas = await this.list(workspaceRoot, 500);
    const matches = metas.filter((meta) => meta.id.startsWith(prefix));
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new Error(
        `Session id "${prefix}" is ambiguous: it matches ${matches.length} sessions. Use more characters.`,
      );
    }
    return matches[0]!.id;
  }
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await writeFileAtomic(file, content, { mode: 0o600 });
}

/** A short, human-usable title derived from the first instruction. */
export function deriveTitle(instruction: string): string {
  const firstLine = instruction.trim().split('\n')[0] ?? '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return 'Untitled session';
  return collapsed.length > 72 ? `${collapsed.slice(0, 69)}…` : collapsed;
}

/**
 * Count completed turns in a message list.
 *
 * A turn begins at a `user` message. Counting those is stable under tool
 * exchanges, which append assistant/user pairs that are not new turns in any
 * sense a developer means when they say "go back two turns".
 */
export function countTurns(messages: readonly AgentMessage[]): number {
  return messages.filter((message) => message.role === 'user' && isInstruction(message)).length;
}

/** A `user` message that is an instruction, not a carrier for tool results. */
function isInstruction(message: AgentMessage): boolean {
  return !message.content.some((block) => block.type === 'tool_result');
}

/**
 * The developer's requests in a conversation, in order: the unit a branch is
 * chosen in, since `fork` keeps whole requests.
 *
 * NOT the same as a session's `turns`, which counts MODEL CALLS: one request
 * that uses a tool is two calls or more. Offering `turns` as branch points and
 * passing them to `fork` kept later requests in the branch (measured
 * 2026-12-23), so every branch point offered to a person comes from here.
 */
export function sessionRequests(messages: readonly AgentMessage[]): { index: number; text: string }[] {
  const requests: { index: number; text: string }[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || !isInstruction(message)) continue;
    // The LAST text block: the loop puts context (the project-memory block)
    // first and the instruction second.
    const texts = message.content.filter((block) => block.type === 'text') as { text?: string }[];
    const text = (texts[texts.length - 1]?.text ?? '').replace(/\s+/g, ' ').trim();
    requests.push({ index: requests.length + 1, text: text.length > 60 ? `${text.slice(0, 59)}…` : text });
  }
  return requests;
}

/**
 * The exact text of request `request` (1-based, as {@link sessionRequests}
 * numbers them): the LAST text block of that instruction, since the loop puts
 * context (the project-memory block) first. Untruncated and unnormalised, so a
 * regenerated request asks exactly what the person asked. `null` when the
 * session has no such request.
 */
export function requestInstruction(messages: readonly AgentMessage[], request: number): string | null {
  let seen = 0;
  for (const message of messages) {
    if (message.role !== 'user' || !isInstruction(message)) continue;
    seen += 1;
    if (seen !== request) continue;
    const texts = message.content.filter((block) => block.type === 'text') as { text?: string }[];
    return texts[texts.length - 1]?.text ?? null;
  }
  return null;
}

/**
 * Regenerate the LAST answer of a local session, without touching it: fork the
 * session at one request before the end (so the branch holds every request but
 * the last), and return the branch with the last request's exact text, for the
 * caller to run in it. The parent stays byte-identical, as every fork does, so
 * the original answer is never lost. `null` when there is nothing to
 * regenerate (no requests).
 */
export async function prepareRegenerate(
  store: SessionStore,
  workspaceRoot: string,
  checkpoint: SessionCheckpoint,
): Promise<{
  readonly forked: SessionCheckpoint;
  readonly instruction: string;
  /** The files the request was asked with, verbatim; regenerating without them would ask a different question. */
  readonly attachmentBlock?: string;
  readonly request: number;
} | null> {
  const requests = sessionRequests(checkpoint.messages).length;
  if (requests === 0) return null;
  const instruction = requestInstruction(checkpoint.messages, requests);
  if (instruction === null || instruction.trim() === '') return null;
  const attachmentBlock = requestAttachmentBlock(checkpoint.messages, requests);
  const forked = await store.fork(workspaceRoot, checkpoint.meta.id, requests - 1);
  if (forked === null) return null;
  return { forked, instruction, ...(attachmentBlock === null ? {} : { attachmentBlock }), request: requests };
}

/**
 * The attachment block request `request` was sent with, verbatim, or null.
 * Found by its opening marker, so the recalled-memory block -- which is
 * recalled afresh on every request and must not be replayed -- is never
 * mistaken for it.
 */
export function requestAttachmentBlock(messages: readonly AgentMessage[], request: number): string | null {
  let seen = 0;
  for (const message of messages) {
    if (message.role !== 'user' || !isInstruction(message)) continue;
    seen += 1;
    if (seen !== request) continue;
    const texts = message.content.filter((block) => block.type === 'text') as { text?: string }[];
    const block = texts.slice(0, -1).find((t) => typeof t.text === 'string' && t.text.startsWith(`${ATTACHMENTS_OPEN}\n`));
    return block?.text ?? null;
  }
  return null;
}

/**
 * Which request a model call belongs to, by the call's number in the session
 * (the `turn` on a `turn_end` event). Passing the result to `fork` keeps that
 * request and everything before it, and nothing after.
 */
export function requestOfModelTurn(messages: readonly AgentMessage[], modelTurn: number): number {
  let requests = 0;
  let calls = 0;
  for (const message of messages) {
    if (message.role === 'user' && isInstruction(message)) requests += 1;
    if (message.role === 'assistant') {
      calls += 1;
      if (calls >= modelTurn) return requests;
    }
  }
  return requests;
}

/**
 * The model call that ended a request: the number (as `turn_end.turn`
 * counts them) of the last assistant message the request produced, or
 * `null` if it produced none, for example because it failed before the
 * model answered. `request` is 1-based, as {@link sessionRequests} numbers
 * them.
 */
export function lastModelTurnOfRequest(
  messages: readonly AgentMessage[],
  request: number,
): number | null {
  let requests = 0;
  let calls = 0;
  let last: number | null = null;
  for (const message of messages) {
    if (message.role === 'user' && isInstruction(message)) {
      requests += 1;
      if (requests > request) break;
    }
    if (message.role === 'assistant') {
      calls += 1;
      if (requests === request) last = calls;
    }
  }
  return last;
}

/**
 * Keep the first `turns` turns, cutting at the user message that opens the
 * next one.
 *
 * Cutting anywhere else would leave a dangling `tool_use` with no
 * `tool_result`, which most providers reject outright — so the fork would be
 * created successfully and fail on its first request, which is the worst
 * place to discover it.
 */
export function truncateToTurn(
  messages: readonly AgentMessage[],
  turns: number,
): AgentMessage[] {
  if (turns <= 0) return [];
  let seen = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'user' && isInstruction(message)) {
      seen += 1;
      if (seen > turns) return messages.slice(0, index);
    }
  }
  return [...messages];
}
