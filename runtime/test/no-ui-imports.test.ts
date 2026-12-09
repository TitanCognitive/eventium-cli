/**
 * Architectural guard.
 *
 * The runtime is shared by a terminal CLI and a VS Code extension. The moment
 * anything under `src/` imports `vscode`, writes to stdout or reads a TTY, one
 * of the two surfaces breaks — and it breaks at runtime, in the other product,
 * long after the change. A lint rule nobody runs would not catch it; a test
 * that fails the build does.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const sourceRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

const FORBIDDEN: { pattern: RegExp; why: string }[] = [
  { pattern: /from\s+['"]vscode['"]/, why: 'imports the VS Code API, which does not exist in the CLI' },
  { pattern: /require\(\s*['"]vscode['"]\s*\)/, why: 'requires the VS Code API' },
  { pattern: /from\s+['"]node:readline['"]/, why: 'reads a TTY, which the extension host has no business doing' },
  { pattern: /from\s+['"]readline['"]/, why: 'reads a TTY' },
  { pattern: /\bprocess\.stdout\b/, why: 'writes to stdout; the runtime emits events and the surface renders them' },
  { pattern: /\bprocess\.stderr\b/, why: 'writes to stderr' },
  { pattern: /\bconsole\.(log|info|warn|error|debug)\s*\(/, why: 'logs directly instead of emitting an event' },
  { pattern: /\bprocess\.exit\s*\(/, why: 'terminates the host process, which would kill the editor' },
  { pattern: /\bprocess\.chdir\s*\(/, why: 'moves the working directory out from under the workspace confinement' },
];

/** Every `.ts` file under `src/`. */
async function sourceFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await sourceFiles(absolute)));
    } else if (entry.name.endsWith('.ts')) {
      found.push(absolute);
    }
  }
  return found;
}

describe('the runtime stays UI-free', () => {
  it('has sources to check', async () => {
    // Without this, an empty or mis-resolved directory would make every
    // assertion below vacuously true — the guard would pass by finding nothing.
    const files = await sourceFiles(sourceRoot);
    expect(files.length).toBeGreaterThan(15);
  });

  it('imports no UI, TTY or editor module and writes to no stream', async () => {
    const files = await sourceFiles(sourceRoot);
    const violations: string[] = [];

    for (const file of files) {
      const text = await fs.readFile(file, 'utf8');
      const relative = path.relative(sourceRoot, file).split(path.sep).join('/');

      text.split('\n').forEach((line, index) => {
        // Skip comment lines: the prose in this file names the very patterns
        // it forbids, and so do several explanatory comments in the runtime.
        const trimmed = line.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return;

        for (const rule of FORBIDDEN) {
          if (rule.pattern.test(line)) {
            violations.push(`${relative}:${index + 1} ${rule.why}\n    ${trimmed}`);
          }
        }
      });
    }

    expect(violations, `runtime UI-freedom violated:\n${violations.join('\n')}`).toEqual([]);
  });

  it('exports its public surface from index.ts', async () => {
    const index = await fs.readFile(path.join(sourceRoot, 'index.ts'), 'utf8');
    for (const symbol of [
      'AgentLoop',
      'PermissionEngine',
      'SessionStore',
      'ToolRegistry',
      'EventiumGatewayTransport',
      'createRuntime',
    ]) {
      expect(index, `${symbol} must be exported`).toContain(symbol);
    }
  });
});
