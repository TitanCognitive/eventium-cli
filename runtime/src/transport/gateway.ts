/**
 * `EventiumGatewayTransport` — the governed inference path.
 *
 * Speaks EV-GW-1 (the gateway contract document): the client declares its
 * local tools, the server returns text or `tool_use` requests, the client runs
 * the tools locally and submits `tool_result` blocks on the next turn. All
 * inference stays behind Eventium's quota, entitlement, tenant-isolation and
 * audit boundary; the client never holds a provider key.
 *
 * Retry policy is deliberately narrow. A shared edge proxy in front of this
 * platform can return intermittent 502s, so a single failure is
 * not a verdict and connection errors and 5xx are retried with jittered
 * backoff. But 401/403/422 are not retried into a lockout, and
 * `PROVIDER_CREDITS_EXHAUSTED` — which arrives as a 503 — is permanent, because
 * funding the provider is an account-holder action and retrying would report a provider
 * outage instead of the real blocker.
 */

import { authorizationHeaders } from './credentials.js';
import { VERSION } from '../version.js';
import { resolveBaseUrl } from '../config.js';
import {
  EventiumRuntimeError,
  backoffMs,
  isRetryableConnectionError,
  normaliseGatewayError,
  parseRetryAfter,
} from '../errors.js';
import type {
  ModelDescriptor,
  ModelTransport,
  StopReason,
  TransportEvent,
  TurnRequest,
  CallerAllowance,
} from '../types.js';
import { readSSE } from './sse.js';
import { SequenceTracker, describeGaps, isPresentable, readDurability } from './sequence.js';

export const TURN_PATH = '/api/dev/agent/turn';
export const MODELS_PATH = '/api/dev/agent/models';

/**
 * The allowance block as the client trusts it: numbers that are numbers, a
 * null daily limit kept as null, anything malformed dropped. Null when the
 * block is absent or not an object.
 */
export function readAllowance(value: unknown): CallerAllowance | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const count = (key: string): number | undefined => {
    const raw = source[key];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  };
  const allowance: CallerAllowance = {};
  const used = count('tokens_used_today');
  if (used !== undefined) allowance.tokens_used_today = used;
  if (source.tokens_limit_today === null) allowance.tokens_limit_today = null;
  else {
    const limit = count('tokens_limit_today');
    if (limit !== undefined) allowance.tokens_limit_today = limit;
  }
  if (typeof source.window_resets_at === 'string' && !Number.isNaN(Date.parse(source.window_resets_at))) {
    allowance.window_resets_at = source.window_resets_at;
  }
  const concurrency = count('concurrency_limit');
  if (concurrency !== undefined) allowance.concurrency_limit = concurrency;
  const inFlight = count('concurrency_in_flight');
  if (inFlight !== undefined) allowance.concurrency_in_flight = inFlight;
  return Object.keys(allowance).length === 0 ? null : allowance;
}

