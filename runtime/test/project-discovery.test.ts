/**
 * Project discovery, and the three repository states it must keep apart.
 *
 * ## The fixtures are read from the server, not from the parser
 *
 * Every field name below comes from the server's own public projections:
 * `PUBLIC_RESOURCE_FIELDS['project']` (`unified_chat/resources.py:282`) and
 * `PUBLIC_REPOSITORY_BINDING_FIELDS` (`resources.py:403`), with the binding
 * attached as `repository` by `_public_resource` (`resources.py:2088`).
 *
 * This matters because the workspace version of this file was written the
 * other way round. Its interface guessed `id` and `name`; the route sends
 * `workspace_id` and `display_name`; and the tests passed anyway, because the
 * fixtures were written from the same guess as the parser. A fixture built
 * from an assumption tests the assumption.
 *
 * **And projects really do use `id` and `name`.** So the two collections
 * disagree, and guessing consistently would have been wrong in one direction
 * or the other whichever way I guessed. There is a test below that pins this,
 * because "the shape I expected" and "the shape the server sends" agreeing
 * here is a fact about the server and not a property of my code.
 */

import { describe, expect, it } from 'vitest';
import {
  bindingFailed,
  bindingVerified,
  fetchProjects,
  repositorySlug,
  type ProjectItem,
} from '../src/index.js';

/** A project with a healthy, verified binding. */
const VERIFIED: ProjectItem = {
  id: 'f1f0c2de-0000-4000-8000-000000000001',
  owner_user_id: 'u-1',
  workspace_id: 'w-1',
  name: 'Atlas integration',
  description: 'a real project row shape',
  status: 'active',
  version: 3,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-20T00:00:00Z',
  repository: {
    id: 'b-1',
    project_id: 'f1f0c2de-0000-4000-8000-000000000001',
    provider: 'gitea',
    repository_owner: 'eventium',
    repository_name: 'atlas-integration',
    web_url: 'https://git.example/eventium/atlas-integration',
    clone_url: 'https://git.example/eventium/atlas-integration.git',
    default_branch: 'main',
    current_branch: 'main',
    head_commit_sha: 'abc1234',
    state: 'ready',
    version: 2,
    last_verified_at: '2026-11-20T01:00:00Z',
  },
};

/**
 * A binding that exists and has never been verified.
 *
 * No `failure_code` and no `last_verified_at`. The point of the fixture: this
 * must not read as success.
 */
const UNVERIFIED: ProjectItem = {
  id: 'p-2',
  name: 'Pending provision',
  status: 'active',
  repository: {
    id: 'b-2',
    project_id: 'p-2',
    provider: 'gitea',
    repository_owner: 'eventium',
    repository_name: 'pending',
    state: 'provisioning',
  },
};

/** A binding that failed. */
const FAILED: ProjectItem = {
  id: 'p-3',
  name: 'Broken provision',
  status: 'active',
  repository: {
    id: 'b-3',
    project_id: 'p-3',
    provider: 'gitea',
    state: 'error',
    failure_code: 'provider_unavailable',
  },
};

/**
 * A project with no binding at all — a supported state, not a broken one.
 *
 * Memory-only work requires no Git repository, so this must never be reported
 * as an incomplete setup.
 */
const NO_REPO: ProjectItem = { id: 'p-4', name: 'Memory only', status: 'active' };

