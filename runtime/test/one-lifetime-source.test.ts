/**
 * Exactly one place decides what a stored expiry means.
 *
 * ## The instrument that missed this, and why
 *
 * `cli/test/surface-parity.test.ts` exists to catch capabilities that land on
 * one surface and not the other, and it is good at that. It could not catch
 * the token-lifetime drift, because **both surfaces had the capability**: each
 * had a memory-status command, each was green, and they gave different answers
 * about the same stored record. The CLI classified four readings; the VS Code
 * extension carried its own two-valued `tokenExpired` and so reported *"no
 * expiry was ever stated"* as *"Atlas memory available."*
 *
 * Parity of COMMANDS is not parity of JUDGEMENTS. A guard at command
 * granularity cannot see inside the answer, so this one works at a different
 * granularity: a surface may word its message however it likes, but it may not
 * hold its own opinion about what the record supports.
 *
 * ## What it actually checks, and why that is checkable rather than a promise
 *
 * Deciding a lifetime from `expiresAt` requires arithmetic or a comparison on
 * it. That is a syntactic fingerprint, so the rule is: **only
 * `credential-lifetime.ts` may do arithmetic on `expiresAt`.** Everything else
 * must ask it. A surface that starts computing its own fails here, naming the
 * file.
 *
 * This is a fingerprint and not a proof — a copy could compare against
 * `Date.now()` in some other spelling and slip past. It catches the shape the
 * drift actually took, which is the honest claim for it.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const DEVTOOLS = path.resolve(process.cwd(), '..');
const OWNER = path.join('runtime', 'src', 'credential-lifetime.ts');

/** Arithmetic or a comparison against the stored expiry. */
const DECIDES_A_LIFETIME = /expiresAt\s*[-+<>]|[-+<>]\s*\w*\.?expiresAt/;

function sourcesUnder(...segments: string[]): { file: string; code: string }[] {
  const root = path.join(DEVTOOLS, ...segments);
  const out: { file: string; code: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry === 'node_modules' || entry === 'dist') continue;
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts')) continue;
      out.push({
        file: path.relative(DEVTOOLS, full),
        // Comments are stripped: this file and the ones it polices DISCUSS
        // `expiresAt` at length, and a guard that trips on its own
        // documentation measures prose rather than code. Learned the hard way
        // in `memory/tools.ts`, where exactly that happened.
        code: readFileSync(full, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/(^|[^:])\/\/.*$/gm, '$1'),
      });
    }
  };
  walk(root);
  return out;
}

describe('only one module decides what an expiry means', () => {
  const all = [
    ...sourcesUnder('runtime', 'src'),
    ...sourcesUnder('cli', 'src'),
    ...sourcesUnder('vscode', 'src'),
  ];

  it('reads a real source tree, so an empty scan cannot pass silently', () => {
    expect(all.length).toBeGreaterThan(60);
  });

  it('🔴 the POSITIVE CONTROL: the owning module is itself detected', () => {
    // Every assertion below is "nothing else matches", and nothing matches an
    // instrument that detects nothing. If the pattern stops recognising the
    // one file that genuinely decides lifetimes, it recognises nothing and
    // the real check becomes vacuous.
    const owner = all.find(({ file }) => file === OWNER);
    expect(owner, `the owning module was not scanned at all: ${OWNER}`).toBeDefined();
    expect(DECIDES_A_LIFETIME.test(owner!.code)).toBe(true);
  });

  it('no other module computes a lifetime from expiresAt', () => {
    const offenders = all
      .filter(({ file }) => file !== OWNER)
      .filter(({ code }) => DECIDES_A_LIFETIME.test(code))
      .map(({ file }) => file)
      .sort();

    expect(
      offenders,
      'A surface is deciding for itself what a stored expiry means.\n' +
        'That is how the VS Code extension came to report an UNKNOWN lifetime as a\n' +
        'working one: its local copy was two-valued while the CLI had been\n' +
        'four-valued since 4617d8a, and both suites were green because each knew\n' +
        'only about itself. Parity of commands is not parity of judgements.\n' +
        'Ask `tokenLifetime` / `tokenExpired` / `lapseIsNear` from the runtime, and\n' +
        'word the message however this surface needs to.',
    ).toEqual([]);
  });

  it('both surfaces actually consume the shared classifier', () => {
    // The other half. The rule above is satisfied by a surface that ignores
    // expiry ENTIRELY, which would be a silent loss of the warning rather
    // than a drift -- so each surface must be shown to ask.
    for (const surface of ['cli', 'vscode']) {
      const consumes = sourcesUnder(surface, 'src').some(({ code }) =>
        /tokenLifetime|tokenExpired|lapseIsNear/.test(code),
      );
      expect(consumes, `${surface} no longer asks about credential lifetime at all`).toBe(true);
    }
  });
});