export interface GatewayTransportOptions {
  /**
   * Developer API key, presented as `X-Api-Key`.
   *
   * NOT as `Authorization: Bearer`, which production refuses as a kind
   * regardless of the value. See `./credentials.ts` for the measurement.
   */
  apiKey: string;
  /**
   * Where to send it. Resolved through {@link resolveBaseUrl}, so production
   * is a default rather than a literal with an exemption, plaintext HTTP is
   * refused off loopback, and loopback HTTP needs an explicit opt-in.
   */
  baseUrl?: string;
  /** Permit `http://` to a loopback host. Never inferred. */
  allowInsecureLoopback?: boolean;
  /** Environment to read `EVENTIUM_BASE_URL` from. Injected for tests. */
  env?: Record<string, string | undefined>;
  /** Scopes quota accounting and audit to a workspace. */
  workspaceId?: string;
  /**
   * Selects the project scope, sent as `X-Eventium-Project-Id`.
   *
   * A SELECTOR, NOT A GRANT. The service resolves authorization from the
   * caller's own workspace and project memberships on every request,
   * so supplying this cannot reach a
   * project the credential does not hold. Sending an id you lack is
   * refused, not honoured.
   */
  projectId?: string;
  maxRetries?: number;
  /** Milliseconds without any byte from the server before giving up on a turn. */
  idleTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Called for every request with what the gateway answered.
   *
   * Exists so a client can produce its own record of what it sent and what
   * came back -- including the gateway's `X-Request-Id`. That matters when the
   * server's own evidence is incomplete: the API-key authorization gate logs
   * its WOULD-DENY lines for undescribed operations and unscoped keys at INFO,
   * which the service discards, so during an enforcement rollout the client is
   * the only party that still has them.
   */
  onRequest?: (trace: RequestTrace) => void;
  /** Injected for deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  userAgent?: string;
}

/** What one request to the gateway did. Never carries a credential. */
export interface RequestTrace {
  method: string;
  path: string;
  status: number;
  ok: boolean;
  requestId?: string;
  /** The authorization gate's `reason`, when it refused. */
  reason?: string;
  code?: string;
  durationMs: number;
}

/**
 * A server-supplied token, only if it is shaped like one.
 *
 * WHY THIS BOUNDS WHAT A SERVER CAN WRITE TO A DEVELOPER'S DISK. `reason` and
 * `code` are copied out of a response body into the request trace, and the
 * trace is appended to a file. So an absolute claim that no credential is ever
 * written has to hold for text this client does not author — if a gateway ever
 * echoed a key into an error field, copying it verbatim would persist it.
 *
 * Found by a test that planted a credential in a reflected `reason` and failed.
 * The property was asserted in a comment and nothing checked it, which is why
 * the comment had been true-by-luck rather than true-by-construction.
 *
 * TWO CHECKS, because the shape alone is not the guarantee. The first version
 * was the pattern only, with a comment claiming it "admits no credential this
 * platform issues, since keys are longer than 64 characters". **That had not
 * been measured**, and the test disproved it immediately: the planted
 * credential is 36 characters of `[A-Za-z0-9_]` and sails through. A key is
 * token-shaped — that is what a key looks like — so a shape filter cannot
 * separate one from a gate reason.
 *
 * So the real check is identity, not shape: the transport HOLDS the credential
 * it sent, so it can refuse to record any value containing it. That covers the
 * realistic threat exactly — a server echoing back the key you presented —
 * and it does not depend on guessing a format.
 *
 * `[A-Za-z0-9_.:-]{1,64}` stays as the second check, doing the job it is
 * actually good at: keeping arbitrary server prose out of a file on a
 * developer's disk. It admits every real value
 * (`capability_not_in_key_scopes`, `outside_published_contract`,
 * `CAPABILITY_DENIED`, `HTTP_429`) and rejects rather than truncates, since a
 * truncated credential is still a credential prefix.
 *
 * The honest scope of the resulting claim is therefore **"no credential this
 * client holds is written"**, not "no credential is written". A secret
 * belonging to someone else, appearing in a response body in token shape, is
 * not something this client can recognise — and saying so is better than a
 * stronger sentence nothing enforces, which is what was here before.
 *
 * Mirrors the server, which bounds
 * the same kind of value on its side — the idiom is already this platform's.
 */
const TRACE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Below this, a substring match is coincidence rather than evidence.
 *
 * NOT a claim about key format. It is about the false-positive rate of
 * `includes`: with the credential `'k'`, every value containing the letter k
 * is "a credential leak", and the first version of this function silently
 * dropped `capability_not_in_key_scopes` for exactly that reason. Losing a
 * gate reason is the failure the trace exists to prevent, so a filter that
 * destroys evidence to protect a one-character secret has the trade backwards.
 *
 * Equality is still checked at any length, so a short credential returned
 * verbatim is still refused; only the substring arm is gated.
 */
const MIN_SUBSTRING_SECRET = 16;

export function safeTraceToken(value: unknown, credential?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!TRACE_TOKEN.test(trimmed)) return undefined;

