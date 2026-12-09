/**
 * `eventium memory init` — IO layer: detection, selection and on-disk apply.
 *
 * The pure merge invariants are proven in `mcp-config.test.ts`. This suite
 * proves the parts that touch the world:
 *
 *  - detection reads the right home-directory markers;
 *  - selection dedupes the file two clients share, adds Codex only when
 *    detected, honours an explicit `--client`, and names cursor/generic as
 *    unsupported rather than guessing their format;
 *  - APPLY actually writes to disk, atomically, creating parent directories,
 *    preserving a pre-existing server, and leaving a malformed file untouched —
 *    and a dry-run writes nothing at all.
 *
 * It uses a real temporary directory, not a filesystem mock: the owner's bar is
 * actual functional qualification, and the bug most worth catching here (a
 * botched atomic write, a path that did not resolve) only exists on a real FS.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { eventiumJsonServerEntry } from '../src/mcp-config.js';
import {
  resolveConfigPath,
  detectInstalledClients,
  selectPlan,
  applyPlan,
  type PlanEntry,
} from '../src/memory-init.js';

let root: string;
let projectDir: string;
let homeDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-init-'));
  projectDir = path.join(root, 'project');
  homeDir = path.join(root, 'home');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(homeDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('resolveConfigPath', () => {
  it('expands {project} and a leading ~', () => {
    expect(resolveConfigPath('{project}/.mcp.json', '/p', '/h')).toBe(path.normalize('/p/.mcp.json'));
    expect(resolveConfigPath('~/.codex/config.toml', '/p', '/h')).toBe(path.normalize('/h/.codex/config.toml'));
    expect(resolveConfigPath('~', '/p', '/h')).toBe(path.normalize('/h'));
  });
});

describe('detectInstalledClients', () => {
  it('finds nothing in a bare home', async () => {
    expect([...(await detectInstalledClients(homeDir))]).toEqual([]);
  });

  it('detects each client by its own marker', async () => {
    await fs.writeFile(path.join(homeDir, '.claude.json'), '{}');
    await fs.mkdir(path.join(homeDir, '.copilot'));
    await fs.mkdir(path.join(homeDir, '.codex'));
    const found = await detectInstalledClients(homeDir);
    expect(found.has('claude-code')).toBe(true);
    expect(found.has('vscode')).toBe(true);
    expect(found.has('codex')).toBe(true);
  });
});

describe('selectPlan', () => {
  it('default: one shared project .mcp.json for Claude Code + VS Code, no Codex when undetected', () => {
    const { plan } = selectPlan(projectDir, homeDir, { detected: new Set(), scope: 'preferred' });
    expect(plan).toHaveLength(1);
    expect(plan[0]!.absPath).toBe(resolveConfigPath('{project}/.mcp.json', projectDir, homeDir));
    // Both clients are attributed to the one shared file.
    expect(plan[0]!.clients.map((c) => c.id).sort()).toEqual(['claude-code', 'vscode']);
    expect(plan[0]!.format).toBe('json-mcpServers');
  });

  it('default: adds the Codex user file only when Codex is detected', () => {
    const { plan } = selectPlan(projectDir, homeDir, { detected: new Set(['codex']), scope: 'preferred' });
    const codex = plan.find((e) => e.format === 'toml-codex');
    expect(codex).toBeDefined();
    expect(codex!.absPath).toBe(resolveConfigPath('~/.codex/config.toml', projectDir, homeDir));
  });

  it('honours an explicit --client even when not detected, and flags cursor + unknowns', () => {
    const { plan, unsupported, unknown } = selectPlan(projectDir, homeDir, {
      requested: ['codex', 'cursor', 'wingman'],
      detected: new Set(),
      scope: 'preferred',
    });
    // codex is configured despite not being detected…
    expect(plan.map((e) => e.format)).toEqual(['toml-codex']);
    // …cursor is recognised-but-unsupported, wingman is unknown.
    expect(unsupported).toEqual(['cursor']);
    expect(unknown).toEqual(['wingman']);
  });

  it('scope "all" expands to every target of each requested client', () => {
    const { plan } = selectPlan(projectDir, homeDir, { requested: ['claude-code'], detected: new Set(), scope: 'all' });
    // Claude Code has a project and a user target.
    expect(plan.length).toBe(2);
  });
});

describe('applyPlan — real filesystem', () => {
  async function jsonPlan(): Promise<PlanEntry[]> {
    const { plan } = selectPlan(projectDir, homeDir, { detected: new Set(), scope: 'preferred' });
    return [...plan];
  }

  it('adds eventium to an existing .mcp.json, preserving the server already there', async () => {
    const target = path.join(projectDir, '.mcp.json');
    const existingServer = { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: {} };
    await fs.writeFile(target, `${JSON.stringify({ mcpServers: { github: existingServer } }, null, 2)}\n`);

    const results = await applyPlan(await jsonPlan(), false);
    expect(results).toHaveLength(1);
    expect(results[0]!.outcome).toBe('added');
    expect(results[0]!.wrote).toBe(true);

    const onDisk = JSON.parse(await fs.readFile(target, 'utf8'));
    expect(onDisk.mcpServers.github).toEqual(existingServer); // untouched
    expect(onDisk.mcpServers.eventium).toEqual(eventiumJsonServerEntry());
  });

  it('creates the file (and its parent dir) when absent', async () => {
    // Point at a nested user path that does not exist yet.
    const plan = selectPlan(projectDir, homeDir, { requested: ['codex'], detected: new Set(), scope: 'preferred' }).plan;
    const results = await applyPlan([...plan], false);
    expect(results[0]!.outcome).toBe('created');
    expect(results[0]!.wrote).toBe(true);
    const text = await fs.readFile(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    expect(text).toContain('[mcp_servers.eventium]');
  });

  it('a dry-run writes nothing', async () => {
    const target = path.join(projectDir, '.mcp.json');
    const results = await applyPlan(await jsonPlan(), true);
    expect(results[0]!.outcome).toBe('created');
    expect(results[0]!.wrote).toBe(false);
    // The preview text is returned, but the file must not exist.
    expect(results[0]!.text).toContain('"eventium"');
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('is idempotent on disk: a second apply is unchanged and does not rewrite', async () => {
    await applyPlan(await jsonPlan(), false);
    const results = await applyPlan(await jsonPlan(), false);
    expect(results[0]!.outcome).toBe('unchanged');
    expect(results[0]!.wrote).toBe(false);
  });

  it('refuses a malformed file by name and leaves its bytes exactly as they were', async () => {
    const target = path.join(projectDir, '.mcp.json');
    const broken = '{ this is not valid json ';
    await fs.writeFile(target, broken);

    const results = await applyPlan(await jsonPlan(), false);
    expect(results[0]!.outcome).toBe('refused');
    expect(results[0]!.wrote).toBe(false);
    // Byte-for-byte unchanged.
    expect(await fs.readFile(target, 'utf8')).toBe(broken);
  });

  it('refuses a user-owned eventium server (no marker) and leaves it untouched; --force overwrites', async () => {
    const target = path.join(projectDir, '.mcp.json');
    const userOwned = { url: 'https://MY-OWN-PRIVATE-HOST.invalid/mcp', note: 'do not touch' };
    const before = `${JSON.stringify({ mcpServers: { eventium: userOwned } }, null, 2)}\n`;
    await fs.writeFile(target, before);

    // Default: refuse, and the file is byte-for-byte untouched.
    const refused = await applyPlan(await jsonPlan(), false);
    expect(refused[0]!.outcome).toBe('refused');
    expect(refused[0]!.wrote).toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe(before);

    // --force: overwrite the user's entry (they asked for it explicitly).
    const forced = await applyPlan(await jsonPlan(), false, { force: true });
    expect(forced[0]!.outcome).toBe('updated');
    expect(forced[0]!.wrote).toBe(true);
    const onDisk = JSON.parse(await fs.readFile(target, 'utf8'));
    expect(onDisk.mcpServers.eventium.note).toBeUndefined();
    expect(onDisk.mcpServers.eventium.url).toBe('https://mcp.eventium.ai/mcp');
  });
});
