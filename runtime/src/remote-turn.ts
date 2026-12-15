/**
 * Remote execution START — `POST /v1/chat/stream`, then consume the Apex event stream.
 *
 * This is the half of the remote-execution requirement that was not yet built:
 * running a turn ON Apex (its workspace) rather than the local runtime over worktrees. The
 * recovery/management half (approvals, cancel, events, reattach) already exists and is keyed on
 * the SAME caller-minted `client_request_id` this function sends — so start composes with it.
 *
 * Host (verified first-hand 2026-12-11): this POSTs `/v1/chat/stream` to the CLI's RESOLVED
 * endpoint (`api.eventium.ai` by default), i.e. the API backend,
 * NOT Apex directly. The API backend registers `/v1/chat/stream`
 * (and `/v1/sessions`, `/v1/projects`, …) in its proxy route table and
 * FORWARDS them to Apex under its own service credential. It validates `client_request_id` as a UUID
 * and passes it through to Apex as the request id. So the
 * id the client mints is the execution identity across BOTH services, and the stream the client
 * consumes is Apex's, forwarded through the proxy. The Apex-side event grammar below was read from
 * the Apex implementation —
 * a source read, NOT a wire probe (this note previously said "live-probed", which was false);
 * UNMEASURED on the wire. Three framing traps a correct-looking client would hit silently:
 *
 *  1. The SSE `event:` line is ALWAYS the literal `eventium` — it never carries the name. The
 *     real discriminator is `data.type`. A client that dispatches on `message.event` sees one
 *     constant for every event and routes nothing. We dispatch on the decoded `data.type`.
 *  2. The schema field serializes under the alias `schema` (`data.schema == "eventium.stream.v1"`),
 *     not `schema_name`. We do not gate on it, so this only matters if someone adds a check.
 *  3. `data.payload.type` is a DIFFERENT field from `data.type` — `pi.agent.completed` carries an
 *     inner `payload.type == "agent_end"`. We dispatch on the top-level `type` only.
 *
 * `request_id` is top-level on every event and equals `client_request_id`, so recovery never needs
 * it parsed out of a payload. An Apex failure lands a terminal PAIR (`error` then `done`); a
 * transport drop lands no terminal event at all — so "no `done`" means the transport dropped, NOT
 * that the run vanished, and the caller should reattach on the id rather than treat it as failed.
 */

import { classifyRefusal, refusalDetail, type CollectionOutcome } from './collections.js';
import { authorizationHeaders } from './transport/credentials.js';
import { readSSE } from './transport/sse.js';

export type WorkflowMode = 'chat' | 'engineer';
export type ApprovalPolicy = 'ask' | 'always';

export interface RemoteTurnRequest {
  readonly projectId: string;
  readonly sessionId: string;
  readonly message: string;
  /** Caller-minted UUID. The id the recovery commands take; mint it BEFORE calling. */
  readonly clientRequestId: string;
  /** Default "chat". "engineer" ALSO requires the `artifact_execution` plan capability. */
  readonly workflowMode?: WorkflowMode;
  /** Default "ask". A non-interactive caller must abort on `approval.required`, not wait. */
  readonly approvalPolicy?: ApprovalPolicy;
  /** Up to 20 attachment UUIDs. */
  readonly attachments?: readonly string[];
  readonly approvalId?: string;
}

/** One decoded stream event. Field names are this client's; wire names are mapped in. */
export type RemoteTurnEvent =
  | {
      type: 'request-accepted';
      sequence: number;
      requestId?: string;
      /** NOT the authoritative grounding signal — use atlas-evidence/atlas-no-evidence. */
      atlasRecall?: string;
      ungroundedReasons?: readonly string[];
    }
  | { type: 'atlas-evidence'; evidence: readonly { evidenceId?: string; content?: string }[] }
  | { type: 'atlas-no-evidence'; message?: string }
  | { type: 'agent-started' }
  | { type: 'response-delta'; delta: string }
  | {
      type: 'approval-required';
      approvalId?: string;
      requestId?: string;
      sessionId?: string;
      kind?: string;
      title?: string;
      status?: string;
    }
  | { type: 'agent-completed'; result?: unknown; willRetry?: boolean }
  | { type: 'done' }
  | { type: 'error'; code?: string; message?: string; retryable?: boolean }
  /**
   * A lifecycle TERMINAL precursor (`pi.agent.invalid` / `pi.agent.failed`). It is NOT the error
   * itself: the authoritative `error` (carrying the real code and `retryable`) and then `done`
   * always follow. The renderer should stop rendering deltas, keep reading, and take the exit
   * disposition from the `error` event — never synthesise one here.
   */
  | { type: 'agent-terminal'; reason: string }
  /** An event this client does not recognise. Forward-compatible: surfaced, never dropped. */
  | { type: 'unknown'; rawType: string; payload: unknown };

