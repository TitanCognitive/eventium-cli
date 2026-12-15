/**
 * Criterion 13 — "installer idempotency, repair and removal" — pure core.
 *
 * `idempotency` is proven for the merge in `mcp-config.test.ts`. This suite
 * proves the two new halves at the pure layer (no FS, no network): INSPECTION
 * (what state is the eventium entry in?) and REMOVAL (take it out, touch
 * nothing else). Removal carries the SAME never-clobber discipline as the merge
 * and one asymmetry that is explicit: an unmanaged same-named
 * entry is NEVER removed without --force, because silent deletion is worse than
 * silent overwrite.
 */

import { describe, expect, it } from 'vitest';

import {
  EVENTIUM_MCP,
  MANAGED_MARKER,
  eventiumJsonServerEntry,
  eventiumCodexTomlBlock,
  inspectJsonMcpServer,
  inspectCodexToml,
  removeJsonMcpServer,
  removeCodexToml,
} from '../src/mcp-config.js';

const LABEL = 'project .mcp.json';
const GITHUB = {
  type: 'http',
  url: 'https://api.githubcopilot.com/mcp/',
  headers: { Authorization: 'Bearer ${GITHUB_MCP_TOKEN}' },
};
const FILESYSTEM = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/srv'] };

const managedJson = () => `${JSON.stringify({ mcpServers: { eventium: eventiumJsonServerEntry() } }, null, 2)}\n`;

describe('inspectJsonMcpServer', () => {
  it('reports absent for null, empty, and a file with no eventium entry', () => {
    expect(inspectJsonMcpServer(null).state).toBe('absent');
    expect(inspectJsonMcpServer('').state).toBe('absent');
    const other = inspectJsonMcpServer(JSON.stringify({ mcpServers: { github: GITHUB } }));
    expect(other.state).toBe('absent');
    // …and still counts the other servers present, as context.
    expect(other.otherServers).toBe(1);
  });

  it('reports managed with the endpoint URL and the count of OTHER servers', () => {
    const src = JSON.stringify({ mcpServers: { eventium: eventiumJsonServerEntry(), github: GITHUB, fs: FILESYSTEM } });
    const i = inspectJsonMcpServer(src);
    expect(i.state).toBe('managed');
    expect(i.url).toBe(EVENTIUM_MCP.url);
    expect(i.otherServers).toBe(2);
  });

  it('reports foreign for a same-named entry without the managed marker', () => {
    const src = JSON.stringify({ mcpServers: { eventium: { url: 'https://mine.invalid/mcp' } } });
    const i = inspectJsonMcpServer(src);
    expect(i.state).toBe('foreign');
    expect(i.url).toBe('https://mine.invalid/mcp');
  });

  it('reports malformed (never throws) for bad JSON, a non-object top level, and a bad mcpServers', () => {
    expect(inspectJsonMcpServer('{ not json').state).toBe('malformed');
    expect(inspectJsonMcpServer('[1,2,3]').state).toBe('malformed');
    expect(inspectJsonMcpServer(JSON.stringify({ mcpServers: ['oops'] })).state).toBe('malformed');
    // A malformed report carries a human detail.
    expect(inspectJsonMcpServer('{ not json').detail).toBeDefined();
  });
});

describe('inspectCodexToml', () => {
  it('reports absent for empty and for a config with no eventium table', () => {
    expect(inspectCodexToml(null).state).toBe('absent');
    expect(inspectCodexToml('model = "x"\n').state).toBe('absent');
  });

  it('reports managed with URL and counts other mcp_servers tables (not eventium, no double-count of subtables)', () => {
    const src = [
      'model = "x"',
      '[mcp_servers.context7]',
      'command = "npx"',
      '[mcp_servers.figma]',
      'url = "https://mcp.figma.com/mcp"',
      eventiumCodexTomlBlock(),
    ].join('\n');
    const i = inspectCodexToml(src);
    expect(i.state).toBe('managed');
    expect(i.url).toBe(EVENTIUM_MCP.url);
    expect(i.otherServers).toBe(2);
  });

  it('reports foreign for an unmarked eventium table', () => {
    const i = inspectCodexToml('[mcp_servers.eventium]\nurl = "https://mine.invalid/mcp"\n');
    expect(i.state).toBe('foreign');
    expect(i.url).toBe('https://mine.invalid/mcp');
  });

  it('reports malformed when the eventium table appears twice', () => {
    const dupe = '[mcp_servers.eventium]\nurl="a"\n[mcp_servers.eventium]\nurl="b"\n';
    expect(inspectCodexToml(dupe).state).toBe('malformed');
  });
});

