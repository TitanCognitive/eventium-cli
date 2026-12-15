/**
 * Requirement 2 — close and reopen the client without terminating work.
 *
 * ## Why this is a guard and not a feature
 *
 * The requirement is satisfied by something the client does NOT do. There is
 * no command to write and nothing to demonstrate: closing a terminal or a
 * window already leaves a remote execution running, because nothing in these
 * three packages asks the server to end one.
 *
 * That is the problem. A property held by absence is held by accident until
 * something asserts it, and the change that would break it — a tidy-up on
 * exit, a "clean shutdown" that releases the session, a dispose handler that
 * looks like good hygiene — is exactly the change a reviewer would wave
 * through. It would also be invisible in every other test here, because no
 * test exercises process exit.
 *
 * `DELETE /v1/sessions/{session_id}` exists and is proxied. The deployed
 * handler closes the session through `lifecycle.close` and answers 204. It is
 * a legitimate operation; it is simply not one a client may perform on the
 * way out.
 *
 * ## The other half of the requirement is a READ, and it is built
 *
 * Reopening and finding the work again is `eventium reattach` /
 * `Eventium: Reattach to Execution (Remote)`, over a GET that cannot
 * redispatch. This file only guards the "without terminating" half.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const DEVTOOLS = path.resolve(process.cwd(), '..');
const PACKAGES = [
  path.join(DEVTOOLS, 'runtime', 'src'),
  path.join(DEVTOOLS, 'cli', 'src'),
  path.join(DEVTOOLS, 'vscode', 'src'),
];

/**
 * Every client `.ts`, with comments stripped.
 *
 * A guard on code must read code: these modules discuss termination at
 * length — this very file names the route it forbids — and prose about a
 * verb is not a use of it.
 */
function sources(): { file: string; code: string }[] {
  const out: { file: string; code: string }[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts')) continue;
      out.push({
        file: full,
        code: readFileSync(full, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*/g, ''),
      });
    }
  };
  for (const pkg of PACKAGES) walk(pkg);
  return out;
}

/**
 * The files allowed to issue a DELETE at all, each with the resource.
 *
 * Listed rather than counted, so a new DELETE must be considered rather than
 * absorbed. None of these may address a session.
 */
const DELETE_IS_ALLOWED: ReadonlyArray<{ file: string; resource: string; why: string }> = [
  {
    file: 'logout.ts',
    resource: '/api/api-keys/{key_id}',
    why:
      'revoking this machine’s own API key on logout. It ends a CREDENTIAL, not an ' +
      'execution: work already dispatched continues, which is the distinction requirement 2 ' +
      'turns on.',
  },
  {
    file: 'developer-access.ts',
    resource: '/api/developer/sandbox/external-access',
    why:
      'revoking this account’s external MCP authority. It ends an AUTHORITY GRANT, not an ' +
      'execution. Read at source rather than assumed: `disable_external_access` deactivates ' +
      'the `mcp_user_roles` row and deliberately leaves `atlas_api_access` alone, and the ' +
      'MCP server re-reads that row per request, so the effect is that the NEXT request is ' +
      'refused. A turn already dispatched is not interrupted and no session is ended — the ' +
      'same distinction as the logout entry above, one object further out.',
  },
];

