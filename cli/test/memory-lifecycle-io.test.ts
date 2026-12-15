/**
 * Criterion 13 — repair and removal, IO layer on a real temporary filesystem.
 *
 * The pure outcomes are proven in `mcp-config-lifecycle.test.ts`. This suite
 * proves the parts that touch disk, against the pre-registered arms:
 *
 *  repair  a drifted managed entry is restored, a neighbour survives byte-for-
 *          byte, a file with NO entry is left alone (not invented), and repair
 *          on a correct file is a no-op.
 *  remove  the entry goes and the file stays valid, a file with no entry exits
 *          cleanly, an unmanaged same-named entry is refused without --force,
 *          and a dry-run writes nothing while still reporting what would happen.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EVENTIUM_MCP, eventiumJsonServerEntry, MANAGED_MARKER } from '../src/mcp-config.js';
import { selectPlan, repairPlan, removePlan, type PlanEntry } from '../src/memory-init.js';

let root: string;
let projectDir: string;
let homeDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-lifecycle-'));
  projectDir = path.join(root, 'project');
  homeDir = path.join(root, 'home');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.mkdir(homeDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** The single project `.mcp.json` plan (Claude Code, preferred scope). */
function jsonPlan(): PlanEntry[] {
  return [...selectPlan(projectDir, homeDir, { requested: ['claude-code'], detected: new Set(), scope: 'preferred' }).plan];
}

const GITHUB = { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_MCP_TOKEN}' } };
const target = () => path.join(projectDir, '.mcp.json');

describe('repairPlan — real filesystem', () => {
  it('restores a drifted managed entry and leaves the neighbour byte-for-byte', async () => {
    const stale = {
      type: 'http',
      url: 'https://OLD.example/mcp',
      headers: { Authorization: `Bearer \${${EVENTIUM_MCP.tokenEnvVar}}` },
      [MANAGED_MARKER]: true,
    };
    const before = `${JSON.stringify({ mcpServers: { github: GITHUB, eventium: stale } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await repairPlan(jsonPlan(), false, { url: EVENTIUM_MCP.url });
    expect(results).toHaveLength(1);
    expect(results[0]!.outcome).toBe('updated');
    expect(results[0]!.wrote).toBe(true);

    const onDisk = JSON.parse(await fs.readFile(target(), 'utf8'));
    expect(onDisk.mcpServers.eventium).toEqual(eventiumJsonServerEntry());
    expect(onDisk.mcpServers.eventium.url).toBe(EVENTIUM_MCP.url);
    expect(onDisk.mcpServers.github).toEqual(GITHUB); // neighbour untouched
  });

  it('does NOT invent an entry in a file that has none (repair ≠ init)', async () => {
    const before = `${JSON.stringify({ mcpServers: { github: GITHUB } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await repairPlan(jsonPlan(), false, { url: EVENTIUM_MCP.url });
    // The file is filtered out of the repair plan entirely — nothing reported.
    expect(results).toHaveLength(0);
    // And the file is byte-for-byte as it was.
    expect(await fs.readFile(target(), 'utf8')).toBe(before);
  });

  it('repair on an already-correct file is a no-op (idempotent repair)', async () => {
    const before = `${JSON.stringify({ mcpServers: { eventium: eventiumJsonServerEntry() } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await repairPlan(jsonPlan(), false, { url: EVENTIUM_MCP.url });
    expect(results[0]!.outcome).toBe('unchanged');
    expect(results[0]!.wrote).toBe(false);
  });

  it('refuses to repair an unmanaged same-named entry, leaving it untouched', async () => {
    const before = `${JSON.stringify({ mcpServers: { eventium: { url: 'https://mine.invalid/mcp' } } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await repairPlan(jsonPlan(), false, { url: EVENTIUM_MCP.url });
    expect(results[0]!.outcome).toBe('refused');
    expect(results[0]!.wrote).toBe(false);
    expect(await fs.readFile(target(), 'utf8')).toBe(before);
  });

  it('a dry-run repair writes nothing', async () => {
    const stale = {
      type: 'http',
      url: 'https://OLD.example/mcp',
      headers: { Authorization: `Bearer \${${EVENTIUM_MCP.tokenEnvVar}}` },
      [MANAGED_MARKER]: true,
    };
    const before = `${JSON.stringify({ mcpServers: { eventium: stale } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await repairPlan(jsonPlan(), true, { url: EVENTIUM_MCP.url });
    expect(results[0]!.outcome).toBe('updated');
    expect(results[0]!.wrote).toBe(false);
    expect(await fs.readFile(target(), 'utf8')).toBe(before); // unchanged on disk
  });
});

describe('removePlan — real filesystem', () => {
  it('removes the entry, keeps the neighbour, file stays valid JSON', async () => {
    const before = `${JSON.stringify({ mcpServers: { github: GITHUB, eventium: eventiumJsonServerEntry() } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await removePlan(jsonPlan(), false);
    expect(results[0]!.outcome).toBe('removed');
    expect(results[0]!.wrote).toBe(true);

    const onDisk = JSON.parse(await fs.readFile(target(), 'utf8'));
    expect(onDisk.mcpServers.eventium).toBeUndefined();
    expect(onDisk.mcpServers.github).toEqual(GITHUB);
  });

  it('a file with no eventium entry exits cleanly (absent), writing nothing', async () => {
    const before = `${JSON.stringify({ mcpServers: { github: GITHUB } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await removePlan(jsonPlan(), false);
    expect(results[0]!.outcome).toBe('absent');
    expect(results[0]!.wrote).toBe(false);
    expect(await fs.readFile(target(), 'utf8')).toBe(before);
  });

  it('a missing file is absent, not an error', async () => {
    const results = await removePlan(jsonPlan(), false);
    expect(results[0]!.outcome).toBe('absent');
    expect(results[0]!.existed).toBe(false);
  });

  it('refuses an unmanaged same-named entry without --force; --force removes it', async () => {
    const before = `${JSON.stringify({ mcpServers: { eventium: { url: 'https://mine.invalid/mcp' }, github: GITHUB } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const refused = await removePlan(jsonPlan(), false);
    expect(refused[0]!.outcome).toBe('refused-foreign');
    expect(refused[0]!.wrote).toBe(false);
    expect(await fs.readFile(target(), 'utf8')).toBe(before); // untouched

    const forced = await removePlan(jsonPlan(), false, { force: true });
    expect(forced[0]!.outcome).toBe('removed');
    const onDisk = JSON.parse(await fs.readFile(target(), 'utf8'));
    expect(onDisk.mcpServers.eventium).toBeUndefined();
    expect(onDisk.mcpServers.github).toEqual(GITHUB);
  });

  it('a dry-run removal writes nothing but reports what would happen, with the preview text', async () => {
    const before = `${JSON.stringify({ mcpServers: { github: GITHUB, eventium: eventiumJsonServerEntry() } }, null, 2)}\n`;
    await fs.writeFile(target(), before);

    const results = await removePlan(jsonPlan(), true);
    expect(results[0]!.outcome).toBe('removed');
    expect(results[0]!.wrote).toBe(false);
    expect(results[0]!.text).toBeDefined();
    expect(JSON.parse(results[0]!.text!).mcpServers.eventium).toBeUndefined();
    // The real file is untouched.
    expect(await fs.readFile(target(), 'utf8')).toBe(before);
  });
});
