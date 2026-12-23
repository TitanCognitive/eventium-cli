/**
 * Atlas writeback must never be reported as successful when it was not.
 *
 * Measured on production, 2026-12-23, with the published CLI 0.3.12 and a
 * project bound:
 *  - the model called memory_store with a malformed argument, the server
 *    refused it, and the model's answer still said "I have stored ... in
 *    project memory";
 *  - the automatic outcome ingestion sent `content` to a tool that requires
 *    `text`, failed validation every time, and said nothing anywhere but the
 *    audit file.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type { AgentEvent, ClientIdentity, PermissionPrompter, Tool } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-test', version: '0.0.0', surface: 'cli' };
const allowAll: PermissionPrompter = async () => ({ decision: 'allow', reason: 'test approved' });

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'writeback-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function writer(): Tool {
  return {
    name: 'write_file', description: 'Write a file.', risk: 'write',
    inputSchema: { type: 'object', properties: { body: { type: 'string' } } },
    describe: () => 'write a file',
    run: async () => ({ output: 'wrote a file' }),
  };
}

/** A memory_store shaped like production's: `text` required. `fail` makes every call an error. */
function store(stored: string[], fail = false): Tool {
  return {
    name: 'memory_store', description: 'Store a fact.', risk: 'write',
    inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string', minLength: 1 } } },
    describe: () => 'store a fact',
    run: async (input) => {
      if (fail) return { output: 'Atlas is temporarily unavailable.', isError: true };
      if (typeof input.text !== 'string' || input.text === '') {
        return { output: '1 validation error for memory_storeArguments: text Field required', isError: true };
      }
      stored.push(input.text);
      return { output: 'stored' };
    },
  };
}

async function run(turns: ConstructorParameters<typeof ScriptedTransport>[0]['turns'], tools: Tool[]): Promise<AgentEvent[]> {
  const runtime = await createRuntime({
    workspaceRoot: root, sessionRoot: path.join(root, '.sessions'),
    transport: new ScriptedTransport({ turns }), model: 'test-model', client,
    permissionMode: 'standard', prompter: allowAll, auditToFile: false,
    memoryAvailable: true, projectId: 'proj_1', additionalTools: tools,
  });
  const events: AgentEvent[] = [];
  for await (const event of runtime.loop.run({ instruction: 'do the work' })) events.push(event);
  return events;
}

const notices = (events: AgentEvent[]) =>
  events.filter((e) => e.type === 'notice').map((e) => ({ level: (e as { level: string }).level, message: (e as { message: string }).message }));

describe('automatic outcome ingestion', () => {
  it('sends `text`, the field the server requires, and says it recorded the run', async () => {
    const stored: string[] = [];
    const events = await run(
      [{ text: 'Writing.', toolCalls: [{ id: 't1', name: 'write_file', input: { body: 'x' } }] }, { text: 'Done.' }],
      [writer(), store(stored)],
    );
    expect(stored).toHaveLength(1);
    expect(notices(events).some((n) => n.message.startsWith('Recorded this run in project memory'))).toBe(true);
  });

  it('says plainly when the store FAILED, instead of saying nothing', async () => {
    const events = await run(
      [{ text: 'Writing.', toolCalls: [{ id: 't1', name: 'write_file', input: { body: 'x' } }] }, { text: 'Done.' }],
      [writer(), store([], true)],
    );
    const warn = notices(events).find((n) => n.message.startsWith('This run was NOT recorded in project memory'));
    expect(warn?.level).toBe('warn');
  });
});

describe("the model's own memory writes", () => {
  it('flags a failed memory_store even when the answer claims it was stored', async () => {
    const stored: string[] = [];
    const events = await run(
      [
        // Exactly what happened on production: a malformed argument shape.
        { text: 'Storing.', toolCalls: [{ id: 'm1', name: 'memory_store', input: { index_phrasings: { query: 'x' } } }] },
        { text: 'I have stored the codename in project memory.' },
      ],
      [store(stored)],
    );
    expect(stored).toHaveLength(0);
    const warn = notices(events).find((n) => /did not succeed/.test(n.message));
    expect(warn?.level).toBe('warn');
    expect(warn?.message).toMatch(/NOT stored/);
  });

  it('control: a memory_store that succeeds raises no such warning', async () => {
    const stored: string[] = [];
    const events = await run(
      [
        { text: 'Storing.', toolCalls: [{ id: 'm1', name: 'memory_store', input: { text: 'the codename is X' } }] },
        { text: 'Stored.' },
      ],
      [store(stored)],
    );
    // The model's fact is stored first; the automatic outcome record of the run follows it.
    expect(stored[0]).toBe('the codename is X');
    expect(notices(events).some((n) => /did not succeed/.test(n.message))).toBe(false);
  });
});
