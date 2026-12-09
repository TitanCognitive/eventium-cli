/**
 * Which capabilities must exist on BOTH surfaces, and which deliberately do not.
 *
 * ## The defect this exists to prevent, which already happened
 *
 * The owner's requirements 4, 5 and 6 — durable replay, approval recovery,
 * explicit cancel — were delivered as CLI commands with no editor path at all,
 * and reported as having "a product path a developer can reach". Each claim was
 * true. Together they described a cross-surface requirement that was half
 * built, and nothing failed: both suites were green, because each surface's
 * tests only know about that surface.
 *
 * ## Why this is not a blanket parity test
 *
 * A test demanding every command on both surfaces would demand nonsense:
 * `eventium init` scaffolds a repository from a shell, and
 * `eventium.explainSelection` acts on an editor selection. Asymmetry is often
 * correct. What is never correct is asymmetry nobody DECIDED.
 *
 * So the lists below are exhaustive in both directions: every CLI command and
 * every contributed VS Code command must appear in exactly one of them. Adding
 * a command fails this file until its author states whether it needs a peer on
 * the other surface. That is the forcing function — the previous arrangement
 * let a cross-surface capability land on one surface with nothing to notice.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const DEVTOOLS = path.resolve(root, '..');

/** Capabilities the owner's requirements name as cross-surface. */
const CROSS_SURFACE: readonly {
  capability: string;
  requirement: number;
  cli: string;
  vscode: string;
  note?: string;
}[] = [
  {
    capability: 'remote session discovery',
    requirement: 3,
    cli: 'sessions',
    vscode: 'eventium.remoteSessions',
    note: 'the CLI reaches it through `sessions --remote`; the capability is the command plus that flag',
  },
  {
    capability: 'durable event replay',
    requirement: 4,
    cli: 'events',
    vscode: 'eventium.replaySessionEvents',
  },
  {
    capability: 'pending approval recovery',
    requirement: 5,
    cli: 'approvals',
    vscode: 'eventium.remoteApprovals',
    note: 'read-only on BOTH surfaces: neither posts a decision, which is a separate authority',
  },
  {
    capability: 'explicit cancel',
    requirement: 6,
    cli: 'cancel',
    vscode: 'eventium.cancelExecution',
  },
  {
    capability: 'reattach to one exact execution',
    requirement: 1,
    cli: 'reattach',
    vscode: 'eventium.reattachExecution',
    note: 'a GET, so it reads the execution back and cannot redispatch it',
  },
];

/**
 * Capabilities that exist on BOTH surfaces under DIFFERENT NAMES.
 *
 * THERE ARE THREE CATEGORIES HERE, NOT TWO, and the first draft of this file
 * had two. Entries like `login` were listed as CLI-only with the reason "also
 * eventium.signIn" — which is self-contradictory: a command with a peer on the
 * other surface is not an asymmetry, it is a naming difference. The
 * reason-length check below is what caught it, by refusing a reason that was
 * really a pointer.
 *
 * These are not requirement-mandated, so they are not in CROSS_SURFACE. But
 * both halves are asserted, which is strictly more than the old arrangement
 * did: deleting either half now fails.
 */
const PAIRED: readonly { capability: string; cli: string; vscode: string }[] = [
  { capability: 'sign in', cli: 'login', vscode: 'eventium.signIn' },
  { capability: 'sign out', cli: 'logout', vscode: 'eventium.signOut' },
  { capability: 'resume a session', cli: 'resume', vscode: 'eventium.resumeSession' },
  { capability: 'review changes', cli: 'review', vscode: 'eventium.reviewChanges' },
  { capability: 'revert session changes', cli: 'undo', vscode: 'eventium.revertSessionChanges' },
  { capability: 'compact a session', cli: 'compact', vscode: 'eventium.compact' },
  { capability: 'memory status', cli: 'memory', vscode: 'eventium.memoryStatus' },
  { capability: 'choose a project', cli: 'projects', vscode: 'eventium.selectProject' },
  { capability: 'choose a workspace', cli: 'workspaces', vscode: 'eventium.selectWorkspace' },
  { capability: 'environment diagnosis', cli: 'doctor', vscode: 'eventium.doctor' },
];

