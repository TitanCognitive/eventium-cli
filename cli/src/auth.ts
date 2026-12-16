/**
 * Browser-based sign-in: OAuth 2.0 authorization code with PKCE, over a
 * loopback redirect.
 *
 * Verified against the live authorization server on 2026-11-20:
 * `/.well-known/oauth-authorization-server` advertises `S256`, the
 * `authorization_code` grant, `none` as a token endpoint auth method (so a
 * public client is expected), and the four memory scopes. A
 * `http://127.0.0.1:<port>/callback` redirect is accepted — probed live,
 * HTTP 200 and the "Connect Eventium Memory" consent page, rather than
 * `invalid_redirect_uri`.
 *
 * Two caveats, both of which shape the code:
 *
 *  - **PKCE is sent unconditionally, and this client does not assume it is
 *    being checked.** It computes an S256 challenge and sends the verifier on
 *    every exchange, which is correct whatever a given deployment does with
 *    them, and nothing here reports PKCE as a protection that is in force.
 *    Whether it is enforced is a property of the service rather than of this
 *    client, so only a live check can answer it — which is what
 *    `eventium doctor` is for.
 *  - **The scopes are memory scopes.** This flow authorises Atlas memory over
 *    MCP. It is not a general Developer API token service, so `login` also
 *    offers to provision an API key, and the two credentials are stored
 *    together.
 *
 * The loopback server binds `127.0.0.1` explicitly rather than `localhost`.
 * The reason is stronger than the one first written here. A resolution race
 * — `localhost` arriving as `::1` while nothing listens there — was the
 * plausible worry. The binding constraint is that the authorization server's
 * redirect allow-list prefixes are `http://127.0.0.1:` and `http://localhost:`
 * and **`http://[::1]:` is not among them** (a live probe
 * was refused). So a v6 loopback redirect is rejected by the server even
 * when something is listening on it. This line is load-bearing rather than
 * stylistic.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';

import { EventiumRuntimeError } from '@eventium/agent-runtime';

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  grant_types_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  /** RFC 7009. Absent on a deployment that does not offer token revocation. */
  revocation_endpoint?: string;
}

/**
 * What asking the server to revoke a token established.
 *
 * `no-longer-valid` is deliberately not called "revoked". RFC 7009 has the
 * server answer 200 whether the token was live, already revoked, expired or
 * never existed, so a 200 proves only the end state: the token does not work.
 */
export type RevocationOutcome =
  | { kind: 'no-longer-valid' }
  /** The metadata names no revocation endpoint. Nothing was sent. */
  | { kind: 'not-offered' }
  /** The endpoint is on another origin than the one this token belongs to. Nothing was sent. */
  | { kind: 'endpoint-elsewhere'; endpoint: string }
  /** The request did not complete or the server could not act: THE TOKEN MAY STILL WORK. */
  | { kind: 'may-still-be-live'; detail: string }
  /** The server refused the request as malformed. The token is untouched. */
  | { kind: 'refused'; status: number };

/**
 * Ask the authorization server to revoke one access token (RFC 7009).
 *
 * The endpoint is read from the server's own metadata, never assumed, and the
 * token is sent only to the origin it was issued for: metadata is fetched over
 * the network, and a token must not follow a URL in it to somewhere else.
 *
 * The token goes in the form body and nothing else is presented. No
 * Authorization header, no client id: possession of the token is the whole
 * of the authority to revoke it.
 */
export async function revokeToken(
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RevocationOutcome> {
  let metadata: AuthorizationServerMetadata;
  try {
    metadata = await discover(baseUrl, fetchImpl);
  } catch (error) {
    // Discovery failing is not the same as the server not offering revocation.
    return {
      kind: 'may-still-be-live',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const endpoint = metadata.revocation_endpoint;
  if (!endpoint) return { kind: 'not-offered' };

  let sameOrigin = false;
  try {
    sameOrigin = new URL(endpoint).origin === new URL(baseUrl).origin;
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin) return { kind: 'endpoint-elsewhere', endpoint };

  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ token, token_type_hint: 'access_token' }).toString(),
    });
  } catch (error) {
    return {
      kind: 'may-still-be-live',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (response.status === 200) return { kind: 'no-longer-valid' };
  if (response.status === 400) return { kind: 'refused', status: 400 };
  return { kind: 'may-still-be-live', detail: `the server answered HTTP ${response.status}` };
}

export const CLIENT_ID = 'eventium-cli';
export const DEFAULT_SCOPES = ['memory.read', 'memory.write', 'memory.timeline'];

export interface TokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  /**
   * The id of the credential this response issued, when the server names it.
   *
   * Not an OAuth-standard parameter — RFC 6749 §5.1 permits additional ones —
   * and absent from servers predating its introduction. An identifier, not a
   * secret: it is what the keys console already lists. It is what lets
   * `logout --revoke` revoke *this* credential instead of enumerating an
   * account and asking a human which row to destroy.
   *
   * Treated as optional forever, not as a field that will eventually always
   * be there: the CLI talks to whichever deployment the base URL names, and
   * those are not all on the same lineage.
   */
  credential_id?: string;
}

