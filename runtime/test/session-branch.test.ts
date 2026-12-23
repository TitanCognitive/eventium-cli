/**
 * Branching from an earlier message keeps that request and nothing after it.
 *
 * The defect (measured 2026-12-23): the Branch button sent the answer's
 * `turn`, the loop's MODEL-CALL number, and `fork` counts REQUESTS. A request
 * that uses a tool is two calls or more, so branching from the first answer of
 * a session whose first request used a tool kept the second request too. The
 * branch silently failed to drop what the person branched to leave behind.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import {
  SessionStore,
  lastModelTurnOfRequest,
  requestOfModelTurn,
  sessionRequests,
} from '../src/session/store.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-branch-'));
  await fs.writeFile(path.join(root, 'a.txt'), 'hello');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** Request 1 uses a tool (two model calls); request 2 answers directly. */
async function twoRequestSession() {
  const sessionRoot = path.join(root, '.sessions');
  const runtime = await createRuntime({
    workspaceRoot: root,
    transport: new ScriptedTransport({
      turns: [
        { toolCalls: [{ id: 'c1', name: 'read_file', input: { path: 'a.txt' } }], stopReason: 'tool_use' },
        { text: 'answer one', stopReason: 'end_turn' },
        { text: 'answer two', stopReason: 'end_turn' },
      ],
    }),
    model: 'm',
    client: { name: 't', version: '0', surface: 'test' },
    permissionMode: 'trusted',
    sessionRoot,
    auditToFile: false,
  });
  const turnEnds: number[] = [];
  for await (const event of runtime.loop.run({ instruction: 'first request' })) {
    if (event.type === 'turn_end') turnEnds.push(event.turn);
  }
  for await (const event of runtime.loop.run({ instruction: 'second request' })) {
    if (event.type === 'turn_end') turnEnds.push(event.turn);
  }
  const id = runtime.loop.sessionMeta!.id;
  await runtime.close();
  const store = new SessionStore({ root: sessionRoot });
  const checkpoint = (await store.load(root, id))!;
  return { store, id, turnEnds, checkpoint };
}

describe('branch points are requests', () => {
  it('counts model calls and requests differently, which is the whole defect', async () => {
    const { turnEnds, checkpoint } = await twoRequestSession();
    expect(turnEnds).toEqual([1, 2, 3]);
    expect(checkpoint.meta.turns).toBe(3);
    expect(sessionRequests(checkpoint.messages).map((r) => r.text)).toEqual(['first request', 'second request']);
  });

  it('names the model call that ended each request, through the real loop', async () => {
    const { checkpoint } = await twoRequestSession();
    expect(lastModelTurnOfRequest(checkpoint.messages, 1)).toBe(2); // not 1, the tool step
    expect(lastModelTurnOfRequest(checkpoint.messages, 2)).toBe(3);
    expect(lastModelTurnOfRequest(checkpoint.messages, 3)).toBeNull();
  });

  it('maps an answer\u2019s model-call number to its request', async () => {
    const { checkpoint } = await twoRequestSession();
    expect(requestOfModelTurn(checkpoint.messages, 1)).toBe(1); // the tool call
    expect(requestOfModelTurn(checkpoint.messages, 2)).toBe(1); // the first answer
    expect(requestOfModelTurn(checkpoint.messages, 3)).toBe(2); // the second answer
  });

  it('branching from the first answer keeps only the first request', async () => {
    const { store, id, turnEnds, checkpoint } = await twoRequestSession();
    const firstAnswer = turnEnds[1]!;
    const forked = (await store.fork(root, id, requestOfModelTurn(checkpoint.messages, firstAnswer)))!;
    const kept = JSON.stringify(forked.messages);
    expect(kept).toContain('first request');
    expect(kept).toContain('answer one');
    expect(kept).not.toContain('second request');
    expect(kept).not.toContain('answer two');
  });
});
