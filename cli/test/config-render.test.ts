/**
 * `eventium config` must not render a setting as whitespace.
 *
 * Found by running the command for the first time, in the sweep that found
 * `agents` dying on invocation. `model` printed as an empty cell:
 *
 *     model
 *     permissionMode       standard
 *     workspaceId          (none)
 *
 * The row below it says `(none)` and this one said nothing, so a reader
 * cannot tell "unset" from "the product failed to render it". The cause is
 * narrow and easy to repeat: `context.model` is the EMPTY STRING when
 * nothing is configured, and `?? '(none)'` only catches `undefined`.
 *
 * So these tests assert the CLASS -- no row may be blank -- rather than
 * asserting the one row that was found. Every value in that table is a
 * string and any of them can arrive empty.
 */

import { describe, expect, it } from 'vitest';

import { runConfig } from '../src/commands/config.js';

function contextFor(written: string[], overrides: Record<string, unknown> = {}) {
  return {
    model: '',
    permissionMode: 'standard',
    workspaceRoot: 'C:/tmp/ws',
    configSources: [],
    endpoint: { baseUrl: 'https://api.eventium.ai', source: 'default' },
    config: {},
    width: 80,
    write: (text: string) => written.push(text),
    style: {
      bold: (text: string) => text,
      dim: (text: string) => text,
      ok: (text: string) => text,
      warn: (text: string) => text,
      danger: (text: string) => text,
      faint: (text: string) => text,
    },
    ...overrides,
  } as unknown as Parameters<typeof runConfig>[0];
}

/** The settings table rows: two leading spaces, a key, then a value. */
function settingRows(output: string): { key: string; value: string }[] {
  return output
    .split('\n')
    .map((line) => /^ {2}(\S+) {2,}(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ key: match[1] ?? '', value: match[2] ?? '' }));
}

describe('eventium config list', () => {
  it('renders no setting as whitespace', async () => {
    const written: string[] = [];
    const code = await runConfig(contextFor(written), {
      positionals: [],
      flags: new Map(),
    } as never);
    expect(code).toBe(0);

    const rows = settingRows(written.join(''));
    // A guard against the regex matching nothing and the loop below being
    // vacuously true -- all() over an empty list is true.
    expect(rows.length).toBeGreaterThan(5);

    const blank = rows.filter((row) => row.value.trim() === '');
    expect(blank.map((row) => row.key)).toEqual([]);
  });

  it('states what an unset model means rather than printing nothing', async () => {
    const written: string[] = [];
    await runConfig(contextFor(written), { positionals: [], flags: new Map() } as never);
    const output = written.join('');

    expect(output).toContain('(none');
    expect(output).toContain('the gateway chooses at turn time');
  });

  it('prints a configured model as itself', async () => {
    const written: string[] = [];
    await runConfig(contextFor(written, { model: 'gemini-2.5-flash-lite' }), {
      positionals: [],
      flags: new Map(),
    } as never);
    const output = written.join('');

    // The negative control. Without it the assertion above would pass on any
    // input, including a table that always prints the placeholder.
    expect(output).toContain('gemini-2.5-flash-lite');
    expect(output).not.toContain('the gateway chooses at turn time');
  });

  it('renders an empty-string setting as unset, not as blank', async () => {
    const written: string[] = [];
    // The mechanism itself: an empty string, which is what reached the table
    // and what `?? '(none)'` does not catch.
    await runConfig(contextFor(written, { config: { workspaceId: '' } }), {
      positionals: [],
      flags: new Map(),
    } as never);

    const rows = settingRows(written.join(''));
    const workspace = rows.find((row) => row.key === 'workspaceId');
    expect(workspace).toBeDefined();
    expect(workspace!.value.trim()).not.toBe('');
  });
});