  // Identity before shape-conformance: a credential IS token-shaped.
  const secret = credential?.trim();
  if (secret !== undefined && secret !== '') {
    if (trimmed === secret) return undefined;
    if (secret.length >= MIN_SUBSTRING_SECRET && trimmed.includes(secret)) return undefined;
  }
  return trimmed;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;

export class EventiumGatewayTransport implements ModelTransport {
  readonly id = 'eventium-gateway';
  readonly description: string;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  /** The origin this transport is bound to; a credential is keyed on it. */
  readonly origin: string;
  readonly isProduction: boolean;
  private readonly workspaceId?: string;
  private readonly projectId?: string;
  private readonly maxRetries: number;
  private readonly idleTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly userAgent: string;
  private readonly onRequest?: (trace: RequestTrace) => void;

  constructor(options: GatewayTransportOptions) {
    if (!options.apiKey || options.apiKey.trim() === '') {
      throw new EventiumRuntimeError('A developer API key is required to reach the Eventium gateway.', {
        code: 'UNAUTHENTICATED',
      });
    }
    this.apiKey = options.apiKey;

    const endpoint = resolveBaseUrl({
      ...(options.baseUrl === undefined ? {} : { explicit: options.baseUrl }),
      ...(options.env === undefined ? {} : { env: options.env }),
      allowInsecureLoopback: options.allowInsecureLoopback === true,
    });
    this.baseUrl = endpoint.baseUrl;
    this.origin = endpoint.origin;
    this.isProduction = endpoint.isProduction;

    this.workspaceId = options.workspaceId;
    this.projectId = options.projectId;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    // Derived, not spelled out. This was `'eventium-agent-runtime/0.1.0'`
    // -- a hardcoded fallback, the same shape as three fixed
    // earlier, and missed by that fix's scan because the version is
    // EMBEDDED in a longer string rather than being the whole literal.
    this.userAgent = options.userAgent ?? `eventium-agent-runtime/${VERSION}`;
    this.onRequest = options.onRequest;
    this.description = `Eventium governed gateway at ${this.baseUrl}`;
  }

  async listModels(signal?: AbortSignal): Promise<ModelDescriptor[]> {
    const response = await this.request(MODELS_PATH, { method: 'GET' }, signal);
    const body = (await response.json()) as { models?: unknown };
    if (!Array.isArray(body.models)) {
      throw new EventiumRuntimeError('The gateway returned no model list.', {
        code: 'INVALID_RESPONSE',
      });
    }
    return body.models as ModelDescriptor[];
  }

  /**
   * The caller's allowance from the model list, or null.
   *
   * Never throws: this informs sizing and display, and a failed read must
   * leave the caller on its defaults rather than fail the work it informs.
   */
  async allowance(signal?: AbortSignal): Promise<CallerAllowance | null> {
    try {
      const response = await this.request(MODELS_PATH, { method: 'GET' }, signal);
      const body = (await response.json()) as { allowance?: unknown };
      return readAllowance(body.allowance);
    } catch {
      return null;
    }
  }

