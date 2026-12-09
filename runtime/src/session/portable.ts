/**
 * What a session carries across a surface boundary, and what it cannot.
 *
 * §7 asks that a task started in Apex Web continue in VS Code, continue in the
 * CLI and return to Apex Web. Three of those six directions are achievable in
 * full and three are not, and the reason is not a missing feature — it is
 * where the tools run:
 *
 *   EV-GW-1 (this client)      the model runs server-side, the TOOLS run on
 *                              the developer's machine, against their tree
 *   /api/chat/stream (Apex)    the tools run in a cloud sandbox
 *
 * So a CLI session that edited `src/auth.ts` cannot be "continued" in a
 * browser in any meaningful sense: the browser has no access to that file, and
 * the sandbox's copy is a different tree. The conversation can continue. The
 * work cannot follow it.
 *
 * The honest shape is therefore two parts rather than one:
 *
 *   PortableSession     the conversation and its intent. Server-held, moves.
 *   MachineLocalAnnex   diff baselines, the audit log, the workspace binding.
 *                       Exists on exactly one machine and is NAMED so a
 *                       target surface can report it absent instead of
 *                       quietly continuing without it.
 *
 * The alternative — one blob that "syncs" — would have to either drop the
 * annex silently or pretend it transferred. Both are the failure this
 * programme keeps finding in other forms: a status word doing double duty.
 */

import type { AgentMessage, PlanStep, SessionMeta } from '../types.js';
import { workspaceKey } from './store.js';

/**
 * A surface a session can come FROM or GO TO.
 *
 * Deliberately wider than `ClientIdentity['surface']`, which is `'cli' |
 * 'vscode' | 'test'`. This client is never the web surface; it only ever reads
 * a session that originated there. Widening `ClientIdentity` instead would let
 * a build claim to BE Apex Web, which no build of this client is.
 */
export type ContinuitySurface = 'cli' | 'vscode' | 'apex-web';

/** Where the tools of a session actually execute. */
export type ExecutionLocus = 'developer-machine' | 'cloud-sandbox';

export const EXECUTION_LOCUS: Readonly<Record<ContinuitySurface, ExecutionLocus>> = {
  cli: 'developer-machine',
  vscode: 'developer-machine',
  'apex-web': 'cloud-sandbox',
};

/**
 * The part of a session that crosses a boundary.
 *
 * `serverSessionId` is the `/v1/` UUID and `localSessionId` is this machine's.
 * Both, not one: a session may exist locally before it is ever linked (offline
 * work is normal here), and a session created in Apex Web has no local id
 * until some client adopts it. Collapsing them into one field would make
 * "never linked" and "linked to itself" the same state.
 */
export interface PortableSession {
  /** The `/v1/` session UUID, absent until the session has been linked. */
  readonly serverSessionId?: string;
  /** This machine's session id, absent for a session not yet adopted here. */
  readonly localSessionId?: string;
  readonly originSurface: ContinuitySurface;
  readonly title: string;
  readonly model: string;
  readonly workflowMode: 'chat' | 'engineer';
  readonly messages: readonly AgentMessage[];
  readonly plan: readonly PlanStep[];
  readonly turns: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly forkedFrom?: string;
  readonly forkedAtTurn?: number;
  /**
   * An opaque identity for the tree this session was working against.
   *
   * A hash, never a path: a path is the developer's directory layout and has
   * no business on a server, and the only question a target surface can
   * usefully ask is "is this the same tree as mine", which a hash answers.
   */
  readonly workspaceFingerprint?: string;
}

/**
 * The part that does not cross, enumerated rather than omitted.
 *
 * Enumerated because a target surface has to be able to say WHICH of these it
 * does not have. "Some state was not transferred" is unactionable; "the diff
 * baselines are on the machine that made the edits, so `/undo` cannot work
 * here" tells the developer what to do.
 */
