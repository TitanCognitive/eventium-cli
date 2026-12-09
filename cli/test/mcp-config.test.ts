/**
 * `eventium memory init` — merge-safety contract for the pure JSON core.
 *
 * ## Why this file exists
 *
 * The worst failure of `memory init` is not "it did not configure Eventium" —
 * that is visible and recoverable. The worst failure is **destroying a
 * developer's OTHER MCP servers**, or writing a credential into a committed
 * file. `mergeJsonMcpServers` exists to make those impossible, and this suite
 * is its falsifiable proof, kept at the pure layer so it runs with no client,
 * no filesystem and no network.
 *
 * The arms here are the ones Phase 7 pre-registered for criterion 4
 * (merge safety). The headline is deliberately the most dangerous real case:
 * a `.mcp.json` that already carries two unrelated servers, both of which must
 * survive BYTE-IDENTICAL when Eventium is added as a third. Everything else —
 * refusing a malformed file by name, idempotence, indent preservation, no
 * plaintext credential, and the purity that makes a dry-run preview equal to
 * the real write — defends one of the four non-negotiable invariants declared
 * at the top of `mcp-config.ts`.
 */

import { describe, expect, it } from 'vitest';

import {
  EVENTIUM_MCP,
  MANAGED_MARKER,
  eventiumJsonServerEntry,
  eventiumCodexTomlBlock,
  mergeJsonMcpServers,
  mergeCodexToml,
  detectJsonIndent,
  MalformedConfigError,
  ManagedEntryCollisionError,
} from '../src/mcp-config.js';

const LABEL = 'project .mcp.json';

/** A realistic two-server config a developer might already have. */
const GITHUB = {
  type: 'http',
  url: 'https://api.githubcopilot.com/mcp/',
  headers: { Authorization: 'Bearer ${GITHUB_MCP_TOKEN}' },
};
const FILESYSTEM = {
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/srv/project'],
};