  async *turn(request: TurnRequest, signal?: AbortSignal): AsyncIterable<TransportEvent> {
    let attempt = 0;

    /**
     * ONE KEY PER LOGICAL TURN, REUSED ACROSS ITS RETRIES.
     *
     * ## The defect this closes, which costs money
     *
     * This loop retries a turn whenever `delivered` is false. The gateway
     * reserves the billing lease **before the provider is called**, so a turn
     * can be CHARGED while delivering ZERO events -- the provider ran, tokens
     * were spent, and the stream failed before the first event reached us.
     * `delivered === false` is therefore strictly weaker than "not charged",
     * and without a key the server cannot tell a replay from a new turn. It
     * reserves a second lease and charges again, silently.
     *
     * The protection already existed on both sides and was wired to nothing:
     * the field was plumbed through `TurnRequest` and the header was sent
     * `if (request.idempotencyKey)` -- which no caller ever set.
     *
     * ## What the server does with it, measured in the handler
     *
     * The gateway's turn handler claims the key BEFORE reserving the
     * lease, "so a refused replay cannot consume quota on its way to being
     * refused". Reusing a key for a turn that was charged returns
     * `409 IDEMPOTENCY_KEY_REUSED`; reusing one for a turn that produced
     * nothing is explicitly allowed. That is exactly the shape this loop
     * needs: an uncharged retry proceeds, a charged one is refused loudly
     * instead of being paid for twice.
     *
     * ## And what it is NOT
     *
     * It is a duplicate-charge guard, not a reconnect. It does not return the
     * earlier turn's result, so it does not satisfy "reconnect to the same
     * ongoing execution" -- a mechanism that resembles the one a requirement
     * needs is not that mechanism.
     *
     * ## THE SEMANTICS ARE PER-ROUTE, so do not generalise this habit
     *
     * Measured on the same API: `POST /api/files/upload` replays
     * an Idempotency-Key by returning the ORIGINAL response body and status,
     * while this route refuses with 409. One header, one API, two
     * incompatible meanings -- and the published contract documents the
     * parameter without saying what reuse does on either.
     *
     * This client does not call the upload route today. If it ever does,
     * minting a key there is still right, but the handling is NOT the same:
     * a replay succeeds and must be read as the first result rather than as
     * fresh work. Copying this block without checking the route would be
     * assuming a contract from a sibling endpoint.
     *
     * Minted here rather than per attempt, and only when the caller supplied
     * none, so an explicit key keeps its meaning.
     */
    const idempotencyKey = request.idempotencyKey ?? randomKey();

    for (;;) {
      // A turn is only safe to retry before any event has been delivered.
      // Once the model has started emitting text or a tool call, replaying the
      // request would duplicate work the caller has already acted on.
      let delivered = false;

      try {
        const response = await this.request(
          TURN_PATH,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
              'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify(toWire(request)),
          },
          signal,
        );

        if (!response.body) {
          throw new EventiumRuntimeError('The gateway returned an empty response body.', {
            code: 'INVALID_RESPONSE',
            retryable: true,
          });
        }

        for await (const event of this.decodeStream(
          response.body,
          signal,
          response.headers.get('content-type') ?? undefined,
        )) {
          delivered = true;
          yield event;
        }
        return;
      } catch (error) {
        if (delivered) throw error;

        const retryable = isRetryable(error);
        if (!retryable || attempt >= this.maxRetries) throw error;

        const explicit = error instanceof EventiumRuntimeError ? error.retryAfterMs : undefined;
        // A stated Retry-After is honoured, but never below half a second: a
        // `Retry-After: 0` would otherwise spend every retry in one instant.
        const delay = explicit !== undefined ? Math.max(explicit, 500) : backoffMs(attempt, 500, 15_000, this.random);
        attempt += 1;
        const details =
          error instanceof EventiumRuntimeError && error.details !== null && typeof error.details === 'object'
            ? (error.details as Record<string, unknown>)
            : {};
        yield {
          type: 'retry',
          attempt,
          delayMs: delay,
          reason: describe(error),
          ...(error instanceof EventiumRuntimeError && error.code ? { code: error.code } : {}),
          ...(typeof details.window === 'string' ? { window: details.window } : {}),
        };
        await this.sleep(delay, signal);
      }
    }
  }

