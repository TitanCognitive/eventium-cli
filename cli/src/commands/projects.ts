/**
 * `eventium projects` — discover the projects this credential may work in, and
 * show the repository binding each one carries.
 *
 * WHY THIS COMMAND EXISTS. Selecting a project is step 4 of the unified
 * onboarding sequence and establishing a repository binding is step 6. Both
 * were reachable from the browser surfaces and from neither client, so a
 * developer in the CLI could not see which projects existed, let alone whether
 * a project's repository had actually been provisioned.
 *
 * REUSE, NOT NEW SURFACE. This calls `GET /api/projects`, which already
 * exists and is deployed — one of the seven table-generated resource
 * collections (`unified_chat/resources.py:188`). No new endpoint, no new
 * transport, no new config key, and the classification is the same shared
 * `fetchCollection` the workspace list uses.
 *
 * WHAT IT DELIBERATELY DOES NOT DO.
 *
 *  - **It does not create anything.** Listing is read-only. Project creation
 *    and repository import are separate operations with their own
 *    authorization, and a discovery command is the wrong place to acquire
 *    them.
 *  - **It does not require a repository to exist.** A project with no binding
 *    is a normal, supported state — memory-only work needs no Git repository
 *    at all — so "no repository bound" is reported as a fact and never as a
 *    problem to fix.
 *  - **It does not report a binding as successful merely because it exists.**
 *    A binding that has never been verified is shown as unverified. Three
 *    states are kept apart: no binding, a binding that is not verified, and a
 *    binding that has failed. Collapsing them would display success before
 *    the repository has been verified, which the onboarding requirements
 *    forbid and which would be the most harmful thing this command could do.
 *
 * ON THE PUBLISHED CONTRACT. `/api/projects` is absent from
 * `/api/openapi.json` — measured, not assumed: 42 published operations
 * contain no `/api/projects` operation at all, while two parameterised
 * workspace sub-paths ARE published. So an API-key caller reaches it today
 * only because the UNPUBLISHED branch is audit-only
 * (`API_KEY_CONTRACT_STRICT`, default false). Recorded as an exposure in
 * `test/contract.test.ts` rather than left implicit.
 */

import {
  bindingFailed,
  bindingVerified,
  fetchProjects,
  repositorySlug,
  type ProjectItem,
} from '@eventium/agent-runtime';

import type { ParsedArgs } from '../args.js';
import type { Context } from '../context.js';
import { requireApiKey } from '../context.js';

/**
 * The binding line for one project, or nothing when there is no binding.
 *
 * Returns the parts rather than a sentence so the caller controls styling.
 */
function describeBinding(project: ProjectItem, style: Context['style']): string | undefined {
  const binding = project.repository;
  if (!binding) return undefined;

  const slug = repositorySlug(binding);
  const parts: string[] = [slug ?? style.dim('(repository not named)')];

  // The server's own state word, never remapped. This client cannot
  // enumerate the state vocabulary -- it is set in Postgres functions -- so
  // inventing "ok"/"pending" labels would be a second vocabulary for one
  // concept, guaranteed to disagree the first time a state is added.
  if (binding.state) parts.push(style.dim(binding.state));

  if (bindingFailed(binding)) {
    // A failure is the one case with a specific, available remedy, so it is
    // named along with the operation that performs it.
    parts.push(style.danger(`failed: ${binding.failure_code}`));
  } else if (!bindingVerified(binding)) {
    // NOT reported as failure, and NOT reported as success. The binding row
    // exists and nothing has confirmed it against the provider.
    parts.push(style.warn('not verified'));
  } else {
    parts.push(style.ok('verified'));
  }

  if (binding.current_branch) parts.push(style.dim(`on ${binding.current_branch}`));
  return parts.join('  ');
}