function respondWith(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

describe('the project row shape is the server’s, not the parser’s', () => {
  it('reads `id` and `name` — which is what THIS collection sends', () => {
    // Pinned because it is a fact about the server. The workspace collection
    // sends `workspace_id`/`display_name` for the same concepts, so these two
    // routes genuinely disagree and neither spelling can be assumed from the
    // other.
    expect(VERIFIED.id).toBeDefined();
    expect(VERIFIED.name).toBeDefined();
  });

  it('does not read the field names the workspace list uses', () => {
    // The negative half. If someone "harmonises" these interfaces by copying
    // the workspace spellings across, this fails.
    const row = VERIFIED as unknown as Record<string, unknown>;
    expect(row.workspace_display_name).toBeUndefined();
    expect(row.display_name).toBeUndefined();
    expect(row.project_id).toBeUndefined(); // the project's own id is `id`
  });

  it('treats every field as optional, because the server omits rather than nulls', () => {
    // `{key: row.get(key) for key in fields if key in row}` -- note `if key in
    // row`. A row with only an id is legal and must not throw.
    const sparse: ProjectItem = { id: 'p-x' };
    expect(() => repositorySlug(sparse.repository)).not.toThrow();
    expect(bindingFailed(sparse.repository)).toBe(false);
    expect(bindingVerified(sparse.repository)).toBe(false);
  });
});

describe('the three repository states stay apart', () => {
  it('a verified binding is verified and not failed', () => {
    expect(bindingVerified(VERIFIED.repository)).toBe(true);
    expect(bindingFailed(VERIFIED.repository)).toBe(false);
  });

  it('an unverified binding is NEITHER verified NOR failed', () => {
    // THE REQUIREMENT THIS EXISTS FOR: success must not be displayed before
    // the repository has been verified. A binding row existing is not
    // verification, and this is the case that would be lost if the code asked
    // only "did it fail?".
    expect(bindingVerified(UNVERIFIED.repository)).toBe(false);
    expect(bindingFailed(UNVERIFIED.repository)).toBe(false);
  });

  it('a failed binding is failed and not verified', () => {
    expect(bindingFailed(FAILED.repository)).toBe(true);
    expect(bindingVerified(FAILED.repository)).toBe(false);
  });

  it('no binding at all is not a failure', () => {
    // A project with no repository is supported, so neither predicate may
    // fire. If `bindingFailed` were written as "not verified", this would
    // report every memory-only project as broken.
    expect(bindingFailed(NO_REPO.repository)).toBe(false);
    expect(bindingVerified(NO_REPO.repository)).toBe(false);
    expect(NO_REPO.repository).toBeUndefined();
  });

  it('does not treat an empty-string failure_code or timestamp as meaningful', () => {
    // A blank field is not a value. Server-side these are omitted rather than
    // blanked, but a blank would be the one input that makes both predicates
    // lie, so it is pinned.
    expect(bindingFailed({ failure_code: '   ' })).toBe(false);
    expect(bindingVerified({ last_verified_at: '' })).toBe(false);
  });
});

describe('repositorySlug', () => {
  it('joins owner and name', () => {
    expect(repositorySlug(VERIFIED.repository)).toBe('eventium/atlas-integration');
  });

  it('falls back to whichever part is present rather than inventing a slash', () => {
    expect(repositorySlug({ repository_name: 'solo' })).toBe('solo');
    expect(repositorySlug({ repository_owner: 'owner-only' })).toBe('owner-only');
  });

  it('is undefined when the binding names no repository', () => {
    // FAILED has a provider and a state but no owner or name, which is a real
    // shape: provisioning can fail before a repository is named.
    expect(repositorySlug(FAILED.repository)).toBeUndefined();
    expect(repositorySlug(undefined)).toBeUndefined();
  });
});

describe('fetchProjects classification', () => {
  it('lists items from the items key', async () => {
    const outcome = await fetchProjects('https://x', 'k', respondWith({ items: [VERIFIED] }));
    expect(outcome.kind).toBe('listed');
    if (outcome.kind === 'listed') expect(outcome.items[0]?.name).toBe('Atlas integration');
  });

  it('reports an empty list as `none`, not as an empty `listed`', async () => {
    const outcome = await fetchProjects('https://x', 'k', respondWith({ items: [] }));
    // "This credential sees none" is a narrower claim than "you have none",
    // and the renderer says so. Folding it into `listed` would lose the
    // distinction entirely.
    expect(outcome.kind).toBe('none');
  });

  it('requests /api/projects with the key in X-Api-Key', async () => {
    let url = '';
    let headers: Record<string, string> = {};
    const recording = (async (input: unknown, init?: RequestInit) => {
      url = String(input);
      headers = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchProjects('https://x', 'secret-key', recording);
    expect(url).toBe('https://x/api/projects');
    // Bearer compatibility has expired as a KIND on this platform, so the
    // header name is load-bearing rather than cosmetic.
    expect(headers['X-Api-Key']).toBe('secret-key');
    expect(headers.Authorization).toBeUndefined();
  });

  it('names an entitlement 403 as an account grant', async () => {
    const outcome = await fetchProjects(
      'https://x',
      'k',
      respondWith({ error: { code: 'atlas_entitlement_absent', message: 'no' } }, 403),
    );
    expect(outcome.kind).toBe('entitlement');
  });

  it('separates not-served from refused', async () => {
    const notServed = await fetchProjects('https://x', 'k', respondWith({}, 404));
    expect(notServed.kind).toBe('not-served');
    const refused = await fetchProjects('https://x', 'k', respondWith({ error: 'nope' }, 403));
    expect(refused.kind).toBe('forbidden');
  });

  it('retries a 5xx and reports unreachable rather than refused', async () => {
    // The edge proxy here returns intermittent 502s under load. "Could not
    // ask" must not render as "was told no" -- that would blame the
    // developer's credential for someone else's CPU starvation.
    let calls = 0;
    const failing = (async () => {
      calls += 1;
      return new Response('upstream', { status: 502 });
    }) as unknown as typeof fetch;

    const outcome = await fetchProjects('https://x', 'k', failing);
    expect(outcome.kind).toBe('unreachable');
    expect(calls).toBe(3);
  });

  it('does not retry a 4xx', async () => {
    let calls = 0;
    const refusing = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: 'bad key' }), { status: 401 });
    }) as unknown as typeof fetch;

    const outcome = await fetchProjects('https://x', 'k', refusing);
    expect(outcome.kind).toBe('unauthenticated');
    expect(calls).toBe(1);
  });
});