  /**
   * The wire format is not what this client parses.
   *
   * Raised when BYTES ARRIVED but no SSE message was decoded from any of them.
   * That combination has exactly one cause worth reporting -- the body is not
   * event-stream framed -- and without it the two failure paths lie:
   *
   *   server closes  -> "closed the stream without ending the turn", which
   *                     reads as a truncated turn rather than a format error
   *   server holds   -> three minutes of silence, then "a stalled connection,
   *                     not a failed turn", which names the wrong cause
   *                     entirely: bytes were delivered and discarded
   *
   * Measured 2026-11-28 against a stub serving NDJSON to this SSE parser: the
   * close case errored at 3.5s with the truncation message, and the hold-open
   * case produced TOTAL SILENCE until the 180s idle timeout. The silence is the
   * dangerous one.
   *
   * TWO RETRACTIONS, recorded because this comment asserted both: that the
   * /v1 session API emits NDJSON, and that
   * /v1 turns run with `X-Eventium-Disconnect-Policy: continue-background`.
   * Neither holds: the NDJSON replay serves /api/chat/stream, and the
   * proxy's forwarded-header list does not carry that header at
   * all, so it cannot reach a /v1 client even if Apex sets it. The endpoint this
   * client actually calls sends `text/event-stream`, corroborated from source
   * and by 12 parsed production turns.
   *
   * The guard is therefore DEFENSIVE, not a fix for a known live mismatch, and
   * it is kept for reasons that survive both retractions: the /v1 streaming
   * content-types are undeclared by design (the API forwards Apex's value), and
   * the messages it replaces were wrong about the CAUSE whatever the format.
   *
   * Deliberately NOT a content-type allowlist. A strict check would risk
   * refusing a production content-type this client has never observed, and the
   * condition that actually matters is "nothing parsed", which is measurable
   * here without assuming anything about the server.
   */
  private formatMismatch(contentType: string | undefined, bytes: number): EventiumRuntimeError {
    const seen = contentType === undefined || contentType === '' ? 'none sent' : contentType;
    return new EventiumRuntimeError(
      `The gateway sent ${bytes} bytes that contained no event-stream messages. ` +
        `Content-Type was: ${seen}. This client parses text/event-stream; a ` +
        'newline-delimited JSON body is read as zero events rather than failing, ' +
        'so this is a wire-format mismatch and not a stalled or truncated turn.',
      { code: 'STREAM_FORMAT_MISMATCH', retryable: false },
    );
  }

  private async *decodeStream(
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    contentType?: string,
  ): AsyncGenerator<TransportEvent> {
    // Shared with the idle timeout so BOTH failure paths can tell "nothing was
    // sent" from "nothing we could parse was sent".
    const seen = { bytes: 0, messages: 0 };
    const guarded = this.withIdleTimeout(body, signal, seen, contentType);
    let sawTerminal = false;
    const sequence = new SequenceTracker();

    for await (const message of readSSE(guarded, signal)) {
      seen.messages += 1;
      if (message.data === '' || message.data === '[DONE]') continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(message.data);
      } catch {
        // A malformed frame is a server fault, not a reason to abandon the
        // turn: report it and keep reading.
        yield {
          type: 'error',
          code: 'MALFORMED_EVENT',
          message: `The gateway sent an event that is not JSON: ${message.data.slice(0, 200)}`,
          retryable: false,
        };
        continue;
      }

      // Offered BEFORE normalisation, because a frame this client does not
      // recognise still occupies a sequence number. Counting only known event
      // types would report a gap every time the server added one.
      const gap = sequence.observe(parsed);
      if (gap !== null) {
        yield {
          type: 'error',
          code: 'STREAM_GAP',
          message:
            `${gap.missing} stream event${gap.missing === 1 ? '' : 's'} never arrived ` +
            `(#${gap.after} was followed by #${gap.got}). Content is missing from this turn.`,
          // Retryable: a turn with a hole in it is not a turn that failed on
          // its merits, and the edge proxy drops frames on this platform.
          retryable: true,
        };
      }

      const event = normaliseEvent(parsed, message.event);
      if (!event) continue;

      // Telemetry is observability, not content. Withheld only when the
      // server says so explicitly — an unclassified event passes, because
      // withholding on a guess would silently lose a model's output.
      //
      // This used to add "and EV-GW-1 sends no durability today". It does
      // now: the DEPLOYED server was measured and
      // found the content events labelled `replayable`, with `usage` and
      // `error` labelled `audit`. The decision above is unchanged; its
      // premise had expired, which is how a correct line survives into a
      // context where it is wrong.
      //
      // `error` being `audit` matters here: `isPresentable` withholds only
      // `telemetry`, so an error still reaches the developer. Had `audit`
      // been withheld, an error would be counted terminal below and then
      // dropped — ending the turn while showing nothing.
      //
      // `turn_end` and `error` are still counted as terminal first: a
      // terminal event labelled telemetry would otherwise end the stream
      // AND be dropped, turning a finished turn into INCOMPLETE_STREAM.
      if (event.type === 'turn_end' || event.type === 'error') sawTerminal = true;
      if (!isPresentable(readDurability(parsed))) continue;

      yield event;
    }

