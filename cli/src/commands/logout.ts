/**
 * `eventium logout` — forget the credentials for this origin.
 *
 * Per origin, not globally: credentials are keyed on the resolved API origin,
 * so signing out of a staging endpoint must not sign you out of production.
 *
 * ## Key management is becoming session-only
 *
 * The platform's design is that credential management requires a signed-in
 * browser session and is NOT reachable with the `dev:api`
 * scope. The reasoning: a single scope covering both
 * "run agent turns" and "revoke this account's credentials" lets a stolen CI
 * token revoke the token its owner would use to investigate, and the
 * issuance subset rule does not bound revocation because revocation issues
 * nothing.
 *
 * The CLI holds no browser session — only an API key and an OAuth memory
 * token, both of which are bearer credentials.
 *
 * **An earlier version of this comment said `--revoke` would therefore stop
 * working from the CLI "at all, for anyone". That conclusion was wrong, and
 * wrong in a specific way worth keeping: it reasoned from the refusal's category
 * rather than from what the refusal is for.** The control exists so a compromised
 * credential cannot disable the others on an account. Self-revocation cannot
 * do that — it removes only the caller's own access — so it was never the
 * thing being refused, and the server carves it out while leaving
 * enumeration refused outright. A control is not a blanket, and "my operation
 * is in the refused category" is not the same claim as "my operation is what
 * the control protects against".
 *
 * So management of OTHER credentials is session-only and this command does not
 * attempt it. Revoking the credential this machine holds is supported, and the
 * refusal is still recognised and explained for the deployments that predate
 * the carve-out, so a developer gets a sentence rather than a raw 403.
 *
 * ## `--revoke` names its own credential; it no longer lists or guesses
 *
 * Clearing the local store stops *this machine* using the credential. It does
 * not stop the credential working, because the OAuth memory token is a
 * credential record held server-side.
 *
 * **The design here changed because the server changed, twice, in one day.**
 *
 * Originally the token response carried no identifier, so a client could not
 * say "revoke the token I was issued". Listing was the only way to show a
 * human what existed, and this command listed and asked rather than picking
 * by "most recent", because a wrong revocation logs out a colleague or a CI
 * job with no way to tell what happened.
 *
 * The server then refused key-authenticated credential management
 * outright, which removed BOTH halves of that: a key may not enumerate, so
 * there was nothing to list, and may not revoke, so nothing to choose. A
 * later server change resolved it the right way round rather than by relaxing the refusal:
 *
 *  - **Enumeration stays refused, with no self-exception.** Listing is what
 *    makes a destructive choice targeted, and a client holding a credential
 *    does not need to enumerate in order to revoke it. So this does not list.
 *  - **A credential may revoke ITSELF**, compared against the id the server
 *    resolved from the presented secret — never against anything the caller
 *    supplied. A leaked key revoking itself removes only its own access.
 *  - **The token response now names the credential** as `credential_id`, so a
 *    client can say which one it holds.
 *
 * Which leaves two cases, and the second is the honest part:
 *
 *  1. A stored `credentialId` and its `accessToken` — revoked directly. One
 *     request, no enumeration, and it cannot revoke the wrong thing: the
 *     server authorises against the secret presented, not the id in the URL.
 *  2. No `credentialId` — an older login, a key pasted in with `--api-key`,
 *     or `EVENTIUM_API_KEY` from the environment. The CLI cannot name it and
 *     may not enumerate to find it. Not a gap to paper over with a heuristic:
 *     it is said plainly, with where to go instead.
 */

import {
  EventiumRuntimeError,
  portalKeysUrl as sharedPortalKeysUrl,
  tokenLifetime,
} from '@eventium/agent-runtime';

import { flagBoolean, type ParsedArgs } from '../args.js';
import { revokeToken } from '../auth.js';
import type { Context } from '../context.js';
import type { StoredCredential } from '../credentials.js';

export async function runLogout(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;
  const existing = await context.credential();
  // An ACCOUNT sign-in token is revoked on the server by default. Since
  // 2026-12-23 it can run the agent, so leaving it live after "signed out"
  // would leave an execution credential behind (the security review). An API key
  // is still only forgotten locally unless --revoke is given: a key is managed
  // in the Developer Portal and may be in use elsewhere.
  const wantsRevoke = flagBoolean(args, 'revoke') === true || Boolean(existing?.accessToken);

  if (wantsRevoke) {
    const code = await revokeOwnCredential(context, existing);
    // A failed revocation does NOT clear the local store. Forgetting a
    // credential that is still live, having just said revocation failed,
    // would leave the user unable to retry and unable to find what to revoke:
    // the local record is the only thing here that names it.
    if (code !== 0) return code;
  }

  if (!existing) {
    write(`${style.dim(`No credential stored for ${context.endpoint.origin}.`)}\n`);
    if (process.env.EVENTIUM_API_KEY) {
      write(
        style.warn(
          'EVENTIUM_API_KEY is set in your environment; this command cannot unset it for you.\n',
        ),
      );
    }
    return 0;
  }

  await context.credentials.clear(context.endpoint.origin);
  write(`${style.ok(glyphs.check)} Signed out of ${style.bold(context.endpoint.origin)}.\n`);

  if (!wantsRevoke) {
    // Said plainly, because "signed out" reasonably implies the credential
    // stopped working, and it did not.
    write(
      style.dim(
        '  The credential was removed from this machine. It is still valid on the server —\n' +
          '  run `eventium logout --revoke` to revoke it there, or manage keys in the Developer Portal.\n',
      ),
    );
  }

  if (process.env.EVENTIUM_API_KEY) {
    write(
      style.warn(
        `${glyphs.warn} EVENTIUM_API_KEY is still set in your environment and will be used.\n`,
      ),
    );
  }
  return 0;
}