/**
 * Commands that genuinely belong to ONE surface, each with the reason the
 * other surface needs no equivalent.
 *
 * The reason is the point, and it has to be a reason rather than a pointer.
 * "Not implemented yet" is not one of these — a capability that SHOULD be on
 * both surfaces and is not belongs in CROSS_SURFACE, where it fails until it
 * is built.
 */
const CLI_ONLY: Readonly<Record<string, string>> = {
  init: 'scaffolds a repository from a shell; the editor has no equivalent gesture',
  config: 'edits configuration as text, where the editor uses VS Code settings instead',
  exec: 'one-shot non-interactive execution, which is the thing a shell is for',
  mcp: 'MCP server administration, a shell concern with no editor surface',
  feedback: 'submits feedback; one entry point is enough and a second would duplicate it',
  agents: 'lists agent definitions as text; there is no editor gesture it would attach to',
};

const VSCODE_ONLY: Readonly<Record<string, string>> = {
  'eventium.focus': 'reveals the sidebar, which is meaningless without a sidebar',
  'eventium.newSession': 'the sidebar\'s own new-session gesture, tied to that panel',
  'eventium.forkSession': 'two-step picker UI; the CLI reaches forking through `sessions --fork`',
  'eventium.branchSession': 'branches at a turn chosen in a picker, which needs a UI',
  'eventium.newWorktree': 'creates a worktree AND opens a window on it, which needs a window',
  'eventium.cleanupWorktrees': 'multi-select cleanup UI over worktrees the editor opened',
  'eventium.cancel': 'cancels the LOCAL in-editor turn, not a remote execution — a different thing from `eventium cancel`',
  'eventium.selectModel': 'a picker over available models; the CLI sets the model with a flag',
  'eventium.selectPermissionMode': 'a picker over modes; the CLI sets the mode with a flag',
  'eventium.explainSelection': 'acts on the current editor selection',
  'eventium.fixSelection': 'acts on the current editor selection',
  'eventium.refactorSelection': 'acts on the current editor selection',
  'eventium.generateTests': 'acts on the current editor selection',
  'eventium.addFileToContext': 'acts on the active editor tab',
  'eventium.showAudit': 'opens the audit log in an editor tab for reading',
  'eventium.showMemory': 'opens memory in an editor tab; `eventium memory` prints it instead',
  'eventium.renameSession': 'renames through an input box, a UI gesture',
  'eventium.deleteSession': 'deletes with a confirmation dialog, a UI gesture',
};