export interface MachineLocalAnnex {
  /** Pre-edit file contents, so a change can be reviewed or reverted. */
  readonly diffBaselines: boolean;
  /** The append-only record of what the agent did. */
  readonly auditLog: boolean;
  /** The real filesystem path this session was bound to. */
  readonly workspaceBinding: boolean;
  /**
   * Permission answers the user asked to remember.
   *
   * These deliberately never migrate, and that is a security decision rather
   * than a technical limit. "Allow writes under `src/`, remember" is an answer
   * about THIS machine's tree, given with that tree in mind. Carrying it to a
   * cloud sandbox — or carrying a sandbox's answer down to the developer's
   * real checkout — would move a trust decision across the boundary it was
   * scoped to, and the user would never see the question again to notice.
   *
   * So a continued session re-asks. That is the correct amount of friction.
   */
  readonly rememberedPermissions: false;
}

export const ANNEX_ABSENT: MachineLocalAnnex = {
  diffBaselines: false,
  auditLog: false,
  workspaceBinding: false,
  rememberedPermissions: false,
};

/**
 * Three states, because two would hide the interesting one.
 *
 * `conversation-only` is a genuine, useful continuation that is NOT a full
 * one, and a boolean would have to call it either a success or a failure. It
 * is neither: the developer keeps their context and loses their diffs, and
 * they need to be told the second half.
 */
export type ContinuityLevel = 'full' | 'conversation-only' | 'refused';

export interface ContinuityVerdict {
  readonly level: ContinuityLevel;
  /** One sentence, written for the developer who is about to be surprised. */
  readonly reason: string;
  /** What the target surface will not have. Empty only when `level` is full. */
  readonly missing: readonly (keyof MachineLocalAnnex)[];
}

export interface ContinuityContext {
  /**
   * Whether the target can reach the same tree, as the TARGET measured it.
   *
   * Not inferred from the surfaces. CLI and VS Code are both
   * `developer-machine`, which makes the same tree *possible* and not
   * *certain* — a developer may run the CLI on a different checkout, or on a
   * different machine entirely. The caller compares fingerprints and reports
   * the answer; this function does not guess it.
   *
   * `undefined` means nobody checked, which is distinct from `false` and must
   * not be read as either.
   */
  readonly sameWorkspace?: boolean;
}

/**
 * Can a session move from `from` to `to`, and at what level?
 *
 * The matrix §14 asks for, as a function rather than a table, so the six
 * directions cannot drift apart from the behaviour.
 */
export function continuity(
  from: ContinuitySurface,
  to: ContinuitySurface,
  context: ContinuityContext = {},
): ContinuityVerdict {
  const fromLocus = EXECUTION_LOCUS[from];
  const toLocus = EXECUTION_LOCUS[to];

  // Crossing the locus boundary, in either direction. The conversation
  // continues and the work does not follow it.
  if (fromLocus !== toLocus) {
    const detail =
      toLocus === 'cloud-sandbox'
        ? `${from} ran its tools against your own checkout; ${to} runs them in a cloud sandbox, ` +
          'which cannot see those files. The conversation continues; the edits stay on this machine.'
        : `${from} ran its tools in a cloud sandbox; ${to} runs them against your checkout, ` +
          'which is a different tree. The conversation continues; the agent must re-read the ' +
          'files before it can act on them.';
    return {
      level: 'conversation-only',
      reason: detail,
      missing: ['diffBaselines', 'auditLog', 'workspaceBinding', 'rememberedPermissions'],
    };
  }

  // Same locus: both surfaces run on the developer's machine. Whether the
  // annex is available is a question about the TREE, and only the caller has
  // measured it.
  if (context.sameWorkspace === undefined) {
    return {
      level: 'conversation-only',
      reason:
        `${from} and ${to} both run tools on your machine, so a full continuation is possible — ` +
        'but nothing compared the workspace fingerprints, so it is not established. Treating it ' +
        'as conversation-only, which is the answer that cannot be wrong in the harmful direction.',
      missing: ['diffBaselines', 'auditLog', 'workspaceBinding', 'rememberedPermissions'],
    };
  }

  if (!context.sameWorkspace) {
    return {
      level: 'conversation-only',
      reason:
        `${to} is open on a different workspace than the one this session was working in. The ` +
        'conversation continues; the diffs and the audit log belong to the other tree.',
      missing: ['diffBaselines', 'auditLog', 'workspaceBinding', 'rememberedPermissions'],
    };
  }

  return {
    level: 'full',
    reason:
      `${from} and ${to} run tools on the same machine against the same workspace, so the ` +
      'session continues whole — except remembered permission answers, which are re-asked by ' +
      'design.',
    // Not empty, and that is the point: the one thing still missing is the one
    // thing deliberately withheld. Reporting `full` with nothing missing would
    // quietly promise that remembered answers carried over.
    missing: ['rememberedPermissions'],
  };
}