export type RemoteTurnStart =
  | { kind: 'streaming'; clientRequestId: string; events: AsyncGenerator<RemoteTurnEvent> }
  /** 422 — the request this client built was rejected (e.g. message too long, bad UUID). */
  | { kind: 'invalid-request'; detail: string }
  /** 200 with no readable body stream — cannot happen against Apex, guarded anyway. */
  | { kind: 'stream-unavailable'; detail: string }
  | Exclude<CollectionOutcome<never>, { kind: 'listed' } | { kind: 'none' }>;

const PATH = '/v1/chat/stream';

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Map one decoded envelope to a typed event. Exported so the stream parsing is unit-testable
 * without a live socket. Dispatches on `data.type` (trap 1) and reads only the top-level `type`
 * (trap 3); an unrecognised type is surfaced as `unknown`, never silently dropped.
 */
export function mapStreamEvent(envelope: unknown): RemoteTurnEvent {
  const e = obj(envelope);
  const kind = str(e.type);
  const payload = obj(e.payload);
  switch (kind) {
    case 'request.accepted': {
      const reasons = Array.isArray(payload.ungrounded_reasons)
        ? payload.ungrounded_reasons.filter((r): r is string => typeof r === 'string')
        : undefined;
      return {
        type: 'request-accepted',
        sequence: typeof e.sequence === 'number' ? e.sequence : 0,
        ...(str(e.request_id) === undefined ? {} : { requestId: str(e.request_id) }),
        ...(str(payload.atlas_recall) === undefined ? {} : { atlasRecall: str(payload.atlas_recall) }),
        ...(reasons === undefined ? {} : { ungroundedReasons: reasons }),
      };
    }
    case 'atlas.evidence': {
      const list = Array.isArray(payload.evidence) ? payload.evidence : [];
      return {
        type: 'atlas-evidence',
        evidence: list.map((item) => {
          const o = obj(item);
          return {
            ...(str(o.evidence_id) === undefined ? {} : { evidenceId: str(o.evidence_id) }),
            ...(str(o.content) === undefined ? {} : { content: str(o.content) }),
          };
        }),
      };
    }
    case 'atlas.no_evidence':
      return { type: 'atlas-no-evidence', ...(str(payload.message) === undefined ? {} : { message: str(payload.message) }) };
    case 'pi.agent.started':
      return { type: 'agent-started' };
    case 'response.delta':
      // payload.delta, a string — NOT text/content (both plausible, both empty). The producer
      // fails a non-string delta closed to `pi.agent.invalid` (below) rather than sending one
      // here, so a blank delta means genuinely-no-output, never a malformed event.
      return { type: 'response-delta', delta: typeof payload.delta === 'string' ? payload.delta : '' };
    case 'approval.required':
      return {
        type: 'approval-required',
        ...(str(payload.approval_id) === undefined ? {} : { approvalId: str(payload.approval_id) }),
        ...(str(payload.request_id) === undefined ? {} : { requestId: str(payload.request_id) }),
        ...(str(payload.session_id) === undefined ? {} : { sessionId: str(payload.session_id) }),
        ...(str(payload.kind) === undefined ? {} : { kind: str(payload.kind) }),
        ...(str(payload.title) === undefined ? {} : { title: str(payload.title) }),
        ...(str(payload.status) === undefined ? {} : { status: str(payload.status) }),
      };
    case 'pi.agent.completed':
      return {
        type: 'agent-completed',
        ...('result' in payload ? { result: payload.result } : {}),
        ...(typeof payload.willRetry === 'boolean' ? { willRetry: payload.willRetry } : {}),
      };
    case 'done':
      return { type: 'done' };
    case 'pi.agent.invalid':
    case 'pi.agent.failed':
      // A lifecycle TERMINAL precursor, NOT a substitute for the error+done pair:
      // the authoritative `error` (e.g. code EMPTY_AGENT_RESPONSE, retryable false)
      // and then `done` always follow. So this means "a terminal error is coming" — the renderer
      // stops rendering deltas, keeps reading, and takes its exit disposition from the `error`
      // event. Synthesising a code/retryable here would report less than the server sent AND
      // hard-code a retry disposition the server is deliberately choosing fail-closed (its own
      // comment: the error is emitted before the abort can prove the runtime reusable, so the
      // request must not be made replayable retroactively).
      return { type: 'agent-terminal', reason: kind };
    case 'error':
      return {
        type: 'error',
        ...(str(payload.code) === undefined ? {} : { code: str(payload.code) }),
        ...(str(payload.message) === undefined ? {} : { message: str(payload.message) }),
        ...(typeof payload.retryable === 'boolean' ? { retryable: payload.retryable } : {}),
      };
    default:
      return { type: 'unknown', rawType: kind ?? '(absent)', payload: e.payload };
  }
}

