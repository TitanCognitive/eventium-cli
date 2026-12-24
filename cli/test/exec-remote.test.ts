/**
 * `eventium exec --remote`: the exit-code policy and the terminal-sequence handling — the
 * decisions, not the printing. Following cli/test/remote-sessions.test.ts: the exit code is pure
 * and exported (`remoteExecVerdict`) so it is reachable by a test rather than interleaved with
 * `write` calls and only looking finished.
 */

import { describe, expect, it } from 'vitest';
import type { Context } from '../src/context.js';
import type { RemoteTurnEvent } from '@eventium/agent-runtime';
import {
  consumeRemoteStream,
  remoteExecVerdict,
  type RemoteExecState,
} from '../src/commands/exec-remote.js';

const EX_TEMPFAIL = 75;

function state(over: Partial<RemoteExecState> = {}): RemoteExecState {
  return { answer: '', sawDone: false, approvalRequired: false, ...over };
}

describe('remoteExecVerdict — the exit-code policy', () => {
  it('a completed turn with an answer exits 0', () => {
    expect(remoteExecVerdict(state({ answer: 'hi', sawDone: true }))).toEqual({ exitCode: 0, outcome: 'answered' });
  });

  it('a completed turn with NO answer is retryable (EX_TEMPFAIL), not a silent success', () => {
    expect(remoteExecVerdict(state({ answer: '   ', sawDone: true }))).toEqual({ exitCode: EX_TEMPFAIL, outcome: 'no-answer' });
  });

  it('an error takes its disposition from the server flag — retryable=false is a HARD failure', () => {
    expect(remoteExecVerdict(state({ sawDone: true, errorRetryable: false }))).toEqual({ exitCode: 1, outcome: 'error' });
  });

  it('an error with retryable=true is EX_TEMPFAIL', () => {
    expect(remoteExecVerdict(state({ sawDone: true, errorRetryable: true }))).toEqual({ exitCode: EX_TEMPFAIL, outcome: 'error' });
  });

  it('no `done` is a transport DROP — retryable, never a hard failure', () => {
    expect(remoteExecVerdict(state({ answer: 'partial', sawDone: false }))).toEqual({ exitCode: EX_TEMPFAIL, outcome: 'dropped' });
  });

  it('approval-required wins over everything and is NOT retryable (a retry hits the same gate)', () => {
    // Even with an error flag and a done also present, the block is what the operator must act on.
    expect(remoteExecVerdict(state({ sawDone: true, errorRetryable: true, approvalRequired: true }))).toEqual({ exitCode: 2, outcome: 'approval-required' });
  });

  it('an error outranks a missing done', () => {
    // error+done is the normal terminal pair; if we saw the error we have the disposition.
    expect(remoteExecVerdict(state({ sawDone: false, errorRetryable: false }))).toEqual({ exitCode: 1, outcome: 'error' });
  });

  it('a refusal class takes its own exit code, ahead of the retryable flag (exit-codes.ts)', () => {
    const refused = (errorRefusal: NonNullable<RemoteExecState['errorRefusal']>, errorRetryable: boolean) =>
      remoteExecVerdict(state({ sawDone: true, errorRetryable, errorRefusal })).exitCode;
    expect(refused('not_permitted', false)).toBe(77);
    expect(refused('allowance_spent', false)).toBe(80);
    expect(refused('no_allowance', false)).toBe(81);
    // An allowance that resets tonight is not "retry now", even if flagged retryable.
    expect(refused('allowance_spent', true)).toBe(80);
  });

  it('approval-required still wins over a refusal class', () => {
    expect(
      remoteExecVerdict(state({ sawDone: true, errorRefusal: 'not_permitted', approvalRequired: true })).exitCode,
    ).toBe(2);
  });
});

// --- consumeRemoteStream integration: fed events, captured stdout ---

const style = {
  danger: (t: string) => t,
  dim: (t: string) => t,
  warn: (t: string) => t,
  bold: (t: string) => t,
} as unknown as Context['style'];

