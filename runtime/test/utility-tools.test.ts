/**
 * Deterministic utilities, and the instruction to use them.
 *
 * The defect (reproduced 2026-12-24 on the published CLI 0.3.15): "What is
 * the time in Morocco?" was answered "I can only access files and run code
 * within this repository. I cannot ... access real-time information", in one
 * model call with no tool activity. The server adds no tools or instructions,
 * so the cause was the runtime's: no time tool, and a system prompt framing
 * the agent as repository-only.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildSystemPrompt } from '../src/agent/prompt.js';
import { createRuntime } from '../src/runtime.js';
import { calculateTool, evaluateExpression, formatNumber, timeConvert, timeConvertTool, timeNow, timeNowTool } from '../src/tools/utility.js';
import { ScriptedTransport } from '../src/transport/scripted.js';

const ctx = { workspaceRoot: '/w', signal: new AbortController().signal, sessionId: 's', progress() {}, audit() {} };

describe('time_now: the shared platform contract, v2', () => {
  const at = new Date('2026-12-24T09:30:00Z');

  it('KNOWN ANSWER: Morocco is on UTC+0 on 2026-12-24 (IANA 2026f), not the +01:00 stale data says', () => {
    expect(timeNow('Africa/Casablanca', at)).toEqual({
      utc_iso: '2026-12-24T09:30:00Z',
      local_iso: '2026-12-24T09:30:00+00:00',
      timezone: 'Africa/Casablanca',
      utc_offset: '+00:00',
      tzdb_version: '2026f',
    });
  });

  it('returns the contract\u2019s fields for other offsets, half and three-quarter hours included', () => {
    expect(timeNow('America/New_York', at)).toMatchObject({ local_iso: '2026-12-24T04:30:00-05:00', utc_offset: '-05:00' });
    expect(timeNow('Asia/Tokyo', at)).toMatchObject({ local_iso: '2026-12-24T18:30:00+09:00' });
    expect(timeNow('Asia/Kathmandu', at)).toMatchObject({ utc_offset: '+05:45' });
    expect(timeNow('Asia/Kolkata', at)).toMatchObject({ utc_offset: '+05:30' });
  });

  it('omitted or blank means UTC', () => {
    expect(timeNow(undefined, at)).toEqual({ utc_iso: '2026-12-24T09:30:00Z', local_iso: '2026-12-24T09:30:00+00:00', timezone: 'UTC', utc_offset: '+00:00', tzdb_version: '2026f' });
    expect(timeNow('  ', at)).toMatchObject({ timezone: 'UTC' });
  });

  it('follows daylight saving, north and south, including dates reached only through the footer rule', () => {
    expect(timeNow('Europe/Paris', new Date('2026-01-15T12:00:00Z'))).toMatchObject({ local_iso: '2026-01-15T13:00:00+01:00' });
    expect(timeNow('Europe/Paris', new Date('2026-07-15T12:00:00Z'))).toMatchObject({ local_iso: '2026-07-15T14:00:00+02:00' });
    expect(timeNow('Australia/Sydney', new Date('2026-01-15T00:00:00Z'))).toMatchObject({ utc_offset: '+11:00' });
    expect(timeNow('Australia/Sydney', new Date('2026-07-15T00:00:00Z'))).toMatchObject({ utc_offset: '+10:00' });
    expect(timeNow('Europe/Paris', new Date('2090-07-15T12:00:00Z'))).toMatchObject({ utc_offset: '+02:00' });
  });

  it('keeps the zone as asked: case corrected, links not resolved, offsets refused', () => {
    expect(timeNow('africa/casablanca', at)).toMatchObject({ timezone: 'Africa/Casablanca' });
    expect(timeNow('Asia/Calcutta', at)).toMatchObject({ timezone: 'Asia/Calcutta', utc_offset: '+05:30' });
    expect(timeNow('Europe/Kyiv', at)).toMatchObject({ timezone: 'Europe/Kyiv' });
    for (const bad of ['+01:00', 'Morocco', 'Mars/Olympus']) {
      expect(timeNow(bad, at), bad).toEqual({ error: { code: 'UNKNOWN_TIMEZONE', message: expect.stringContaining(bad) } });
    }
  });

  it('FAILS CLOSED below the minimum database version, never answering', () => {
    expect(timeNow('Africa/Casablanca', at, '2026b')).toEqual({ error: { code: 'TZDB_STALE', message: expect.stringContaining('2026b') } });
  });

  it('the tool answers NOW from the clock, as JSON, and says so in its activity line', async () => {
    const before = Date.now();
    const result = await timeNowTool.run({ timezone: 'Africa/Casablanca' }, ctx);
    const body = JSON.parse(result.output) as { utc_iso: string; utc_offset: string; tzdb_version: string };
    expect(Math.abs(Date.parse(body.utc_iso) - before)).toBeLessThan(5_000);
    expect(body).toMatchObject({ utc_offset: '+00:00', tzdb_version: '2026f' });
    expect(timeNowTool.describe({ timezone: 'Africa/Casablanca' })).toBe('Checking the current time in Africa/Casablanca');
    const bad = await timeNowTool.run({ timezone: 'Mars/Olympus' }, ctx);
    expect(bad.isError).toBe(true);
    expect(JSON.parse(bad.output).error.code).toBe('UNKNOWN_TIMEZONE');
  });
});

describe('time_convert: contract v2', () => {
  it('converts an instant given with Z or with an offset', () => {
    expect(timeConvert('2026-12-24T09:30:00Z', 'Asia/Tokyo')).toEqual({
      utc_iso: '2026-12-24T09:30:00Z',
      local_iso: '2026-12-24T18:30:00+09:00',
      timezone: 'Asia/Tokyo',
      utc_offset: '+09:00',
      tzdb_version: '2026f',
    });
    expect(timeConvert('2026-07-01T08:00:00-04:00', 'Europe/Paris')).toMatchObject({ utc_iso: '2026-07-01T12:00:00Z', local_iso: '2026-07-01T14:00:00+02:00' });
    // Across Morocco's 2026-09-20 01:00 UT change.
    expect(timeConvert('2026-09-20T00:59:59Z', 'Africa/Casablanca')).toMatchObject({ local_iso: '2026-09-20T01:59:59+01:00' });
    expect(timeConvert('2026-09-20T01:00:00Z', 'Africa/Casablanca')).toMatchObject({ local_iso: '2026-09-20T01:00:00+00:00' });
  });

  it('refuses impossible, ambiguous or malformed instants with INVALID_INSTANT', async () => {
    // V8 would roll 2026-02-30 over to 2 March; Python refuses it. Zone-less
    // would be read as LOCAL time. Second 60 is refused, as Python's datetime does.
    for (const bad of ['2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-24T24:00:00Z', '2026-12-24T23:59:60Z', '2026-12-24T10:00:00+24:00', '2026-12-24T09:30:00', '2026-12-24', 'tomorrow', '']) {
      expect(timeConvert(bad, 'Asia/Tokyo'), bad).toMatchObject({ error: { code: 'INVALID_INSTANT' } });
    }
    expect(timeConvert('2028-02-29T12:00:00Z', 'UTC')).toMatchObject({ local_iso: '2028-02-29T12:00:00+00:00' }); // a real leap day
    expect(timeConvert('2026-12-24T09:30:00Z', 'Tokyo')).toMatchObject({ error: { code: 'UNKNOWN_TIMEZONE' } });
    const result = await timeConvertTool.run({ at: 'soon', timezone: 'Asia/Tokyo' }, ctx);
    expect(JSON.parse(result.output).error.code).toBe('INVALID_INSTANT');
  });
});

describe('calculate', () => {
  it('evaluates the closed grammar exactly', () => {
    expect(formatNumber(evaluateExpression('0.1 + 0.2'))).toBe('0.3');
    expect(evaluateExpression('2^3^2')).toBe(512); // right-associative
    expect(evaluateExpression('-(3 - 5) * 4 % 5')).toBe(3);
    expect(evaluateExpression('max(1, sqrt(16), 2) + round(2.5)')).toBe(7);
    expect(formatNumber(evaluateExpression('pi * 2'))).toBe('6.28318530717959');
    expect(evaluateExpression('1.5e3 / 3')).toBe(500);
  });

  it('never executes the text: names outside the grammar are refused', async () => {
    for (const hostile of ['process.exit(1)', 'require("fs")', 'constructor', '1;2', 'alert(1)', '[1]']) {
      const result = await calculateTool.run({ expression: hostile }, ctx);
      expect(result.isError, hostile).toBe(true);
    }
  });

  it('refuses division by zero and an unfinished expression with the reason', async () => {
    expect((await calculateTool.run({ expression: '1/0' }, ctx)).output).toContain('division by zero');
    expect((await calculateTool.run({ expression: '(1+2' }, ctx)).output).toContain('closing parenthesis');
  });
});

describe('offered to every run, and described to the model', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-util-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('is registered as read risk, so the default modes run it without asking', async () => {
    // `strict` asks before ANY read by design, so it is not the mode under test.
    const transport = new ScriptedTransport({
      turns: [
        { toolCalls: [{ id: 't1', name: 'time_now', input: { timezone: 'Africa/Casablanca' } }], stopReason: 'tool_use' },
        { text: 'It is ... in Morocco.', stopReason: 'end_turn' },
      ],
    });
    const runtime = await createRuntime({
      workspaceRoot: root,
      transport,
      model: 'm',
      client: { name: 't', version: '0', surface: 'test' },
      permissionMode: 'standard',
      // No prompter: a call that needed asking would be DENIED, so an allow
      // below can only have come without a prompt.
      auditToFile: false,
      sessionRoot: path.join(root, '.s'),
    });
    expect(runtime.tools.list().filter((t) => ['time_now', 'time_convert', 'calculate'].includes(t.name)).map((t) => t.risk)).toEqual([
      'read',
      'read',
      'read',
    ]);
    // Offered on the wire, and answered without asking even in strict mode.
    const events = [];
    for await (const event of runtime.loop.run({ instruction: 'What is the time in Morocco?' })) events.push(event);
    await runtime.close();
    expect(transport.requests[0]!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['time_now', 'calculate']));
    const decisions = events.filter((e) => e.type === 'permission_decision') as { decision: string }[];
    expect(decisions.map((d) => d.decision)).toEqual(['allow']);
    const result = transport.requests[1]!.messages.at(-1)!.content[0] as { type: string; content: { text: string }[] };
    expect(result.type).toBe('tool_result');
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ timezone: 'Africa/Casablanca', utc_offset: '+00:00', tzdb_version: '2026f' });
  });

  it('tells the model to use tools for current facts, and never to decline in general terms', () => {
    // `as never`: only the fields buildSystemPrompt reads.
    const prompt = buildSystemPrompt({ workspaceRoot: '/w', platform: 'linux', surface: 'cli', permissionMode: 'standard' } as never);
    expect(prompt).toContain("also answer the developer's questions");
    expect(prompt).toContain('time_now for the current time or date anywhere');
    expect(prompt).toContain('Never reply with a general statement that you cannot do something');
    expect(prompt).toContain('never globally');
    // Control: the old repository-only identity is gone.
    expect(prompt).not.toContain('a coding agent working in a developer');
  });
});
