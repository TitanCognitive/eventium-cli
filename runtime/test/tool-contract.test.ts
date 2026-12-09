/**
 * The client-side MCP tool-call contract validator must catch the naming-
 * divergence family — including a catalogue EXAMPLE that contradicts its server.
 *
 * These are the instances this infrastructure exists to catch, asserted on the
 * actual argument object (never a source grep): `{content}` where `text` is
 * required, `{limit}` where the param is `count`, an out-of-bounds `count`, and
 * — the one worth more than the client-side three — a `summaries` item carrying
 * `{summary}` where each item requires `text`, which is the shape the Playground
 * advertises and the server rejects with "Each summary requires non-empty text".
 */

import { describe, expect, it } from 'vitest';

import { MCP_MEMORY_CONTRACT, validateToolCall, type ToolContract } from '../src/mcp/tool-contract.js';

describe('MCP_MEMORY_CONTRACT is well-formed', () => {
  it('names every governed memory tool with a required array', () => {
    for (const tool of ['memory_store', 'memory_recall', 'memory_recent', 'memory_consolidate']) {
      expect(MCP_MEMORY_CONTRACT[tool], tool).toBeDefined();
      expect(Array.isArray(MCP_MEMORY_CONTRACT[tool]!.required), `${tool}.required`).toBe(true);
    }
  });
});

describe('validateToolCall catches the naming-divergence family', () => {
  const ok = (tool: string, args: Record<string, unknown>) =>
    expect(validateToolCall(MCP_MEMORY_CONTRACT, tool, args).ok, `${tool} ${JSON.stringify(args)}`).toBe(true);
  const bad = (tool: string, args: Record<string, unknown>) =>
    validateToolCall(MCP_MEMORY_CONTRACT, tool, args);

  it('memory_store: {content} is rejected (missing text AND unknown content)', () => {
    const r = bad('memory_store', { content: 'a fact' });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/missing required arg 'text'/);
    expect(r.errors.join('\n')).toMatch(/unknown arg 'content'/);
  });

  it('memory_store: {text} is accepted; payload/index_phrasings are optional', () => {
    ok('memory_store', { text: 'a fact' });
    ok('memory_store', { text: 'a fact', payload: { k: 1 }, index_phrasings: ['x'] });
  });

  it('memory_recent: {limit} is rejected as an unknown arg; {count} is accepted', () => {
    const r = bad('memory_recent', { limit: 30 });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/unknown arg 'limit'/);
    ok('memory_recent', { count: 30 });
    ok('memory_recent', {}); // count is optional
  });

  it('memory_recent: count above the 50 ceiling is rejected', () => {
    const r = bad('memory_recent', { count: 999 });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/above max 50/);
  });

  it('memory_recall: {query} is accepted; an empty call is missing query', () => {
    ok('memory_recall', { query: 'deployment' });
    expect(bad('memory_recall', {}).errors.join('\n')).toMatch(/missing required arg 'query'/);
  });

  it('memory_consolidate: the Playground example {summary} is rejected per item', () => {
    // The catalogue defect: each summaries item requires `text`; the advertised
    // example sends `{summary}`, which has no text and is an unknown field.
    const r = bad('memory_consolidate', { summaries: [{ summary: 'grouped fact' }] });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/summaries\[0\]: missing required arg 'text'/);
    expect(r.errors.join('\n')).toMatch(/summaries\[0\]: unknown arg 'summary'/);
  });

  it('memory_consolidate: items carrying text (with optional provenance) are accepted', () => {
    ok('memory_consolidate', { summaries: [{ text: 'a' }, { text: 'b', sources: ['s'], entities: ['e'] }] });
  });

  it('memory_consolidate: the top-level arg is `summaries`, not `items`', () => {
    expect(bad('memory_consolidate', { items: [{ text: 'a' }] }).errors.join('\n')).toMatch(
      /missing required arg 'summaries'[\s\S]*unknown arg 'items'|unknown arg 'items'[\s\S]*missing required arg 'summaries'/,
    );
  });

  it('an unknown tool is a rejection, not a silent pass', () => {
    expect(bad('memory_purge', { text: 'x' }).ok).toBe(false);
  });
});

describe('validateToolCall does not mutate or accept by coincidence', () => {
  it('reports EVERY problem in one pass, not just the first', () => {
    const r = validateToolCall(MCP_MEMORY_CONTRACT, 'memory_store', { content: 'a', tags: ['b'] });
    // missing text, unknown content, unknown tags = 3 distinct errors.
    expect(r.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('an empty contract rejects every tool (no vacuous accept)', () => {
    const empty: ToolContract = {};
    expect(validateToolCall(empty, 'memory_store', { text: 'x' }).ok).toBe(false);
  });
});