describe('mergeJsonMcpServers — criterion 4, merge safety', () => {
  it('HEADLINE: two unrelated servers survive byte-identical, eventium added as a third', () => {
    const before = `${JSON.stringify({ mcpServers: { github: GITHUB, filesystem: FILESYSTEM } }, null, 2)}\n`;

    const { text, outcome } = mergeJsonMcpServers(before, LABEL);

    // It is an ADD (the file existed and had no eventium entry), not a create.
    expect(outcome).toBe('added');
    expect(text).toBeDefined();

    const parsed = JSON.parse(text!);

    // 1 · The two pre-existing servers are STRUCTURALLY untouched.
    expect(parsed.mcpServers.github).toEqual(GITHUB);
    expect(parsed.mcpServers.filesystem).toEqual(FILESYSTEM);

    // 2 · And byte-identical: the exact serialized block each server occupied
    //     in the input appears verbatim in the output. This is stricter than
    //     deep-equality — it catches a reorder, a reindent, or a quote change
    //     that `toEqual` would silently forgive.
    const serialize = (value: unknown) => JSON.stringify(value, null, 2)
      .split('\n')
      .map((line, i) => (i === 0 ? line : `    ${line}`)) // two levels deep in mcpServers
      .join('\n');
    expect(text).toContain(`"github": ${serialize(GITHUB)}`);
    expect(text).toContain(`"filesystem": ${serialize(FILESYSTEM)}`);

    // 3 · Eventium is present, correct, and exactly the third server.
    expect(parsed.mcpServers.eventium).toEqual(eventiumJsonServerEntry());
    expect(Object.keys(parsed.mcpServers)).toEqual(['github', 'filesystem', 'eventium']);
  });

  it('preserves non-server top-level keys and the position of mcpServers', () => {
    const before = `${JSON.stringify(
      { $schema: 'https://example/schema.json', mcpServers: { a: GITHUB }, editorPrefs: { theme: 'dark' } },
      null,
      2,
    )}\n`;

    const { text } = mergeJsonMcpServers(before, LABEL);
    const parsed = JSON.parse(text!);

    expect(parsed.$schema).toBe('https://example/schema.json');
    expect(parsed.editorPrefs).toEqual({ theme: 'dark' });
    // mcpServers keeps its original ordinal position (assignment to an existing
    // key does not move it), so a diff stays minimal.
    expect(Object.keys(parsed)).toEqual(['$schema', 'mcpServers', 'editorPrefs']);
  });

  it('refuses a malformed file BY NAME and returns nothing to write', () => {
    expect(() => mergeJsonMcpServers('{ this is not json ', LABEL)).toThrow(MalformedConfigError);
    try {
      mergeJsonMcpServers('{ this is not json ', LABEL);
    } catch (error) {
      expect(error).toBeInstanceOf(MalformedConfigError);
      // The message must name the file and promise it was left alone.
      expect((error as MalformedConfigError).message).toContain(LABEL);
      expect((error as MalformedConfigError).message).toMatch(/Nothing was changed/i);
      expect((error as MalformedConfigError).file).toBe(LABEL);
    }
  });

  it('refuses a top level that is not an object (array)', () => {
    expect(() => mergeJsonMcpServers('[1, 2, 3]', LABEL)).toThrow(/top level is not a JSON object/);
  });

  it('refuses a damaged "mcpServers" that is present but not an object', () => {
    const before = JSON.stringify({ mcpServers: ['oops'] });
    expect(() => mergeJsonMcpServers(before, LABEL)).toThrow(/"mcpServers" is present but is not an object/);
  });

  it('creates a fresh file from null and from empty/whitespace input', () => {
    for (const input of [null, '', '   \n  ']) {
      const { text, outcome } = mergeJsonMcpServers(input, LABEL);
      expect(outcome).toBe('created');
      const parsed = JSON.parse(text!);
      expect(Object.keys(parsed)).toEqual(['mcpServers']);
      expect(parsed.mcpServers.eventium).toEqual(eventiumJsonServerEntry());
    }
  });

  it('is idempotent: re-running over its own output is a no-op', () => {
    const first = mergeJsonMcpServers(null, LABEL);
    expect(first.outcome).toBe('created');

    const second = mergeJsonMcpServers(first.text!, LABEL);
    expect(second.outcome).toBe('unchanged');
    // `unchanged` carries no text, so the command layer knows not to rewrite.
    expect(second.text).toBeUndefined();
  });

  // ARM B (Phase 7) — the serious one. A same-named entry WE wrote is ours to
  // refresh; a same-named entry the USER wrote must never be silently lost.
  it('refreshes a MANAGED stale eventium entry (marker present) and spares neighbours', () => {
    const managedStale = {
      type: 'http',
      url: 'https://old.example/mcp',
      headers: { Authorization: `Bearer \${${EVENTIUM_MCP.tokenEnvVar}}` },
      [MANAGED_MARKER]: true,
    };
    const before = JSON.stringify({ mcpServers: { eventium: managedStale, other: FILESYSTEM } }, null, 2);

    const { text, outcome } = mergeJsonMcpServers(before, LABEL);
    expect(outcome).toBe('updated');

    const parsed = JSON.parse(text!);
    expect(parsed.mcpServers.eventium).toEqual(eventiumJsonServerEntry());
    expect(parsed.mcpServers.eventium.url).toBe(EVENTIUM_MCP.url);
    expect(parsed.mcpServers.other).toEqual(FILESYSTEM);
  });

  it('REFUSES to overwrite a user-owned server named eventium (no marker), and never touches it', () => {
    const userOwned = { url: 'https://MY-OWN-PRIVATE-HOST.invalid/mcp', note: 'do not touch' };
    const before = JSON.stringify({ mcpServers: { eventium: userOwned, other: FILESYSTEM } }, null, 2);

    expect(() => mergeJsonMcpServers(before, LABEL)).toThrow(ManagedEntryCollisionError);
    try {
      mergeJsonMcpServers(before, LABEL);
    } catch (error) {
      expect(error).toBeInstanceOf(ManagedEntryCollisionError);
      expect((error as ManagedEntryCollisionError).message).toContain(LABEL);
      expect((error as ManagedEntryCollisionError).message).toMatch(/--force/);
      expect((error as ManagedEntryCollisionError).message).toMatch(/Nothing was changed/i);
    }
  });

  it('--force overwrites a user-owned eventium entry, and still spares neighbours', () => {
    const userOwned = { url: 'https://MY-OWN-PRIVATE-HOST.invalid/mcp', note: 'do not touch' };
    const before = JSON.stringify({ mcpServers: { eventium: userOwned, other: FILESYSTEM } }, null, 2);

    const { text, outcome } = mergeJsonMcpServers(before, LABEL, undefined, { force: true });
    expect(outcome).toBe('updated');
    const parsed = JSON.parse(text!);
    expect(parsed.mcpServers.eventium).toEqual(eventiumJsonServerEntry());
    expect(parsed.mcpServers.other).toEqual(FILESYSTEM);
  });

  // V2-7 (Phase 7) — the marker makes the entry collaborative, so a refresh
  // must keep what the user added to OUR entry, not silently destroy it.
  it('refresh preserves user additions to a managed entry (extra key and extra header)', () => {
    const augmentedStale = {
      type: 'http',
      url: 'https://OLD.example/mcp', // a stale url → a real refresh, not a no-op
      headers: { Authorization: `Bearer \${${EVENTIUM_MCP.tokenEnvVar}}`, 'X-Custom': 'keep-me' },
      [MANAGED_MARKER]: true,
      myTimeoutMs: 30000,
    };
    const before = JSON.stringify({ mcpServers: { eventium: augmentedStale } }, null, 2);

    const { text, outcome } = mergeJsonMcpServers(before, LABEL);
    expect(outcome).toBe('updated');
    const ev = JSON.parse(text!).mcpServers.eventium;
    // Our canonical fields win…
    expect(ev.url).toBe(EVENTIUM_MCP.url);
    expect(ev.headers.Authorization).toBe(`Bearer \${${EVENTIUM_MCP.tokenEnvVar}}`);
    // …and the user's additions survive.
    expect(ev.myTimeoutMs).toBe(30000);
    expect(ev.headers['X-Custom']).toBe('keep-me');
  });

  // ARM A (Phase 7) — on Windows a CRLF file is the common case, not exotic.
  it('preserves CRLF line endings — a CRLF file does not get every line rewritten', () => {
    const before = `${JSON.stringify({ mcpServers: { a: GITHUB } }, null, 2).replace(/\n/g, '\r\n')}\r\n`;
    const { text } = mergeJsonMcpServers(before, LABEL);
    expect(text).toContain('\r\n');
    // No BARE LF: every newline is part of a CRLF.
    expect(/(?<!\r)\n/.test(text!)).toBe(false);
    // And still valid JSON with eventium added.
    expect(JSON.parse(text!).mcpServers.eventium).toEqual(eventiumJsonServerEntry());
  });

  // ARM C (Phase 7) — a leading BOM must survive, not be stripped.
  it('preserves a leading BOM', () => {
    const before = `﻿${JSON.stringify({ mcpServers: { a: GITHUB } }, null, 2)}\n`;
    const { text } = mergeJsonMcpServers(before, LABEL);
    expect(text!.charCodeAt(0)).toBe(0xfeff);
    expect(JSON.parse(text!.slice(1)).mcpServers.eventium).toEqual(eventiumJsonServerEntry());
  });

  it('never writes a plaintext credential — the token is an env reference only', () => {
    const { text } = mergeJsonMcpServers(null, LABEL);
    // The ONLY appearance of the token is as the env-var reference.
    expect(text).toContain('Bearer ${' + EVENTIUM_MCP.tokenEnvVar + '}');
    // No bare bearer value: nothing after "Bearer " that is not the ${...} ref.
    expect(text).not.toMatch(/Bearer (?!\$\{)[A-Za-z0-9._-]{8,}/);
  });

  it('is pure: the same input yields byte-identical text, so a dry-run preview equals the real write', () => {
    const before = `${JSON.stringify({ mcpServers: { a: GITHUB } }, null, 2)}\n`;
    const a = mergeJsonMcpServers(before, LABEL);
    const b = mergeJsonMcpServers(before, LABEL);
    expect(a.text).toBe(b.text);
    expect(a.outcome).toBe(b.outcome);
  });

  describe('detectJsonIndent preserves the file’s own style', () => {
    it('keeps four-space indentation', () => {
      const before = JSON.stringify({ mcpServers: { a: GITHUB } }, null, 4);
      expect(detectJsonIndent(before)).toBe(4);
      const { text } = mergeJsonMcpServers(before, LABEL);
      // A four-space file stays four-space.
      expect(text).toContain('\n    "mcpServers"');
    });

    it('keeps tab indentation', () => {
      const before = JSON.stringify({ mcpServers: { a: GITHUB } }, null, '\t');
      expect(detectJsonIndent(before)).toBe('\t');
      const { text } = mergeJsonMcpServers(before, LABEL);
      expect(text).toContain('\n\t"mcpServers"');
    });

    it('defaults to two spaces for a single-line file with no detectable indent', () => {
      expect(detectJsonIndent('{"mcpServers":{}}')).toBe(2);
    });
  });
});

describe('mergeCodexToml — criterion 4, merge safety (Codex TOML)', () => {
  // A realistic Codex config: a top-level key, a comment, a stdio MCP server
  // and a remote one. None of this may be disturbed.
  const EXISTING = [
    '# My Codex config',
    'model = "gpt-5-codex"',
    '',
    '[mcp_servers.context7]',
    'command = "npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
    '',
    '[mcp_servers.figma]',
    'url = "https://mcp.figma.com/mcp"',
    'bearer_token_env_var = "FIGMA_OAUTH_TOKEN"',
    '',
  ].join('\n');

  it('HEADLINE: appends eventium and leaves every existing byte of the other tables in place', () => {
    const { text, outcome } = mergeCodexToml(EXISTING, 'user ~/.codex/config.toml');
    expect(outcome).toBe('added');

    // Append-only: the entire original (modulo trailing blank lines) is a literal
    // PREFIX of the result. This is stricter than "the tables are still there" —
    // it proves not one character above our block changed.
    expect(text!.startsWith(EXISTING.replace(/\s*$/, ''))).toBe(true);

    // Both pre-existing servers, the comment and the top-level key survive verbatim.
    expect(text).toContain('# My Codex config');
    expect(text).toContain('model = "gpt-5-codex"');
    expect(text).toContain('[mcp_servers.context7]');
    expect(text).toContain('args = ["-y", "@upstash/context7-mcp"]');
    expect(text).toContain('[mcp_servers.figma]');
    expect(text).toContain('bearer_token_env_var = "FIGMA_OAUTH_TOKEN"');

    // Eventium is present, canonical, and last.
    expect(text).toContain(eventiumCodexTomlBlock());
    const lastBlockLine = eventiumCodexTomlBlock().split('\n').at(-1)!;
    expect(text!.trimEnd().endsWith(lastBlockLine)).toBe(true);
  });

  it('creates a fresh file from null and from empty input', () => {
    for (const input of [null, '', '  \n\n']) {
      const { text, outcome } = mergeCodexToml(input, 'config.toml');
      expect(outcome).toBe('created');
      expect(text).toBe(`${eventiumCodexTomlBlock()}\n`);
    }
  });

  it('is idempotent: re-running over its own output is a no-op', () => {
    const first = mergeCodexToml(EXISTING, 'config.toml');
    expect(first.outcome).toBe('added');
    const second = mergeCodexToml(first.text!, 'config.toml');
    expect(second.outcome).toBe('unchanged');
    expect(second.text).toBeUndefined();
  });

  // ARM B for TOML — a managed table refreshes; a user-owned one is refused.
  it('refreshes a MANAGED stale eventium table (marker present) and preserves the neighbour', () => {
    const managedStale = [
      '[mcp_servers.eventium]',
      'url = "https://old.example/mcp"',
      `bearer_token_env_var = "${EVENTIUM_MCP.tokenEnvVar}"`,
      'x_eventium_managed = true',
      '',
      '[mcp_servers.other]',
      'command = "foo"',
      '',
    ].join('\n');

    const { text, outcome } = mergeCodexToml(managedStale, 'config.toml');
    expect(outcome).toBe('updated');
    expect(text).not.toContain('old.example');
    expect(text).toContain(eventiumCodexTomlBlock());
    expect(text).toContain('[mcp_servers.other]');
    expect(text).toContain('command = "foo"');
    expect(mergeCodexToml(text!, 'config.toml').outcome).toBe('unchanged');
  });

  it('REFUSES a user-owned [mcp_servers.eventium] table (no marker); --force overwrites it', () => {
    const userOwned = [
      '[mcp_servers.eventium]',
      'url = "https://MY-OWN-PRIVATE-HOST.invalid/mcp"',
      'note = "do not touch"',
      '',
      '[mcp_servers.other]',
      'command = "foo"',
      '',
    ].join('\n');

    expect(() => mergeCodexToml(userOwned, 'config.toml')).toThrow(ManagedEntryCollisionError);

    const { text, outcome } = mergeCodexToml(userOwned, 'config.toml', { force: true });
    expect(outcome).toBe('updated');
    expect(text).not.toContain('MY-OWN-PRIVATE-HOST');
    expect(text).toContain(eventiumCodexTomlBlock());
    expect(text).toContain('[mcp_servers.other]'); // neighbour spared
  });

  it('recognises the quoted-key header [mcp_servers."eventium"] as the same table (refuses, not duplicates)', () => {
    const quoted = '[mcp_servers."eventium"]\nurl = "https://old/mcp"\nbearer_token_env_var = "X"\n';
    // Unmanaged + recognised as the eventium table ⇒ a collision refusal, NOT a
    // second appended table. Recognition is what this proves.
    expect(() => mergeCodexToml(quoted, 'config.toml')).toThrow(ManagedEntryCollisionError);
  });

  // V2-7 for TOML — a user key added to our managed table survives a refresh.
  it('refresh preserves a user key in a managed Codex table', () => {
    const augmentedStale = [
      '[mcp_servers.eventium]',
      'url = "https://OLD.example/mcp"',
      `bearer_token_env_var = "${EVENTIUM_MCP.tokenEnvVar}"`,
      'x_eventium_managed = true',
      'startup_timeout_sec = 30',
      '',
    ].join('\n');

    const { text, outcome } = mergeCodexToml(augmentedStale, 'config.toml');
    expect(outcome).toBe('updated');
    expect(text).not.toContain('OLD.example');
    expect(text).toContain(`url = "${EVENTIUM_MCP.url}"`);
    expect(text).toContain('startup_timeout_sec = 30'); // user's key kept
    // And idempotent after the one refresh.
    expect(mergeCodexToml(text!, 'config.toml').outcome).toBe('unchanged');
  });

  // ARM A / ARM C for TOML — CRLF and BOM preserved on append.
  it('preserves CRLF and a leading BOM when appending', () => {
    const base = ['[tool.config]', 'key = "value"', ''].join('\r\n');
    const before = `﻿${base}`;
    const { text, outcome } = mergeCodexToml(before, 'config.toml');
    expect(outcome).toBe('added');
    expect(text!.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('\r\n');
    expect(/(?<!\r)\n/.test(text!)).toBe(false); // no bare LF
    expect(text).toContain('[mcp_servers.eventium]');
  });

  it('refuses a file where the eventium table appears more than once', () => {
    const dupe = [
      '[mcp_servers.eventium]',
      'url = "https://a/mcp"',
      '',
      '[mcp_servers.eventium]',
      'url = "https://b/mcp"',
      '',
    ].join('\n');
    expect(() => mergeCodexToml(dupe, 'config.toml')).toThrow(MalformedConfigError);
    try {
      mergeCodexToml(dupe, 'config.toml');
    } catch (error) {
      expect((error as MalformedConfigError).message).toContain('config.toml');
      expect((error as MalformedConfigError).message).toMatch(/TOML/);
      expect((error as MalformedConfigError).message).toMatch(/Nothing was changed/i);
    }
  });

  it('does not mistake a multiline inline-array continuation line for a table header', () => {
    // `big = [` followed by `[1, 2,` is NOT a new table; the eventium table that
    // follows must still be found and recognised as unchanged.
    const tricky = [
      '[tool.config]',
      'big = [',
      '  1, 2,',
      '  3, 4,',
      ']',
      '',
      eventiumCodexTomlBlock(),
      '',
    ].join('\n');
    expect(mergeCodexToml(tricky, 'config.toml').outcome).toBe('unchanged');
  });

  it('never writes a plaintext credential — only the env-var NAME appears', () => {
    const { text } = mergeCodexToml(null, 'config.toml');
    expect(text).toContain(`bearer_token_env_var = "${EVENTIUM_MCP.tokenEnvVar}"`);
    // No raw token literal: the only quoted values are the url and the env-var name.
    expect(text).not.toMatch(/token\s*=\s*"/i);
  });
});
