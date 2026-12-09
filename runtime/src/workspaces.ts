/**
 * Remote workspace discovery — shared by the CLI and the VS Code extension.
 *
 * The fetch and the seven outcomes now live in `collections.ts`, because none
 * of that reasoning was about workspaces: it is the same for every resource
 * collection this gateway serves. What is genuinely workspace-specific is the
 * item shape and the two different notions of "current", and that is what
 * remains here.
 *
 * `WorkspaceOutcome` is kept as a named alias rather than replaced. Both
 * clients and nine existing tests import it, and a rename would have churned
 * all of them to say the same thing.
 */

import { fetchCollection, type CollectionOutcome } from './collections.js';

export interface WorkspaceItem {
  /** The value that goes in `X-Eventium-Workspace-Id`. */
  workspace_id?: string;
  /** Equal to `workspace_id` for workspace rows; the fallback if it is absent. */
  scope_id?: string;
  kind?: string;
  /** NOT `name`. */
  display_name?: string;
  role?: string;
  /**
   * The SERVER's resolved scope preference — a different notion from the
   * CLI's local `workspaceId`, and the two can disagree. Rendered separately
   * for that reason rather than merged into one "current" marker.
   */
  is_selected?: boolean;
  available?: boolean;
}

/** The id a row contributes, however the server spelled it. */
export function workspaceIdOf(item: WorkspaceItem): string | undefined {
  return item.workspace_id ?? item.scope_id;
}

export type WorkspaceOutcome = CollectionOutcome<WorkspaceItem>;

export async function fetchWorkspaces(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkspaceOutcome> {
  return fetchCollection<WorkspaceItem>(baseUrl, apiKey, '/api/workspaces', fetchImpl);
}
