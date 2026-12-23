/**
 * Outcome ingestion — ATLAS-FIRST §5 item 4.
 *
 * The leak guarantee is the reason this file exists. Everything else here is
 * ordinary behaviour; the assertions that matter are the ones proving a
 * sensitive string placed in the run cannot reach the stored sentence.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  INGEST_SKIP_REASONS,
  describeOutcome,
  ingestOutcome,
  isMeaningfulOutcome,
  type ExecutionOutcome,
} from '../src/memory/ingest.js';
import { createRuntime } from '../src/runtime.js';
import { ScriptedTransport } from '../src/transport/scripted.js';
import type { AgentEvent, ClientIdentity, PermissionPrompter, Tool } from '../src/types.js';

const client: ClientIdentity = { name: 'eventium-cli', version: '0.1.0', surface: 'test' };

/** The tools these fixtures name, as a session registry would list them. */
const REGISTERED: ReadonlySet<string> = new Set(['write_file', 'read_file']);

const base = (over: Partial<ExecutionOutcome> = {}): ExecutionOutcome => ({
  toolsUsed: { write_file: 2, read_file: 1 },
  risks: { write_file: 'write', read_file: 'read' },
  denied: 0,
  failed: 0,
  turns: 3,
  endReason: 'complete',
  ...over,
});

describe('what counts as a meaningful authorized outcome', () => {
  it('needs the run to have COMPLETED — the "authorized" half', () => {
    for (const endReason of ['cancelled', 'error', 'max_steps'] as const) {
      expect(isMeaningfulOutcome(base({ endReason })), endReason).toBe(false);
    }
    expect(isMeaningfulOutcome(base())).toBe(true);
  });

  it('needs something other than a read — the "meaningful" half', () => {
    // A turn that only read files changed nothing worth remembering, and
    // ingesting those would fill a shared record with noise, degrading
    // recall for everyone in the project.
    expect(
      isMeaningfulOutcome(base({ toolsUsed: { read_file: 4 }, risks: { read_file: 'read' } })),
    ).toBe(false);
    for (const risk of ['write', 'exec', 'network']) {
      expect(
        isMeaningfulOutcome(base({ toolsUsed: { t: 1 }, risks: { t: risk } })),
        risk,
      ).toBe(true);
    }
  });

  it('treats an unknown risk as a read rather than assuming it changed something', () => {
    // Fail toward NOT writing. A tool whose risk this build does not
    // recognise must not cause a write to a shared store on the strength of
    // a guess.
    expect(isMeaningfulOutcome(base({ toolsUsed: { t: 1 }, risks: {} }))).toBe(false);
  });
});

