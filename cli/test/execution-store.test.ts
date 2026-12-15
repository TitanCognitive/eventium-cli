/**
 * The durable remote-execution handle store.
 *
 * ## What these tests DO and DO NOT establish
 *
 * They exercise the MECHANISM: mint, persist-before-use, read-latest, clear, the
 * no-duplicate and no-cursor properties, and 0600 mode. They do NOT establish the
 * acceptance criterion the store exists for — that a client which dies between
 * `POST /v1/chat/stream` and the first event can REATTACH on the persisted id
 * rather than dispatch a second run. That is **UNMEASURED**, not a pass: it needs
 * the live Apex transport and a reconnect, and "unit test green" must not read
 * downstream as "reconnect works". The duplicate-run hazard is precisely the
 * thing a unit test cannot reach.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  clearExecutionId,
  latestExecution,
  mintExecutionId,
  persistExecutionId,
} from '../src/execution-store.js';

const tmps: string[] = [];

function tmpStore(): string {
  const p = path.join(os.tmpdir(), `eventium-exec-store-${randomUUID()}.json`);
  tmps.push(p);
  return p;
}

afterEach(async () => {
  await Promise.all(tmps.splice(0).map((p) => fs.rm(p, { force: true })));
});

function handle(): { clientRequestId: string; sessionId: string; projectId: string } {
  return { clientRequestId: randomUUID(), sessionId: randomUUID(), projectId: randomUUID() };
}

describe('execution-store', () => {
  it('mints distinct ids', () => {
    const ids = new Set(Array.from({ length: 50 }, () => mintExecutionId()));
    expect(ids.size).toBe(50);
    // A UUID, not some other shape the server would reject at validation.
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f-]{36}$/i);
    }
  });

  it('persists a handle and reads it back as the latest', async () => {
    const store = tmpStore();
    expect(await latestExecution(store)).toBeNull();
    const h = handle();
    await persistExecutionId(h, store);
    const latest = await latestExecution(store);
    expect(latest).not.toBeNull();
    expect(latest!.clientRequestId).toBe(h.clientRequestId);
    expect(latest!.sessionId).toBe(h.sessionId);
    expect(latest!.projectId).toBe(h.projectId);
  });

  it('persists NO cursor — the field is excluded, not merely absent', async () => {
    const store = tmpStore();
    await persistExecutionId(handle(), store);
    const raw = JSON.parse(await fs.readFile(store, 'utf8'));
    expect(Array.isArray(raw)).toBe(true);
    expect(raw[0]).not.toHaveProperty('cursor');
    // The wire snake form must never be the stored key either.
    expect(raw[0]).not.toHaveProperty('client_request_id');
    expect(raw[0]).toHaveProperty('clientRequestId');
  });

  it('replaces an entry with the same id rather than duplicating it', async () => {
    const store = tmpStore();
    const h = handle();
    await persistExecutionId(h, store);
    await persistExecutionId(h, store);
    const raw = JSON.parse(await fs.readFile(store, 'utf8'));
    expect(raw.filter((e: { clientRequestId: string }) => e.clientRequestId === h.clientRequestId))
      .toHaveLength(1);
  });

  it('returns the most recently persisted handle as latest', async () => {
    const store = tmpStore();
    const first = handle();
    const second = handle();
    await persistExecutionId(first, store);
    await persistExecutionId(second, store);
    // Later-persisted wins (on a same-millisecond tie the reduce keeps the last).
    expect((await latestExecution(store))!.clientRequestId).toBe(second.clientRequestId);
  });

  it('clears an entry so a seen terminal removes it, and is a no-op for an unknown id', async () => {
    const store = tmpStore();
    const h = handle();
    await persistExecutionId(h, store);
    await clearExecutionId('00000000-0000-0000-0000-000000000000', store); // unknown: no-op
    expect((await latestExecution(store))!.clientRequestId).toBe(h.clientRequestId);
    await clearExecutionId(h.clientRequestId, store);
    expect(await latestExecution(store)).toBeNull();
  });

  it('treats a missing or corrupt store as empty rather than throwing', async () => {
    const store = tmpStore();
    expect(await latestExecution(store)).toBeNull(); // missing
    await fs.writeFile(store, 'not json at all');
    expect(await latestExecution(store)).toBeNull(); // corrupt
    // And a persist still succeeds over a corrupt file.
    const h = handle();
    await persistExecutionId(h, store);
    expect((await latestExecution(store))!.clientRequestId).toBe(h.clientRequestId);
  });

  it('writes the store 0600 — no more readable than the credential beside it', async () => {
    if (process.platform === 'win32') return; // POSIX mode bits are not meaningful on Windows
    const store = tmpStore();
    await persistExecutionId(handle(), store);
    const mode = (await fs.stat(store)).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