    // A gap before a `turn_end` is still an incomplete turn, even though the
    // turn ended: the end arrived, the middle did not. Reported separately
    // from INCOMPLETE_STREAM because the remedies differ — a truncated stream
    // may be resumable, a holed one has to be re-run.
    const report = sequence.report();
    if (report.state === 'inconsistent') {
      yield {
        type: 'error',
        code: 'STREAM_UNVERIFIABLE',
        message: describeGaps(report) ?? 'The stream could not be checked for completeness.',
        retryable: false,
      };
    }

    // A stream that ends without `turn_end` is a truncated turn, not a
    // finished one. Letting it pass would make a dropped connection
    // indistinguishable from a model that simply had nothing more to say —
    // the agent loop would conclude the task was complete and stop. Signal it
    // as retryable so a turn that delivered nothing yet is re-sent.
    if (!sawTerminal) {
      // Bytes arrived and none of them parsed: a format mismatch, not a
      // truncated turn. Reported before the truncation message because the
      // truncation message is true of the SYMPTOM and wrong about the CAUSE.
      if (seen.messages === 0 && seen.bytes > 0) throw this.formatMismatch(contentType, seen.bytes);
      throw new EventiumRuntimeError(
        'The gateway closed the stream without ending the turn. The turn is incomplete, ' +
          'not finished; its result must not be treated as the model’s final answer.',
        { code: 'INCOMPLETE_STREAM', retryable: true },
      );
    }
  }

  /**
   * Wrap the body so a stalled stream fails instead of hanging forever. The
   * gateway sends heartbeat comments; silence beyond the idle window means the
   * connection died without a FIN, which does happen through this edge proxy.
   */
  private withIdleTimeout(
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    seen?: { bytes: number; messages: number },
    contentType?: string,
  ): ReadableStream<Uint8Array> {
    const idleMs = this.idleTimeoutMs;
    const reader = body.getReader();
    const mismatch = (bytes: number): EventiumRuntimeError =>
      this.formatMismatch(contentType, bytes);

    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        let timer: NodeJS.Timeout | undefined;
        try {
          const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              // Bytes delivered but nothing parsed means the format is wrong,
              // not the connection. Saying "stalled" here would send someone to
              // look at the network for three minutes.
              if (seen !== undefined && seen.messages === 0 && seen.bytes > 0) {
                reject(mismatch(seen.bytes));
                return;
              }
              reject(
                new EventiumRuntimeError(
                  `The gateway sent nothing for ${idleMs} ms; the stream was abandoned. ` +
                    'This is a stalled connection, not a failed turn.',
                  { code: 'UPSTREAM_TIMEOUT', retryable: true },
                ),
              );
            }, idleMs);
          });

          const { done, value } = await Promise.race([reader.read(), timeout]);
          if (done) {
            controller.close();
            return;
          }
          if (seen !== undefined) seen.bytes += value.byteLength;
          controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    });
  }

  private async request(
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      ...authorizationHeaders(this.apiKey, 'api-key'),
      'User-Agent': this.userAgent,
      ...(this.workspaceId ? { 'X-Eventium-Workspace-Id': this.workspaceId } : {}),
      // Omitted entirely when unset rather than sent blank: with no header
      // the service resolves the account's own selected project, which is
      // the behaviour these clients had before they could carry one.
      ...(this.projectId ? { 'X-Eventium-Project-Id': this.projectId } : {}),
      ...((init.headers as Record<string, string>) ?? {}),
    };

    const startedAt = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers, signal });
    } catch (error) {
      this.trace({
        method: init.method ?? 'GET',
        path,
        status: 0,
        ok: false,
        code: 'CONNECTION_FAILED',
        durationMs: Date.now() - startedAt,
      });
      // A caller's cancellation is theirs, not a transport fault.
      if (isAbort(error)) throw error;

      // Wrap every other fetch failure with the endpoint, because `fetch`
      // reports "fetch failed" and buries the reason in `cause` — which tells
      // a user who mistyped a base URL nothing at all. Whether it is worth
      // retrying is a separate question, answered by the classifier: a refused
      // or reset socket is transient, a malformed URL is not.
      const retryable = isRetryableConnectionError(error);
      throw new EventiumRuntimeError(
        `Could not reach the Eventium gateway at ${this.baseUrl}${path}: ${describeCause(error)}`,
        { code: retryable ? 'CONNECTION_FAILED' : 'REQUEST_FAILED', retryable, cause: error },
      );
    }

    if (response.ok) {
      this.trace({
        method: init.method ?? 'GET',
        path,
        status: response.status,
        ok: true,
        ...(response.headers.get('x-request-id')
          ? { requestId: response.headers.get('x-request-id')! }
          : {}),
        durationMs: Date.now() - startedAt,
      });
      return response;
    }

    const failure = await this.undeployedOrFailure(response, path, init.method ?? 'GET');
    const details = failure.details as { reason?: unknown } | undefined;
    const reason = safeTraceToken(details?.reason, this.apiKey);
    this.trace({
      method: init.method ?? 'GET',
      path,
      status: response.status,
      ok: false,
      ...(failure.requestId ? { requestId: failure.requestId } : {}),
      ...(reason === undefined ? {} : { reason }),
      ...(() => {
        const code = safeTraceToken(failure.code, this.apiKey);
        return code === undefined ? {} : { code };
      })(),
      durationMs: Date.now() - startedAt,
    });
    throw failure;
  }

  /**
   * A 405 on an agent route means the gateway is not served here.
   *
   * This API answers 405 for a path it does not have: a CORS catch-all
   * registers every `/api` path for OPTIONS, so a request fails METHOD
   * matching rather than PATH matching. Measured against production -- a
   * registered POST route answers 401, while an invented path and both agent
   * routes all answer 405.
   *
   * Reporting "the method is not allowed" is therefore true and useless: the
   * method is correct, and nothing the developer changes about their request
   * will help. `doctor` already knew this; the transport
   * did not, so a turn failed with a message that pointed nowhere.
   *
   * Deliberately limited to the two agent routes. A 405 elsewhere may really
   * be a wrong method, and claiming otherwise would trade one misleading
   * message for another.
   */
  private async undeployedOrFailure(
    response: Response,
    path: string,
    method: string,
  ): Promise<EventiumRuntimeError> {
    if (response.status === 405 && (path === TURN_PATH || path === MODELS_PATH)) {
      return new EventiumRuntimeError(
        `${this.baseUrl} does not serve the Eventium agent gateway, so this turn ` +
          'cannot run. The request was correct; the endpoint has no handler for it.',
        {
          code: 'GATEWAY_NOT_DEPLOYED',
          status: 405,
          // Not retryable: nothing about retrying deploys a service.
          retryable: false,
          retryableStated: false,
          details: { path, method },
          ...(response.headers.get('x-request-id')
            ? { requestId: response.headers.get('x-request-id')! }
            : {}),
        },
      );
    }
    return this.errorFromResponse(response);
  }

  /** Report a request, never failing the request because reporting failed. */
  private trace(entry: RequestTrace): void {
    if (!this.onRequest) return;
    try {
      this.onRequest(entry);
    } catch {
      /* an observer must not break the thing it observes */
    }
  }

  /**
   * Read a failure in whichever dialect the gateway answered in.
   *
   * The gateway speaks four shapes — the documented envelope, the credential
   * layer's flat string, the framework's own, and no readable body at all —
   * and only the first states whether the failure is worth retrying. See
   * {@link normaliseGatewayError}.
   */
  private async errorFromResponse(response: Response): Promise<EventiumRuntimeError> {
    const requestId = response.headers.get('x-request-id') ?? undefined;
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));

    let text = '';
    try {
      text = await response.text();
    } catch {
      /* body already consumed or the connection dropped */
    }

    let payload: unknown = null;
    if (text.trim() !== '') {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }

    return normaliseGatewayError({
      status: response.status,
      payload,
      fallbackText: payload === null ? text : undefined,
      ...(requestId === undefined ? {} : { requestId }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
}

function toWire(request: TurnRequest): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    model: request.model,
    messages: request.messages,
    tools: request.tools,
    client: request.client,
  };
  if (request.system !== undefined) wire.system = request.system;
  if (request.tool_choice !== undefined) wire.tool_choice = request.tool_choice;
  if (request.max_output_tokens !== undefined) wire.max_output_tokens = request.max_output_tokens;
  if (request.untrusted_context !== undefined && request.untrusted_context.length > 0) {
    wire.untrusted_context = request.untrusted_context;
  }
  return wire;
}

