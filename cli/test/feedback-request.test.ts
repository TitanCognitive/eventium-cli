/**
 * `eventium feedback --turn N` rates the Nth REQUEST.
 *
 * The defect (measured 2026-12-23): N was checked and recorded against the
 * session's model-call counter. One request that uses a tool is two model
 * calls or more, so after such a request `--turn 2` rated the tool step of
 * the first request instead of the second request's answer.
 *
 * This drives the real command against a stored session and reads the audit
 * line it writes, so the test covers the wiring and not only the helpers.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SessionStore, type AgentMessage } from '@eventium/agent-runtime';

import { runFeedback } from '../src/commands/feedback.js';

let home: string;
let workspace: string;

beforeAll(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'ev-feedback-'));
  workspace = mkdtempSync(path.join(os.tmpdir(), 'ev-feedback-ws-'));
  // Keeps the store out of the developer's real session directory.
  process.env.EVENTIUM_HOME = home;
});

afterAll(() => {
  delete process.env.EVENTIUM_HOME;
  for (const directory of [home, workspace]) rmSync(directory, { recursive: true, force: true });
});

/** Request 1 reads a file (model calls 1 and 2); request 2 answers directly (call 3). */
const messages: AgentMessage[] = [
  { role: 'user', content: [{ type: 'text', text: 'first request' }] },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.txt' } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'hello' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'answer one' }] },
  { role: 'user', content: [{ type: 'text', text: 'second request' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'answer two' }] },
] as unknown as AgentMessage[];

async function seed(withMessages: AgentMessage[] = messages) {
  const store = new SessionStore();
  const meta = await store.create({ workspaceRoot: workspace, model: 'm', title: 't', surface: 'cli' });
  await store.saveCheckpoint({ meta, messages: withMessages, plan: [], rememberedPermissions: [] });
  return { store, id: meta.id };
}

function context(written: string[]) {
  const same = (text: string) => text;
  return {
    workspaceRoot: workspace,
    write: (text: string) => written.push(text),
    style: { danger: same, ok: same, bold: same, dim: same },
    glyphs: { check: 'v' },
  } as unknown as Parameters<typeof runFeedback>[0];
}

function args(id: string, flags: Record<string, string> = {}) {
  return {
    command: 'feedback',
    positionals: ['good'],
    flags: new Map<string, string | true>([['session', id], ...Object.entries(flags)]),
    passthrough: [],
  } as Parameters<typeof runFeedback>[1];
}

function marks(store: SessionStore, id: string) {
  return readFileSync(store.auditPath(workspace, id), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { event: string; data: Record<string, unknown> })
    .filter((record) => record.event === 'turn.feedback')
    .map((record) => record.data);
}

describe('eventium feedback counts requests', () => {
  it('--turn 2 rates the second request, recording its own model call', async () => {
    const { store, id } = await seed();
    const written: string[] = [];
    expect(await runFeedback(context(written), args(id, { turn: '2' }))).toBe(0);
    expect(marks(store, id)).toEqual([{ turn: 3, exchange: 2, rating: 'good' }]);
    expect(written.join('')).toContain('Request 2 marked good');
  });

  it('--turn 1 rates the first request\u2019s answer, not its tool step', async () => {
    const { store, id } = await seed();
    expect(await runFeedback(context([]), args(id, { turn: '1' }))).toBe(0);
    // Call 2 is the answer; call 1 was the read_file step.
    expect(marks(store, id)).toEqual([{ turn: 2, exchange: 1, rating: 'good' }]);
  });

  it('defaults to the last request', async () => {
    const { store, id } = await seed();
    expect(await runFeedback(context([]), args(id))).toBe(0);
    expect(marks(store, id)).toEqual([{ turn: 3, exchange: 2, rating: 'good' }]);
  });

  it('refuses a request the session does not have, naming how many it has', async () => {
    // Control for the old counter: the session has 3 model calls, so the old
    // code accepted --turn 3. There are only 2 requests.
    const { id } = await seed();
    const written: string[] = [];
    expect(await runFeedback(context(written), args(id, { turn: '3' }))).toBe(2);
    expect(written.join('')).toContain('Request 3 is not in this session; it has 2.');
  });

  it('refuses a request that never produced an answer', async () => {
    const { id } = await seed([
      { role: 'user', content: [{ type: 'text', text: 'failed before any answer' }] },
    ] as unknown as AgentMessage[]);
    const written: string[] = [];
    expect(await runFeedback(context(written), args(id, { turn: '1' }))).toBe(2);
    expect(written.join('')).toContain('Request 1 has no answer to rate.');
  });
});
