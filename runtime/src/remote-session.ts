/**
 * Session + project setup for remote execution.
 *
 * `POST /v1/sessions` (create a session, optionally creating its project inline — the first-run
 * path, no prior binding needed), `POST /v1/projects`, and `GET /v1/projects` (the `--project`
 * resolver: list, match name|id, fail with the available names rather than a bare 404).
 *
 * Host (verified first-hand 2026-12-11): these POST/GET to the CLI's RESOLVED endpoint
 * (`api.eventium.ai`) = the API backend, which registers
 * `/v1/sessions` and `/v1/projects` in its proxy route table
 * and FORWARDS them to Apex — NOT to Apex directly. The Apex-side contract below was read
 * from the Apex implementation
 * — a source read, NOT a wire probe (this note previously said "live-probed", which was
 * false); UNMEASURED on the wire. These creates perform NO server-side idempotency enforcement
 * (two independent Apex-source reads; the handlers access no `Idempotency-Key`). Two facts worth
 * keeping: `POST /v1/sessions` needs EITHER `project_id` XOR `create_project` (422 if neither), and
 * its `sandbox.status` is `"deferred"` — no runtime is provisioned at creation, so the call is
 * cheap. `GET /v1/projects` returns a BARE ARRAY (not an `items` envelope), so it is read with
 * `Array.isArray`, and a non-array 200 is `unreadable`, never an empty list.
 */

import {
  COLLECTION_ATTEMPTS,
  classifyRefusal,
  refusalDetail,
  type CollectionOutcome,
} from './collections.js';
import { authorizationHeaders } from './transport/credentials.js';

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

type Refusal = Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' }>;

export interface CreatedSession {
  readonly sessionId: string;
  readonly projectId: string;
  readonly projectName?: string;
  /** The replay path the recovery commands use: `/v1/sessions/<id>/events`. */
  readonly streamUrl?: string;
  /** "deferred" at creation — no sandbox provisioned yet. */
  readonly sandboxStatus?: string;
}

export type CreateSessionOutcome =
  | { kind: 'created'; session: CreatedSession }
  /** 422 — neither `project_id` nor `create_project`, or a bad shape. A client bug, not a refusal. */
  | { kind: 'invalid-request'; detail: string }
  /** A 201 whose body this client could not read. NOT folded into a refusal. */
  | { kind: 'unreadable'; detail: string }
  | Refusal;

export interface SessionSpec {
  /** Supply an existing project... */
  readonly projectId?: string;
  /** ...or create one inline (first-run; no prior binding). Exactly one of the two. */
  readonly createProject?: { readonly name: string };
}

/**
 * Create a session. SINGLE attempt, no retry: with `create_project` a retry would create a second
 * project, so a start is non-idempotent and a drop is recovered by the caller rather than replayed.
 */
export async function createSession(
  baseUrl: string,
  apiKey: string,
  spec: SessionSpec,
  fetchImpl: typeof fetch = fetch,
): Promise<CreateSessionOutcome> {
  const hasProject = typeof spec.projectId === 'string' && spec.projectId.trim() !== '';
  const hasCreate = spec.createProject !== undefined && spec.createProject.name.trim() !== '';
  // Refused here rather than sent: the server answers both-or-neither with a 422 that reads like a
  // validation complaint, and this is a caller bug we can name precisely.
  if (hasProject === hasCreate) {
    return {
      kind: 'invalid-request',
      detail: 'exactly one of project_id or create_project is required (POST /v1/sessions answers 422 otherwise)',
    };
  }

  const body = hasProject
    ? { project_id: spec.projectId!.trim() }
    : { create_project: { name: spec.createProject!.name.trim() } };

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { ...authorizationHeaders(apiKey, 'api-key'), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error), attempts: 1 };
  }

  if (response.ok) {
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      data = undefined;
    }
    const o = obj(data);
    const sessionId = str(o.session_id);
    const projectId = str(o.project_id);
    if (sessionId === undefined || projectId === undefined) {
      return { kind: 'unreadable', detail: 'the 201 did not carry both session_id and project_id' };
    }
    const sandbox = obj(o.sandbox);
    return {
      kind: 'created',
      session: {
        sessionId,
        projectId,
        ...(str(o.project_name) === undefined ? {} : { projectName: str(o.project_name) }),
        ...(str(o.stream_url) === undefined ? {} : { streamUrl: str(o.stream_url) }),
        ...(str(sandbox.status) === undefined ? {} : { sandboxStatus: str(sandbox.status) }),
      },
    };
  }

  const detail = await refusalDetail(response);
  if (response.status === 422) return { kind: 'invalid-request', detail };
  const refusal = classifyRefusal(response.status, detail, '/v1/sessions');
  if (refusal !== undefined) return refusal;
  return { kind: 'unreachable', detail: detail || `HTTP ${response.status}`, attempts: 1 };
}