/**
 * Map a wire event onto {@link TransportEvent}.
 *
 * Unknown types are dropped rather than crashing the turn: the gateway deploys
 * continuously and a client that falls over on a new event type would turn a
 * server release into an outage for every installed CLI.
 */
function normaliseEvent(raw: unknown, sseEvent?: string): TransportEvent | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const type = String(record.type ?? sseEvent ?? '');

  switch (type) {
    case 'turn_start':
      return {
        type: 'turn_start',
        turn_id: String(record.turn_id ?? ''),
        model: String(record.model ?? ''),
        provider: record.provider === undefined ? undefined : String(record.provider),
      };
    case 'text_delta':
      return { type: 'text_delta', text: String(record.text ?? '') };
    case 'tool_use_start':
      return { type: 'tool_use_start', id: String(record.id ?? ''), name: String(record.name ?? '') };
    case 'tool_use_delta':
      return {
        type: 'tool_use_delta',
        id: String(record.id ?? ''),
        partial_json: String(record.partial_json ?? ''),
      };
    case 'tool_use_end':
      return {
        type: 'tool_use_end',
        id: String(record.id ?? ''),
        name: String(record.name ?? ''),
        input:
          record.input !== null && typeof record.input === 'object'
            ? (record.input as Record<string, unknown>)
            : {},
      };
    case 'usage': {
      const usage = (record.usage ?? record) as Record<string, unknown>;
      return {
        type: 'usage',
        usage: {
          input_tokens: Number(usage.input_tokens ?? 0),
          output_tokens: Number(usage.output_tokens ?? 0),
        },
      };
    }
    case 'turn_end':
      return {
        type: 'turn_end',
        stop_reason: normaliseStopReason(record.stop_reason),
        turn_id: record.turn_id === undefined ? undefined : String(record.turn_id),
      };
    case 'error':
      return {
        type: 'error',
        code: String(record.code ?? 'GATEWAY_ERROR'),
        message: String(record.message ?? 'The gateway reported an error.'),
        retryable: Boolean(record.retryable),
        ...(typeof record.request_id === 'string' ? { requestId: record.request_id } : {}),
        ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      };
    default:
      return null;
  }
}