describe('requirement 2 — closing the client must not end remote work', () => {
  it('reads a real source tree, so an empty scan would not pass silently', () => {
    // The denominator. Every assertion below is "nothing matches", and
    // nothing matches an empty list either.
    const all = sources();
    expect(all.length).toBeGreaterThan(40);
    // A positive control on the exact mechanism being searched for: the one
    // legitimate DELETE must be visible to this scan, or the scan proves
    // nothing about the DELETEs it did not find.
    const deletes = all.filter(({ code }) => code.includes('DELETE'));
    expect(deletes.length, 'the scan cannot see any DELETE at all').toBeGreaterThan(0);
  });

  it('issues NO DELETE against a session, anywhere in the three packages', () => {
    // The property itself. A DELETE whose URL mentions a session is the shape
    // that would end remote work, whatever the surrounding function is called.
    const offenders: string[] = [];
    for (const { file, code } of sources()) {
      if (!code.includes('DELETE')) continue;
      // Look at the request construction, not the whole file: a module may
      // legitimately DELETE one resource and READ a session elsewhere.
      for (const match of code.matchAll(/['"`]DELETE['"`]/g)) {
        const around = code.slice(Math.max(0, match.index - 400), match.index + 400);
        if (/sessions?\//i.test(around) || /\/v1\/sessions/i.test(around)) {
          offenders.push(path.basename(file));
        }
      }
    }
    expect(
      [...new Set(offenders)],
      'a DELETE near a session path would end work the developer expects to survive closing ' +
        'the client. DELETE /v1/sessions/{id} is a real, proxied operation — it is simply not ' +
        'one a client may perform on exit.',
    ).toEqual([]);
  });

  it('declares every file that issues a DELETE at all, with the resource', () => {
    // The forcing function. A new DELETE anywhere fails here until someone
    // states what it ends — which is when the question "does this end an
    // execution?" actually gets asked.
    const declared = new Set(DELETE_IS_ALLOWED.map((entry) => entry.file));
    const issuing = sources()
      .filter(({ code }) => /['"`]DELETE['"`]/.test(code))
      .map(({ file }) => path.basename(file))
      .filter((file) => !declared.has(file))
      .sort();
    expect(
      [...new Set(issuing)],
      'a new DELETE must be declared with the resource it ends, so that "does this terminate ' +
        'remote work?" is answered rather than assumed',
    ).toEqual([]);
  });

  it('keeps each declaration honest: the file exists and still deletes', () => {
    // A declaration that outlives its code is an exemption nothing justifies,
    // and it would silently admit a future DELETE in the same file.
    for (const entry of DELETE_IS_ALLOWED) {
      const match = sources().find(({ file }) => path.basename(file) === entry.file);
      expect(match, `${entry.file} is declared but no longer exists`).toBeDefined();
      expect(match?.code, `${entry.file} is declared but issues no DELETE`).toMatch(
        /['"`]DELETE['"`]/,
      );
      expect(entry.why.length, `${entry.file} needs a reason, not a word`).toBeGreaterThan(40);
    }
  });

  it('has no exit, dispose or shutdown path that closes a remote session', () => {
    // The specific change this guard exists to stop: tidy-up on the way out.
    // Searched by the HANDLER names rather than by the verb, because a
    // well-meant cleanup is likely to call something that reads as hygiene.
    const suspicious: string[] = [];
    for (const { file, code } of sources()) {
      for (const match of code.matchAll(
        /\b(onExit|beforeExit|deactivate|dispose|shutdown|cleanup|teardown)\b/g,
      )) {
        const around = code.slice(match.index, match.index + 600);
        if (/closeSession|\/v1\/sessions\/|sessions\/\$\{[^}]*\}['"`]?\s*,?\s*\{\s*method:\s*['"`]DELETE/i.test(around)) {
          suspicious.push(`${path.basename(file)} near ${match[1]}`);
        }
      }
    }
    expect(
      [...new Set(suspicious)],
      'an exit path that closes a remote session is precisely the change requirement 2 forbids',
    ).toEqual([]);
  });
});

describe('the evasion this guard would not see', () => {
  /**
   * The mirror of this was hit server-side while verifying a different fix: a grep
   * for `runtime.foreground_capacity()` returned ZERO, because the call site
   * is `getattr(self.runtime, "foreground_capacity", None)` and then
   * `await capacity_reader()`. **The name and the receiver are never
   * adjacent in the source.** Trusting that grep would have concluded a fix
   * did not cover a path it does cover — absence reported for a dynamic
   * dispatch, exactly as a split decorator reports absence for a line break.
   *
   * The checks above match the literal `'DELETE'`. A verb held in a variable
   * — `fetch(url, { method })` — would pass them while doing the very thing
   * they forbid. No such call exists today, measured; this census is what
   * makes that a decision rather than luck.
   */

  /** `method:` sites whose value is NOT an HTTP verb literal, with why. */
  // Path-qualified, not basenamed: a second `client.ts` (erc/client.ts) now
  // exists, so a bare `client.ts` key would match either one and `.find`
  // returned whichever came first. Each entry is a path SUFFIX, matched with
  // endsWith, which is unambiguous and survives the next basename collision.
  const NON_LITERAL_METHOD_SITES: ReadonlyArray<{ file: string; why: string }> = [
    {
      file: 'mcp/client.ts',
      why: 'JSON-RPC method NAMES (`notify`/`call` take the RPC method, not an HTTP verb). The HTTP verb for those requests is a literal POST elsewhere in the same file.',
    },
    {
      file: 'transport/gateway.ts',
      why: '`undeployedOrFailure(response, path, method)` takes the verb only to put it in an error message; it issues no request. The fetch calls in that file use literals.',
    },
  ];
  const norm = (f: string): string => f.replace(/\\/g, '/');

  it('declares every `method:` that is not a verb literal', () => {
    const found: string[] = [];
    for (const { file, code } of sources()) {
      for (const match of code.matchAll(/\bmethod:\s*([A-Za-z_$][\w$]*)/g)) {
        // `method: 'GET'` and friends do not match this pattern at all —
        // only a bare identifier does, which is the shape that hides a verb.
        found.push(norm(file));
        void match;
      }
    }
    const undeclared = [...new Set(found)]
      .filter((file) => !NON_LITERAL_METHOD_SITES.some((e) => file.endsWith(e.file)))
      .sort();
    expect(
      undeclared,
      'a `method:` whose value is a variable can carry any verb past the DELETE checks above. ' +
        'Declare it with what it actually holds, or use a literal.',
    ).toEqual([]);
  });

  it('keeps those declarations honest', () => {
    // A declaration outliving its code is an exemption nothing justifies.
    for (const entry of NON_LITERAL_METHOD_SITES) {
      const match = sources().find(({ file }) => norm(file).endsWith(entry.file));
      expect(match, `${entry.file} is declared but does not exist`).toBeDefined();
      expect(match?.code, `${entry.file} no longer has a non-literal method:`).toMatch(
        /\bmethod:\s*[A-Za-z_$][\w$]*/,
      );
      expect(entry.why.length, `${entry.file} needs a reason, not a word`).toBeGreaterThan(40);
    }
  });
});
