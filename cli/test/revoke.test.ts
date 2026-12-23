/**
 * Revoking the credential this machine holds.
 *
 * Driven against a real local HTTP server rather than a mocked `fetch`, so
 * these tests see the requests the CLI actually sends. That matters more here
 * than elsewhere: the claims being made are about which requests are sent and
 * which are *not*, and a mock asserts only what it was asked about. Every
 * route the server does not expect is recorded, so an unexpected request
 * fails a test instead of passing silently.
 *
 * The property that needs a negative assertion: **this command must not
 * enumerate.** The server carves out self-revocation while leaving
 * `GET /api/api-keys` refused for key callers with no self-exception, so a
 * client that listed first would get a 403 before reaching the operation that
 * is allowed. "It revokes successfully" would pass with a redundant listing
 * still in the path on a deployment that permits it, and fail on production.
 */

import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runLogout } from '../src/commands/logout.js';
import { parseArgs } from '../src/args.js';
import type { StoredCredential } from '../src/credentials.js';
import type { Context } from '../src/context.js';
import { Style } from '../src/ui/terminal.js';
import { glyphs } from '../src/ui/brand.js';

interface Recorded {
  method: string;
  path: string;
  authorization: string | undefined;
  contentType?: string | undefined;
  body?: string;
}

/**
 * How the test server answers the revocation endpoint. `undefined` means the
 * deployment has none: its metadata names no `revocation_endpoint`, which is
 * what every deployment looked like before the endpoint existed.
 */
interface RevocationBehaviour {
  status: number;
  /** Advertise the endpoint on another origin, to prove the token is not sent there. */
  elsewhere?: boolean;
}

interface Harness {
  baseUrl: string;
  requests: Recorded[];
  close(): Promise<void>;
}

