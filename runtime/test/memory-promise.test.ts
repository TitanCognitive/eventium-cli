/**
 * The system prompt may not name a tool the request does not carry.
 *
 * ## The defect
 *
 * `memoryAvailable: true` adds a paragraph telling the model that
 * `memory_recall` and `memory_store` are available. It registers nothing.
 *
 * The VS Code extension passed `config.memory === 'on'`, which **defaults to
 * on**, and registers no memory tool anywhere in the package — `McpClient`,
 * `wrapMcpTool` and `memory_recall` have zero occurrences under `vscode/src/`.
 * So by default every turn told the model about two tools that were not in its
 * tool list.
 *
 * The extension also disagreed with itself: the panel computed
 * `config.memory === 'on' && Boolean(credential?.accessToken)` while the
 * runtime got `config.memory === 'on'`. One of those was a lie, and the model
 * read that one.
 *
 * ## Why this fails quietly, which is why it needs a test
 *
 * Nothing errors. The model is told a tool exists, calls it, and gets an
 * unknown-tool result — which reads as the model hallucinating rather than as
 * the prompt having lied to it. The developer sees a confused agent and no
 * indication that the client caused it.
 *
 * Found while investigating an unrelated 403. It was **not** that refusal's
 * cause — an authorization gate answered before execution and a prompt string
 * cannot reach one — which is worth stating, because the tempting move when
 * holding one bug and one outage is to assume they are the same event.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type { ClientIdentity, Tool } from '../src/types.js';

const client: ClientIdentity = { name: 'test', version: '0.1.0', surface: 'test' };

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-memory-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** A stand-in with the name the prompt paragraph advertises. */
const memoryRecall: Tool = {
  name: 'memory_recall',
  description: 'Recall project memory.',
  risk: 'read',
  inputSchema: { type: 'object', properties: {}, required: [] },
  describe: () => 'recall',
  run: async () => ({ output: '' }),
};

async function promptFor(options: {
  memoryAvailable: boolean;
  extraTools?: Tool[];
}): Promise<string> {
  const runtime = await createRuntime({
    workspaceRoot: root,
    transport: new ScriptedTransport({ turns: [{ text: 'ok', stopReason: 'end_turn' }] }),
    model: 'scripted-model',
    client,
    permissionMode: 'standard',
    sessionRoot: path.join(root, '.sessions'),
    auditToFile: false,
    memoryAvailable: options.memoryAvailable,
    ...(options.extraTools ? { additionalTools: options.extraTools } : {}),
  });

  // `additionalTools` register at runtime.ts:100 and the prompt is built at
  // :151, so a tool supplied here IS in the registry when the paragraph is
  // decided. That ordering is what makes the guard work rather than simply
  // suppressing the feature, and it is why this test supplies a real tool
  // instead of asserting the negative twice.
  const prompt = runtime.systemPrompt;
  await runtime.close();
  return prompt;
}

describe('the prompt describes the tools that exist', () => {
  it('does not advertise memory when no memory tool is registered', async () => {
    // The shipped VS Code default: memory on, nothing registered.
    const prompt = await promptFor({ memoryAvailable: true });

    expect(prompt).not.toContain('memory_recall');
    expect(prompt).not.toContain('Project memory:');
  });

  it('advertises memory when the tool is actually there', async () => {
    // The other polarity, so the guard is not simply suppressing the
    // paragraph for everyone — which would pass the assertion above while
    // removing the feature.
    const prompt = await promptFor({ memoryAvailable: true, extraTools: [memoryRecall] });

    expect(prompt).toContain('memory_recall');
    expect(prompt).toContain('Project memory:');
  });

  it('stays silent when the caller did not ask, even with the tool present', async () => {
    // Intent still matters: a registered tool does not override a developer
    // who turned memory off.
    const prompt = await promptFor({ memoryAvailable: false, extraTools: [memoryRecall] });

    expect(prompt).not.toContain('Project memory:');
  });
});