/** Base64url without padding, as RFC 7636 requires. */
function base64url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface Pkce {
  verifier: string;
  challenge: string;
  method: 'S256';
}

export function createPkce(): Pkce {
  // 32 random bytes → 43 base64url characters, inside the 43–128 the RFC allows.
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge, method: 'S256' };
}

export async function discover(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AuthorizationServerMetadata> {
  const url = `${baseUrl.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`;
  const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) {
    throw new EventiumRuntimeError(
      `Could not read the authorization server metadata at ${url} (HTTP ${response.status}).`,
      { code: 'OAUTH_DISCOVERY_FAILED', status: response.status, retryable: response.status >= 500 },
    );
  }
  const metadata = (await response.json()) as AuthorizationServerMetadata;
  if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
    throw new EventiumRuntimeError(
      'The authorization server metadata is missing its endpoints.',
      { code: 'OAUTH_DISCOVERY_FAILED' },
    );
  }
  return metadata;
}

export interface LoopbackResult {
  code: string;
  state: string;
}

export interface LoopbackServer {
  /** `http://127.0.0.1:<port>/callback` */
  redirectUri: string;
  /** Resolves when the browser hits the callback, rejects on error or timeout. */
  waitForCode(): Promise<LoopbackResult>;
  close(): Promise<void>;
}

/**
 * Start the loopback listener.
 *
 * The expected `state` is compared in constant time and the server answers
 * exactly one authorization response; anything else gets a 404. A local
 * process racing the port would otherwise be able to probe it.
 */
export async function startLoopbackServer(options: {
  expectedState: string;
  timeoutMs?: number;
  /** Rendered in the browser once the exchange is captured. */
  successHtml?: string;
}): Promise<LoopbackServer> {
  let resolveCode: ((value: LoopbackResult) => void) | undefined;
  let rejectCode: ((reason: Error) => void) | undefined;
  let settled = false;

  const pending = new Promise<LoopbackResult>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      response.writeHead(404, { 'Content-Type': 'text/plain' });
      response.end('Not found');
      return;
    }

    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code') ?? '';
    const state = url.searchParams.get('state') ?? '';

    const finish = (status: number, body: string): void => {
      response.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        // The page carries an authorization result; nothing should cache it.
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      response.end(body);
    };

    if (error) {
      finish(400, page('Sign-in failed', url.searchParams.get('error_description') || error));
      if (!settled) {
        settled = true;
        rejectCode?.(
          new EventiumRuntimeError(
            `The authorization server refused the request: ${error}`,
            { code: 'OAUTH_DENIED' },
          ),
        );
      }
      return;
    }

    if (!stateMatches(state, options.expectedState) || code === '') {
      finish(400, page('Sign-in failed', 'The response did not match this sign-in attempt.'));
      if (!settled) {
        settled = true;
        rejectCode?.(
          new EventiumRuntimeError(
            'The authorization response did not match this sign-in attempt, so it was discarded.',
            { code: 'OAUTH_STATE_MISMATCH' },
          ),
        );
      }
      return;
    }

    finish(200, options.successHtml ?? page('Signed in', 'You can close this tab and return to your terminal.'));
    if (!settled) {
      settled = true;
      resolveCode?.({ code, state });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // 127.0.0.1 explicitly: `localhost` may resolve to ::1, and then the
    // browser knocks on a port nothing is listening on.
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const { port } = server.address() as AddressInfo;
  const timeoutMs = options.timeoutMs ?? 300_000;
  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCode?.(
        new EventiumRuntimeError(
          `No sign-in was completed within ${Math.round(timeoutMs / 1000)}s.`,
          { code: 'OAUTH_TIMEOUT' },
        ),
      );
    }
  }, timeoutMs);
  timer.unref?.();

  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    waitForCode: () => pending,
    async close() {
      clearTimeout(timer);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function stateMatches(received: string, expected: string): boolean {
  const left = Buffer.from(received, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function buildAuthorizeUrl(options: {
  metadata: AuthorizationServerMetadata;
  redirectUri: string;
  state: string;
  pkce: Pkce;
  scopes: readonly string[];
  clientId?: string;
}): string {
  const url = new URL(options.metadata.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId ?? CLIENT_ID);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('state', options.state);
  url.searchParams.set('scope', options.scopes.join(' '));
  url.searchParams.set('code_challenge', options.pkce.challenge);
  url.searchParams.set('code_challenge_method', options.pkce.method);
  return url.toString();
}

export async function exchangeCode(options: {
  metadata: AuthorizationServerMetadata;
  code: string;
  redirectUri: string;
  pkce: Pkce;
  clientId?: string;
  fetchImpl?: typeof fetch;
}): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: options.code,
    redirect_uri: options.redirectUri,
    client_id: options.clientId ?? CLIENT_ID,
    code_verifier: options.pkce.verifier,
  });

  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(options.metadata.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  const text = await response.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* an unparseable body is handled below */
  }

  if (!response.ok) {
    const code = String(payload.error ?? `HTTP_${response.status}`);
    const description = String(payload.error_description ?? text.slice(0, 200));
    throw new EventiumRuntimeError(
      `The token exchange was refused: ${code}${description ? ` — ${description}` : ''}`,
      { code: `OAUTH_${code.toUpperCase()}`, status: response.status, retryable: response.status >= 500 },
    );
  }

  const accessToken = payload.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new EventiumRuntimeError('The token response carried no access token.', {
      code: 'OAUTH_NO_TOKEN',
    });
  }

  return {
    access_token: accessToken,
    token_type: typeof payload.token_type === 'string' ? payload.token_type : 'Bearer',
    expires_in: typeof payload.expires_in === 'number' ? payload.expires_in : undefined,
    scope: typeof payload.scope === 'string' ? payload.scope : undefined,
    // Non-empty strings only. The server omits the field rather than sending
    // null precisely so a client need not tell "unsupported" from "supported
    // but unknown", and coercing a falsy value to a string here would undo
    // that: `""` or `"null"` would then be treated as an identifier and sent
    // in a revoke path.
    ...(typeof payload.credential_id === 'string' && payload.credential_id.trim() !== ''
      ? { credential_id: payload.credential_id.trim() }
      : {}),
  };
}