function normaliseStopReason(value: unknown): StopReason {
  const text = String(value ?? 'end_turn');
  if (text === 'tool_use' || text === 'max_tokens' || text === 'stop_sequence') return text;
  return 'end_turn';
}


/**
 * A fresh idempotency key.
 *
 * `crypto.randomUUID` is present on every runtime this package supports. The
 * fallback exists because a key that collides is worse than no key at all --
 * it would make an unrelated turn look like a replay and refuse it -- so the
 * fallback stays random rather than becoming a counter.
 */
function randomKey(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();
  return `ev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof EventiumRuntimeError) return error.retryable;
  return isRetryableConnectionError(error);
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isAbort(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name: unknown }).name === 'AbortError'
  );
}

/**
 * The outermost message plus the first underlying cause that explains it.
 * `fetch` throws `TypeError: fetch failed` and puts the real reason — "bad
 * port", `ECONNREFUSED`, a TLS failure — one level down.
 */
function describeCause(error: unknown): string {
  const outer = describe(error);
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause === undefined || cause === null) return outer;
  const inner = describe(cause);
  return inner === '' || inner === outer ? outer : `${outer} (${inner})`;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new EventiumRuntimeError('Cancelled while backing off.', { code: 'CANCELLED' }));
      },
      { once: true },
    );
  });
}
