/**
 * Model ids and reason codes are turned into words in one place.
 *
 * The picker showed "Unavailable: PROVIDER_NOT_CONFIGURED". These tests pin
 * the wording for the codes the server emits today, and pin that the client
 * invents nothing for fields the server does not send.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  AUTO_MODEL_LABEL,
  MODEL_MEMORY_NOTE,
  UNCLASSIFIED_LABEL,
  describeUnavailable,
  modelCertificationLabel,
  modelDisplayName,
  modelFacts,
  modelFundingLabel,
} from '../src/model-presentation.js';
import type { ModelDescriptor } from '../src/types.js';

function model(overrides: Partial<ModelDescriptor> & { id: string }): ModelDescriptor {
  return { provider: 'gemini', available: true, supports_tools: true, ...overrides };
}

describe('display name', () => {
  it('uses the catalogue display name when one is sent', () => {
    expect(modelDisplayName(model({ id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' }))).toBe(
      'Gemini 2.5 Pro',
    );
  });

  it('falls back to the id when the field is absent, null or blank', () => {
    expect(modelDisplayName(model({ id: 'gemini-2.5-pro' }))).toBe('gemini-2.5-pro');
    expect(modelDisplayName(model({ id: 'gemini-2.5-pro', display_name: null }))).toBe('gemini-2.5-pro');
    expect(modelDisplayName(model({ id: 'gemini-2.5-pro', display_name: '  ' }))).toBe('gemini-2.5-pro');
  });
});

describe('unavailable reasons', () => {
  it('says PROVIDER_NOT_CONFIGURED in words, with no action to offer', () => {
    const reason = describeUnavailable(
      model({ id: 'claude-opus-5', available: false, unavailable_reason: 'PROVIDER_NOT_CONFIGURED' }),
    );
    expect(reason).toEqual({
      message: 'Not available on Eventium Managed yet.',
      action: 'none',
      code: 'PROVIDER_NOT_CONFIGURED',
    });
    expect(reason.message).not.toContain('PROVIDER_NOT_CONFIGURED');
  });

  it("uses the server's reasons entry for a code the client does not know", () => {
    const reason = describeUnavailable(
      model({ id: 'm', available: false, unavailable_reason: 'NEEDS_SIGN_IN' }),
      { NEEDS_SIGN_IN: { message: 'Sign in to use this model.', action: 'sign_in' } },
    );
    expect(reason).toEqual({ message: 'Sign in to use this model.', action: 'sign_in', code: 'NEEDS_SIGN_IN' });
  });

  it('turns an action the client cannot run into none', () => {
    const reason = describeUnavailable(
      model({ id: 'm', available: false, unavailable_reason: 'X' }),
      { X: { message: 'Something.', action: 'open_billing_portal' } },
    );
    expect(reason.action).toBe('none');
  });

  it('keeps its own wording for a known code even if the server sends different text', () => {
    const reason = describeUnavailable(
      model({ id: 'm', available: false, unavailable_reason: 'PROVIDER_NOT_CONFIGURED' }),
      { PROVIDER_NOT_CONFIGURED: { message: 'other', action: 'contact_admin' } },
    );
    expect(reason.message).toBe('Not available on Eventium Managed yet.');
  });

  it('shows the bare code only as a last resort, and says so plainly when there is none', () => {
    expect(describeUnavailable(model({ id: 'm', available: false, unavailable_reason: 'ODD' })).message).toBe(
      'Not available right now (ODD).',
    );
    expect(describeUnavailable(model({ id: 'm', available: false })).message).toBe('Not available right now.');
  });
});

describe('funding and certification', () => {
  it('labels absent funding as Eventium Managed, the only mode the server has', () => {
    expect(modelFundingLabel(model({ id: 'm' }))).toBe('Eventium Managed');
    expect(modelFundingLabel(model({ id: 'm', funding_mode: 'eventium_managed' }))).toBe('Eventium Managed');
  });

  it('never labels an unknown funding mode as Eventium Managed', () => {
    expect(modelFundingLabel(model({ id: 'm', funding_mode: 'something_new' }))).toBeNull();
    expect(modelFacts(model({ id: 'm', funding_mode: 'something_new' }))).toBe(UNCLASSIFIED_LABEL);
  });

  it('renders null, absent and unknown certification as not yet classified', () => {
    expect(modelCertificationLabel(model({ id: 'm' }))).toBe(UNCLASSIFIED_LABEL);
    expect(modelCertificationLabel(model({ id: 'm', certification: null }))).toBe(UNCLASSIFIED_LABEL);
    expect(modelCertificationLabel(model({ id: 'm', certification: 'gold' }))).toBe(UNCLASSIFIED_LABEL);
    expect(modelCertificationLabel(model({ id: 'm', certification: 'certified' }))).toBe('Certified');
  });

  it("describes today's catalogue entry as managed and not yet classified", () => {
    expect(modelFacts(model({ id: 'gemini-2.5-flash-lite', default: true }))).toBe(
      'Eventium Managed · not yet classified',
    );
  });
});

describe('wording that must not overclaim', () => {
  it('calls the default "recommended", never a promise that the turn will run', () => {
    expect(AUTO_MODEL_LABEL).toBe('Auto (recommended)');
    expect(AUTO_MODEL_LABEL.toLowerCase()).not.toMatch(/guarantee|always works|will run/);
  });

  it('states the memory note that atlas-model-independence.test.ts backs', async () => {
    expect(MODEL_MEMORY_NOTE).toContain('Atlas');
    const here = path.dirname(fileURLToPath(import.meta.url));
    await expect(fs.access(path.join(here, 'atlas-model-independence.test.ts'))).resolves.toBeUndefined();
  });

  it('keeps no hard-coded per-model classification in the client', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = await fs.readFile(path.join(here, '..', 'src', 'model-presentation.ts'), 'utf8');
    expect(source).not.toMatch(/gemini-|claude-|gpt-/);
  });
});

describe('the auto model choice', () => {
  it('reads "auto" in any case, and blank, as unset', async () => {
    const { normaliseModelChoice } = await import('../src/model-presentation.js');
    expect(normaliseModelChoice('auto')).toBe('');
    expect(normaliseModelChoice(' Auto ')).toBe('');
    expect(normaliseModelChoice('')).toBe('');
    expect(normaliseModelChoice(undefined)).toBe('');
    expect(normaliseModelChoice(' gemini-2.5-pro ')).toBe('gemini-2.5-pro');
  });
});

describe('the catalogue extension (contract 2026-12-23.2)', () => {
  it('labels a known workload class and says nothing for null or unknown', async () => {
    const { modelWorkloadLabel, modelFacts } = await import('../src/model-presentation.js');
    expect(modelWorkloadLabel(model({ id: 'm', workload_class: 'fast' }))).toBe('Fast');
    expect(modelWorkloadLabel(model({ id: 'm', workload_class: null }))).toBeNull();
    expect(modelWorkloadLabel(model({ id: 'm', workload_class: 'turbo' }))).toBeNull();
    expect(
      modelFacts(model({ id: 'm', workload_class: 'advanced', funding_mode: 'eventium_managed', certification: null })),
    ).toBe('Advanced · Eventium Managed · not yet classified');
  });

  it('describes the allowance only from what was sent', async () => {
    const { describeAllowance } = await import('../src/model-presentation.js');
    const at = () => '00:00';
    expect(describeAllowance(null)).toBeNull();
    expect(describeAllowance({})).toBeNull();
    expect(
      describeAllowance(
        { tokens_used_today: 12345, tokens_limit_today: 1000000, window_resets_at: '2026-12-24T00:00:00+00:00', concurrency_limit: 2, concurrency_in_flight: 1 },
        at,
      ),
    ).toBe('12,345 of 1,000,000 tokens used today, including calls in progress · resets 00:00 · 1 of 2 model calls in use');
    // null is the service saying there is no limit; absent says nothing.
    expect(describeAllowance({ tokens_used_today: 5, tokens_limit_today: null }, at)).toBe(
      '5 tokens used today, no daily limit',
    );
    expect(describeAllowance({ tokens_used_today: 5 }, at)).toBeNull();
  });

  it('sizes a subagent pool from free slots, capped, never below one', async () => {
    const { subagentPoolSize } = await import('../src/model-presentation.js');
    expect(subagentPoolSize(null, 2)).toBe(2);
    expect(subagentPoolSize({ concurrency_limit: 2, concurrency_in_flight: 0 }, 2)).toBe(2);
    expect(subagentPoolSize({ concurrency_limit: 2, concurrency_in_flight: 1 }, 2)).toBe(1);
    expect(subagentPoolSize({ concurrency_limit: 2, concurrency_in_flight: 2 }, 2)).toBe(1);
    expect(subagentPoolSize({ concurrency_limit: 8, concurrency_in_flight: 0 }, 2)).toBe(2);
    expect(subagentPoolSize({ concurrency_limit: 2 }, 2)).toBe(2);
  });
});