/** Answer only `POST /api/api-keys/:id/revoke`; record everything. */
async function startServer(
  respond: (recorded: Recorded) => { status: number; body?: unknown },
  revocation?: RevocationBehaviour,
): Promise<Harness> {
  const requests: Recorded[] = [];
  let origin = '';
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const path = request.url ?? '';
      const send = (status: number, body: unknown) => {
        response.writeHead(status, {
          'content-type': 'application/json',
          'x-request-id': 'req-revoke-test',
        });
        response.end(JSON.stringify(body ?? {}));
      };
      // The metadata read is the server describing itself. It is not recorded:
      // `requests` is what the CLI did WITH a credential.
      if (path === '/.well-known/oauth-authorization-server') {
        send(200, {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          ...(revocation === undefined
            ? {}
            : {
                revocation_endpoint: revocation.elsewhere
                  ? 'https://elsewhere.example/oauth/revoke'
                  : `${origin}/oauth/revoke`,
              }),
        });
        return;
      }
      const recorded: Recorded = {
        method: request.method ?? '',
        path,
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      if (path === '/oauth/revoke' && revocation !== undefined) {
        send(revocation.status, revocation.status === 400 ? { error: 'invalid_request' } : {});
        return;
      }
      const { status, body } = respond(recorded);
      send(status, body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');

  origin = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl: origin,
    requests,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface Harnessed {
  context: Context;
  output: () => string;
  cleared: () => boolean;
}

function contextFor(baseUrl: string, credential: StoredCredential | null): Harnessed {
  let text = '';
  let cleared = false;
  const style = new Style({ enabled: false, trueColour: false });

  const context = {
    endpoint: { baseUrl, origin: new URL(baseUrl).origin },
    style,
    glyphs: glyphs(true),
    width: 80,
    interactive: false,
    write: (chunk: string) => {
      text += chunk;
    },
    credential: async () => credential,
    credentials: {
      clear: async () => {
        cleared = true;
      },
    },
    // Reaching for the prompter at all is a design regression: there is one
    // credential this command could mean, so there is nothing to ask about.
    prompter: {
      ask: () => {
        throw new Error('revocation must not prompt: there is nothing to choose between');
      },
      confirm: () => {
        throw new Error('revocation must not prompt: there is nothing to choose between');
      },
    },
  } as unknown as Context;

  return { context, output: () => text, cleared: () => cleared };
}

const WITH_ID: StoredCredential = {
  accessToken: 'evt_mcp_testtoken',
  credentialId: 'cred-0001',
  scopes: ['memory.read'],
};

let harness: Harness | undefined;

beforeEach(() => {
  harness = undefined;
});

afterEach(async () => {
  await harness?.close();
});

/**
 * A deployment whose metadata names NO revocation endpoint: every deployment
 * before the endpoint existed. The CLI falls back to the key route there, and
 * these tests pin that fallback exactly as it behaved before.
 */
describe('logout --revoke where the server has no revocation endpoint', () => {
  it('revokes the credential it holds, and never enumerates', async () => {
    harness = await startServer(() => ({ status: 200, body: { revoked: true } }));
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    const code = await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(code).toBe(0);
    expect(harness.requests).toHaveLength(1);
    // The PUBLISHED spelling, which is the whole point of asserting the method
    // and path here rather than just the outcome. `POST /{id}/revoke` is the
    // same handler and works today, but it is absent from /api/openapi.json,
    // so the API-key authorization gate would refuse it with
    // `outside_published_contract` once that gate stops being audit-only.
    expect(harness.requests[0]).toMatchObject({
      method: 'DELETE',
      path: '/api/api-keys/cred-0001',
      authorization: 'Bearer evt_mcp_testtoken',
    });
    expect(harness.requests[0]?.path).not.toMatch(/\/revoke$/);
    // The negative half of the claim, stated separately so it cannot be
    // satisfied by the positive one.
    expect(harness.requests.map((request) => request.path)).not.toContain('/api/api-keys');
    expect(cleared()).toBe(true);
    expect(output()).toMatch(/Revoked this machine/);
  });

  it('sends the access token, not an API key, when both are stored', async () => {
    // The id names the access token. Presenting the API key would make the
    // server compare the id against a credential that is not the caller --
    // the arbitrary-revocation case its check exists to refuse.
    harness = await startServer(() => ({ status: 200 }));
    const { context } = contextFor(harness.baseUrl, { ...WITH_ID, apiKey: 'evt_live_other' });

    await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(harness.requests[0]?.authorization).toBe('Bearer evt_mcp_testtoken');
  });

  it('says it cannot name a credential with no id, and sends nothing', async () => {
    harness = await startServer(() => ({ status: 200 }));
    const { context, output, cleared } = contextFor(harness.baseUrl, {
      accessToken: 'evt_mcp_old',
    });

    const code = await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(code).toBe(1);
    expect(harness.requests).toHaveLength(0);
    expect(output()).toMatch(/cannot name itself/);
    // The cause, because signing in again fixes this one and nothing else does.
    expect(output()).toMatch(/predates the server reporting credential ids/);
    // The local record is the only thing naming this credential; clearing it
    // after a failed revocation would strand the user.
    expect(cleared()).toBe(false);
  });

  it('explains that an API key carries no id here', async () => {
    harness = await startServer(() => ({ status: 200 }));
    const { context, output } = contextFor(harness.baseUrl, { apiKey: 'evt_live_key' });

    const code = await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(code).toBe(1);
    expect(harness.requests).toHaveLength(0);
    expect(output()).toMatch(/issued by the Portal/);
  });

  it('does not try to revoke with an expired credential', async () => {
    // Authentication is the proof of identity for a self-revocation, so an
    // expired credential cannot perform one. Saying so beats a 401 that would
    // read as a different failure.
    harness = await startServer(() => ({ status: 200 }));
    const { context, output, cleared } = contextFor(harness.baseUrl, {
      ...WITH_ID,
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });

    const code = await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(code).toBe(1);
    expect(harness.requests).toHaveLength(0);
    expect(output()).toMatch(/expired, so it can no longer revoke itself/);
    expect(output()).toMatch(/stays active server-side/);
    expect(cleared()).toBe(false);
  });

  it('revokes when NO expiry was stated, which is the only shape production produces', async () => {
    // THE PRODUCTION-REALISTIC CASE, and it was the one not asserted.
    //
    // Measured against production: the server-side key record's expiry read
    // back null for every key on the test account, including keys issued
    // through the OAuth path, and across six key-creation variants. So an
    // expiry is never stated today.
    //
    // This client's `expiresAt` is a DIFFERENT object from that server field: it is
    // computed at login from the token response's `expires_in`, the access
    // token's own RFC 6749 lifetime (`login.ts:205`). Advice
    // keyed on the server field would add a branch that can
    // never be taken; that does not reach this code, because this code never
    // reads that field. Two things sharing a name are not one thing.
    //
    // What follows from the measurement is narrower and is what this test
    // pins: the no-expiry path is the ONE that runs in production, and it
    // must PROCEED rather than refuse. The two neighbouring tests cover past
    // and future expiry, both of which require a stated expiry to exist.
    // Without this test the only production-occurring shape is covered
    // incidentally by fixtures that happen to omit the field while asserting
    // something else -- and incidental coverage disappears the moment someone
    // "tightens" logout to require an expiry.
    harness = await startServer(() => ({ status: 200 }));
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    expect(WITH_ID.expiresAt).toBeUndefined(); // the fixture IS the measured shape

    const code = await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(code).toBe(0);
    // The request was actually SENT. A pass here without this is consistent
    // with refusing early and reporting success.
    expect(harness.requests).toHaveLength(1);
    // And the expiry refusal must NOT appear: `tokenExpired` returns false
    // for an unstated expiry (`credentials.ts:362`), so absence of an expiry
    // must read as "not expired" rather than as "expired".
    expect(output()).not.toMatch(/expired/i);
    expect(cleared()).toBe(true);
  });

  it('still revokes while the credential is merely close to expiry', async () => {
    harness = await startServer(() => ({ status: 200 }));
    const { context } = contextFor(harness.baseUrl, {
      ...WITH_ID,
      expiresAt: Math.floor(Date.now() / 1000) + 30,
    });

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(0);
    expect(harness.requests).toHaveLength(1);
  });

  it('names both causes when the server refuses', async () => {
    // A deployment predating the carve-out, or a stored id that is not what
    // the server resolved. They need different actions, so neither is
    // presented as the explanation.
    harness = await startServer(() => ({ status: 403, body: { reason: 'x' } }));
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    const code = await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(code).toBe(1);
    expect(output()).toMatch(/refuses all key-authenticated credential management/);
    expect(output()).toMatch(/not the credential the server resolved/);
    expect(cleared()).toBe(false);
  });

  it('treats an absent credential as already revoked', async () => {
    harness = await startServer(() => ({ status: 404 }));
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(0);
    expect(output()).toMatch(/no longer present on the server/);
    expect(cleared()).toBe(true);
  });

  it('raises a server failure with its request id rather than reporting success', async () => {
    harness = await startServer(() => ({ status: 503 }));
    const { context } = contextFor(harness.baseUrl, WITH_ID);

    await expect(runLogout(context, parseArgs(['logout', '--revoke']))).rejects.toThrow(
      /returned 503/,
    );
  });

  it('revokes an ACCOUNT sign-in token even without --revoke, because it can execute', async () => {
    // Since 2026-12-23 an account sign-in runs the agent. "Signed out" while that
    // token stays live on the server would leave an execution credential behind.
    harness = await startServer(() => ({ status: 200, body: { revoked: true } }));
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    expect(await runLogout(context, parseArgs(['logout']))).toBe(0);
    expect(harness.requests).toHaveLength(1);
    expect(cleared()).toBe(true);
    expect(output()).not.toMatch(/still valid on the server/);
  });

  it('without --revoke, an API KEY is only forgotten locally, and says it still works', async () => {
    // A key is managed in the Developer Portal and may be in use elsewhere, so
    // logout does not destroy it server-side unless asked to.
    harness = await startServer(() => ({ status: 200 }));
    const { context, output, cleared } = contextFor(harness.baseUrl, { apiKey: 'ev_test_key_only' });

    expect(await runLogout(context, parseArgs(['logout']))).toBe(0);
    expect(harness.requests).toHaveLength(0);
    expect(cleared()).toBe(true);
    expect(output()).toMatch(/still valid on the server/);
  });
});

/**
 * A sign-in token is revoked at the authorization server's revocation endpoint
 * (RFC 7009). The claims are again about requests: where the token goes, what
 * else is presented with it (nothing), and what the CLI does when the server
 * does not confirm.
 */
describe('logout --revoke at the revocation endpoint', () => {
  const unexpected = () => ({ status: 500 });

  it('sends the token, and only the token, to the endpoint the metadata names', async () => {
    harness = await startServer(unexpected, { status: 200 });
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(0);

    expect(harness.requests).toHaveLength(1);
    const sent = harness.requests[0];
    expect(sent).toMatchObject({ method: 'POST', path: '/oauth/revoke' });
    expect(sent?.contentType).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(sent?.body ?? '');
    expect(form.get('token')).toBe('evt_mcp_testtoken');
    expect(form.get('token_type_hint')).toBe('access_token');
    expect([...form.keys()].sort()).toEqual(['token', 'token_type_hint']);
    // Possession of the token is the whole authority: nothing else is presented.
    expect(sent?.authorization).toBeUndefined();
    // And the key route is not also called.
    expect(harness.requests.map((request) => request.path).join(' ')).not.toMatch(/api-keys/);
    expect(cleared()).toBe(true);
  });

  it('says the token is no longer valid, not that it verified a revocation', async () => {
    // The server answers 200 for a token that was already revoked, expired or
    // never existed. "Revoked on the server" would state more than a 200 shows.
    harness = await startServer(unexpected, { status: 200 });
    const { context, output } = contextFor(harness.baseUrl, WITH_ID);

    await runLogout(context, parseArgs(['logout', '--revoke']));

    expect(output()).toMatch(/no longer valid on the server/);
    expect(output()).not.toMatch(/Revoked this machine/);
  });

  it('needs no credential id, so a token stored without one can be revoked', async () => {
    harness = await startServer(unexpected, { status: 200 });
    const { context, cleared } = contextFor(harness.baseUrl, { accessToken: 'evt_mcp_old' });

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(0);
    expect(harness.requests).toHaveLength(1);
    expect(cleared()).toBe(true);
  });

  it('sends an expired token too: the answer is the same and the end state is true', async () => {
    harness = await startServer(unexpected, { status: 200 });
    const { context, output } = contextFor(harness.baseUrl, {
      ...WITH_ID,
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(0);
    expect(harness.requests).toHaveLength(1);
    expect(output()).toMatch(/no longer valid on the server/);
  });

  it('says the API key stored beside the token was NOT revoked', async () => {
    harness = await startServer(unexpected, { status: 200 });
    const { context, output } = contextFor(harness.baseUrl, { ...WITH_ID, apiKey: 'evt_live_other' });

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(0);
    expect(new URLSearchParams(harness.requests[0]?.body ?? '').get('token')).toBe('evt_mcp_testtoken');
    expect(harness.requests[0]?.body).not.toMatch(/evt_live_other/);
    expect(output()).toMatch(/API key stored beside it is a separate credential and was NOT revoked/);
  });

  it('keeps the credential when the server cannot confirm, because the token may still work', async () => {
    harness = await startServer(unexpected, { status: 503 });
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(1);
    expect(output()).toMatch(/may still work/);
    expect(output()).toMatch(/HTTP 503/);
    expect(output()).not.toMatch(/Signed out/);
    expect(cleared()).toBe(false);
  });

  it('keeps the credential when the server refuses the request', async () => {
    harness = await startServer(unexpected, { status: 400 });
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(1);
    expect(output()).toMatch(/refused the revocation request \(HTTP 400\)/);
    expect(cleared()).toBe(false);
  });

  it('does not send the token to an endpoint on another host', async () => {
    // The metadata is fetched over the network. A token must not follow a URL
    // in it to somewhere other than the host it was issued for.
    harness = await startServer(unexpected, { status: 200, elsewhere: true });
    const { context, output, cleared } = contextFor(harness.baseUrl, WITH_ID);

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(1);
    expect(harness.requests).toHaveLength(0);
    expect(output()).toMatch(/Not sent/);
    expect(output()).toMatch(/elsewhere\.example/);
    expect(cleared()).toBe(false);
  });

  it('does not present an API key there: the endpoint would answer 200 and change nothing', async () => {
    harness = await startServer(unexpected, { status: 200 });
    const { context, output, cleared } = contextFor(harness.baseUrl, { apiKey: 'evt_live_key' });

    expect(await runLogout(context, parseArgs(['logout', '--revoke']))).toBe(1);
    expect(harness.requests).toHaveLength(0);
    expect(output()).toMatch(/issued by the Portal/);
    expect(cleared()).toBe(false);
  });
});

/**
 * Reading the credential id off the token response.
 *
 * The server omits the field rather than sending null, precisely so a client
 * need not distinguish "not supported" from "supported but unknown". A client
 * that coerced whatever arrived into a string would undo that: `""` or
 * `"null"` would then be treated as an identifier and sent in a revoke path,
 * producing a 403 or, worse, a request naming a credential that is not the
 * caller's.
 */
describe('credential_id in the token response', () => {
  const pkce = { verifier: 'v'.repeat(43), challenge: 'c'.repeat(43), method: 'S256' as const };

  async function exchangeAgainst(payload: Record<string, unknown>) {
    const { exchangeCode } = await import('../src/auth.js');
    const fetchImpl = (async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    return exchangeCode({
      metadata: {
        issuer: 'https://example.test',
        authorization_endpoint: 'https://example.test/authorize',
        token_endpoint: 'https://example.test/token',
      },
      code: 'code',
      redirectUri: 'http://127.0.0.1:1/callback',
      pkce,
      fetchImpl,
    });
  }

  it('keeps a real id', async () => {
    const token = await exchangeAgainst({ access_token: 'tok', credential_id: 'cred-7' });
    expect(token.credential_id).toBe('cred-7');
  });

  it('trims surrounding whitespace rather than sending it in a URL', async () => {
    const token = await exchangeAgainst({ access_token: 'tok', credential_id: '  cred-7\n' });
    expect(token.credential_id).toBe('cred-7');
  });

  it.each([
    ['absent', {}],
    ['null', { credential_id: null }],
    ['empty', { credential_id: '' }],
    ['whitespace', { credential_id: '   ' }],
    ['a number', { credential_id: 0 }],
    ['an object', { credential_id: { id: 'cred-7' } }],
  ])('leaves it undefined when it is %s', async (_label, extra) => {
    const token = await exchangeAgainst({ access_token: 'tok', ...extra });
    expect(token.credential_id).toBeUndefined();
    expect('credential_id' in token).toBe(false);
  });
});