/**
 * POST a turn to Apex and return either a refusal or the live event stream.
 *
 * SINGLE attempt, deliberately NO retry loop: a start is non-idempotent, so replaying it on a
 * network error could launch a second execution. On a drop the caller recovers on
 * `clientRequestId` instead of re-POSTing — which is the entire point of the caller minting it.
 *
 * `atlas_context` is never sent: it is the API's own recall output and a cross-project value is
 * refused 403 ATLAS_SCOPE_MISMATCH.
 */
export async function startRemoteExecution(
  baseUrl: string,
  apiKey: string,
  request: RemoteTurnRequest,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RemoteTurnStart> {
  const body = {
    project_id: request.projectId,
    session_id: request.sessionId,
    message: request.message,
    client_request_id: request.clientRequestId,
    workflow_mode: request.workflowMode ?? 'chat',
    approval_policy: request.approvalPolicy ?? 'ask',
    ...(request.approvalId === undefined ? {} : { approval_id: request.approvalId }),
    ...(request.attachments && request.attachments.length > 0 ? { attachments: request.attachments } : {}),
  };

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${PATH}`, {
      method: 'POST',
      headers: {
        ...authorizationHeaders(apiKey, 'api-key'),
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    return { kind: 'unreachable', detail: error instanceof Error ? error.message : String(error), attempts: 1 };
  }

  if (!response.ok) {
    const detail = await refusalDetail(response);
    // 422 is this client's request being wrong (bad field, over-long message), not a refusal of
    // the credential; named separately so a developer does not go hunting their key.
    if (response.status === 422) return { kind: 'invalid-request', detail };
    const refusal = classifyRefusal(response.status, detail, PATH);
    if (refusal !== undefined) return refusal;
    // A 5xx on a start is not safely retryable here; surface it rather than relaunch.
    return { kind: 'unreachable', detail: detail || `HTTP ${response.status}`, attempts: 1 };
  }

  if (response.body === null) {
    return { kind: 'stream-unavailable', detail: 'the server returned 200 without a readable event stream' };
  }

  const stream = response.body;
  async function* events(): AsyncGenerator<RemoteTurnEvent> {
    for await (const message of readSSE(stream, signal)) {
      if (message.data === '' || message.data === '[DONE]') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.data);
      } catch {
        // A non-JSON frame is surfaced as an error event rather than dropped: a client that
        // silently skips a frame it cannot read is how a turn's result goes missing.
        yield { type: 'error', message: `non-JSON stream frame: ${message.data.slice(0, 200)}` };
        continue;
      }
      yield mapStreamEvent(parsed);
    }
  }

  return { kind: 'streaming', clientRequestId: request.clientRequestId, events: events() };
}