export async function runProjects(context: Context, _args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const apiKey = await requireApiKey(context);

  write(`\n${style.bold('Projects')}  ${style.dim(context.endpoint.baseUrl)}\n\n`);

  const outcome = await fetchProjects(context.endpoint.baseUrl, apiKey);

  switch (outcome.kind) {
    case 'listed': {
      let unverified = 0;
      let failed = 0;

      const current = context.config.projectId;

      for (const project of outcome.items) {
        const name = project.name ?? style.dim('(unnamed)');
        const id = project.id ?? style.dim('(no project id)');
        // `*` marks the project THIS repository is configured to send as
        // `X-Eventium-Project-Id`. There is no server-side counterpart shown
        // beside it: a project row carries no `is_selected`, unlike a
        // workspace row, so this command does not claim to know which project
        // the service would resolve on its own.
        const marker = project.id !== undefined && current === project.id ? style.ok('* ') : '  ';
        // `status` is the project's own lifecycle word (archived projects keep
        // their row), shown verbatim for the same reason as the binding state.
        const status = project.status ? style.dim(` ${project.status}`) : '';
        write(`${marker}${style.bold(name)}${status}\n`);
        write(`    ${style.dim(id)}\n`);

        const binding = describeBinding(project, style);
        if (binding) {
          write(`    ${binding}\n`);
          if (bindingFailed(project.repository)) failed += 1;
          else if (!bindingVerified(project.repository)) unverified += 1;
        } else {
          // Said plainly and without a remedy. A project with no repository is
          // a supported state, not an incomplete setup: memory-only work needs
          // no Git repository, and prompting for one here would invent a
          // prerequisite the platform does not have.
          write(`    ${style.dim('no repository bound')}\n`);
        }
        write('\n');
      }

      if (failed > 0) {
        write(
          `  ${style.danger('!')} ${failed} repository binding${failed === 1 ? '' : 's'} failed to provision.\n` +
            style.dim(
              '    Provisioning can be retried for a project you may update:\n' +
                '      POST /api/projects/{project_id}/repository/retry\n',
            ),
        );
      }
      if (unverified > 0) {
        write(
          `  ${style.warn('!')} ${unverified} binding${unverified === 1 ? '' : 's'} ` +
            `${unverified === 1 ? 'has' : 'have'} not been verified against the provider.\n` +
            style.dim(
              '    The binding row exists; nothing has confirmed the repository behind it.\n',
            ),
        );
      }
      if (current === undefined) {
        write(
          style.dim(
            '  No project is configured, so turns are sent without a project scope and\n' +
              '  the service resolves whichever project it has selected for the account.\n' +
              '  Scope this repository with: eventium config set projectId <id>\n',
          ),
        );
      } else if (!outcome.items.some((project) => project.id === current)) {
        // Configured but absent from the list this credential can see. Two
        // different causes -- a stale id, or a project this credential cannot
        // enumerate -- so neither is presented as the explanation.
        write(
          `  ${style.warn('!')} The configured projectId is not in this list: ${current}\n` +
            style.dim(
              '    Either it no longer exists, or this credential cannot enumerate it.\n' +
                '    Turns will still send it; the gateway decides whether it is valid.\n',
            ),
        );
      } else {
        write(style.dim('  * marks the project this repository is scoped to.\n'));
      }
      write('\n');
      return 0;
    }

    case 'none':
      // NOT "you have no projects". The credential saw an empty list, which is
      // a narrower statement and the only one earned here.
      write(
        `  ${style.dim('No projects are visible to this credential.')}\n\n` +
          style.dim(
            '  That is not the same as having none: project visibility depends on the\n' +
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
      // This route is `/api/projects`, and under `/api` a 405 cannot be told
      // apart from absence — the CORS catch-all answers 405 for both, which
      // Phase 2 confirmed on 2026-12-02 with `GET /api/dev/sandbox-key` and a
      // nonexistent sibling returning IDENTICAL 405 bodies. So
      // `methodNotAllowed` declines for this family and this branch should not
      // be reachable. It still says something TRUE rather than asserting
      // unreachability, because an assertion like that rots in silence if the
      // family rule ever changes.
      write(
        `  ${style.warn(`/api/projects refused this method (HTTP ${outcome.status}).`)}\n\n` +
          style.dim(
            '  The route answered, so this is not a missing feature. Either this CLI is\n' +
              '  using the wrong verb or the published contract moved.\n\n',
          ),
      );
      return 1;

    case 'not-served':
      write(
        `  ${style.warn(`This endpoint does not serve /api/projects (HTTP ${outcome.status}).`)}\n\n` +
          style.dim(
            `  ${context.endpoint.baseUrl} may be an older deployment. Everything else in\n` +
              '  the CLI still works; only project discovery is unavailable.\n\n',
          ),
      );
      return 1;

    case 'unreachable':
      // Deliberately not a refusal. This platform's edge proxy returns
      // intermittent 502s under load, and "could not ask" must not read as
      // "was told no".
      write(
        `  ${style.warn('Could not reach the project list.')} ${style.dim(outcome.detail)}\n\n` +
          style.dim(
            `  ${outcome.attempts} attempts. This says nothing about whether you have\n` +
              '  projects or whether this credential may see them — only that the\n' +
              '  service did not answer. Try again.\n\n',
          ),
      );
      return 1;
  }
}