/**
 * Revoke the credential this machine holds, server-side.
 *
 * Deliberately not interactive and deliberately not a search. There is exactly
 * one credential it could mean, the server authorises the request against the
 * secret presented rather than the id in the URL, and enumeration is refused
 * for key callers with no self-exception — so there is nothing to choose
 * between and nothing to look through.
 */
async function revokeOwnCredential(
  context: Context,
  existing: StoredCredential | null | undefined,
): Promise<number> {
  const { style, glyphs, write } = context;

  if (!existing) {
    write(`${style.warn('No stored credential to revoke.')}\n`);
    return 1;
  }

  // A SIGN-IN TOKEN is revoked at the authorization server's revocation
  // endpoint (RFC 7009), which needs only the token. An API KEY is not a token
  // of that kind -- the endpoint answers 200 for one and changes nothing -- so
  // a key keeps the key route below.
  if (existing.accessToken) {
    const outcome = await revokeToken(context.endpoint.baseUrl, existing.accessToken);
    if (outcome.kind === 'no-longer-valid') {
      // Not "revoked": the server gives the same answer for a token that had
      // already lapsed or been revoked, so the end state is all this knows.
      write(`  ${style.ok(glyphs.check)} This machine’s sign-in token is no longer valid on the server.\n`);
      if (existing.apiKey) {
        write(
          style.dim(
            '  The API key stored beside it is a separate credential and was NOT revoked:\n' +
              `  revoke it while signed in at ${portalKeysUrl(context)}\n`,
          ),
        );
      }
      return 0;
    }
    if (outcome.kind === 'may-still-be-live') {
      write(`\n  ${style.warn(glyphs.warn)} The server did not confirm the revocation, so this token may still work.\n`);
      write(
        style.dim(
          `  ${outcome.detail}\n` +
            '  It has been kept on this machine. Run `eventium logout --revoke` again, or revoke\n' +
            `  it while signed in at ${portalKeysUrl(context)}\n`,
        ),
      );
      return 1;
    }
    if (outcome.kind === 'endpoint-elsewhere') {
      write(`\n  ${style.warn(glyphs.warn)} Not sent: the server names a revocation address on a different host.\n`);
      write(
        style.dim(
          `  ${outcome.endpoint}\n` +
            '  A token is only ever sent to the host it was issued for. It has been kept on this\n' +
            `  machine and is still valid; revoke it while signed in at ${portalKeysUrl(context)}\n`,
        ),
      );
      return 1;
    }
    if (outcome.kind === 'refused') {
      write(`\n  ${style.warn(glyphs.warn)} The server refused the revocation request (HTTP ${outcome.status}).\n`);
      write(
        style.dim(
          '  The token is unchanged and has been kept on this machine. Revoke it while signed in at\n' +
            `  ${portalKeysUrl(context)}\n`,
        ),
      );
      return 1;
    }
    // 'not-offered': this deployment has no revocation endpoint. Fall through
    // to the key route, which is what older deployments provide.
  }

  // The id names the ACCESS TOKEN, so the two are used together or not at
  // all. Presenting a different secret would make the server compare the id
  // against a credential that is not the caller — which is exactly the
  // arbitrary-revocation case its check refuses. Enforced here rather than
  // discovered as a 403.
  const token = existing.accessToken;
  const credentialId = existing.credentialId;

  if (!token || !credentialId) {
    write(
      `\n${style.warn(glyphs.warn)} This credential cannot name itself, so it cannot revoke itself.\n`,
    );
    write(
      style.dim(
        `  ${explainUnnameable(existing)}\n` +
          '  Revocation is authorised against the credential the server resolves from the secret\n' +
          '  presented, and enumerating an account’s keys is refused for key callers — so the CLI\n' +
          '  can neither name this credential nor search for it.\n' +
          `  Revoke it at ${portalKeysUrl(context)}\n`,
      ),
    );
    // Not an error in the sense of something going wrong: the operation is
    // genuinely unavailable for this credential. The local store is left
    // intact, so the record identifying it survives for the Portal.
    return 1;
  }

  // THE SHARED CLASSIFIER, with the skew stated as 0 on purpose.
  //
  // This was its own comparison, and it used NO skew while `tokenExpired`
  // elsewhere uses 60s -- so a credential with thirty seconds left was
  // "expired" to `doctor` and usable here, and nothing said which was
  // intended. Zero IS right for this one case: refusing a revocation that
  // might still have succeeded costs the developer the ability to revoke at
  // all, which is worse than one 401. Now it is a stated argument rather
  // than an accident of a second implementation.
  if (tokenLifetime(existing, 0) === 'expired') {
    // Authentication IS the proof of identity for a self-revocation, so an
    // expired credential cannot perform one. Said before the request rather
    // than reported as a 401, which would read as a different failure.
    write(
      `\n${style.warn(glyphs.warn)} This credential has expired, so it can no longer revoke itself.\n`,
    );
    write(
      style.dim(
        '  Self-revocation is authorised by presenting the credential, which an expired one\n' +
          `  cannot do. Its row stays active server-side; revoke it at ${portalKeysUrl(context)}\n`,
      ),
    );
    return 1;
  }

  // `DELETE /api/api-keys/{id}`, not `POST /api/api-keys/{id}/revoke`.
  //
  // Both are stacked decorators on the same handler, so they are behaviourally
  // identical and the carve-out applies to both. The difference is that only
  // DELETE is in the published developer contract: the API-key authorization
  // gate refuses an operation absent from `/api/openapi.json` with
  // `outside_published_contract`, and the POST spelling is absent. Measured,
  // not assumed — the published document has `DELETE /api/api-keys/{key_id}`
  // and no `/revoke` sub-path at all.
  //
  // So the spelling that reads more natural is the one the contract gate
  // refuses, for a reason no client-side test would
  // have surfaced: there is nothing wrong with the request, only with its
  // absence from a document.
  const response = await fetch(
    `${context.endpoint.baseUrl}/api/api-keys/${encodeURIComponent(credentialId)}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
  );

  if (response.status === 401) {
    // The production API stopped accepting Bearer credentials on its REST
    // routes, and the sign-in credential this command holds is Bearer-only. So
    // the request above is refused before the server looks at which key it
    // names: revocation from the CLI does not work there today. Measured
    // against production: any Bearer value on this route answers 401.
    //
    // Said in those terms, because the older message ("would not let this
    // credential revoke itself ... either ... or ...") left the reader to guess
    // whether trying again could help. It cannot. A dedicated revocation
    // endpoint is the fix and is not served yet.
    write(`\n  ${style.warn(glyphs.warn)} The server does not accept revocation from the CLI yet.\n`);
    write(
      style.dim(
        '  This credential is still valid on the server until it expires or is revoked there.\n' +
          `  Revoke it while signed in at ${portalKeysUrl(context)}\n` +
          '  It has been kept on this machine, so you can still see which credential that is.\n',
      ),
    );
    return 1;
  }

  if (response.status === 403) {
    // Either a deployment predating the self-revocation carve-out, or a
    // stored id that is not what the server resolved from this token. Both
    // named, because they need different actions and a raw 403 would read as
    // a bug in the CLI.
    write(`\n  ${style.warn(glyphs.warn)} The server would not let this credential revoke itself.\n`);
    write(
      style.dim(
        '  Either this deployment refuses all key-authenticated credential management, or the\n' +
          '  stored id is not the credential the server resolved from this token.\n' +
          `  Manage your keys at ${portalKeysUrl(context)}\n`,
      ),
    );
    return 1;
  }

  if (response.status === 404) {
    // Already revoked, or never present on this deployment. Reported as the
    // end state the user asked for rather than as a failure: the credential
    // is not usable and the local store is about to be cleared.
    write(`  ${style.dim('That credential is no longer present on the server.')}\n`);
    return 0;
  }

  if (!response.ok) {
    throw new EventiumRuntimeError(`Revocation failed: the gateway returned ${response.status}.`, {
      code: `HTTP_${response.status}`,
      status: response.status,
      retryable: response.status >= 500,
      ...(response.headers.get('x-request-id')
        ? { requestId: response.headers.get('x-request-id')! }
        : {}),
    });
  }

  write(`  ${style.ok(glyphs.check)} Revoked this machine’s credential on the server.\n`);
  return 0;
}

/**
 * Why a stored credential has no id.
 *
 * Three different causes, and a developer can act on two of them, so they are
 * not collapsed into one sentence about it being unavailable.
 */
function explainUnnameable(existing: StoredCredential): string {
  if (!existing.accessToken && existing.apiKey) {
    return 'This is an API key. Keys are issued by the Portal and carry no id here.';
  }
  if (existing.accessToken && !existing.credentialId) {
    return 'This token predates the server reporting credential ids, or came from a deployment that does not. Signing in again will store one.';
  }
  return 'No credential is stored that could be revoked.';
}

/**
 * Where a developer manages credentials in a browser.
 *
 * The arithmetic lives in the runtime, because the extension needs the same
 * destination and two copies would be two things to keep in step. This keeps
 * the context-taking signature its callers and tests already use.
 */
export function portalKeysUrl(context: Context): string {
  return sharedPortalKeysUrl(context.endpoint.baseUrl);
}
