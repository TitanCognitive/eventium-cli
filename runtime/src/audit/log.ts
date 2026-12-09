/**
 * Append-only audit log.
 *
 * One JSON object per line, flushed on write, never rewritten. It records every
 * tool invocation, every permission decision (allow *and* deny — a log that
 * only records refusals cannot answer "what did it change?") and every model
 * call, with the session id so a run can be reconstructed afterwards.
 *
 * Redaction happens on write, not on read. A secret that reaches the file is
 * already disclosed, so the filtering has to be upstream of the filesystem.
 */

import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import path from 'node:path';

export interface AuditRecord {
  ts: string;
  sessionId: string;
  event: string;
  data: Record<string, unknown>;
}

export interface AuditSink {
  write(event: string, data: Record<string, unknown>): void;
  close(): Promise<void>;
}

/**
 * Keys whose values are replaced wholesale, matched case-insensitively on the
 * key name anywhere in the object graph.
 */
const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|secret|password|passwd|token|bearer|authorization|cookie|credential|private[_-]?key|passcode|session[_-]?id)/i;

/** Values that look like a credential even under an innocent key name. */
const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /\bev_(live|test)_[A-Za-z0-9_-]{8,}/,
  /\bsk-[A-Za-z0-9]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export const REDACTED = '[redacted]';

/** Mask a credential for display: enough to recognise, not enough to use. */
export function mask(value: string): string {
  if (value.length <= 8) return REDACTED;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

const MAX_STRING_LENGTH = 4_000;
const MAX_DEPTH = 8;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[depth limit]';

  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    const limited = value.slice(0, 200).map((entry) => redact(entry, depth + 1));
    if (value.length > 200) limited.push(`[${value.length - 200} more]`);
    return limited;
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redact(entry, depth + 1);
  }
  return output;
}

function redactString(value: string): string {
  let result = value;
  for (const pattern of SENSITIVE_VALUE_PATTERNS) {
    result = result.replace(new RegExp(pattern.source, `g${pattern.flags.replace('g', '')}`), REDACTED);
  }
  if (result.length > MAX_STRING_LENGTH) {
    return `${result.slice(0, MAX_STRING_LENGTH)}… [${result.length} chars]`;
  }
  return result;
}

/** A sink that writes nothing. Used when auditing is explicitly disabled. */
export class NullAuditSink implements AuditSink {
  write(): void {
    /* intentionally empty */
  }
  async close(): Promise<void> {
    /* nothing to flush */
  }
}

/** A sink that keeps records in memory. Used by tests and by the extension UI. */
export class MemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = [];

  constructor(private readonly sessionId: string) {}

  write(event: string, data: Record<string, unknown>): void {
    this.records.push({
      ts: new Date().toISOString(),
      sessionId: this.sessionId,
      event,
      data: redact(data) as Record<string, unknown>,
    });
  }

  async close(): Promise<void> {
    /* nothing to flush */
  }
}

export class FileAuditSink implements AuditSink {
  private readonly stream: WriteStream;

  constructor(
    private readonly sessionId: string,
    filePath: string,
  ) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    this.stream = createWriteStream(filePath, { flags: 'a', encoding: 'utf8', mode: 0o600 });
  }

  write(event: string, data: Record<string, unknown>): void {
    const record: AuditRecord = {
      ts: new Date().toISOString(),
      sessionId: this.sessionId,
      event,
      data: redact(data) as Record<string, unknown>,
    };
    this.stream.write(`${JSON.stringify(record)}\n`);
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.stream.end(resolve);
    });
  }
}

/** Fan out to several sinks — a file for the record, memory for the UI. */
export class CompositeAuditSink implements AuditSink {
  constructor(private readonly sinks: readonly AuditSink[]) {}

  write(event: string, data: Record<string, unknown>): void {
    for (const sink of this.sinks) sink.write(event, data);
  }

  async close(): Promise<void> {
    await Promise.all(this.sinks.map((sink) => sink.close()));
  }
}
