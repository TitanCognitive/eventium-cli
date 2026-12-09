/**
 * The client does not pick a model vendor.
 *
 * ## The report
 *
 * The owner sent "hello" to a platform with a Gemini provider configured and
 * the panel answered `model: claude-opus-5`. Traced: hardcoded in two places —
 * `controller.ts` as `config.model || 'claude-opus-5'` and the CLI as
 * `DEFAULT_MODEL` — while the extension's own setting read **"Leave empty for
 * the gateway's default."** Not persisted, not returned by the gateway. The
 * documented contract and the implementation disagreed and nothing compared
 * them.
 *
 * ## Why "first available" is not the fix
 *
 * It is the same defect one step quieter: an arbitrary pick presented as a
 * decision. These tests pin the three outcomes as genuinely different —
 * unambiguous, stated, and unstated — because the third is the one a fallback
 * hides, and hiding it is what produced the report.
 */

import { describe, expect, it } from 'vitest';

import { EventiumRuntimeError } from '../src/errors.js';
import { defaultModelId, resolveDefaultModel } from '../src/models.js';
import type { ModelDescriptor, ModelTransport, TransportEvent, TurnRequest } from '../src/types.js';

function model(overrides: Partial<ModelDescriptor> & { id: string }): ModelDescriptor {
  return {
    provider: 'eventium',
    available: true,
    supports_tools: true,
    ...overrides,
  };
}

/** A transport that only answers `listModels`. */
function listing(models: ModelDescriptor[]): ModelTransport {
  return {
    id: 'test',
    description: 'test',
    listModels: async () => models,
    turn: (_request: TurnRequest): AsyncIterable<TransportEvent> => {
      throw new Error('not used');
    },
  };
}

describe('choosing a model when the developer has not', () => {
  it('uses the model the gateway flags as default', async () => {
    const chosen = await resolveDefaultModel(
      listing([
        model({ id: 'claude-opus-5', provider: 'anthropic' }),
        model({ id: 'gemini-3-pro', provider: 'google', default: true }),
      ]),
    );

    // The owner's exact case: a Gemini-configured platform must not answer as
    // Claude because Claude sorts first or was compiled in.
    expect(chosen.id).toBe('gemini-3-pro');
  });

  it('uses the only available model without needing a flag', async () => {
    const chosen = await resolveDefaultModel(
      listing([
        model({ id: 'gemini-3-pro', provider: 'google' }),
        model({ id: 'claude-opus-5', available: false, unavailable_reason: 'no credential' }),
      ]),
    );
    expect(chosen.id).toBe('gemini-3-pro');
  });

  it('refuses to pick when several are available and none is flagged', async () => {
    // The branch a "first available" fallback would have swallowed. The error
    // names the choices, which is what makes it actionable rather than an
    // obstruction.
    const promise = resolveDefaultModel(
      listing([model({ id: 'gemini-3-pro' }), model({ id: 'claude-opus-5' })]),
    );

    await expect(promise).rejects.toThrow(EventiumRuntimeError);
    await expect(promise).rejects.toThrow(/gemini-3-pro, claude-opus-5/);
    await expect(promise).rejects.toThrow(/did not say which model is the default/);
  });

  it('refuses when the gateway contradicts itself', async () => {
    // Two defaults is a server-side contradiction. Picking one would paper
    // over it and make the gateway's own inconsistency this client's silent
    // behaviour.
    await expect(
      resolveDefaultModel(
        listing([
          model({ id: 'gemini-3-pro', default: true }),
          model({ id: 'claude-opus-5', default: true }),
        ]),
      ),
    ).rejects.toThrow(/flagged 2 models as the default/);
  });

  it('never returns a model the gateway said it cannot serve', async () => {
    // A flag on an unavailable model is not a usable default; honouring it
    // produces a failure at turn time with no visible connection to this
    // decision.
    const chosen = await resolveDefaultModel(
      listing([
        model({ id: 'claude-opus-5', default: true, available: false, unavailable_reason: 'quota' }),
        model({ id: 'gemini-3-pro' }),
      ]),
    );
    expect(chosen.id).toBe('gemini-3-pro');
  });

  it('says so when nothing is available, with the gateway’s reasons', async () => {
    await expect(
      resolveDefaultModel(
        listing([model({ id: 'gemini-3-pro', available: false, unavailable_reason: 'no credit' })]),
      ),
    ).rejects.toThrow(/gemini-3-pro: no credit/);
  });

  it('says so when the gateway reports no models at all', async () => {
    // Distinct from "none available": an empty list means the gateway has
    // nothing configured, and listing zero reasons would read as a bug here.
    await expect(resolveDefaultModel(listing([]))).rejects.toThrow(/no models at all/);
  });

  it('propagates a transport failure rather than falling back', async () => {
    // The fallback WAS the defect. A gateway that cannot be reached must not
    // result in a turn against a model nobody chose.
    const failing: ModelTransport = {
      id: 'test',
      description: 'test',
      listModels: async () => {
        throw new EventiumRuntimeError('gateway unreachable', { code: 'CONNECTION_FAILED' });
      },
      turn: () => {
        throw new Error('not used');
      },
    };

    await expect(resolveDefaultModel(failing)).rejects.toThrow(/gateway unreachable/);
  });
});

describe('marking the default in a picker', () => {
  it('names the default where there is exactly one', () => {
    expect(
      defaultModelId([model({ id: 'a' }), model({ id: 'b', default: true })]),
    ).toBe('b');
  });

  it('marks nothing when the gateway named nothing, or named two', () => {
    // Display-only, so it returns null rather than throwing: a picker that
    // cannot render because the server is inconsistent is worse than a picker
    // with no star in it. The loud path is the one that chooses.
    expect(defaultModelId([model({ id: 'a' }), model({ id: 'b' })])).toBeNull();
    expect(
      defaultModelId([model({ id: 'a', default: true }), model({ id: 'b', default: true })]),
    ).toBeNull();
  });

  it('ignores a default flag on an unavailable model', () => {
    expect(
      defaultModelId([model({ id: 'a', default: true, available: false })]),
    ).toBeNull();
  });
});
