/**
 * `eventium login` — sign in.
 *
 * Two credentials, because the platform really has two authorities and
 * pretending otherwise would mislead:
 *
 *  - the OAuth flow grants **memory scopes** (`memory.read`, `memory.write`,
 *    `memory.timeline`, `memory.delete`) for Atlas over MCP. That is what the
 *    authorization server advertises, and it is not a general Developer API
 *    token service;
 *  - the Developer API wants an **API key**, which is minted in the Developer
 *    Portal and pasted or passed here.
 *
 * So one command collects both, and says plainly which one each step is for.
 */

import { accountExecutionEnabled } from '@eventium/agent-runtime';

import {
  CLIENT_ID,
  signInScopes,
  buildAuthorizeUrl,
  createPkce,
  discover,
  exchangeCode,
  newState,
  openBrowser,
  startLoopbackServer,
} from '../auth.js';
import { flagBoolean, flagString, type ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { banner } from '../ui/brand.js';
import { BUILD_ID } from '../identity.js';
import { noteForGatewayRefusal } from './doctor.js';

/**
 * How long to wait for the browser to return.
 *
 * Named so the wait message and the timer cannot disagree. A user
 * reported this as hanging "indefinitely" when it was five minutes of one
 * unchanging line — the number was never wrong, it was never shown.
 */
const LOGIN_TIMEOUT_MS = 300_000;

/** The gateway route a readiness probe can ask for without side effects. */
const MODELS_PATH = '/api/dev/agent/models';

/**
 * The one line to show for a refusal, read from whichever shape the gateway used.
 *
 * The entitlement gate answered with a flat string, `{"error": "Atlas access
 * required", ...}`. The API's entitlement-envelope fix moves it to the
 * standard envelope, `{"error": {"code": "ATLAS_ENTITLEMENT_REQUIRED", "message":
 * ...}}`. Reading only the string form would print the first 200 characters of
 * raw JSON where the reason belongs, so both are read: a string, then the
 * envelope's `message`, then its `code`, and only then the raw body.
 */
export function refusalMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    const error = parsed?.error;
    if (typeof error === 'string' && error.trim() !== '') return error.trim();
    if (error !== null && typeof error === 'object') {
      const { message, code } = error as { message?: unknown; code?: unknown };
      if (typeof message === 'string' && message.trim() !== '') return message.trim();
      if (typeof code === 'string' && code.trim() !== '') return code.trim();
    }
  } catch {
    /* a non-JSON body is used as-is */
  }
  return body.slice(0, 200);
}

/**
 * Ask whether this credential can execute, with the reasons `doctor` uses.
 *
 * A GET against the model catalogue: it needs the same authorization a turn
 * needs and changes nothing, so it answers the question without running
 * anything.
 */
async function probeExecution(
  context: Context,
  apiKey: string,
): Promise<{ ok: boolean; summary: string; note?: string }> {
  let response: Response;
  try {
    response = await fetch(`${context.endpoint.baseUrl}${MODELS_PATH}`, {
      method: 'GET',
      headers: { 'X-Api-Key': apiKey, 'User-Agent': `eventium-cli/${BUILD_ID}` },
    });
  } catch (error) {
    // A network failure is NOT a refusal, and saying "execution refused"
    // here would blame the account for an unplugged cable.
    return {
      ok: false,
      summary: 'the endpoint could not be reached',
      note: error instanceof Error ? error.message : String(error),
    };
  }

  if (response.ok) return { ok: true, summary: 'ready' };

  const body = await response.text().catch(() => '');
  const message = refusalMessage(body);

  const requestId = response.headers.get('x-request-id');
  const { note } = noteForGatewayRefusal({ message }, response.status, body);
  return {
    ok: false,
    // The request id, because a real bug report carried one and a refusal
    // without one cannot be looked up by whoever owns the server.
    summary: `${message} (HTTP ${response.status}${requestId ? `, request ${requestId}` : ''})`,
    ...(note === undefined ? {} : { note }),
  };
}
import { VERSION } from '../version.js';