const context = { style } as unknown as Context;

async function* feed(...events: RemoteTurnEvent[]): AsyncGenerator<RemoteTurnEvent> {
  for (const e of events) yield e;
}

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const chunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string | Uint8Array) => { chunks.push(String(s)); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const code = await run();
    return { code, stdout: chunks.join('') };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

const opts = { quiet: true, asJson: false, clientRequestId: 'req-1234', sessionId: 'sess-5678' };

describe('consumeRemoteStream', () => {
  it('streams the answer to stdout and exits 0 on a clean turn', async () => {
    const { code, stdout } = await capture(() =>
      consumeRemoteStream(context, feed(
        { type: 'request-accepted', sequence: 1 },
        { type: 'response-delta', delta: 'hel' },
        { type: 'response-delta', delta: 'lo' },
        { type: 'done' },
      ), opts),
    );
    expect(code).toBe(0);
    expect(stdout).toContain('hello');
  });

  it('an event type it does not know, just before `done`, changes neither the answer nor the exit code', async () => {
    // Apex is adding `execution.verified` immediately before `done`; the
    // runtime maps it to `unknown`. Text mode and JSON mode must both be
    // unaffected by it.
    const events = (): AsyncGenerator<RemoteTurnEvent> =>
      feed(
        { type: 'request-accepted', sequence: 1 },
        { type: 'response-delta', delta: 'hello' },
        { type: 'agent-completed', result: 'ok' },
        { type: 'unknown', rawType: 'execution.verified', payload: { verified: true } },
        { type: 'done' },
      );
    const text = await capture(() => consumeRemoteStream(context, events(), opts));
    expect(text.code).toBe(0);
    expect(text.stdout).toBe('hello\n');
    const json = await capture(() => consumeRemoteStream(context, events(), { ...opts, asJson: true }));
    expect(json.code).toBe(0);
    expect(json.stdout).not.toContain('execution.verified');
  });

  it('on invalid→error(retryable:false)→done, exits 1 and stops appending the post-terminal tail', async () => {
    const { code, stdout } = await capture(() =>
      consumeRemoteStream(context, feed(
        { type: 'response-delta', delta: 'partial' },
        { type: 'agent-terminal', reason: 'pi.agent.invalid' },
        { type: 'response-delta', delta: 'TRAILING-GARBAGE' }, // after the terminal — must not be rendered
        { type: 'error', code: 'EMPTY_AGENT_RESPONSE', message: 'no verified terminal result', retryable: false },
        { type: 'done' },
      ), opts),
    );
    expect(code).toBe(1); // hard failure from the server's retryable:false, not derived from the code
    expect(stdout).toContain('partial');
    expect(stdout).not.toContain('TRAILING-GARBAGE');
  });

  it('an error frame with a not-permitted code exits 77, not 1', async () => {
    const { code } = await capture(() =>
      consumeRemoteStream(context, feed(
        { type: 'error', code: 'CAPABILITY_DENIED', message: 'not available for the selected scope', retryable: false },
        { type: 'done' },
      ), opts),
    );
    expect(code).toBe(77);
  });

  it('a dropped stream (no done) exits EX_TEMPFAIL', async () => {
    const { code } = await capture(() =>
      consumeRemoteStream(context, feed(
        { type: 'request-accepted', sequence: 1 },
        { type: 'response-delta', delta: 'partial' },
      ), opts),
    );
    expect(code).toBe(EX_TEMPFAIL);
  });

  it('approval-required exits 2 and stops reading', async () => {
    const { code } = await capture(() =>
      consumeRemoteStream(context, feed(
        { type: 'approval-required', approvalId: 'ap1', requestId: 'req-1234', kind: 'shell', title: 'rm -rf' },
        { type: 'done' }, // should never be reached — the loop breaks on approval
      ), opts),
    );
    expect(code).toBe(2);
  });
});