export interface ProjectRow {
  readonly projectId: string;
  readonly name?: string;
  readonly description?: string;
}

export type ListProjectsOutcome =
  | { kind: 'listed'; projects: readonly ProjectRow[] }
  | { kind: 'none' }
  | { kind: 'unreadable'; detail: string }
  | Refusal;

/** GET the principal's projects. A GET, so it keeps the shared retry budget. Bare-array body. */
export async function listProjects(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ListProjectsOutcome> {
  let last = '';
  for (let attempt = 1; attempt <= COLLECTION_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/v1/projects`, {
        headers: { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' },
      });
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      if (attempt === COLLECTION_ATTEMPTS) return { kind: 'unreachable', detail: last, attempts: attempt };
      continue;
    }

    if (response.ok) {
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      if (!Array.isArray(body)) {
        return {
          kind: 'unreadable',
          detail: 'GET /v1/projects returned a non-array body; this route is a bare array, so this is an unrecognised shape, NOT an empty list',
        };
      }
      const projects: ProjectRow[] = [];
      for (const row of body) {
        const o = obj(row);
        const id = str(o.project_id);
        if (id !== undefined) {
          projects.push({
            projectId: id,
            ...(str(o.name) === undefined ? {} : { name: str(o.name) }),
            ...(str(o.description) === undefined ? {} : { description: str(o.description) }),
          });
        }
      }
      return projects.length === 0 ? { kind: 'none' } : { kind: 'listed', projects };
    }

    const detail = await refusalDetail(response);
    const refusal = classifyRefusal(response.status, detail, '/v1/projects');
    if (refusal !== undefined) return refusal;
    last = detail || `HTTP ${response.status}`;
    if (attempt === COLLECTION_ATTEMPTS) return { kind: 'unreachable', detail: last, attempts: attempt };
  }
  return { kind: 'unreachable', detail: last, attempts: COLLECTION_ATTEMPTS };
}

export type CreateProjectOutcome =
  | { kind: 'created'; project: ProjectRow }
  | { kind: 'invalid-request'; detail: string }
  | { kind: 'unreadable'; detail: string }
  | Refusal;

/** Create a project explicitly. SINGLE attempt (non-idempotent without a supplied project_id). */
export async function createProject(
  baseUrl: string,
  apiKey: string,
  spec: { readonly name: string; readonly description?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<CreateProjectOutcome> {
  if (spec.name.trim() === '') {
    return { kind: 'invalid-request', detail: 'a project name is required (1..200 chars)' };
  }
  const body = {
    name: spec.name.trim(),
    ...(spec.description === undefined ? {} : { description: spec.description }),
  };

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/v1/projects`, {
      method: 'POST',
      headers: { ...authorizationHeaders(apiKey, 'api-key'), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error), attempts: 1 };
  }

  if (response.ok) {
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      data = undefined;
    }
    const o = obj(data);
    const id = str(o.project_id);
    if (id === undefined) return { kind: 'unreadable', detail: 'the 201 did not carry project_id' };
    return {
      kind: 'created',
      project: {
        projectId: id,
        ...(str(o.name) === undefined ? {} : { name: str(o.name) }),
        ...(str(o.description) === undefined ? {} : { description: str(o.description) }),
      },
    };
  }

  const detail = await refusalDetail(response);
  if (response.status === 422) return { kind: 'invalid-request', detail };
  const refusal = classifyRefusal(response.status, detail, '/v1/projects');
  if (refusal !== undefined) return refusal;
  return { kind: 'unreachable', detail: detail || `HTTP ${response.status}`, attempts: 1 };
}
