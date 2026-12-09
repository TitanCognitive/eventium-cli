/**
 * The client may not claim an execution finished unless it saw it finish.
 *
 * ## The six statuses are the owner's mandate
 *
 * `running · disconnected · awaiting-approval · reconnecting · completed ·
 * failed`, and execution survival after client disconnection is a mandatory R1
 * requirement — resume-from-cursor on a NEW turn is explicitly not an
 * acceptable substitute.
 *
 * So the dangerous error is not a missing status. It is reporting `completed`
 * for work that is still running, which is easy to do today: a transport
 * disconnect currently commits a terminal `done`, so a client replaying from a
 * cursor is *correct about the bytes* and wrong about the world.
 *
 * ## The two properties worth the whole file
 *
 * **Silence is never completion.** A stream that stops without an observed
 * ending is `disconnected`.
 *
 * **A reattach handle without a `client_request_id` cannot exist.** The
 * supported reconnect is a POST of the *same* id; `store.register_request`
 * returns False for an id it holds, so that POST tails the running execution.
 * Mint a fresh id and the POST succeeds, the stream looks healthy, and the work
 * runs twice — with nothing in the response saying so.
 */

import { describe, expect, it } from 'vitest';
import { RemoteExecutionView } from '../src/execution-view.js';

const SESSION = 'se-1';
const REQUEST = 'cr-1';

function view(cursor?: string): RemoteExecutionView {
  return new RemoteExecutionView(SESSION, REQUEST, cursor);
}

describe('a handle that cannot re-dispatch', () => {
  it('refuses to exist without a client_request_id', () => {
    // THE DUPLICATE-EXECUTION GUARD. Optional would mean a caller could build a
    // view, read its handle, POST without the id, and start a second execution
    // with no error anywhere.
    expect(() => new RemoteExecutionView(SESSION, '')).toThrow(/client_request_id/);
    expect(() => new RemoteExecutionView('', REQUEST)).toThrow(/session id/);
    expect(() => new RemoteExecutionView(SESSION, '   ')).toThrow(/duplicate execution/);
  });

  it('always carries both ids plus the cursor it has reached', () => {
    const execution = view();
    expect(execution.snapshot().handle).toEqual({
      sessionId: SESSION,
      clientRequestId: REQUEST,
    });
    execution.observe({ kind: 'event', id: '7' });
    expect(execution.snapshot().handle).toEqual({
      sessionId: SESSION,
      clientRequestId: REQUEST,
      cursor: '7',
    });
  });

  it('keeps the last cursor across a disconnect, which is the point of it', () => {
    const execution = view();
    execution.observe({ kind: 'event', id: '3' });
    execution.observe({ kind: 'transport-lost' });
    expect(execution.snapshot().handle.cursor).toBe('3');
  });
});

describe('silence is never completion', () => {
  it('reports disconnected when the transport goes away', () => {
    const execution = view();
    execution.observe({ kind: 'event', id: '1' });
    execution.observe({ kind: 'transport-lost' });
    const snapshot = execution.snapshot();
    expect(snapshot.status).toBe('disconnected');
    expect(snapshot.ending).toBeUndefined();
    // AND it says the server's state is unknown, so a caller cannot render
    // this as an outcome.
    expect(snapshot.serverStateUnknown).toBe(true);
  });

  it('treats an INTERRUPTED ending as disconnected, not as an outcome', () => {
    // The survival case. `interrupted` is the server saying it stopped
    // TALKING, not that it stopped WORKING -- so it must not read as terminal.
    const execution = view();
    execution.observe({ kind: 'ended', ending: 'interrupted' });
    const snapshot = execution.snapshot();
    expect(snapshot.status).toBe('disconnected');
    expect(snapshot.ending).toBe('interrupted');
    expect(snapshot.serverStateUnknown).toBe(true);
  });

  it('cannot reach completed or failed without having OBSERVED one', () => {
    // THE CRITERION. Every non-ending observation, in sequence, and the status
    // must never become terminal.
    const execution = view();
    for (const observation of [
      { kind: 'event' as const, id: '1' },
      { kind: 'transport-lost' as const },
      { kind: 'reconnect-started' as const },
      { kind: 'reconnect-succeeded' as const },
      { kind: 'event' as const, id: '2' },
      { kind: 'approval-pending' as const, approvalKey: 'id:ap-1' },
      { kind: 'approval-resolved' as const, approvalKey: 'id:ap-1' },
    ]) {
      execution.observe(observation);
      const { status } = execution.snapshot();
      expect(status, JSON.stringify(observation)).not.toBe('completed');
      expect(status, JSON.stringify(observation)).not.toBe('failed');
    }
  });

  it('does report completed and failed when it HAS seen them', () => {
    // The inverse guard: a model that never said completed would satisfy every
    // assertion above while being useless.
    const done = view();
    done.observe({ kind: 'ended', ending: 'completed' });
    expect(done.snapshot().status).toBe('completed');
    expect(done.snapshot().serverStateUnknown).toBe(false);

    const broke = view();
    broke.observe({ kind: 'ended', ending: 'failed' });
    expect(broke.snapshot().status).toBe('failed');
  });
});

