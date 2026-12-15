/**
 * Session + project setup for remote execution. Contract read from the deployed service.
 * The guards that matter: exactly-one-of project_id/create_project (refused client-side, not sent),
 * the 201 body shape, and GET /v1/projects being a BARE ARRAY (a non-array 200 is unreadable,
 * never an empty list — the wrong-envelope trap).
 */

import { describe, expect, it } from 'vitest';
import { createProject, createSession, listProjects } from '../src/remote-session.js';

const BASE = 'https://api.example.test';
const PROJECT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SESSION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function reply(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function stub(queue: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next === undefined) throw new Error('stub exhausted');
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('createSession', () => {
  it('refuses both-or-neither of project_id/create_project WITHOUT calling the server', async () => {
    const neither = stub([]);
    expect((await createSession(BASE, 'k', {}, neither.impl)).kind).toBe('invalid-request');
    expect(neither.calls).toHaveLength(0);

    const both = stub([]);
    expect((await createSession(BASE, 'k', { projectId: PROJECT, createProject: { name: 'x' } }, both.impl)).kind).toBe('invalid-request');
    expect(both.calls).toHaveLength(0);
  });

  it('sends create_project inline for the first-run path', async () => {
    const { impl, calls } = stub([reply(201, { session_id: SESSION, project_id: PROJECT, project_name: 'demo', sandbox: { status: 'deferred' }, stream_url: `/v1/sessions/${SESSION}/events` })]);
    const out = await createSession(BASE, 'k', { createProject: { name: 'demo' } }, impl);
    expect(calls[0]?.url).toBe(`${BASE}/v1/sessions`);
    expect(calls[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ create_project: { name: 'demo' } });
    expect(out).toEqual({ kind: 'created', session: { sessionId: SESSION, projectId: PROJECT, projectName: 'demo', streamUrl: `/v1/sessions/${SESSION}/events`, sandboxStatus: 'deferred' } });
  });

  it('sends project_id when supplied', async () => {
    const { impl, calls } = stub([reply(201, { session_id: SESSION, project_id: PROJECT })]);
    await createSession(BASE, 'k', { projectId: PROJECT }, impl);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ project_id: PROJECT });
  });

  it('a 201 missing the ids is unreadable, not created', async () => {
    const { impl } = stub([reply(201, { project_name: 'demo' })]);
    expect((await createSession(BASE, 'k', { projectId: PROJECT }, impl)).kind).toBe('unreadable');
  });

  it('classifies 422 and 401', async () => {
    expect((await createSession(BASE, 'k', { projectId: PROJECT }, stub([reply(422, { detail: 'bad' })]).impl)).kind).toBe('invalid-request');
    expect((await createSession(BASE, 'k', { projectId: PROJECT }, stub([reply(401, {})]).impl)).kind).toBe('unauthenticated');
  });

  it('does not retry on a network error', async () => {
    const calls: unknown[] = [];
    const impl = (async () => { calls.push(1); throw new Error('hangup'); }) as unknown as typeof fetch;
    expect((await createSession(BASE, 'k', { projectId: PROJECT }, impl)).kind).toBe('unreachable');
    expect(calls).toHaveLength(1);
  });
});

describe('listProjects — a bare array', () => {
  it('reads the bare array into rows', async () => {
    const { impl } = stub([reply(200, [{ project_id: PROJECT, name: 'demo', description: 'd' }])]);
    const out = await listProjects(BASE, 'k', impl);
    expect(out).toEqual({ kind: 'listed', projects: [{ projectId: PROJECT, name: 'demo', description: 'd' }] });
  });

  it('an empty array is none', async () => {
    expect((await listProjects(BASE, 'k', stub([reply(200, [])]).impl)).kind).toBe('none');
  });

  it('a NON-array 200 is unreadable, NOT an empty list (the wrong-envelope trap)', async () => {
    expect((await listProjects(BASE, 'k', stub([reply(200, { items: [] })]).impl)).kind).toBe('unreadable');
  });

  it('classifies 401', async () => {
    expect((await listProjects(BASE, 'k', stub([reply(401, {})]).impl)).kind).toBe('unauthenticated');
  });
});

describe('createProject', () => {
  it('refuses an empty name WITHOUT calling the server', async () => {
    const { impl, calls } = stub([]);
    expect((await createProject(BASE, 'k', { name: '   ' }, impl)).kind).toBe('invalid-request');
    expect(calls).toHaveLength(0);
  });

  it('creates and returns the row', async () => {
    const { impl, calls } = stub([reply(201, { project_id: PROJECT, name: 'demo', description: null })]);
    const out = await createProject(BASE, 'k', { name: 'demo' }, impl);
    expect(calls[0]?.url).toBe(`${BASE}/v1/projects`);
    expect(out).toEqual({ kind: 'created', project: { projectId: PROJECT, name: 'demo' } });
  });

  it('classifies 422', async () => {
    expect((await createProject(BASE, 'k', { name: 'demo' }, stub([reply(422, { detail: 'dupe' })]).impl)).kind).toBe('invalid-request');
  });
});