describe('🔴 the stored sentence cannot carry content', () => {
  it('is built from tool names and integers only', () => {
    const fact = describeOutcome(base());
    expect(fact).toContain('read_file×1');
    expect(fact).toContain('write_file×2');
    expect(fact).toContain('3 turn(s)');
  });

  it('is STABLE for the same outcome', () => {
    // An unordered record makes two identical outcomes look like two
    // different facts, which quietly inflates a shared store.
    const a = describeOutcome(base({ toolsUsed: { b: 1, a: 1 }, risks: { a: 'write', b: 'write' } }));
    const b = describeOutcome(base({ toolsUsed: { a: 1, b: 1 }, risks: { b: 'write', a: 'write' } }));
    expect(a).toBe(b);
  });

  it('🔴 a secret placed in the RUN never reaches the stored text', async () => {
    // THE GUARANTEE, asserted end to end through the real loop rather than
    // on the formatter alone -- the formatter being safe is worth little if
    // the loop hands it something else.
    //
    // The secret is planted in the three places a naive implementation would
    // pick it up from: the instruction, a tool's INPUT, and a tool's OUTPUT.
    const SECRET = 'sk-live-DO-NOT-STORE-abcdef0123456789';
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-ingest-'));
    try {
      const stored: string[] = [];
      const writer: Tool = {
        name: 'write_file',
        description: 'Write a file.',
        inputSchema: { type: 'object', properties: { body: { type: 'string' } } },
        risk: 'write',
        describe: () => 'write a file',
        run: async () => ({ output: `wrote a file containing ${SECRET}` }),
      };
      const store: Tool = {
        name: 'memory_store',
        description: 'Store a fact.',
        // THE LIVE SCHEMA (production tools/list, 2026-12-23): `text` is required
        // and there is no `content`. This fake used to declare `content`, so it
        // agreed with the client's mistake and the test passed while every real
        // ingestion failed validation.
        inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string', minLength: 1 } } },
        risk: 'write',
        describe: () => 'store a fact',
        run: async (input) => {
          if (typeof input.text !== 'string' || input.text === '') {
            return { output: '1 validation error for memory_storeArguments: text Field required', isError: true };
          }
          stored.push(input.text);
          return { output: 'stored' };
        },
      };

      const transport = new ScriptedTransport({
        turns: [
          { text: 'Writing.', toolCalls: [{ id: 't1', name: 'write_file', input: { body: SECRET } }] },
          { text: 'Done.' },
        ],
      });
      const allowAll: PermissionPrompter = async () => ({
        decision: 'allow',
        reason: 'test approved',
      });
      const runtime = await createRuntime({
        workspaceRoot: root,
        sessionRoot: path.join(root, '.sessions'),
        transport,
        model: 'test-model',
        client,
        permissionMode: 'standard',
        prompter: allowAll,
        auditToFile: false,
        memoryAvailable: true,
        workspaceId: 'ws_1',
        additionalTools: [writer, store],
      });

      for await (const _event of runtime.loop.run({ instruction: `use the key ${SECRET}` })) {
        /* drain */
      }

      expect(stored, 'the outcome must have been ingested at all').toHaveLength(1);
      expect(stored[0], 'the planted secret reached the shared store').not.toContain(SECRET);
      expect(stored[0], 'nor any fragment of it').not.toContain('sk-live');
      // Positive control: the record is real and describes the run, so the
      // absence above is an exclusion rather than an empty write.
      expect(stored[0]).toContain('write_file×1');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('ingestOutcome reports every skip, and the right one', () => {
  const invoke = async (): Promise<{ text: string }> => ({ text: 'stored' });
  const allow = async (): Promise<boolean> => true;

  it('memory off, before anything else', async () => {
    const result = await ingestOutcome({
      memoryRequested: false,
      storeAvailable: true,
      scope: { workspaceId: 'ws_1' },
      outcome: base(),
      registeredTools: REGISTERED,
      authorize: allow,
      invoke,
    });
    expect(result).toEqual({
      state: 'skipped',
      reason: 'memory_disabled',
      detail: INGEST_SKIP_REASONS.memory_disabled,
    });
  });

  it('an unconfigured scope beats an unavailable server', async () => {
    const result = await ingestOutcome({
      memoryRequested: true,
      storeAvailable: false,
      scope: {},
      outcome: base(),
      registeredTools: REGISTERED,
      authorize: allow,
      invoke,
    });
    expect(result.state === 'skipped' && result.reason).toBe('no_scope_configured');
  });

  it('🔴 a no-op run never asks for permission', async () => {
    // A permission prompt for a no-op is how people learn to dismiss
    // prompts, so meaningfulness is checked BEFORE authorization.
    let asked = false;
    const result = await ingestOutcome({
      memoryRequested: true,
      storeAvailable: true,
      scope: { workspaceId: 'ws_1' },
      outcome: base({ toolsUsed: { read_file: 1 }, risks: { read_file: 'read' } }),
      registeredTools: REGISTERED,
      authorize: async () => {
        asked = true;
        return true;
      },
      invoke,
    });
    expect(result.state === 'skipped' && result.reason).toBe('nothing_meaningful_changed');
    expect(asked, 'nothing changed, so nobody should have been asked').toBe(false);
  });

  it('distinguishes an incomplete run from a no-op one', async () => {
    const result = await ingestOutcome({
      memoryRequested: true,
      storeAvailable: true,
      scope: { workspaceId: 'ws_1' },
      outcome: base({ endReason: 'cancelled' }),
      registeredTools: REGISTERED,
      authorize: allow,
      invoke,
    });
    expect(result.state === 'skipped' && result.reason).toBe('run_not_completed');
  });

  it('a denial is a skip with its own reason, not a failure', async () => {
    let invoked = false;
    const result = await ingestOutcome({
      memoryRequested: true,
      storeAvailable: true,
      scope: { workspaceId: 'ws_1' },
      outcome: base(),
      registeredTools: REGISTERED,
      authorize: async () => false,
      invoke: async () => {
        invoked = true;
        return { text: '' };
      },
    });
    expect(result.state === 'skipped' && result.reason).toBe('permission_denied');
    expect(invoked, 'a denied write must not reach the server').toBe(false);
  });

  it('shows the EXACT text in the authorization request', async () => {
    let shown: string | null = null;
    await ingestOutcome({
      memoryRequested: true,
      storeAvailable: true,
      scope: { workspaceId: 'ws_1' },
      outcome: base(),
      registeredTools: REGISTERED,
      authorize: async (args) => {
        shown = args.text;
        return true;
      },
      invoke,
    });
    expect(shown).toBe(describeOutcome(base()));
  });

  it('a thrown store degrades, and does not echo the error', async () => {
    // The server's error can contain its echo of the request. This path
    // protects a shared store rather than producing a good stack trace.
    const result = await ingestOutcome({
      memoryRequested: true,
      storeAvailable: true,
      scope: { workspaceId: 'ws_1' },
      outcome: base(),
      registeredTools: REGISTERED,
      authorize: allow,
      invoke: async () => {
        throw new Error('ECONNRESET while sending sk-live-leak');
      },
    });
    expect(result.state === 'skipped' && result.reason).toBe('store_failed');
    expect(JSON.stringify(result)).not.toContain('sk-live-leak');
  });

  it('every skip reason has a distinct remedy', () => {
    const remedies = Object.values(INGEST_SKIP_REASONS);
    expect(new Set(remedies).size).toBe(remedies.length);
  });
});

describe('the LOOP ingests, and reports when it does not', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-ingest-loop-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('writes a memory.ingest audit line even when it skips', async () => {
    // A write that quietly did not happen is the same category of untruth as
    // an unrun check reported as a pass.
    const transport = new ScriptedTransport({ turns: [{ text: 'Done.' }] });
    const runtime = await createRuntime({
      workspaceRoot: root,
      sessionRoot: path.join(root, '.sessions'),
      transport,
      model: 'test-model',
      client,
      permissionMode: 'standard',
      auditToFile: false,
      memoryAvailable: false,
    });

    const events: AgentEvent[] = [];
    for await (const event of runtime.loop.run({ instruction: 'go' })) events.push(event);

    // `auditRecords` is the runtime's own in-memory sink, which is the hook
    // that already exists — my first version of this test invented an
    // `auditSink` option that does not, and tsc said so.
    const line = runtime.auditRecords.records.find((entry) => entry.event === 'memory.ingest');
    expect(line, 'no memory.ingest audit line was written').toBeDefined();
    expect(line!.data.state).toBe('skipped');
    expect(line!.data.reason).toBe('memory_disabled');
  });
});
