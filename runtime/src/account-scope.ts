/**
 * The Atlas scope to use when the developer configured none: the ACCOUNT's own
 * selected scope, as the server reports it for this credential.
 *
 * Measured on production, 2026-12-23: with no workspace or project configured,
 * the CLI and the extension skipped Atlas recall AND writeback on every turn
 * ("no workspace or project is configured"), so nothing a developer did ever
 * reached Atlas. That is what a user reported as "my conversation was not in
 * Atlas". Yet `/api/me/capabilities` already names the account's selected
 * scope (`scope.project_id`, `scope.workspace_id`) for the same credential. Using
 * it binds memory to the account's OWN project. No new authority: it is the
 * scope the server already associates with the caller, and the server still
 * authorizes every recall and store against it.
 *
 * Never throws. Any failure returns null, and the caller then runs without
 * memory and says so, exactly as before.
 */
export interface AccountScope {
  readonly projectId?: string;
  readonly workspaceId?: string;
}

export async function accountDefaultScope(options: {
  baseUrl: string;
  /** The execution credential (API key or account token), sent as `X-Api-Key`. */
  credential: string;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<AccountScope | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${options.baseUrl.replace(/\/+$/, '')}/api/me/capabilities`, {
      headers: {
        Accept: 'application/json',
        'X-Api-Key': options.credential,
        ...(options.userAgent ? { 'User-Agent': options.userAgent } : {}),
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { scope?: { project_id?: unknown; workspace_id?: unknown } };
    const projectId = typeof body?.scope?.project_id === 'string' ? body.scope.project_id.trim() : '';
    const workspaceId = typeof body?.scope?.workspace_id === 'string' ? body.scope.workspace_id.trim() : '';
    if (!projectId && !workspaceId) return null;
    return { ...(projectId ? { projectId } : {}), ...(workspaceId ? { workspaceId } : {}) };
  } catch {
    return null;
  }
}
