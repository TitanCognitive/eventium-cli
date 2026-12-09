/**
 * `eventium agents` must actually list the tools.
 *
 * WHY THIS FILE EXISTS. The command shipped broken and every source-level
 * check passed. `command-surface.test.ts` proved it was REGISTERED, which is
 * presence rather than consumption: nothing in the suite had ever CALLED
 * `runAgents`. Run it and it printed four header lines and then
 *
 *     Error The gateway reported no models at all, so there is nothing to run
 *     a turn with. [NO_MODEL_AVAILABLE]
 *
 * and exited 1 without listing a single tool -- the one thing it advertises.
 *
 * The cause was local, and the message blamed the platform. `agents` installs
 * an inspection transport whose `listModels()` returns `[]` BY DESIGN, because
 * answering "what can it do?" should not require a credential. `buildRuntime`
 * then resolved a default model it had no use for, and the deliberate empty
 * list became a sentence about a gateway that was never contacted.
 *
 * So the assertions below are about OUTPUT, not about exit codes or spies: a
 * command that returns 0 while printing nothing would satisfy a weaker test
 * and is exactly the shape of the original bug.
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runAgents } from '../src/commands/agents.js';

const workspace = await mkdtemp(path.join(tmpdir(), 'eventium-agents-'));

/** A Context with the fields `runAgents` touches, and nothing invented. */
function contextFor(written: string[], model = '') {
  return {
    workspaceRoot: workspace,
    model,
    permissionMode: 'standard',
    width: 80,
    interactive: false,
    endpoint: { baseUrl: 'http://127.0.0.1:1' },
    config: {},
    // No credential: the whole point is that inspecting the tool set does not
    // need one. A test that supplied one would not exercise the shipped path.
    credential: async () => null,
    prompter: {},
    write: (text: string) => written.push(text),
    style: {
      // Identity functions: this is about WHAT is said. It also means a wrong
      // branch cannot hide behind an escape code.
      bold: (text: string) => text,
      faint: (text: string) => text,
      dim: (text: string) => text,
      ok: (text: string) => text,
      warn: (text: string) => text,
      danger: (text: string) => text,
    },
  } as unknown as Parameters<typeof runAgents>[0];
}

describe('eventium agents', () => {
  it('lists the tools without a model or a credential', async () => {
    const written: string[] = [];
    const code = await runAgents(contextFor(written), { flags: new Map(), positionals: [] } as never);
    const output = written.join('');

    // The regression itself: the command used to die here.
    expect(output).not.toContain('NO_MODEL_AVAILABLE');
    expect(output).not.toContain('no models at all');
    expect(code).toBe(0);

    // What it advertises. A tool list of zero would pass an
    // `expect(code).toBe(0)` test while delivering nothing, so count.
    expect(output).toContain('tools');
    const toolLines = output
      .split('\n')
      .filter((line) => /^\s{2}\[(read|write|exec)\s*]\s+\S/.test(line));
    expect(toolLines.length).toBeGreaterThan(3);
  });

  it('says a model is unset rather than rendering a blank field', async () => {
    const written: string[] = [];
    await runAgents(contextFor(written), { flags: new Map(), positionals: [] } as never);
    const output = written.join('');

    // A blank value reads as a field the product failed to render. The
    // measurable claim is that the line carries a sentence, not whitespace.
    const modelLine = output.split('\n').find((line) => line.includes('model'));
    expect(modelLine).toBeDefined();
    expect(modelLine!.replace(/\s+/g, ' ').trim()).toMatch(/model .*\S/);
    expect(output).toContain('the gateway chooses at turn time');
  });

  it('shows a configured model as itself', async () => {
    const written: string[] = [];
    await runAgents(contextFor(written, 'claude-opus-5'), {
      flags: new Map(),
      positionals: [],
    } as never);
    const output = written.join('');

    // The negative control for the test above: with a model configured the
    // "unset" sentence must NOT appear, or that assertion would pass on any
    // input and prove nothing.
    expect(output).toContain('claude-opus-5');
    expect(output).not.toContain('the gateway chooses at turn time');
  });
});