describe('cancellation is a reason, not a status', () => {
  it('carries cancelled as an ending without inventing a seventh status', () => {
    // The owner's status list has no `cancelled`, and requirement 6 asks only
    // that it be DISTINGUISHED from transport disconnection. So it rides as a
    // reason beside the status.
    const execution = view();
    execution.observe({ kind: 'ended', ending: 'cancelled' });
    const snapshot = execution.snapshot();
    expect(snapshot.ending).toBe('cancelled');
    expect(['running', 'disconnected', 'awaiting-approval', 'reconnecting']).toContain(
      snapshot.status,
    );
  });

  it('distinguishes cancelled from interrupted, which is the requirement', () => {
    const cancelled = view();
    cancelled.observe({ kind: 'ended', ending: 'cancelled' });
    const interrupted = view();
    interrupted.observe({ kind: 'ended', ending: 'interrupted' });
    expect(cancelled.snapshot().ending).not.toBe(interrupted.snapshot().ending);
  });

  it('does not treat a cancel REQUEST as a stop the client has witnessed', () => {
    // A cancel call is a request. Until the server confirms, this client has
    // not seen the execution stop -- so `cancelled` is not terminal on its own.
    const execution = view();
    execution.observe({ kind: 'ended', ending: 'cancelled' });
    expect(execution.snapshot().status).not.toBe('completed');
    expect(execution.snapshot().status).not.toBe('failed');
  });
});

describe('status precedence', () => {
  it('ranks awaiting-approval above running', () => {
    // Otherwise a developer is told "running" while the server waits on them,
    // and the two wait for each other.
    const execution = view();
    execution.observe({ kind: 'event', id: '1' });
    expect(execution.snapshot().status).toBe('running');
    execution.observe({ kind: 'approval-pending', approvalKey: 'id:ap-1' });
    expect(execution.snapshot().status).toBe('awaiting-approval');
    execution.observe({ kind: 'approval-resolved', approvalKey: 'id:ap-1' });
    expect(execution.snapshot().status).toBe('running');
  });

  it('ranks reconnecting above disconnected', () => {
    const execution = view();
    execution.observe({ kind: 'transport-lost' });
    expect(execution.snapshot().status).toBe('disconnected');
    execution.observe({ kind: 'reconnect-started' });
    expect(execution.snapshot().status).toBe('reconnecting');
    execution.observe({ kind: 'reconnect-succeeded' });
    expect(execution.snapshot().status).toBe('running');
  });

  it('lets any event clear a disconnected view, since an event IS liveness', () => {
    const execution = view();
    execution.observe({ kind: 'transport-lost' });
    execution.observe({ kind: 'event', id: '9' });
    expect(execution.snapshot().status).toBe('running');
  });

  it('tracks several pending approvals and reports them', () => {
    const execution = view();
    execution.observe({ kind: 'approval-pending', approvalKey: 'id:a' });
    execution.observe({ kind: 'approval-pending', approvalKey: 'id:b' });
    expect(execution.snapshot().pendingApprovals).toEqual(['id:a', 'id:b']);
    execution.observe({ kind: 'approval-resolved', approvalKey: 'id:a' });
    expect(execution.snapshot().pendingApprovals).toEqual(['id:b']);
    expect(execution.snapshot().status).toBe('awaiting-approval');
  });
});

describe('it names no server event, because the schema is unmeasured', () => {
  it('keeps the observation vocabulary abstract', () => {
    // Inventing event names would bake a guess into the component whose only
    // job is to be truthful. The adapter from real event names to these
    // observations waits for the schema -- three claims about /v1 have already
    // been relayed and retracted.
    const source = readSource();
    for (const invented of [
      'approval.required',
      'turn_end',
      'PI_STREAM_INTERRUPTED',
      'text_delta',
    ]) {
      expect(stripComments(source), invented).not.toContain(invented);
    }
  });
});

/** Source with comments removed, so a guard on code reads code. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
}

function readSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('node:fs').readFileSync(
    new URL('../src/execution-view.ts', import.meta.url),
    'utf8',
  ) as string;
}
