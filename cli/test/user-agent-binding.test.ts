/**
 * A tripwire for a coupling that is real, dormant, and invisible from here.
 *
 * ## What Phase 2 measured
 *
 * The `User-Agent` this stack sends is **HMAC binding material** on the
 * server, in two places:
 *
 * ```
 * unified_chat/guest.py:90   "eventium.guest-admission.v1\0" + address + "\0" + user_agent
 *                            -> HMAC-SHA256(pepper, material)   guest admission receipt
 * unified_chat/auth.py:972   device = request.headers.get("User-Agent")
 *                            -> digest(device)                  session device binding
 * ```
 *
 * The CLI now sends `eventium-cli/0.1.0+<commit>`. That hashes differently
 * from `eventium-cli/0.1.0` — and differently on **every release**, because
 * the commit changes each time. Where the User-Agent is binding material, a
 * build-stamped one invalidates the binding on every upgrade.
 *
 * ## Why that is not a bug today, measured rather than assumed
 *
 * This stack traverses neither path. Across `cli/src`, `runtime/src` and
 * `vscode/src`: `/api/auth/session` appears once, in a doc comment quoting
 * the server's error text, and `cookie` appears once, in the audit log's
 * redaction list. There is no cookie jar, no `credentials: 'include'`, and no
 * guest admission. The clients hold an API key.
 *
 * ## Why this test exists anyway
 *
 * "Harmless until something can read it" is the shape that has cost this
 * platform twice — `atlas_channel_banks` had no access control and was
 * harmless until something could read it; ~29 anon RPCs were harmless until
 * PostgREST published every public function.
 *
 * The decision was to KEEP the build in the User-Agent, because the
 * attribution it buys needs a header that logging actually captures and a
 * bespoke one is less likely to be captured anywhere — and because the risk
 * here is a forced re-login rather than a disclosure. That is a judgement,
 * not a measurement, so it is written where it can be revisited.
 *
 * What makes it safe to hold that position is this scan. The day anything
 * here acquires a cookie session or calls the session exchange, it fails and
 * says why — rather than the warning living only in a message between two
 * sessions, which nobody inherits.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEVTOOLS = path.resolve(HERE, '..', '..');

const SOURCES = [
  path.join(DEVTOOLS, 'runtime', 'src'),
  path.join(DEVTOOLS, 'cli', 'src'),
  path.join(DEVTOOLS, 'vscode', 'src'),
];

/**
 * Anything that would make this client carry a server-side session.
 *
 * `set-cookie` and `credentials: 'include'` are how a fetch client acquires
 * and returns one; `/api/auth/session` is the exchange endpoint; guest
 * admission is the other hashing path.
 */
const SESSION_SIGNS: { pattern: RegExp; what: string; sample: string }[] = [
  {
    pattern: /credentials\s*:\s*['"]include['"]/,
    what: 'fetch sending cookies',
    sample: "await fetch(url, { credentials: 'include' });",
  },
  {
    pattern: /['"`]set-cookie['"`]/i,
    what: 'reading a Set-Cookie header',
    sample: "const raw = response.headers.get('set-cookie');",
  },
  {
    pattern: /\bdocument\.cookie\b/,
    what: 'cookie access',
    sample: 'document.cookie = value;',
  },
  {
    pattern: /['"`][^'"`]*\/api\/auth\/session[^'"`]*['"`]/,
    what: 'the session exchange endpoint',
    sample: "await post('/api/auth/session', body);",
  },
  {
    pattern: /guest[-_]?admission/i,
    what: 'guest admission',
    sample: 'const receipt = guestAdmission(address);',
  },
];

/**
 * Lines that mention one of those for a reason, and what each one is.
 *
 * Keyed on the exact text rather than on a file, so moving the line does not
 * silently extend the exception and a second occurrence in the same file is
 * still caught.
 */
const ALLOWED: Record<string, string> = {
  "*                        Exchange it through /api/auth/session.\"":
    "a doc comment quoting the server's own refusal message",
};

function sourceFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const full = path.join(directory, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (full.endsWith('.ts')) found.push(full);
    }
  };
  walk(root);
  return found;
}

describe('the User-Agent stays usable as binding material', () => {
  it('reads real source, so a clean result means something', () => {
    // The denominator. A scan over zero files finds no sessions and looks
    // exactly like a stack that holds none.
    expect(SOURCES.flatMap(sourceFiles).length).toBeGreaterThan(40);
  });

  it('detects a session sign when one is present — each pattern, separately', () => {
    // THE POSITIVE CONTROL. A scan whose regexes have rotted reports a clean
    // stack and is indistinguishable from one.
    //
    // Each sample travels WITH its pattern rather than in a parallel array
    // matched by index. The index version was a two-lists coupling inside
    // the guard: delete one pattern and every later sample is silently
    // checked against the wrong one. Phase 2's rule — if two things can
    // satisfy a check, exercise each alone — is what made me look.
    for (const sign of SESSION_SIGNS) {
      expect(sign.pattern.test(sign.sample), `${sign.what}: ${sign.sample}`).toBe(true);
    }
  });

  it('keeps every pattern load-bearing, with no two covering the same line', () => {
    // The other half of the same rule. If two patterns both matched a
    // sample, one could be deleted and the suite would stay green on the
    // other's work — a guard that looks tested and is not.
    for (const sign of SESSION_SIGNS) {
      const alsoMatching = SESSION_SIGNS.filter(
        (other) => other !== sign && other.pattern.test(sign.sample),
      );
      expect(
        alsoMatching.map((other) => other.what),
        `${sign.what}'s sample is also matched by another pattern, so neither is independently proven`,
      ).toEqual([]);
    }
  });

  it('finds nothing in this stack that would carry a cookie session', () => {
    const offenders: string[] = [];
    for (const root of SOURCES) {
      for (const file of sourceFiles(root)) {
        const relative = path.relative(DEVTOOLS, file).split(path.sep).join('/');
        readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, index) => {
            if (line.trim() in ALLOWED) return;
            for (const sign of SESSION_SIGNS) {
              if (sign.pattern.test(line)) {
                offenders.push(`${relative}:${index + 1}  ${sign.what}  ${line.trim()}`);
              }
            }
          });
      }
    }
    expect(
      offenders,
      'Something here now carries a server-side session, and the User-Agent ' +
        'this stack sends is HMAC binding material on the server ' +
        '(unified_chat/guest.py:90, unified_chat/auth.py:972).\n\n' +
        'The CLI sends `eventium-cli/<version>+<commit>`, so the build ' +
        'changes on EVERY release — which would invalidate that binding ' +
        'every time, forcing a re-login.\n\n' +
        'Decide deliberately: either move the build out of the User-Agent ' +
        'into its own header, or confirm this path does not reach the ' +
        'hashing code. Do not just add an exception.\n\n' +
        `${offenders.join('\n')}`,
    ).toEqual([]);
  });
});
