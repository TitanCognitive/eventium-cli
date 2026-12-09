/**
 * Which model to use when the developer has not named one.
 *
 * ## The defect this replaces
 *
 * Both clients hardcoded `claude-opus-5` as the fallback — the VS Code
 * extension at `controller.ts`, the CLI as `DEFAULT_MODEL` — while the
 * extension's own setting said **"Leave empty for the gateway's default."**
 * The documented contract and the implementation disagreed, and the
 * implementation won silently.
 *
 * The owner found it the way these are always found: the platform has a Gemini
 * provider configured, they sent "hello", and the panel reported
 * `model: claude-opus-5`. A client that substitutes a model from a different
 * vendor than the one the platform is configured for is not choosing a
 * default, it is overriding one.
 *
 * ## Why an unflagged list is an error rather than a guess
 *
 * "Use the first available" would have been a one-line fallback and a smaller
 * version of the same defect: an arbitrary pick presented as a decision. The
 * three cases are genuinely different —
 *
 *   - exactly one available model: unambiguous, use it;
 *   - several, one flagged `default`: the platform has stated a preference;
 *   - several, none flagged: the platform has NOT stated one, and the only
 *     honest move is to say so and name the choices.
 *
 * The third case is the one a guess would hide. It is also actionable, which
 * is what separates a useful error from an obstruction.
 */

import { EventiumRuntimeError } from './errors.js';
import type { ModelDescriptor, ModelTransport } from './types.js';

/**
 * The model the gateway says to use, or an error explaining the choice.
 *
 * Never returns an unavailable model: a descriptor carries `available` and an
 * `unavailable_reason`, and picking one the gateway has already said it cannot
 * serve produces a failure at turn time with no connection to this decision.
 *
 * **Kept after the server promised it was unnecessary.** Phase 2's `5c9b510`
 * puts the `default` flag only on a runnable model and publishes that as a
 * contract guarantee — "you may select it without checking". The check stays:
 * a client that trusts a server flag unconditionally is one server bug from
 * an outage, and this is the specific flag that already had that bug. Two
 * implementations disagreeing is what caught it.
 *
 * It is also not deployed yet, so production emits the old shape today — but
 * that is the smaller reason, and it expires.
 */
export async function resolveDefaultModel(
  transport: ModelTransport,
  signal?: AbortSignal,
): Promise<ModelDescriptor> {
  const models = await transport.listModels(signal);
  const available = models.filter((model) => model.available);

  if (available.length === 0) {
    const reasons = models
      .map((model) => `${model.id}: ${model.unavailable_reason ?? 'unavailable'}`)
      .join('; ');
    throw new EventiumRuntimeError(
      models.length === 0
        ? 'The gateway reported no models at all, so there is nothing to run a turn with.'
        : `The gateway reports no available model. ${reasons}`,
      { code: 'NO_MODEL_AVAILABLE' },
    );
  }

  const flagged = available.filter((model) => model.default === true);
  if (flagged.length === 1) return flagged[0]!;

  // More than one claiming to be the default is a server-side contradiction,
  // and picking one would paper over it. Named rather than resolved.
  if (flagged.length > 1) {
    throw new EventiumRuntimeError(
      `The gateway flagged ${flagged.length} models as the default (${flagged
        .map((model) => model.id)
        .join(', ')}). Choose one explicitly until that is resolved.`,
      { code: 'AMBIGUOUS_DEFAULT_MODEL' },
    );
  }

  if (available.length === 1) return available[0]!;

  throw new EventiumRuntimeError(
    'The gateway did not say which model is the default, and several are available: ' +
      `${available.map((model) => model.id).join(', ')}. ` +
      'Choose one rather than having a client pick for you.',
    { code: 'NO_DEFAULT_MODEL' },
  );
}

/**
 * The id the gateway named as default, for display only.
 *
 * Returns `null` rather than throwing, because a picker listing models should
 * mark the default where there is one and simply not mark anything where there
 * is not. The decision path above is the one that must be loud.
 */
export function defaultModelId(models: readonly ModelDescriptor[]): string | null {
  const flagged = models.filter((model) => model.available && model.default === true);
  return flagged.length === 1 ? flagged[0]!.id : null;
}
