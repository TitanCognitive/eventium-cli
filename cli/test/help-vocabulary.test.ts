/**
 * The help says what the counts count.
 *
 * Found on the 0.3.14 candidate (2026-12-23): `exec --help` said `--max-steps`
 * stops "after this many turns ... and each turn is one request", in the
 * release whose headline change makes "request" mean the instruction a person
 * typed (`feedback --turn N` rates the Nth request; branching keeps whole
 * requests). One request that uses a tool is two model calls or more, so the
 * sentence was false and contradicted the rest of the release.
 */

import { describe, expect, it } from 'vitest';

import { COMMAND_NAMES, helpText } from '../src/commands/help.js';

const plain = new Proxy({}, { get: () => (s: string) => s }) as never;

describe('help text never equates a model call with a request', () => {
  const pages = COMMAND_NAMES.map((name) => ({ name, text: helpText(plain, name) }));

  it('renders a page per command (a control that the scan has something to read)', () => {
    expect(pages.length).toBeGreaterThan(10);
    expect(pages.find((page) => page.name === 'exec')?.text).toContain('--max-steps');
  });

  it('no page says a turn is one request', () => {
    for (const page of pages) {
      expect(page.text, page.name).not.toMatch(/each turn is (one|a) request/i);
      expect(page.text, page.name).not.toMatch(/turns?\s*\((one )?requests?\)/i);
    }
  });

  it('--max-steps is stated in model calls wherever it appears', () => {
    const withFlag = pages.filter((page) => page.text.includes('--max-steps'));
    expect(withFlag.length).toBeGreaterThan(0);
    for (const page of withFlag) {
      const line = page.text.split('\n').find((text) => text.includes('--max-steps'))!;
      expect(line, page.name).toContain('model calls');
    }
  });
});
