/**
 * Which stored credential runs the agent: ONE rule for the CLI and VS Code.
 *
 * Product decision, 2026-12-23: account sign-in (Google or email and password,
 * through the browser) and a developer API key are ALTERNATIVE credentials,
 * not consecutive requirements. A developer who signed in must be able to run
 * the agent without creating or pasting a key; a developer with only a key
 * must not need a browser.
 *
 * The account sign-in's access token is minted by the API's own authorization
 * server into the SAME credential table as an API key, scoped and expiring, so
 * the agent gateway authenticates it on the same path (`X-Api-Key`), with the
 * same quotas, entitlements and gates. Nothing here widens what either
 * credential may do: it only stops the clients from IGNORING a valid sign-in.
 *
 * Precedence: an explicit `EVENTIUM_API_KEY`, then a stored API key, then an
 * unexpired account token. A key wins over a sign-in when both exist because
 * the developer chose it explicitly; it is still an alternative, not a
 * prerequisite.
 */

import { tokenExpired } from './credential-lifetime.js';

/**
 * Whether an account sign-in may run the agent. DEFAULT OFF, on the security review's
 * security sequencing (2026-12-23): it flips when (1) the scope parser fix is
 * deployed and re-audited, (2) `dev_agent` enforcement is live and
 * unconditional on the agent route, (3) the OAuth client allowlist names the
 * real clients, and (4) the token lifetime is shortened. Until then execution
 * through a sign-in would work only because the gateway enforces no execution
 * scope, and the product decision forbids relying on that.
 *
 * `EVENTIUM_ACCOUNT_EXECUTION=1` enables it for verification. It is a client
 * switch, not an authorization: the server still decides every request.
 */
export const ACCOUNT_EXECUTION_DEFAULT = false;

export function accountExecutionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.EVENTIUM_ACCOUNT_EXECUTION?.trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  return ACCOUNT_EXECUTION_DEFAULT;
}

export interface StoredAuthLike {
  apiKey?: string;
  accessToken?: string;
  /** Seconds since the epoch at which `accessToken` stops working. */
  expiresAt?: number;
  scopes?: string[];
}

export type ExecutionCredential =
  | { kind: 'environment'; value: string }
  | { kind: 'api-key'; value: string }
  | { kind: 'account'; value: string; expiresAt?: number; scopes?: string[] };

export type ExecutionCredentialResolution =
  | ExecutionCredential
  /** Nothing usable is stored: genuinely not signed in. */
  | { kind: 'none' }
  /** The developer DID sign in, and that sign-in has lapsed. Not "not signed in". */
  | { kind: 'account-expired'; expiresAt: number }
  /**
   * Signed in with an account, but account-token execution is not enabled yet
   * (see {@link accountExecutionEnabled}). Not "not signed in" either.
   */
  | { kind: 'account-execution-pending' };

export function resolveExecutionCredential(options: {
  environmentKey?: string | null;
  stored?: StoredAuthLike | null;
  /** Defaults to {@link accountExecutionEnabled}. */
  allowAccount?: boolean;
}): ExecutionCredentialResolution {
  const allowAccount = options.allowAccount ?? accountExecutionEnabled();
  const fromEnvironment = options.environmentKey?.trim();
  if (fromEnvironment) return { kind: 'environment', value: fromEnvironment };

  const stored = options.stored ?? null;
  const apiKey = stored?.apiKey?.trim();
  if (apiKey) return { kind: 'api-key', value: apiKey };

  const token = stored?.accessToken?.trim();
  if (token) {
    // ONE module decides what an expiry means (one-lifetime-source.test.ts).
    // An expiry never stated is not treated as expired here: the server is
    // then the judge, exactly as `tokenExpired` defines it.
    if (stored && typeof stored.expiresAt === 'number' && tokenExpired(stored)) {
      return { kind: 'account-expired', expiresAt: stored.expiresAt };
    }
    if (!allowAccount) return { kind: 'account-execution-pending' };
    return {
      kind: 'account',
      value: token,
      ...(typeof stored?.expiresAt === 'number' ? { expiresAt: stored.expiresAt } : {}),
      ...(stored?.scopes ? { scopes: stored.scopes } : {}),
    };
  }
  return { kind: 'none' };
}

/**
 * Whether an account sign-in asked for execution.
 *
 * A sign-in made before 2026-12-23 requested memory scopes only. The gateway
 * does not require an execution scope today (its agent route is unmapped), but
 * it is being corrected to require `dev:api`; such a token will then be
 * refused, and the honest remedy is to sign in again, not "you are not signed
 * in". `undefined` scopes (never recorded) is reported as unknown, not as
 * either answer.
 */
export function accountSignInCoversExecution(scopes: readonly string[] | undefined): boolean | undefined {
  if (!scopes) return undefined;
  return scopes.includes('dev:api');
}