/**
 * The verdict for resuming a stored session on this surface.
 *
 * The comparison is made HERE, from the two workspace roots, rather than
 * taken on trust from the caller. It would have been tempting to pass
 * `sameWorkspace: true` unconditionally on this path and justify it: the
 * store is keyed by a hash of the resolved workspace path, so
 * `list(workspaceRoot)` can only ever return sessions from that workspace,
 * and any session reached that way is structurally same-tree.
 *
 * That reasoning is correct and it is the wrong thing to rely on, because it
 * is a fact about how the caller *should* have found the session, and this
 * function cannot see how it actually did. A session loaded by id from
 * somewhere else — a path this code does not control and should not have to
 * audit — would get a `full` verdict it had not earned. Measuring the two
 * roots costs one hash and depends on nothing.
 *
 * `workspaceKey` is imported rather than injected. An injectable comparator
 * would let a caller pass `(x) => x`, which compares raw paths and quietly
 * disagrees with the store about case and separators on Windows — the two
 * sides of a comparison must come from one definition.
 */
export function continuityForResume(
  meta: Pick<SessionMeta, 'surface' | 'workspaceRoot'>,
  target: ContinuitySurface,
  targetWorkspaceRoot: string,
): ContinuityVerdict {
  const origin: ContinuitySurface = meta.surface === 'vscode' ? 'vscode' : 'cli';
  return continuity(origin, target, {
    sameWorkspace: workspaceKey(meta.workspaceRoot) === workspaceKey(targetWorkspaceRoot),
  });
}

/** The portable core of a local session, for pushing to `/v1/`. */
export function toPortable(
  meta: SessionMeta,
  messages: readonly AgentMessage[],
  plan: readonly PlanStep[],
  options: {
    readonly serverSessionId?: string;
    readonly workflowMode?: 'chat' | 'engineer';
    readonly workspaceFingerprint?: string;
  } = {},
): PortableSession {
  return {
    ...(options.serverSessionId ? { serverSessionId: options.serverSessionId } : {}),
    localSessionId: meta.id,
    // A local session's origin is the surface that created it. `'test'` is not
    // a continuity surface and is mapped to `cli`: a fixture has no browser,
    // and widening the union for it would put a test-only value in a contract
    // the server sees.
    originSurface: meta.surface === 'vscode' ? 'vscode' : 'cli',
    title: meta.title,
    model: meta.model,
    workflowMode: options.workflowMode ?? 'engineer',
    messages,
    plan,
    turns: meta.turns,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    ...(meta.forkedFrom ? { forkedFrom: meta.forkedFrom } : {}),
    ...(meta.forkedAtTurn === undefined ? {} : { forkedAtTurn: meta.forkedAtTurn }),
    ...(options.workspaceFingerprint
      ? { workspaceFingerprint: options.workspaceFingerprint }
      : {}),
  };
}

/**
 * Render a verdict for a developer, not for a log.
 *
 * Separate from {@link continuity} so the wording can change without touching
 * the decision, and so a caller cannot accidentally branch on prose.
 */
export function describeContinuity(verdict: ContinuityVerdict): string {
  if (verdict.level === 'full') return `Continuing this session. ${verdict.reason}`;
  if (verdict.level === 'refused') return `Cannot continue this session. ${verdict.reason}`;

  const names: Record<keyof MachineLocalAnnex, string> = {
    diffBaselines: 'file diffs and `undo`',
    auditLog: 'the activity log',
    workspaceBinding: 'the workspace link',
    rememberedPermissions: 'remembered permission answers',
  };
  const lost = verdict.missing.map((key) => names[key]).join(', ');
  return `Continuing the conversation only. ${verdict.reason} Not available here: ${lost}.`;
}