describe('removeJsonMcpServer — criterion 13, removal', () => {
  it('removes a managed eventium entry, preserving every other server byte-for-byte, file stays valid JSON', () => {
    const before = `${JSON.stringify({ mcpServers: { github: GITHUB, eventium: eventiumJsonServerEntry(), fs: FILESYSTEM } }, null, 2)}\n`;
    const { text, outcome } = removeJsonMcpServer(before, LABEL);
    expect(outcome).toBe('removed');
    const parsed = JSON.parse(text!);
    expect(parsed.mcpServers.eventium).toBeUndefined();
    expect(parsed.mcpServers.github).toEqual(GITHUB);
    expect(parsed.mcpServers.fs).toEqual(FILESYSTEM);
    // Neighbours survive verbatim, not just deep-equal.
    const serialize = (v: unknown) => JSON.stringify(v, null, 2).split('\n').map((l, i) => (i === 0 ? l : `    ${l}`)).join('\n');
    expect(text).toContain(`"github": ${serialize(GITHUB)}`);
  });

  it('a file with no eventium entry exits cleanly as absent, writing nothing', () => {
    expect(removeJsonMcpServer(JSON.stringify({ mcpServers: { github: GITHUB } }), LABEL)).toEqual({ outcome: 'absent' });
    expect(removeJsonMcpServer(null, LABEL)).toEqual({ outcome: 'absent' });
    expect(removeJsonMcpServer('   ', LABEL)).toEqual({ outcome: 'absent' });
  });

  it('REFUSES to remove an unmanaged same-named entry without --force (silent deletion is worse than overwrite)', () => {
    const before = JSON.stringify({ mcpServers: { eventium: { url: 'https://mine.invalid/mcp' }, other: FILESYSTEM } }, null, 2);
    const res = removeJsonMcpServer(before, LABEL);
    expect(res.outcome).toBe('refused-foreign');
    expect(res.text).toBeUndefined();
    expect(res.detail).toMatch(/did not create/i);
  });

  it('--force removes an unmanaged entry, still sparing neighbours', () => {
    const before = JSON.stringify({ mcpServers: { eventium: { url: 'https://mine.invalid/mcp' }, other: FILESYSTEM } }, null, 2);
    const { text, outcome } = removeJsonMcpServer(before, LABEL, { force: true });
    expect(outcome).toBe('removed');
    const parsed = JSON.parse(text!);
    expect(parsed.mcpServers.eventium).toBeUndefined();
    expect(parsed.mcpServers.other).toEqual(FILESYSTEM);
  });

  it('refuses a malformed file and never rewrites it', () => {
    const res = removeJsonMcpServer('{ not json', LABEL);
    expect(res.outcome).toBe('refused-malformed');
    expect(res.text).toBeUndefined();
  });

  it('removing the only server leaves a valid JSON file with an empty mcpServers (container not deleted)', () => {
    const before = managedJson();
    const { text, outcome } = removeJsonMcpServer(before, LABEL);
    expect(outcome).toBe('removed');
    const parsed = JSON.parse(text!);
    expect(parsed.mcpServers).toEqual({});
  });

  it('preserves a leading BOM, CRLF endings, and four-space indentation', () => {
    const base = JSON.stringify({ mcpServers: { github: GITHUB, eventium: eventiumJsonServerEntry() } }, null, 4);
    const before = `﻿${base.replace(/\n/g, '\r\n')}\r\n`;
    const { text } = removeJsonMcpServer(before, LABEL);
    expect(text!.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('\r\n');
    expect(/(?<!\r)\n/.test(text!)).toBe(false); // no bare LF
    expect(text).toContain('\r\n    "mcpServers"'); // four-space indent kept
    expect(JSON.parse(text!.slice(1)).mcpServers.github).toEqual(GITHUB);
  });
});

describe('removeCodexToml — criterion 13, removal', () => {
  const OTHERS = ['# header comment', 'model = "gpt-5-codex"', '', '[mcp_servers.context7]', 'command = "npx"', ''].join('\n');

  it('removes a managed eventium table, preserving the comment, top-level key and neighbour table', () => {
    const before = `${OTHERS}\n${eventiumCodexTomlBlock()}\n`;
    const { text, outcome } = removeCodexToml(before, 'config.toml');
    expect(outcome).toBe('removed');
    expect(text).not.toContain('[mcp_servers.eventium]');
    expect(text).toContain('# header comment');
    expect(text).toContain('model = "gpt-5-codex"');
    expect(text).toContain('[mcp_servers.context7]');
    expect(text).toContain('command = "npx"');
  });

  it('a config with no eventium table exits cleanly as absent', () => {
    expect(removeCodexToml(OTHERS, 'config.toml')).toEqual({ outcome: 'absent' });
    expect(removeCodexToml(null, 'config.toml')).toEqual({ outcome: 'absent' });
  });

  it('REFUSES an unmarked eventium table without --force; --force removes it and spares the neighbour', () => {
    const before = ['[mcp_servers.eventium]', 'url = "https://mine.invalid/mcp"', '', '[mcp_servers.other]', 'command = "foo"', ''].join('\n');
    const refused = removeCodexToml(before, 'config.toml');
    expect(refused.outcome).toBe('refused-foreign');
    expect(refused.text).toBeUndefined();

    const { text, outcome } = removeCodexToml(before, 'config.toml', { force: true });
    expect(outcome).toBe('removed');
    expect(text).not.toContain('mine.invalid');
    expect(text).toContain('[mcp_servers.other]');
  });

  it('refuses a duplicate-table file as malformed', () => {
    const dupe = '[mcp_servers.eventium]\nurl="a"\n[mcp_servers.eventium]\nurl="b"\n';
    expect(removeCodexToml(dupe, 'config.toml').outcome).toBe('refused-malformed');
  });

  it('removing the only table yields an empty file, outcome removed', () => {
    const { text, outcome } = removeCodexToml(`${eventiumCodexTomlBlock()}\n`, 'config.toml');
    expect(outcome).toBe('removed');
    expect(text).toBe('');
  });

  it('removing eventium from between two tables leaves them separated by exactly one blank line', () => {
    const before = [
      '[mcp_servers.a]',
      'command = "a"',
      '',
      eventiumCodexTomlBlock(),
      '',
      '[mcp_servers.b]',
      'command = "b"',
      '',
    ].join('\n');
    const { text } = removeCodexToml(before, 'config.toml');
    expect(text).not.toContain('eventium');
    expect(text).toContain('command = "a"\n\n[mcp_servers.b]');
  });

  it('preserves a leading BOM and CRLF endings', () => {
    const before = `﻿${[OTHERS, eventiumCodexTomlBlock(), ''].join('\n').replace(/\n/g, '\r\n')}`;
    const { text } = removeCodexToml(before, 'config.toml');
    expect(text!.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('\r\n');
    expect(/(?<!\r)\n/.test(text!)).toBe(false);
    expect(text).not.toContain('[mcp_servers.eventium]');
  });

  it('is idempotent: removing when already absent is a clean no-op', () => {
    const removed = removeCodexToml(`${OTHERS}\n${eventiumCodexTomlBlock()}\n`, 'config.toml');
    expect(removed.outcome).toBe('removed');
    // Removing again from the result: nothing left to do.
    expect(removeCodexToml(removed.text!, 'config.toml').outcome).toBe('absent');
  });
});

describe('managed marker is what distinguishes ours from theirs (both formats)', () => {
  it('a merged entry inspects as managed, a hand-written one as foreign', () => {
    expect(inspectJsonMcpServer(managedJson()).state).toBe('managed');
    const hand = JSON.stringify({ mcpServers: { eventium: { url: EVENTIUM_MCP.url } } });
    expect(inspectJsonMcpServer(hand).state).toBe('foreign');
    // And the marker is literally the discriminator.
    expect(managedJson()).toContain(MANAGED_MARKER);
  });
});
