/**
 * Client-side request evidence.
 *
 * Off unless `EVENTIUM_TRACE` names a file. When it is on, every request the
 * gateway transport makes is appended as one JSON object per line: method,
 * path, status, the gateway's `X-Request-Id`, and — when the API-key
 * authorization gate refuses — its `reason`.
 *
 * It exists for the staged enforcement rollout. The migration grants the
 * Developer API scope to exactly the keys observed using it during a
 * WOULD-DENY window, with request ids as the justification, so the quality of
 * that migration is the quality of this evidence. A client that can hand back
 * the ids it actually saw turns an enumeration of what we think callers do
 * into a measurement of what they did.
 *
 * It is also just useful: "which call failed, and what is the id I quote?" is
 * the first question in any support thread.
 *
 * **No credential this client holds is written**, and the scope of that
 * sentence is deliberate. The trace carries no headers and no bodies, and
 * `RequestTrace` is a fixed set of named scalars with no field that could hold
 * either.
 *
 * Two fields — `reason` and `code` — are nonetheless copied out of a response
 * body, so the guarantee has to hold for text this client does not author.
 * `safeTraceToken` (`runtime/src/transport/gateway.ts`) enforces it: it
 * refuses any value containing the credential that was presented, and
 * additionally requires `[A-Za-z0-9_.:-]{1,64}` so arbitrary server prose
 * cannot reach a file on a developer's disk.
 *
 * **This comment previously said "No credential is ever written … pinned by a
 * test in the runtime", and there was no such test.** The property was true by
 * luck rather than by construction, and the citation stopped the next reader
 * from checking — it stopped me, until I grepped for the test and found one
 * file, about argument parsing. It is now pinned by
 * `runtime/test/trace-carries-no-credential.test.ts`, which plants a
 * distinctive credential and searches the serialised trace for it, including
 * on the arm where a server reflects it back. That arm **failed** when first
 * written, which is how the gap above was found.
 *
 * The claim is also narrower than it was, on purpose. A secret belonging to
 * someone else, arriving in a response body in token shape, is not something
 * this client can recognise. Saying so is better than a stronger sentence
 * nothing enforces.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import type { RequestTrace } from '@eventium/agent-runtime';

export const TRACE_ENV = 'EVENTIUM_TRACE';

/**
 * A tracer, or `undefined` when tracing is off.
 *
 * Appends synchronously. A process that exits mid-run — which is the common
 * case for `exec`, and the case where the evidence matters most — must not
 * lose the last lines to a buffer nobody flushed.
 */
export function requestTracer(
  env: NodeJS.ProcessEnv = process.env,
): ((trace: RequestTrace) => void) | undefined {
  const target = env[TRACE_ENV]?.trim();
  if (!target) return undefined;

  let ready = false;

  return (trace: RequestTrace): void => {
    try {
      if (!ready) {
        mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
        ready = true;
      }
      appendFileSync(
        path.resolve(target),
        `${JSON.stringify({ ts: new Date().toISOString(), ...trace })}\n`,
        'utf8',
      );
    } catch {
      // Tracing must never fail the command it is observing. A developer
      // running with a bad trace path should still get their answer.
    }
  };
}