/** CLI command names, from the dispatch map rather than the help text. */
function cliCommands(): Set<string> {
  const source = readFileSync(path.join(root, 'src', 'main.ts'), 'utf8');
  // The dispatch map is the ONLY thing that makes a command runnable. Help
  // text and docs can be complete or stale without affecting it, so the map
  // is what is read here.
  const block = source.match(/COMMANDS[^{]*\{([\s\S]*?)\n\};/);
  expect(block, 'the dispatch map must be findable').toBeTruthy();
  return new Set(
    [...(block?.[1] ?? '').matchAll(/^\s{2}([a-zA-Z][a-zA-Z0-9]*)\s*:/gm)].map((m) => m[1] as string),
  );
}

function vscodeCommands(): Set<string> {
  const manifest = JSON.parse(
    readFileSync(path.join(DEVTOOLS, 'vscode', 'package.json'), 'utf8'),
  ) as { contributes?: { commands?: { command?: string }[] } };
  return new Set(
    (manifest.contributes?.commands ?? [])
      .map((entry) => entry.command)
      .filter((id): id is string => typeof id === 'string'),
  );
}

describe('the instruments, checked before anything is concluded from them', () => {
  it('reads a plausible number of commands from each surface', () => {
    // VACUITY GUARD FIRST. Every assertion below is a set comparison, and a
    // comparison against an empty set passes — which is how a broken regex
    // reports perfect parity.
    expect(cliCommands().size).toBeGreaterThanOrEqual(15);
    expect(vscodeCommands().size).toBeGreaterThanOrEqual(25);
  });

  it('finds commands it knows are there', () => {
    // Named positive controls, so a regex that matches the wrong thing fails
    // here rather than silently shrinking the set.
    expect(cliCommands()).toContain('events');
    expect(cliCommands()).toContain('doctor');
    expect(vscodeCommands()).toContain('eventium.remoteSessions');
    expect(vscodeCommands()).toContain('eventium.explainSelection');
  });
});

describe('capabilities the requirements make cross-surface', () => {
  for (const entry of CROSS_SURFACE) {
    it(`requirement ${entry.requirement}: ${entry.capability} exists on BOTH surfaces`, () => {
      expect(cliCommands(), `CLI is missing \`eventium ${entry.cli}\``).toContain(entry.cli);
      expect(vscodeCommands(), `VS Code is missing \`${entry.vscode}\``).toContain(entry.vscode);
    });
  }

  it('covers every requirement the owner named as cross-surface', () => {
    // So a requirement cannot be quietly dropped from this file.
    //
    // 1 JOINED on 2026-11-29: `GET .../requests/{id}/events` is in the agreed
    // source contract at f3c9cab and reads one exact execution back without
    // redispatching it, so reattach has a command on both surfaces. It is
    // implemented against the contract and NOT exercised against a live
    // server -- the Atlas gate refuses every /v1 surface here -- which is a
    // statement about evidence, not about whether the capability exists.
    //
    // 2 is absent because it is a PROPERTY rather than a command: closing the
    // client must not terminate remote work, which its own guard asserts by
    // showing nothing deletes a session. 7 is a shared vocabulary, pinned by
    // the cross-surface wording test.
    expect(CROSS_SURFACE.map((entry) => entry.requirement).sort()).toEqual([1, 3, 4, 5, 6]);
  });
});

describe('every command is classified, which is the forcing function', () => {
  it('leaves no CLI command undeclared', () => {
    const declared = new Set([
      ...CROSS_SURFACE.map((e) => e.cli),
      ...PAIRED.map((e) => e.cli),
      ...Object.keys(CLI_ONLY),
    ]);
    const undeclared = [...cliCommands()].filter((name) => !declared.has(name)).sort();
    expect(
      undeclared,
      'a new CLI command must be declared cross-surface or CLI-only WITH A REASON. ' +
        '"Not implemented on the other surface yet" is not a reason — that belongs in ' +
        'CROSS_SURFACE, where it fails until it is built.',
    ).toEqual([]);
  });

  it('leaves no VS Code command undeclared', () => {
    const declared = new Set([
      ...CROSS_SURFACE.map((e) => e.vscode),
      ...PAIRED.map((e) => e.vscode),
      ...Object.keys(VSCODE_ONLY),
    ]);
    const undeclared = [...vscodeCommands()].filter((id) => !declared.has(id)).sort();
    expect(
      undeclared,
      'a new VS Code command must be declared cross-surface or VS Code-only WITH A REASON.',
    ).toEqual([]);
  });

  it('declares nothing that does not exist, in either direction', () => {
    // The quieter direction: a stale entry here makes the file look like it
    // covers a command that was renamed or removed, and the undeclared checks
    // above cannot see that.
    const cli = cliCommands();
    const code = vscodeCommands();
    const staleCli = Object.keys(CLI_ONLY).filter((name) => !cli.has(name)).sort();
    const staleCode = Object.keys(VSCODE_ONLY).filter((id) => !code.has(id)).sort();
    expect(staleCli, 'CLI_ONLY names a command that no longer exists').toEqual([]);
    expect(staleCode, 'VSCODE_ONLY names a command that no longer exists').toEqual([]);
    for (const entry of CROSS_SURFACE) {
      expect(cli, `CROSS_SURFACE names a CLI command that does not exist: ${entry.cli}`).toContain(
        entry.cli,
      );
    }
    for (const entry of PAIRED) {
      // BOTH halves, which is the whole reason a pair is recorded as a pair
      // rather than as two single-surface entries: deleting either half is a
      // silent loss of the other surface's equivalent.
      expect(cli, `PAIRED names a missing CLI command: ${entry.cli}`).toContain(entry.cli);
      expect(code, `PAIRED names a missing VS Code command: ${entry.vscode}`).toContain(
        entry.vscode,
      );
    }
  });

  it('gives a real reason for every single-surface command', () => {
    // A one-word reason is how this file degrades into a rubber stamp.
    for (const [name, reason] of [...Object.entries(CLI_ONLY), ...Object.entries(VSCODE_ONLY)]) {
      expect(reason.length, `${name} needs a reason, not a word`).toBeGreaterThan(20);
      expect(
        reason,
        `${name}: "not implemented yet" is not a justification for asymmetry`,
      ).not.toMatch(/not implemented|yet|todo|later/i);
    }
  });
});
