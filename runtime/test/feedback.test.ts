/**
 * Feedback marks, and the record actually reaching disk.
 *
 * The last test here is the one that earns its place. The CLI command
 * constructed `FileAuditSink(filePath, sessionId)` — the arguments
 * reversed — and **nothing failed**: both parameters are strings, so the
 * sink opened a write stream at a path that was really a session id,
 * wrote a file named `59d0d57a-…` into the developer's working directory,
 * and the command reported success.
 *
 * TypeScript could not catch it. The only symptom was a record that could
 * not be found afterwards, which is only visible to a test that looks for
 * the record where it is supposed to be rather than trusting the return.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileAuditSink, MemoryAuditSink } from '../src/audit/log.js';
import { MAX_FEEDBACK_NOTE, readFeedback, recordFeedback } from '../src/session/feedback.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-feedback-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('recording a mark', () => {
  it('writes the rating and the note', () => {
    const sink = new MemoryAuditSink('test-session');
    recordFeedback(sink, { turn: 2, rating: 'poor', note: 'invented a flag' });

    const marks = readFeedback(sink.records);
    expect(marks.get(2)).toEqual({ turn: 2, rating: 'poor', note: 'invented a flag' });
  });

  it('returns what it RECORDED, not what it was asked for', () => {
    // They differ when a note is truncated, and a surface echoing its own
    // input would tell the developer their whole paragraph was stored.
    const sink = new MemoryAuditSink('test-session');
    const long = 'x'.repeat(MAX_FEEDBACK_NOTE + 200);
    const written = recordFeedback(sink, { turn: 1, rating: 'good', note: long });

    expect(written.note).toHaveLength(MAX_FEEDBACK_NOTE);
    expect(written.note).not.toBe(long);
  });

  it('omits an empty note rather than storing a blank one', () => {
    const sink = new MemoryAuditSink('test-session');
    for (const note of ['', '   ', '\n\t']) {
      const written = recordFeedback(sink, { turn: 1, rating: 'good', note });
      expect(written.note).toBeUndefined();
    }
  });

  it('lets a developer change their mind, keeping the latest', () => {
    // Marking an answer poor, rereading it and marking it good is ONE
    // opinion. Keeping both would make a review show a contradiction that
    // never happened.
    const sink = new MemoryAuditSink('test-session');
    recordFeedback(sink, { turn: 4, rating: 'poor' });
    recordFeedback(sink, { turn: 4, rating: 'good', note: 'misread it' });

    const marks = readFeedback(sink.records);
    expect(marks.size).toBe(1);
    expect(marks.get(4)?.rating).toBe('good');
  });

  it('ignores malformed records rather than inventing a mark', () => {
    const marks = readFeedback([
      { event: 'turn.feedback', data: { turn: 'two', rating: 'good' } },
      { event: 'turn.feedback', data: { turn: 1, rating: 'excellent' } },
      { event: 'run.start', data: { turn: 1, rating: 'good' } },
    ]);
    expect(marks.size).toBe(0);
  });
});

describe('the record reaches the file it names', () => {
  it('appends to the path it was given, and creates nothing else', async () => {
    // THE TEST FOR THE BUG THAT SHIPPED. The CLI reversed
    // `FileAuditSink(sessionId, filePath)` and nothing failed: two strings
    // of the same type, so it opened a stream at a path that was a session
    // id and wrote into the working directory instead.
    //
    // Asserted by reading the FILE, not the return value. A call that
    // reports success while writing somewhere else is indistinguishable
    // from a correct one until someone looks for the record.
    const target = path.join(dir, 'nested', 'audit.jsonl');
    const sink = new FileAuditSink('session-abc', target);
    recordFeedback(sink, { turn: 1, rating: 'good', note: 'it worked' });
    await sink.close();

    const written = await fs.readFile(target, 'utf8');
    const record = JSON.parse(written.trim()) as {
      sessionId: string;
      event: string;
      data: Record<string, unknown>;
    };
    expect(record.sessionId).toBe('session-abc');
    expect(record.event).toBe('turn.feedback');
    expect(record.data).toMatchObject({ turn: 1, rating: 'good', note: 'it worked' });

    // And nothing named after the session id landed beside it, which is
    // exactly what the reversed call produced.
    const siblings = await fs.readdir(dir);
    expect(siblings).toEqual(['nested']);
  });
});
