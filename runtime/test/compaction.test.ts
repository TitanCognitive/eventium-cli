/**
 * Context compaction: fold the early turns, keep the recent ones verbatim.
 *
 * The tests that matter here are the refusals. A compaction that drops
 * history when it cannot produce a summary has lost exactly the thing the
 * summary existed to preserve, and a fold that separates a `tool_use` from
 * its `tool_result` produces a conversation most providers reject outright.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type { AgentMessage, ClientIdentity } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

let root: string;
let sessionRoot: string;

beforeEach(async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-compact-'));
  root = path.join(base, 'repo');
  sessionRoot = path.join(base, 'sessions');
  await fs.mkdir(root, { recursive: true });
});

afterEach(async () => {
  await fs.rm(path.dirname(root), { recursive: true, force: true });
});

function text(role: 'user' | 'assistant', body: string): AgentMessage {
  return { role, content: [{ type: 'text', text: body }] } as AgentMessage;
}

/** An assistant turn that calls a tool, and the user turn carrying its result. */
function toolPair(id: string): AgentMessage[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'read_file', input: {} }],
    } as unknown as AgentMessage,
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
    } as unknown as AgentMessage,
  ];
}

async function loopWith(messages: AgentMessage[], summary: string | null) {
  const turns = summary === null ? [] : [{ text: summary }];
  const runtime = await createRuntime({
    workspaceRoot: root,
    transport: new ScriptedTransport({ turns }),
    model: 'claude-opus-5',
    client,
    permissionMode: 'standard',
    sessionRoot,
  });
  runtime.loop.restore({
    meta: await runtime.sessions.create({
      workspaceRoot: root,
      model: 'claude-opus-5',
      title: 'Compaction',
      surface: 'test',
    }),
    messages,
    plan: [],
    rememberedPermissions: [],
  });
  return runtime;
}

function longConversation(pairs: number): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (let index = 0; index < pairs; index += 1) {
    messages.push(text('user', `question ${index}`));
    messages.push(text('assistant', `answer ${index}`));
  }
  return messages;
}

describe('compaction', () => {
  it('folds the early turns and keeps the recent ones verbatim', async () => {
    const runtime = await loopWith(longConversation(10), 'We renamed parse() and fixed two tests.');
    const result = await runtime.loop.compact();

    expect(result.compacted).toBe(true);
    expect(result.after).toBeLessThan(result.before);
    expect(result.foldedMessages).toBeGreaterThan(0);

    const kept = runtime.loop.conversation();
    const first = JSON.stringify(kept[0]);
    expect(first).toContain('summarised to free context');
    expect(first).toContain('renamed parse()');

    // The most recent exchanges survive WORD FOR WORD. Summarising those is
    // what makes a compacted agent feel lobotomised — the current task
    // lives in them.
    const last = JSON.stringify(kept[kept.length - 1]);
    expect(last).toContain('answer 9');
  });

  it('changes NOTHING when the summary comes back EMPTY', async () => {
    // Aimed at the empty-summary guard specifically.
    //
    // The first version passed `turns: []`, so the transport threw and the
    // function returned through the CATCH branch instead — `compacted:
    // false` for the right-looking reason by the wrong route, and deleting
    // the empty-summary guard left the suite green. A turn that yields
    // empty text reaches the guard.
    const runtime = await loopWith(longConversation(10), '');
    const before = runtime.loop.conversation().length;

    const result = await runtime.loop.compact();

    expect(result.compacted).toBe(false);
    expect(result.reason).toMatch(/empty summary/);
    // The whole point: a failed summary must not cost the history it was
    // meant to preserve.
    expect(runtime.loop.conversation()).toHaveLength(before);
  });

  it('changes NOTHING when the summary call throws', async () => {
    // The other route to the same promise, kept separate so neither can
    // stand in for the other again.
    const runtime = await loopWith(longConversation(10), null);
    const before = runtime.loop.conversation().length;

    const result = await runtime.loop.compact();

    expect(result.compacted).toBe(false);
    expect(runtime.loop.conversation()).toHaveLength(before);
  });

  it('refuses a fold that would orphan a tool result', async () => {
    // A `tool_result` as the first KEPT message has no `tool_use` above it,
    // which is a malformed conversation that providers reject. The fold
    // point has to move, and if it cannot, compaction declines.
    //
    // THE FIXTURE'S PARITY IS THE TEST. With `KEEP_RECENT` even and tool
    // pairs two messages long, an even-length prefix puts
    // `total - KEEP_RECENT` on a `tool_use` every time — already safe, so
    // the first version of this test passed with the boundary adjustment
    // DELETED. The trailing single message shifts the parity so the naive
    // boundary lands on a `tool_result`, which is the case worth guarding.
    const messages = [...longConversation(1)];
    for (let index = 0; index < 6; index += 1) messages.push(...toolPair(`call-${index}`));
    messages.push(text('assistant', 'and a final word'));

    const runtime = await loopWith(messages, 'Earlier work.');
    const result = await runtime.loop.compact();

    const kept = runtime.loop.conversation();
    const firstKeptAfterSummary = kept[1];
    const content = (firstKeptAfterSummary as { content?: unknown[] })?.content ?? [];
    const orphan = (content as { type?: string }[]).some((block) => block?.type === 'tool_result');

    expect(
      orphan,
      'the first kept message is a tool_result with no tool_use above it',
    ).toBe(false);
    // Either it folded at a safe point or it declined; both are correct, and
    // a silent malformed conversation is not.
    expect(typeof result.compacted).toBe('boolean');
  });

  it('declines a conversation too short to be worth folding', async () => {
    const runtime = await loopWith(longConversation(2), 'nothing to say');
    const result = await runtime.loop.compact();
    expect(result.compacted).toBe(false);
    expect(result.reason).toMatch(/too short/);
    expect(result.before).toBe(result.after);
  });

  it('records that it happened, so a resumed session can say so', async () => {
    const runtime = await loopWith(longConversation(10), 'A summary.');
    await runtime.loop.compact();
    const meta = runtime.loop.sessionMeta;
    expect(meta?.compactedAt).toBeTruthy();
    expect(meta?.compactedTurns).toBeGreaterThan(0);
  });
});
