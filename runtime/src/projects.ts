/**
 * Project discovery, and the repository binding a project may carry.
 *
 * WHY THIS EXISTS. Selecting a project is step 4 of the unified onboarding
 * sequence, and a repository binding is step 6. Both were reachable from the
 * browser surfaces and from neither client — so a developer working in the
 * CLI or the extension could not see which project they were about to work
 * in, nor whether its repository had actually been provisioned.
 *
 * FIELD NAMES READ FROM THE SERVER, NOT GUESSED. Every name below is taken
 * from the server's own public projections:
 *
 *   - `PUBLIC_RESOURCE_FIELDS['project']`   `unified_chat/resources.py:282`
 *   - `PUBLIC_REPOSITORY_BINDING_FIELDS`    `unified_chat/resources.py:403`
 *   - the binding is attached as `repository` by `_public_resource`
 *     (`resources.py:2088`), from an internal `_repository` row
 *
 * This is not caution for its own sake. The workspace list, written first,
 * guessed `id` and `name` — and the workspace route sends `workspace_id` and
 * `display_name`, so every row would have rendered as "(no id) (unnamed)".
 * The tests passed, because the fixtures were written from the same guess as
 * the parser. **Projects genuinely do use `id` and `name`**, so the two
 * collections disagree, and guessing consistently would have been wrong in
 * one direction or the other whichever way I guessed.
 *
 * A FIELD ABSENT FROM THE ROW IS OMITTED, NOT NULL. The projection is
 * `{key: row.get(key) for key in fields if key in row}` — note `if key in
 * row`. So every field here is optional, and an absent one carries no
 * meaning beyond "the server did not send it".
 */

import { fetchCollection, type CollectionOutcome } from './collections.js';

/**
 * A project's repository binding, as the server's allowlist publishes it.
 *
 * NO CREDENTIAL FIELD EXISTS HERE, and that is deliberate server-side: the
 * binding is projected through a hand-curated allowlist rather than returned
 * as a row, so a migration token or provider credential on the underlying
 * record cannot reach a client. Worth stating because the onboarding
 * requirements forbid credentials in client output, and the protection is
 * structural rather than something this client has to remember.
 */
export interface RepositoryBinding {
  id?: string;
  project_id?: string;
  provider?: string;
  repository_owner?: string;
  repository_name?: string;
  web_url?: string;
  clone_url?: string;
  default_branch?: string;
  current_branch?: string;
  head_commit_sha?: string;
  /**
   * The server's own state word, rendered VERBATIM and never mapped into a
   * vocabulary of this client's invention.
   *
   * The values are set by Postgres functions
   * (`claim_/complete_/fail_project_repository_provision_v1`), not in the
   * application source, so this client cannot enumerate them honestly. A
   * local "ok | pending | failed" mapping would be a second vocabulary for
   * one concept, and the two would disagree the first time a state was added.
   */
  state?: string;
  /** Present when provisioning failed. Absence is not success — see below. */
  failure_code?: string;
  version?: number;
  /** When the binding was last checked against the provider. */
  last_verified_at?: string;
}

/**
 * One project, as `PUBLIC_RESOURCE_FIELDS['project']` publishes it.
 *
 * `id` and `name` — unlike the workspace list.
 */
export interface ProjectItem {
  id?: string;
  owner_user_id?: string;
  workspace_id?: string;
  name?: string;
  description?: string;
  status?: string;
  version?: number;
  created_at?: string;
  updated_at?: string;
  /** Present only when the project has a binding at all. */
  repository?: RepositoryBinding;
}

export type ProjectOutcome = CollectionOutcome<ProjectItem>;

/**
 * True when the binding reports a failure.
 *
 * Keyed on `failure_code` rather than on `state`, because `failure_code` is
 * self-describing and allowlisted while the state vocabulary is not knowable
 * from here. Deliberately NOT the inverse of "healthy": a binding with no
 * `failure_code` may still be mid-provision, so this answers one question
 * only.
 */
export function bindingFailed(binding: RepositoryBinding | undefined): boolean {
  return typeof binding?.failure_code === 'string' && binding.failure_code.trim() !== '';
}

/**
 * True only when the server has affirmatively reported a verification time.
 *
 * The onboarding requirement is that success is not displayed before the
 * repository has been verified, so this is written to answer that question
 * and no other. An absent `last_verified_at` returns false — "not stated" and
 * "stated as not verified" both mean this client has no verification to show,
 * which is the honest reading and the one that cannot overclaim.
 */
export function bindingVerified(binding: RepositoryBinding | undefined): boolean {
  return typeof binding?.last_verified_at === 'string' && binding.last_verified_at.trim() !== '';
}

/** `owner/name` when both are present, else whichever is. */
export function repositorySlug(binding: RepositoryBinding | undefined): string | undefined {
  if (!binding) return undefined;
  const owner = binding.repository_owner?.trim();
  const name = binding.repository_name?.trim();
  if (owner && name) return `${owner}/${name}`;
  return name || owner || undefined;
}

export async function fetchProjects(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProjectOutcome> {
  return fetchCollection<ProjectItem>(baseUrl, apiKey, '/api/projects', fetchImpl);
}