export async function runLogin(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;

  if (context.interactive) {
    write(`${banner(style, { version: VERSION, subtitle: 'sign in', width: context.width, ascii: context.config.ascii ?? false })}\n\n`);
  }

  write(`${style.dim('Endpoint')} ${context.endpoint.baseUrl}`);
  if (!context.endpoint.isProduction) {
    write(` ${style.warn('(not production)')}`);
  }
  write('\n\n');

  const explicitKey = flagString(args, 'api-key');
  const existing = await context.credential();

  // A key passed on the command line skips the browser entirely, which is
  // what CI and headless machines need.
  if (explicitKey) {
    const backend = await context.credentials.save(context.endpoint.origin, {
      ...existing,
      apiKey: explicitKey,
    });
    write(`${style.ok(glyphs.check)} API key stored in ${style.bold(backend)}.\n`);
    reportBackend(context, backend);
    return 0;
  }

  // --- memory access, via the browser -------------------------------------

  const scopes = (flagString(args, 'scope') ?? signInScopes().join(' ')).split(/\s+/).filter(Boolean);
  const useBrowser = flagBoolean(args, 'browser') !== false;

  let accessToken: string | undefined;
  let expiresAt: number | undefined;
  let credentialId: string | undefined;
  let grantedScopes: string[] | undefined;
  let scopeProvenance: 'server-stated' | 'requested' | undefined;

  try {
    const metadata = await discover(context.endpoint.baseUrl);

    // Report what the server actually supports rather than assuming it.
    const supportsS256 = (metadata.code_challenge_methods_supported ?? []).includes('S256');
    if (!supportsS256) {
      write(
        `${style.warn(glyphs.warn)} ${style.warn(
          'This authorization server does not advertise PKCE S256.',
        )}\n`,
      );
    }

    const pkce = createPkce();
    const state = newState();
    const loopback = await startLoopbackServer({
      expectedState: state,
      // Passed explicitly so the number in the message and the number that
      // fires come from one place. They were already the same by accident.
      timeoutMs: LOGIN_TIMEOUT_MS,
    });

    try {
      const authorizeUrl = buildAuthorizeUrl({
        metadata,
        redirectUri: loopback.redirectUri,
        state,
        pkce,
        scopes,
        clientId: CLIENT_ID,
      });

      write(`${style.bold('Memory access')} ${style.dim(`(${scopes.join(', ')})`)}\n`);

      const opened = useBrowser ? openBrowser(authorizeUrl) : false;
      // The URL is printed either way: over SSH, in a container, or on a
      // headless box there is no browser to open, and a flow that only works
      // with one strands people.
      write(`${opened ? 'Opened your browser.' : 'Open this URL to continue:'}\n`);
      write(`${style.underline(authorizeUrl)}\n\n`);
      // WHAT TO EXPECT, HOW LONG, AND WHAT IT MEANS IF IT DOES NOT COME.
      //
      // This was one static line, and a user reported the CLI "remains
      // indefinitely" here. There is a 300s timeout, so that was not
      // literally true — and it was the right conclusion from what was on
      // screen, because nothing said how long, what success looks like, or
      // what it means when the browser lands somewhere that is not a
      // localhost page. (It means the authorization transaction did not
      // resume and the code will never reach this process.)
      write(style.dim(`Waiting up to ${Math.round(LOGIN_TIMEOUT_MS / 1000)}s for the browser…\n`));
      write(
        style.dim(
          `  Success looks like a page on ${loopback.redirectUri.replace(/\/[^/]*$/, '')} saying you can close the tab.\n` +
            '  If your browser finishes somewhere else, the sign-in did not return here:\n' +
            '  press Ctrl-C and run ‘eventium login --api-key <key>’ instead.\n',
        ),
      );

      const result = await loopback.waitForCode();
      const token = await exchangeCode({
        metadata,
        code: result.code,
        redirectUri: loopback.redirectUri,
        pkce,
      });

      accessToken = token.access_token;
      // THE FALLBACK IS RECORDED, not hidden. RFC 6749 §5.1 lets a server
      // omit `scope` when the grant equals the request, so the fallback is
      // correct -- but storing the request under the same field as a grant
      // made the two indistinguishable, and `doctor` then printed a request
      // as though the server had stated it.
      scopeProvenance = token.scope ? 'server-stated' : 'requested';
      grantedScopes = token.scope ? token.scope.split(/\s+/).filter(Boolean) : scopes;
      // Kept so `logout --revoke` can revoke THIS credential. Older servers
      // omit it, and then revoke has to say so rather than guess.
      credentialId = token.credential_id;
      if (token.expires_in !== undefined) {
        expiresAt = Math.floor(Date.now() / 1000) + token.expires_in;
      }

      // Not "access granted": the token was issued, which says nothing about
      // whether the account may use hosted memory. That is checked below.
      write(`${style.ok(glyphs.check)} Memory sign-in completed.\n`);

      if (expiresAt !== undefined) {
        // Through the shared helper, not a local subtraction. The arithmetic
        // is trivial; having one place decide what a stored expiry means is
        // not, and a second copy here is how the two surfaces diverged.
        const seconds = secondsUntilLapse({ expiresAt }) ?? 0;
        write(style.dim(`  The server states this expires ${describeLifetime(seconds)}.\n`));
        // There is no refresh token: the authorization server advertises only
        // the authorization_code grant, so a lapse means running this again.
        write(style.dim('  There is no refresh token, so sign in again when it lapses.\n'));

        // A long-lived credential is a different risk from a short-lived one,
        // and the developer should know which they are holding rather than
        // discovering it later.
        if (seconds > 7 * 24 * 3600) {
          write(
            style.warn(
              `  ${glyphs.warn} That is a long-lived credential. Revoke it with ` +
                '`eventium logout --revoke` when you are done with it.\n',
            ),
          );
        }
      }

      // Each sign-in mints a separate server-side credential and the token
      // response carries no identifier for it, so this CLI cannot retire the
      // one it replaced. Saying so beats letting them accumulate silently.
      write(
        style.dim(
          '  Each sign-in creates a new credential on the server. Use ' +
            '`eventium logout --revoke` to retire old ones.\n',
        ),
      );
    } finally {
      await loopback.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    write(`${style.warn(glyphs.warn)} Memory sign-in did not complete: ${message}\n`);
    write(style.dim('  You can still use the CLI with an API key; memory tools will be unavailable.\n'));
  }

  // --- developer API key ---------------------------------------------------

  let apiKey = existing?.apiKey;

  if (!apiKey && context.interactive) {
    write('\n');
    write(`${style.bold('Developer API key')}\n`);
    write(
      style.dim(
        `  Create one at ${context.endpoint.baseUrl.replace('api.', 'developer.')}/keys and paste it here.\n` +
          '  Leave blank to skip; the agent needs it, memory tools do not.\n',
      ),
    );
    const entered = await context.prompter.ask(`  ${style.dim('key:')} `);
    if (entered && entered.trim() !== '') apiKey = entered.trim();
  }

  if (!accessToken && !apiKey) {
    write(`\n${style.warn('Nothing was stored.')} No credential was obtained.\n`);
    return 1;
  }

  const backend = await context.credentials.save(context.endpoint.origin, {
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(accessToken === undefined ? {} : { accessToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(credentialId === undefined ? {} : { credentialId }),
    ...(grantedScopes === undefined ? {} : { scopes: grantedScopes }),
    ...(scopeProvenance === undefined ? {} : { scopeProvenance }),
  });

  write(`\n${style.ok(glyphs.check)} Signed in for ${style.bold(context.endpoint.origin)}.\n`);
  reportBackend(context, backend);

  // THREE DIFFERENT THINGS, REPORTED SEPARATELY.
  //
  // A user saw "Memory access granted", "Signed in", "stored using
  // Windows DPAPI" — every word true — and then `eventium exec` returned
  // 403 `Atlas access required`. Nothing had lied and the impression was
  // still wrong.
  //
  // So this asks rather than implies. A refusal learned at sign-in, with
  // its reason, is a different experience from the same refusal discovered
  // on a first real task.
  // The sign-in itself can execute: it is an alternative to a key, not a
  // step before one (product decision, 2026-12-23).
  await reportExecutionReadiness(
    context,
    apiKey ?? (accountExecutionEnabled() ? accessToken : undefined),
    apiKey ? 'key' : 'account',
    Boolean(accessToken),
  );
  if (accessToken) await reportMemoryAccess(context, accessToken);
  return 0;
}

/**
 * Can the account this token belongs to actually reach hosted memory?
 *
 * A sign-in always succeeds for an account that exists. Whether that account
 * may use hosted memory is a separate grant -- Atlas access and hosted-MCP
 * access, written together by one signed-in action in the developer console --
 * and an account without it gets a token every memory call then refuses. That
 * was reported as "Memory access granted", and the remedy only appeared in a
 * refusal body on the first real use.
 *
 * ONE read, the same `tools/list` that `eventium mcp tools` sends, with the
 * token just issued. Nothing is requested beyond what the user already has.
 */
export async function reportMemoryAccess(context: Context, token: string): Promise<void> {
  const { style, glyphs, write } = context;
  // Only an MCP address the configured API host itself names (https, or http
  // to this machine), or production's when production IS the configured host.
  // `resolveMcpUrl` throws otherwise, so a token issued by another host is
  // never sent to the production MCP.
  let url: string;
  try {
    url = await resolveMcpUrl(context);
  } catch {
    write(style.dim('  Could not check hosted memory access: the API host did not say where its MCP is. `eventium doctor` checks it.\n'));
    return;
  }
  const client = new McpClient({ url, token, clientVersion: VERSION, kind: 'oauth-token' });
  try {
    const tools = await client.listTools();
    write(
      `${style.ok(glyphs.check)} Hosted memory: this account can reach it ` +
        `(${tools.length} tool${tools.length === 1 ? '' : 's'} offered).\n`,
    );
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 401 || status === 403) {
      write(`\n${style.warn(glyphs.warn)} Signed in, but this account cannot use hosted memory yet.\n`);
      write(
        style.dim(
          '  The hosted MCP refused the new token. Memory needs Atlas access and hosted MCP\n' +
            '  access on the account. Both are enabled once, together, by a signed-in action\n' +
            `  in the developer console: External access, at ${portalKeysUrl(context)}\n` +
            '  A token or a key cannot enable it for itself, and signing in again will not\n' +
            '  change it. After it is enabled, check with `eventium memory status`.\n',
        ),
      );
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    write(style.dim(`  Could not check hosted memory access (${message}). \`eventium doctor\` checks it.\n`));
  }
}

/**
 * Can this credential actually run a task? Measured, not assumed.
 *
 * Uses the same probe and the same explanations as `doctor`: a second
 * account of these refusals would drift from the first, and this is exactly
 * the surface where a stale explanation does the most damage.
 */
async function reportExecutionReadiness(
  context: Context,
  apiKey?: string,
  kind: 'key' | 'account' = 'key',
  signedInWithAccount = false,
): Promise<void> {
  const { style, glyphs, write } = context;

  if (!apiKey) {
    write(
      style.dim(
        (signedInWithAccount
          ? '  Signed in with your Eventium account for Atlas memory. Running the agent with an\n' +
            '  account sign-in is not enabled yet, so add a developer API key to run it:\n' +
            '  ‘eventium login --api-key <key>’.\n'
          : '  No credential that can run the agent was stored. Run ‘eventium login’ again, or\n' +
            '  ‘eventium login --api-key <key>’ to use a developer API key instead.\n'),
      ),
    );
    return;
  }

  write(style.dim('  Checking whether this credential can execute…\n'));
  const verdict = await probeExecution(context, apiKey);

  if (verdict.ok) {
    write(
      `  ${style.ok(glyphs.check)} Execution is available` +
        (kind === 'account' ? ' with your Eventium account sign-in — no API key needed.\n' : ' with the stored API key.\n'),
    );
    return;
  }

  // NOT an error on the sign-in: the credential was stored and memory may
  // well work. What failed is the third thing, and it is named as such.
  write(`  ${style.warn(glyphs.warn)} Signed in, but EXECUTION is refused: ${verdict.summary}\n`);
  if (verdict.note) write(style.dim(`    ${verdict.note}\n`));
  write(style.dim('    Run ‘eventium doctor’ for the full picture.\n'));
}

/**
 * Say where the credential went, and say it honestly.
 *
 * A tool that claims "stored securely in your system keychain" while writing
 * a plaintext dotfile has told the user something false about their own
 * security.
 */
function reportBackend(context: Context, backend: string): void {
  const { style, write } = context;
  if (backend === 'file') {
    write(
      style.warn(
        `  No OS keystore was available, so the credential is in a file at mode 0600 under ~/.eventium.\n`,
      ),
    );
    return;
  }
  const described: Record<string, string> = {
    'windows-dpapi': 'Windows DPAPI, encrypted for your user account',
    'macos-keychain': 'the macOS Keychain',
    'linux-secret-service': 'the Secret Service keyring',
  };
  write(style.dim(`  Stored in ${described[backend] ?? backend}.\n`));
}

/**
 * Describe a credential lifetime in units a person reads.
 *
 * Deliberately not always hours: "expires in about 8760h" is technically true
 * and tells a developer nothing about whether they are holding a session or a
 * year-long key.
 */
// `describeLifetime` now lives in the runtime, so the extension can use the
// same wording. Re-exported because `doctor` and the acceptance tests import
// it from here.
import { McpClient, describeLifetime, secondsUntilLapse } from '@eventium/agent-runtime';
import { resolveMcpUrl } from './mcp.js';
import { portalKeysUrl } from './logout.js';
export { describeLifetime };