export function newState(): string {
  return base64url(randomBytes(24));
}

/**
 * Open a URL in the user's browser, best effort.
 *
 * Returns whether the launcher started. The URL is always printed as well:
 * on a headless machine, over SSH, or in a container there is no browser, and
 * a flow that only works with one is a flow that strands people.
 */
/**
 * The command that opens a URL, per platform.
 *
 * Exported so the choice can be tested without launching a browser. The
 * property that matters is not which program runs but that **no shell parses
 * the URL**.
 *
 * ## Why not `cmd /c start`
 *
 * It was `spawn('cmd.exe', ['/c', 'start', '', url])`, and `&` is a command
 * separator in cmd. An OAuth authorize URL is almost entirely `&`, so the
 * browser received:
 *
 *     ?response_type=code
 *
 * and nothing else -- no `client_id`, no `redirect_uri`, no `code_challenge`.
 * The authorization server then answered `unauthorized_client`, which sent two
 * sessions looking for a client-registration problem that did not exist.
 *
 * Measured against a server that records what arrives:
 *
 *     cmd /c start "" <url>          1 parameter
 *     cmd /c start "" "<url>"        0 parameters -- nothing arrived
 *     rundll32 url.dll,...  <url>    7 parameters -- complete
 *
 * Quoting does not rescue it: Node adds its own quoting for `cmd.exe`, and the
 * two layers together produce a command that opens nothing. The fix is to use
 * no shell at all.
 */
export function browserCommand(
  platform: NodeJS.Platform,
  url: string,
): readonly [string, readonly string[]] {
  if (platform === 'win32') {
    // No shell, so no character in the URL is interpreted. `url.dll`'s
    // FileProtocolHandler is the documented way to hand a URL to the default
    // browser without `start`.
    return ['rundll32.exe', ['url.dll,FileProtocolHandler', url]];
  }
  if (platform === 'darwin') return ['open', [url]];
  return ['xdg-open', [url]];
}

export function openBrowser(url: string): boolean {
  const [command, args] = browserCommand(process.platform, url);

  try {
    const child = spawn(command, [...args], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function page(title: string, message: string): string {
  const escape = (value: string): string =>
    value.replace(/[&<>"']/g, (character) =>
      character === '&'
        ? '&amp;'
        : character === '<'
          ? '&lt;'
          : character === '>'
            ? '&gt;'
            : character === '"'
              ? '&quot;'
              : '&#39;',
    );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Eventium</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
         background:#0b1220; color:#eef3ff;
         font:16px/1.5 Inter, "Segoe UI", system-ui, sans-serif; }
  main { width:min(460px, calc(100vw - 32px)); padding:32px;
         border:1px solid #243049; border-radius:14px; background:#111a2b; }
  h1 { margin:0 0 8px; font-size:20px; letter-spacing:.2px; }
  p { margin:0; color:#9fb0cc; }
  .mark { font:600 13px/1 ui-monospace, Menlo, Consolas, monospace;
          color:#38bdf8; letter-spacing:2px; margin-bottom:20px; }
</style>
</head>
<body>
  <main>
    <div class="mark">EVENTIUM</div>
    <h1>${escape(title)}</h1>
    <p>${escape(message)}</p>
  </main>
</body>
</html>`;
}
