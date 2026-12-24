/**
 * The Atlas scope to use when the developer configured none: the ACCOUNT's own
 * selected scope, as the server reports it for this credential.
 *
 * Shared by the agent (`exec`, the interactive agent) and the `memory`
 * commands, so the two cannot disagree about which project memory is. They
 * did: `exec` used the account's selected project while `memory recall` and
 * `memory list` refused with NO_PROJECT_ID for the same credential and the
 * same empty configuration (measured 2026-12-24).
 */

import { accountDefaultScope, resolveExecutionCredential } from '@eventium/agent-runtime';

import type { Context } from './context.js';
import { BUILD_ID } from './identity.js';

/**
 * Bind Atlas to the account's own selected scope when none is configured.
 *
 * Measured on production, 2026-12-23: with nothing configured, every turn
 * skipped Atlas recall AND writeback ("no workspace or project is
 * configured"), so nothing a developer did reached Atlas. The server already
 * names the account's selected scope in `/api/me/capabilities` for the same
 * credential, so this uses that, says so, and changes nothing when the
 * developer set a scope explicitly. Failure is silent here because the caller
 * then reports memory as unavailable in its own words.
 */
export async function applyAccountScopeDefault(context: Context): Promise<void> {
  if (context.config.projectId !== undefined || context.config.workspaceId !== undefined) return;
  const resolved = resolveExecutionCredential({
    environmentKey: process.env.EVENTIUM_API_KEY,
    stored: await context.credential(),
  });
  if (resolved.kind !== 'environment' && resolved.kind !== 'api-key' && resolved.kind !== 'account') return;
  const scope = await accountDefaultScope({
    baseUrl: context.endpoint.baseUrl,
    credential: resolved.value,
    userAgent: `eventium-cli/${BUILD_ID}`,
  });
  if (!scope) return;
  if (scope.projectId) context.config.projectId = scope.projectId;
  if (scope.workspaceId) context.config.workspaceId = scope.workspaceId;
  const selected = scope.projectId ? `project ${scope.projectId}` : `workspace ${scope.workspaceId}`;
  // With memory off the scope still applies (it scopes the turn itself), but
  // the line must not say "Atlas memory": measured 2026-12-24, it printed
  // "Atlas memory: using your account's selected project …" directly above
  // "project memory is turned off for this workspace".
  const subject = context.config.memory === 'off' ? 'Scope' : 'Atlas memory';
  process.stderr.write(
    `${context.style.dim(
      `${subject}: using your account's selected ${selected}` +
        ' (set another with ‘eventium config set projectId <id>’).',
    )}\n`,
  );
}
