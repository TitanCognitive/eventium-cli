/**
 * The two pieces of `eventium login` whose failure looks like a server fault.
 *
 * ## Why these two, now
 *
 * The R1 acceptance run for `eventium login` is gated on an owner-exclusive
 * deploy and an interactive sign-in. When it finally runs, it should be able
 * to fail for **server-side reasons only** — and until today `auth.ts`
 * exported `buildAuthorizeUrl`, `startLoopbackServer`, `newState` and
 * `browserCommand`, and the whole test suite imported exactly one symbol from
 * it: `createPkce`.
 *
 * Both untested pieces fail in the same misleading direction:
 *
 * * A missing or misspelled authorize parameter produces **`invalid_request`
 *   from the authorization server** — a server-shaped error caused entirely
 *   by the client. Phase 1 flagged that exact symptom for the return leg.
 * * A callback handler that accepts the wrong thing produces a sign-in that
 *   *appears* to work and then fails at the token exchange, or worse accepts
 *   a response that was not ours.
 *
 * Diagnosing either from the far side of an owner-exclusive sign-in is
 * expensive. Diagnosing them here costs a few milliseconds.
 *
 * ## The security properties, not just the happy path
 *
 * `state` exists to bind the response to this attempt. The server compares it
 * in constant time and answers exactly one authorization response, because a
 * local process racing the port could otherwise probe it. Those are claims in
 * the source with no test behind them, and "it worked when I signed in" does
 * not exercise any of them.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DEVTOOLS_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

import {
  CLIENT_ID,
  DEFAULT_SCOPES,
  buildAuthorizeUrl,
  createPkce,
  newState,
  startLoopbackServer,
} from '../src/auth.js';

const METADATA = {
  issuer: 'https://api.eventium.ai',
  authorization_endpoint: 'https://api.eventium.ai/api/oauth/authorize',
  token_endpoint: 'https://api.eventium.ai/api/oauth/token',
};

function authorizeUrl(overrides: Partial<Parameters<typeof buildAuthorizeUrl>[0]> = {}): URL {
  return new URL(
    buildAuthorizeUrl({
      metadata: METADATA,
      redirectUri: 'http://127.0.0.1:51234/callback',
      state: 'state-value',
      pkce: createPkce(),
      scopes: DEFAULT_SCOPES,
      ...overrides,
    }),
  );
}

describe('the authorize URL carries every parameter the server requires', () => {
  it('sends all seven, by name', () => {
    // Named individually rather than counted. A count passes when one
    // parameter is replaced by another, and the failure mode being guarded
    // against is a MISSING or MISSPELLED name -- which is what returns
    // `invalid_request` from a server that looks broken.
    const url = authorizeUrl();
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('eventium-cli');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:51234/callback');
    expect(url.searchParams.get('state')).toBe('state-value');
    expect(url.searchParams.get('scope')).toBe('memory.read memory.write memory.timeline');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('sends the client id Phase 1 is registering, not something derived', () => {
    // `eventium-cli` is being written into a row in `oauth_clients`. If this
    // client ever sent anything else, M6 fails closed with "client <id> is
    // not registered" -- and the row would be right while the client was
    // wrong.
    expect(CLIENT_ID).toBe('eventium-cli');
    expect(authorizeUrl().searchParams.get('client_id')).toBe(CLIENT_ID);
  });

  it('keeps the authorization endpoint it was given, path and all', () => {
    const url = authorizeUrl();
    expect(url.origin).toBe('https://api.eventium.ai');
    expect(url.pathname).toBe('/api/oauth/authorize');
  });

  it('never sends the verifier, which would defeat PKCE entirely', () => {
    // The whole point of S256 is that the challenge travels on the front
    // channel and the verifier does not. Sending both reduces PKCE to
    // decoration -- which is the same defect as advertising a challenge the
    // server never checks, only client-side.
    const pkce = createPkce();
    const url = authorizeUrl({ pkce });
    expect(url.searchParams.get('code_challenge')).toBe(pkce.challenge);
    expect(url.toString()).not.toContain(pkce.verifier);
  });

  it('separates scopes with spaces, as the parameter is defined', () => {
    // Commas are the natural-looking mistake and produce a single unknown
    // scope rather than three known ones.
    expect(authorizeUrl().searchParams.get('scope')).not.toContain(',');
  });
});

describe('the loopback callback accepts only this sign-in', () => {
  async function callback(server: { redirectUri: string }, query: string): Promise<number> {
    const response = await fetch(`${server.redirectUri}${query}`);
    return response.status;
  }

  it('captures the code when the state matches', async () => {
    const state = newState();
    const server = await startLoopbackServer({ expectedState: state });
    try {
      const status = await callback(server, `?code=abc123&state=${encodeURIComponent(state)}`);
      expect(status).toBe(200);
      await expect(server.waitForCode()).resolves.toEqual({ code: 'abc123', state });
    } finally {
      await server.close();
    }
  });

  it('listens on a loopback address with the path the authorize URL promised', () => {
    // These two must agree or the browser knocks on the wrong door, and the
    // failure arrives as a redirect mismatch from the server rather than as
    // anything local.
    return startLoopbackServer({ expectedState: newState() }).then(async (server) => {
      try {
        const uri = new URL(server.redirectUri);
        expect(uri.hostname).toBe('127.0.0.1');
        expect(uri.pathname).toBe('/callback');
        expect(uri.protocol).toBe('http:');
        // An EPHEMERAL port, which is why a registered redirect cannot be an
        // exact-match list. RFC 8252 §7.3 requires any port to be allowed.
        expect(Number(uri.port)).toBeGreaterThan(0);
      } finally {
        await server.close();
      }
    });
  });

  it('rejects a response whose state does not match', async () => {
    // The property `state` exists for. Without this, a local process that
    // guessed the port could hand this client an authorization code from a
    // different sign-in.
    const server = await startLoopbackServer({ expectedState: newState() });
    try {
      // Attached BEFORE the callback arrives, which is the order
      // `commands/login.ts` uses: start, open the browser, then await.
      // Fetching first leaves the rejection unattached for a tick, and
      // vitest exits 1 on an unhandled rejection -- correctly.
      const waiting = expect(server.waitForCode()).rejects.toThrow(
        /did not match this sign-in/i,
      );
      expect(await callback(server, '?code=abc123&state=not-the-right-state')).toBe(400);
      await waiting;
    } finally {
      await server.close();
    }
  });

  it('rejects a response carrying no code at all', async () => {
    const state = newState();
    const server = await startLoopbackServer({ expectedState: state });
    try {
      const waiting = expect(server.waitForCode()).rejects.toThrow(
        /did not match this sign-in/i,
      );
      expect(await callback(server, `?state=${encodeURIComponent(state)}`)).toBe(400);
      await waiting;
    } finally {
      await server.close();
    }
  });

  it('surfaces the authorization server refusal rather than hanging', async () => {
    // A denied consent must end the wait. Hanging here is the worst outcome:
    // the developer sees a terminal doing nothing and a browser saying no.
    const server = await startLoopbackServer({ expectedState: newState() });
    try {
      const waiting = expect(server.waitForCode()).rejects.toThrow(
        /refused the request: access_denied/i,
      );
      expect(await callback(server, '?error=access_denied&error_description=Nope')).toBe(400);
      await waiting;
    } finally {
      await server.close();
    }
  });

  it('answers 404 on any other path, so the port is not a general listener', async () => {
    // Documented: "anything else gets a 404. A local process racing the port
    // would otherwise be able to probe it."
    const state = newState();
    const server = await startLoopbackServer({ expectedState: state });
    try {
      const base = new URL(server.redirectUri);
      const probe = await fetch(`${base.origin}/anything-else`);
      expect(probe.status).toBe(404);
      // And the real callback still works afterwards, so the probe did not
      // consume the single response.
      expect(await callback(server, `?code=ok&state=${encodeURIComponent(state)}`)).toBe(200);
      await expect(server.waitForCode()).resolves.toMatchObject({ code: 'ok' });
    } finally {
      await server.close();
    }
  });

  it('tells the browser not to cache the page carrying the result', async () => {
    const state = newState();
    const server = await startLoopbackServer({ expectedState: state });
    try {
      const response = await fetch(
        `${server.redirectUri}?code=abc&state=${encodeURIComponent(state)}`,
      );
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      await server.waitForCode();
    } finally {
      await server.close();
    }
  });

  it('gives up rather than waiting forever', async () => {
    const server = await startLoopbackServer({ expectedState: newState(), timeoutMs: 50 });
    try {
      await expect(server.waitForCode()).rejects.toThrow(/No sign-in was completed/i);
    } finally {
      await server.close();
    }
  });
});

describe('the state value is worth comparing', () => {
  it('differs every time, or it binds nothing', () => {
    // A constant state compares equal to every response and the binding is
    // decoration. Same shape as a PKCE verifier that does not vary.
    const values = new Set(Array.from({ length: 50 }, () => newState()));
    expect(values.size).toBe(50);
  });

  it('is long enough not to be guessed by a process racing the port', () => {
    expect(newState().length).toBeGreaterThanOrEqual(16);
  });
});

describe('no code path can downgrade the PKCE method', () => {
  /**
   * `createPkce()` is already guarded, and that guards the FUNCTION. This
   * guards the CLASS: that nothing anywhere derives a challenge method from
   * what the server advertises.
   *
   * Phase 1 measured production advertising
   * `code_challenge_methods_supported = ['plain', 'S256']` — **plain
   * first** — while the database carries `CHECK (pkce_method = 'S256')`.
   * A client that read that list and took the first entry would work in
   * testing and break the moment DEVX_M6 moves code storage into the
   * database, with NO CODE DEPLOY in the transition. Nothing in a deploy
   * log would explain it.
   *
   * This client cannot do that — `method` is typed as the literal `'S256'`
   * — but a type can be widened by someone who does not know why it is
   * narrow. A scan fails when a later edit introduces the path.
   */
  const SOURCES = [
    path.join(DEVTOOLS_CLI, 'src'),
    path.join(DEVTOOLS_CLI, '..', 'runtime', 'src'),
    path.join(DEVTOOLS_CLI, '..', 'vscode', 'src'),
  ];

  function sourceFiles(root: string): string[] {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts')) found.push(full);
      }
    };
    walk(root);
    return found;
  }

  it('reads real source, so a clean result means something', () => {
    expect(SOURCES.flatMap(sourceFiles).length).toBeGreaterThan(40);
  });

  it('never mentions the plain method at all', () => {
    // The simplest form of the guarantee: a downgrade needs the string.
    for (const root of SOURCES) {
      for (const file of sourceFiles(root)) {
        const text = readFileSync(file, 'utf8');
        expect(
          /['"\`]plain['"\`]/.test(text),
          `${path.relative(DEVTOOLS_CLI, file)} mentions the plain PKCE method`,
        ).toBe(false);
      }
    }
  });

  it('sets the challenge method only from the PKCE value it generated', () => {
    // The advertisement may be READ — `doctor` displays it and `login`
    // warns when S256 is missing — but it must never reach the authorize
    // request. Any assignment of `code_challenge_method` has to come from
    // `pkce.method`, which is the literal type.
    for (const root of SOURCES) {
      for (const file of sourceFiles(root)) {
        const text = readFileSync(file, 'utf8');
        // `code_challenge_method` but NOT `code_challenge_methods_supported`:
        // reading the advertisement is allowed — `doctor` displays it and
        // `login` warns when S256 is absent — and only SELECTING from it is
        // forbidden. The first version of this scan matched the metadata
        // field by substring and failed on its own declaration.
        for (const [line] of text.matchAll(/^.*code_challenge_method(?!s_supported).*$/gm)) {
          if (line.trim().startsWith('*') || line.trim().startsWith('//')) continue;
          expect(
            /pkce\.method/.test(line),
            `${path.relative(DEVTOOLS_CLI, file)}: code_challenge_method not taken from pkce.method — ${line.trim()}`,
          ).toBe(true);
        }
      }
    }
  });
});
