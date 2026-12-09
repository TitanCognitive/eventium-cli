/**
 * `eventium workspaces` — discover the remote workspaces this credential may
 * use, and show which one the CLI is currently scoped to.
 *
 * WHY THIS COMMAND EXISTS. `workspaceId` was already wired end to end before
 * this: the config file carries it, `EVENTIUM_WORKSPACE_ID` and
 * `--workspace-id` override it, and the gateway sends it as
 * `X-Eventium-Workspace-Id` on every turn (`gateway.ts:369`). What was missing
 * was any way to find out what yours ARE. A developer had to already know a
 * UUID, and there was nothing in the product that would tell them one.
 *
 * That mattered more than a missing convenience. A measured turn differential
 * on this platform failed 100% of attempts without the workspace header and
 * succeeded with it, in the configuration where the header decided the scope
 * the usage authority recorded. So "set a value you cannot discover" was a
 * prerequisite a developer could not satisfy from inside the tool.
 *
 * REUSE, NOT NEW SURFACE. This calls `GET /api/workspaces`, which already
 * exists and is deployed — probed on production and answering 401 without a
 * credential, against a `POST /api/zz-nonexistent` control that answers 405,
 * so the 401 is route registration and not a uniform refusal. No new endpoint,
 * no new transport, no new config key.
 *
 * WHAT IT DELIBERATELY DOES NOT CLAIM. Listing workspaces is not remote
 * execution, and this command says nothing about whether a remote agent task
 * can run. The published developer contract does not describe
 * `/api/workspaces` at all, so an API-key caller reaches it today only because
 * the contract gate is audit-only (`API_KEY_CONTRACT_STRICT`, default false).
 * An entitlement refusal is reported as the account grant it is rather than
 * as an empty list, because an empty list reads as "you have none" and that is
 * a different, wrong fact.
 */

// The classification lives in the runtime so the extension gets the same
// seven outcomes from the same code. Only the rendering is local.
import { fetchWorkspaces, workspaceIdOf } from '@eventium/agent-runtime';

