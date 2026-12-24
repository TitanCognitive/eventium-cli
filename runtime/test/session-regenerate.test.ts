/**
 * Regenerating the last answer of a local session.
 *
 * Regenerate is a fork that drops the last request, then asks that request
 * again in the branch. Two properties matter and both are measured here
 * through the real loop, not on hand-built messages:
 *
 *  - the original answer is never lost: the parent session is unchanged;
 *  - the request asked again is EXACTLY the one the person asked. The list a
 *    person picks a branch point from truncates each request to 60
 *    characters, so re-sending that text would silently ask a shorter
 *    question than the one asked.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import {
  SessionStore,
  prepareRegenerate,
  requestInstruction,
  sessionRequests,
} from '../src/session/store.js';
import type { SessionCheckpoint } from '../src/types.js';

let root: string;
let sessionRoot: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-regen-'));
  sessionRoot = path.join(root, '.sessions');
  await fs.writeFile(path.join(root, 'a.txt'), 'hello');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const LONG =
  'second request, deliberately longer than the sixty characters the branch-point list keeps, so truncation would show';

function runtimeWith(turns: ConstructorParameters<typeof ScriptedTransport>[0]['turns'], resume?: SessionCheckpoint) {
  return createRuntime({
    workspaceRoot: root,
    transport: new ScriptedTransport({ turns }),
    model: 'm',
    client: { name: 't', version: '0', surface: 'test' },
    permissionMode: 'trusted',
    sessionRoot,
    auditToFile: false,
    ...(resume ? { resume } : {}),
  });
}

/** Request 1 uses a tool (two model calls); request 2 is long and answers directly. */
async function twoRequestSession() {
  const runtime = await runtimeWith([
    { toolCalls: [{ id: 'c1', name: 'read_file', input: { path: 'a.txt' } }], stopReason: 'tool_use' },
    { text: 'answer one', stopReason: 'end_turn' },
    { text: 'answer two', stopReason: 'end_turn' },
  ]);
  for await (const _ of runtime.loop.run({ instruction: 'first request' })) void _;
  for await (const _ of runtime.loop.run({ instruction: LONG })) void _;
  const id = runtime.loop.sessionMeta!.id;
  await runtime.close();
  const store = new SessionStore({ root: sessionRoot });
  const checkpoint = (await store.load(root, id))!;
  return { store, id, checkpoint };
}

describe('requestInstruction', () => {
  it('returns the full text, where the branch-point list truncates it', async () => {
    const { checkpoint } = await twoRequestSession();
    expect(sessionRequests(checkpoint.messages)[1]!.text.length).toBeLessThan(LONG.length);
    expect(requestInstruction(checkpoint.messages, 2)).toBe(LONG);
    expect(requestInstruction(checkpoint.messages, 1)).toBe('first request');
  });

  it('skips tool results, which are user messages but not requests', async () => {
    const { checkpoint } = await twoRequestSession();
    const userMessages = checkpoint.messages.filter((m) => m.role === 'user').length;
    expect(userMessages).toBe(3); // two requests and one tool result
    expect(requestInstruction(checkpoint.messages, 3)).toBeNull();
  });

  it('takes the LAST text block, since context is put before the instruction', () => {
    const messages = [
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: '<project-memory>recalled context</project-memory>' },
          { type: 'text' as const, text: 'what the person asked' },
        ],
      },
    ];
    expect(requestInstruction(messages, 1)).toBe('what the person asked');
  });

  it('answers null outside the session, including 0', async () => {
    const { checkpoint } = await twoRequestSession();
    expect(requestInstruction(checkpoint.messages, 0)).toBeNull();
    expect(requestInstruction([], 1)).toBeNull();
  });
});

describe('prepareRegenerate', () => {
  it('branches before the last request and leaves the parent unchanged', async () => {
    const { store, id, checkpoint } = await twoRequestSession();
    const before = JSON.stringify((await store.load(root, id))!.messages);

    const prepared = (await prepareRegenerate(store, root, checkpoint))!;
    expect(prepared.request).toBe(2);
    expect(prepared.instruction).toBe(LONG);
    expect(prepared.forked.meta.id).not.toBe(id);
    expect(prepared.forked.meta.forkedFrom).toBe(id);
    expect(sessionRequests(prepared.forked.messages).map((r) => r.text)).toEqual(['first request']);
    const kept = JSON.stringify(prepared.forked.messages);
    expect(kept).toContain('answer one');
    expect(kept).not.toContain('answer two');

    expect(JSON.stringify((await store.load(root, id))!.messages)).toBe(before);
  });

  it('asks the same request again in the branch, through the real loop', async () => {
    const { store, id, checkpoint } = await twoRequestSession();
    const prepared = (await prepareRegenerate(store, root, checkpoint))!;

    const runtime = await runtimeWith([{ text: 'a different answer two', stopReason: 'end_turn' }], prepared.forked);
    for await (const _ of runtime.loop.run({ instruction: prepared.instruction })) void _;
    const branchId = runtime.loop.sessionMeta!.id;
    await runtime.close();

    expect(branchId).toBe(prepared.forked.meta.id);
    const branch = (await store.load(root, branchId))!;
    expect(sessionRequests(branch.messages).length).toBe(2);
    expect(requestInstruction(branch.messages, 2)).toBe(LONG);
    expect(JSON.stringify(branch.messages)).toContain('a different answer two');

    const parent = JSON.stringify((await store.load(root, id))!.messages);
    expect(parent).toContain('answer two');
    expect(parent).not.toContain('a different answer two');
  });

  it('refuses a session with nothing to regenerate', async () => {
    const store = new SessionStore({ root: sessionRoot });
    const meta = await store.create({ workspaceRoot: root, model: 'm', title: 'empty', surface: 'test' });
    const empty: SessionCheckpoint = { meta, messages: [], plan: [], rememberedPermissions: [] };
    expect(await prepareRegenerate(store, root, empty)).toBeNull();
  });
});
