import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileAuditSink, MemoryAuditSink, REDACTED, mask, redact } from '../src/audit/log.js';
import { childEnvironment } from '../src/util/exec.js';

describe('redaction', () => {
  it('replaces values under sensitive key names', () => {
    const result = redact({
      api_key: 'ev_live_abcdef123456',
      apiKey: 'x',
      Authorization: 'Bearer abc',
      password: 'hunter2',
      session_id: 's-1',
      harmless: 'kept',
    }) as Record<string, unknown>;

    expect(result.api_key).toBe(REDACTED);
    expect(result.apiKey).toBe(REDACTED);
    expect(result.Authorization).toBe(REDACTED);
    expect(result.password).toBe(REDACTED);
    expect(result.session_id).toBe(REDACTED);
    expect(result.harmless).toBe('kept');
  });

  it('redacts credential-shaped values under innocent key names', () => {
    const cases: [string, string][] = [
      ['note', 'the key is ev_live_abcdef1234567890 do not share'],
      ['output', 'export OPENAI=sk-abcdefghijklmnopqrstuv'],
      ['log', 'token ghp_abcdefghijklmnopqrstuvwxyz0123'],
      ['body', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdefghijklmno'],
      ['env', 'AKIAIOSFODNN7EXAMPLE'],
      ['pem', '-----BEGIN RSA PRIVATE KEY-----\nMIIE...'],
    ];

    for (const [key, value] of cases) {
      const result = redact({ [key]: value }) as Record<string, string>;
      expect(result[key], value).toContain(REDACTED);
    }
  });

  it('walks nested structures', () => {
    const result = redact({
      outer: { inner: { token: 'secret-value' }, list: [{ password: 'p' }] },
    }) as { outer: { inner: { token: string }; list: { password: string }[] } };

    expect(result.outer.inner.token).toBe(REDACTED);
    expect(result.outer.list[0]!.password).toBe(REDACTED);
  });

  it('bounds enormous strings and arrays rather than writing them whole', () => {
    const long = redact({ body: 'x'.repeat(10_000) }) as { body: string };
    expect(long.body.length).toBeLessThan(5_000);
    expect(long.body).toContain('10000 chars');

    const big = redact({ items: Array.from({ length: 500 }, (_, index) => index) }) as {
      items: unknown[];
    };
    expect(big.items).toHaveLength(201);
    expect(big.items.at(-1)).toBe('[300 more]');
  });

  it('terminates on a cyclic structure', () => {
    const cyclic: Record<string, unknown> = { name: 'root' };
    cyclic.self = cyclic;
    expect(() => redact(cyclic)).not.toThrow();
    expect(JSON.stringify(redact(cyclic))).toContain('depth limit');
  });

  it('masks a credential for display without disclosing it', () => {
    expect(mask('ev_live_abcdefghijklmnop')).toBe('ev_l…mnop');
    expect(mask('short')).toBe(REDACTED);
  });
});

describe('audit sinks', () => {
  it('records events in memory with a timestamp and session id', () => {
    const sink = new MemoryAuditSink('session-1');
    sink.write('file.write', { path: 'a.ts', api_key: 'ev_live_xyz123456789' });

    expect(sink.records).toHaveLength(1);
    expect(sink.records[0]!.sessionId).toBe('session-1');
    expect(sink.records[0]!.event).toBe('file.write');
    expect(sink.records[0]!.data.path).toBe('a.ts');
    expect(sink.records[0]!.data.api_key).toBe(REDACTED);
    expect(Date.parse(sink.records[0]!.ts)).not.toBeNaN();
  });

  it('writes one JSON object per line, with the secret already removed', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-audit-'));
    const file = path.join(directory, 'nested', 'audit.jsonl');

    const sink = new FileAuditSink('session-2', file);
    sink.write('a', { token: 'ev_live_shouldnotappear1' });
    sink.write('b', { ok: true });
    await sink.close();

    const text = await fs.readFile(file, 'utf8');
    const lines = text.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).event).toBe('a');
    expect(JSON.parse(lines[1]!).data.ok).toBe(true);

    // The redaction has to happen before the write: a secret that reached the
    // file is already disclosed.
    expect(text).not.toContain('ev_live_shouldnotappear1');
    expect(text).toContain(REDACTED);

    await fs.rm(directory, { recursive: true, force: true });
  });

  it('appends rather than truncating an existing log', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eventium-audit-'));
    const file = path.join(directory, 'audit.jsonl');

    const first = new FileAuditSink('s', file);
    first.write('one', {});
    await first.close();

    const second = new FileAuditSink('s', file);
    second.write('two', {});
    await second.close();

    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);

    await fs.rm(directory, { recursive: true, force: true });
  });
});

describe('child process environment', () => {
  it('strips agent and provider credentials before spawning anything', () => {
    const previous = { ...process.env };
    process.env.EVENTIUM_API_KEY = 'ev_live_secret';
    process.env.ANTHROPIC_API_KEY = 'sk-secret';
    process.env.GITHUB_TOKEN = 'ghp_secret';
    process.env.PATH_SAFE_MARKER = 'kept';

    try {
      const env = childEnvironment();
      expect(env.EVENTIUM_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.PATH_SAFE_MARKER).toBe('kept');
    } finally {
      process.env = previous;
    }
  });

  it('lets a caller add and remove variables', () => {
    const env = childEnvironment({ GIT_TERMINAL_PROMPT: '0', PATH_SAFE_MARKER: undefined });
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.PATH_SAFE_MARKER).toBeUndefined();
  });
});