import type { ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { requireApiKey } from '../context.js';

/**
 * One workspace scope as `GET /api/workspaces` returns it.
 *
 * FIELD NAMES READ FROM THE SERVER, NOT GUESSED. The first version of this
 * interface had `id` and `name`, which are not what the route sends — every
 * row would have rendered as "(no id) (unnamed)". My own tests passed,
 * because I wrote the fixtures from the same assumption as the parser: a
 * fixture built from an assumption tests the assumption, and both halves
 * agreed with each other while disagreeing with production.
 *
 * Taken from `unified_chat/repository.py::scopes()` (the item dicts at ~545
 * and ~578), which `resources.py:2909` filters to `kind == "workspace"` —
 * so the "personal" scope the same function emits never appears here.
 */
export async function runWorkspaces(context: Context, _args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const apiKey = await requireApiKey(context);

  write(`\n${style.bold('Remote workspaces')}  ${style.dim(context.endpoint.baseUrl)}\n\n`);

  const outcome = await fetchWorkspaces(context.endpoint.baseUrl, apiKey);
  const current = context.config.workspaceId;

  switch (outcome.kind) {
    case 'listed': {
      for (const item of outcome.items) {
        const id = workspaceIdOf(item);
        // Two different notions of "current", kept apart because they can
        // disagree: `*` is what THIS repository is configured to send, and
        // `server-selected` is the scope the service has resolved for the
        // account. A single marker would hide a mismatch that explains why a
        // turn landed in a scope the developer did not expect.
        const configured = id !== undefined && current === id;
        const marker = configured ? style.ok('*') : ' ';
        const name = item.display_name ?? style.dim('(unnamed)');
        const role = item.role ? style.dim(` ${item.role}`) : '';
        const selected = item.is_selected === true ? style.dim(' server-selected') : '';
        // `available: false` means a member cannot currently use it, so it is
        // not a candidate however good the id looks.
        const unavailable = item.available === false ? style.warn(' unavailable') : '';
        write(
          `  ${marker} ${style.bold(id ?? '(no workspace id)')}  ${name}${role}${selected}${unavailable}\n`,
        );
      }
      write('\n');
      if (current === undefined) {
        write(
          style.dim(
            '  No workspace is configured, so turns are sent without a workspace scope.\n' +
              '  Scope this repository with: eventium config set workspaceId <id>\n',
          ),
        );
      } else if (!outcome.items.some((item) => workspaceIdOf(item) === current)) {
        // Configured but absent from the list this credential can see. Two
        // different causes -- a stale id, or a workspace this credential
        // cannot enumerate -- so neither is presented as the explanation.
        write(
          `  ${style.warn('!')} The configured workspaceId is not in this list: ${current}\n` +
            style.dim(
              '    Either it no longer exists, or this credential cannot enumerate it.\n' +
                '    Turns will still send it; the gateway decides whether it is valid.\n',
            ),
        );
      } else {
        write(style.dim(`  * marks the workspace this repository is scoped to.\n`));
      }
      write('\n');
      return 0;
    }

    case 'none':
      // NOT "you have none". The credential saw an empty list, which is a
      // narrower statement and the only one earned here.
      write(
        `  ${style.dim('No workspaces are visible to this credential.')}\n\n` +
          style.dim(
            '  That is not the same as having none: workspace visibility depends on the\n' +
              '  credential and its scopes. Check the Developer Portal with your account.\n\n',
          ),
      );
      return 0;

    case 'unauthenticated':
      write(
        `  ${style.danger('The gateway did not accept this credential.')} ${style.dim(outcome.detail)}\n\n` +
          style.dim('  Run ‘eventium login’, or set EVENTIUM_API_KEY.\n\n'),
      );
      return 1;

    case 'entitlement':
      // An account grant, stated as one. Re-running login cannot fix it and
      // saying "try signing in again" would waste the developer's time.
      write(
        `  ${style.warn('This account does not hold the Atlas API entitlement.')}\n` +
          `  ${style.dim(outcome.detail)}\n\n` +
          style.dim(
            '  This is an account grant, not a problem with your credential or this CLI,\n' +
              '  and signing in again will not change it. The entitlement is granted on the\n' +
              '  account; ask your Eventium owner or check the Developer Portal.\n\n',
          ),
      );
      return 1;

    case 'forbidden':
      write(
        `  ${style.danger('Refused.')} ${style.dim(outcome.detail)}\n\n` +
          style.dim('  The credential was read and the operation was not permitted for it.\n\n'),
      );
      return 1;

    case 'method-not-allowed':
      // `/api/workspaces` is in the `/api` family, where a 405 cannot be told
      // apart from absence (the CORS catch-all answers 405 for both), so
      // `methodNotAllowed` declines there and this branch should not be
      // reachable. Kept truthful rather than asserted unreachable.
      write(
        `  ${style.warn(`/api/workspaces refused this method (HTTP ${outcome.status}).`)}\n\n` +
          style.dim(
            '  The route answered, so this is not a missing feature. Either this CLI is\n' +
              '  using the wrong verb or the published contract moved.\n\n',
          ),
      );
      return 1;

    case 'not-served':
      write(
        `  ${style.warn(`This endpoint does not serve /api/workspaces (HTTP ${outcome.status}).`)}\n\n` +
          style.dim(
            `  ${context.endpoint.baseUrl} may be an older deployment. Everything else in\n` +
              '  the CLI still works; only remote workspace discovery is unavailable.\n\n',
          ),
      );
      return 1;

    case 'unreachable':
      // Deliberately not a refusal. This platform's edge proxy returns
      // intermittent 502s under load, and "could not ask" must not read as
      // "was told no".
      write(
        `  ${style.warn('Could not reach the workspace list.')} ${style.dim(outcome.detail)}\n\n` +
          style.dim(
            `  ${outcome.attempts} attempts. This says nothing about whether you have\n` +
              '  workspaces or whether this credential may see them — only that the\n' +
              '  service did not answer. Try again.\n\n',
          ),
      );
      return 1;
  }
}
