/**
 * How a model from the gateway's catalogue is described to a person.
 *
 * The catalogue speaks in model ids and reason codes such as
 * `PROVIDER_NOT_CONFIGURED`. Both clients used to print those verbatim, so
 * the VS Code picker read "Unavailable: PROVIDER_NOT_CONFIGURED" and the CLI
 * printed the same code beside the id. This module is the one place that
 * turns them into words, so the CLI and VS Code say the same thing.
 *
 * ## What this module will not do
 *
 * It does not classify models. Whether a model is certified, and what kind of
 * work it suits, is the server's statement to make, so a value appears here
 * only when the catalogue sends one. A
 * field the catalogue does not send is rendered as "not yet classified" rather
 * than filled in from a list kept in the client.
 *
 * It also does not predict whether a turn will run. `available` is checked
 * against the provider's configuration, not against spent provider credits or
 * a spent allowance, which are refused at turn time. So "Auto (recommended)"
 * means "the model the platform recommends", never "will succeed".
 */

import type { CallerAllowance, ModelDescriptor, ModelReason, ModelReasonAction } from './types.js';

/** The picker entry that follows the platform's default instead of pinning one. */
export const AUTO_MODEL_LABEL = 'Auto (recommended)';

/** The funding mode every model has today: inference paid for by Eventium. */
export const MANAGED_FUNDING_LABEL = 'Eventium Managed';

/**
 * Shown wherever a model is chosen.
 *
 * Backed by `atlas-model-independence.test.ts`, which shows recall still runs
 * when the model cannot be reached at all, so it cannot depend on which model
 * is selected.
 */
export const MODEL_MEMORY_NOTE = 'Changing the model never changes project memory (Atlas).';

/** What an unknown, absent or null certification is called. */
export const UNCLASSIFIED_LABEL = 'not yet classified';

/**
 * A configured model choice, with "auto" (any case) read as "unset".
 *
 * Both mean "use the model the platform recommends". Accepting the word
 * matters on Windows PowerShell 5.1, which drops an empty-string argument to
 * a native program, so `eventium config set model ""` never arrives.
 * No catalogue model is called "auto", so nothing is shadowed.
 */
export function normaliseModelChoice(value: string | undefined | null): string {
  const trimmed = (value ?? '').trim();
  return trimmed.toLowerCase() === 'auto' ? '' : trimmed;
}

/**
 * The plain-language reason for codes this client knows.
 *
 * `PROVIDER_NOT_CONFIGURED` on Eventium Managed means the platform holds no
 * key for that provider. There is nothing the user can configure about it, so
 * the action is `none`: offering a "configure" step would lead nowhere until
 * customer-supplied keys exist.
 */
const KNOWN_REASONS: Readonly<Record<string, ModelReason>> = {
  PROVIDER_NOT_CONFIGURED: {
    message: 'Not available on Eventium Managed yet.',
    action: 'none',
  },
};

const ACTIONS: ReadonlySet<string> = new Set<ModelReasonAction>([
  'none',
  'sign_in',
  'choose_project',
  'configure_provider_key',
  'contact_admin',
]);

/** The catalogue's closed `workload_class` values, in words. */
const WORKLOAD_LABELS: Readonly<Record<string, string>> = {
  fast: 'Fast',
  balanced: 'Balanced',
  advanced: 'Advanced',
};

const CERTIFICATION_LABELS: Readonly<Record<string, string>> = {
  certified: 'Certified',
  compatible: 'Compatible',
  experimental: 'Experimental',
  unsupported: 'Unsupported',
};

/** The name to show: the catalogue's display name, or the id when it sends none. */
export function modelDisplayName(model: ModelDescriptor): string {
  const name = typeof model.display_name === 'string' ? model.display_name.trim() : '';
  return name === '' ? model.id : name;
}

/**
 * Who pays for inference on this model, or `null` when the value is unknown.
 *
 * An absent field means Eventium Managed, because it is the only funding mode
 * the server has. An UNKNOWN value returns `null` rather than "Eventium
 * Managed": once customer-funded models exist, labelling one of them as
 * managed would misstate who pays.
 */
export function modelFundingLabel(model: ModelDescriptor): string | null {
  const mode = model.funding_mode;
  if (mode === undefined || mode === null || mode === 'eventium_managed') {
    return MANAGED_FUNDING_LABEL;
  }
  if (mode === 'customer_key') return 'Your provider key';
  return null;
}

/** The certification label, or "not yet classified" for null, absent or unknown values. */
export function modelCertificationLabel(model: ModelDescriptor): string {
  const value = typeof model.certification === 'string' ? model.certification : '';
  return CERTIFICATION_LABELS[value] ?? UNCLASSIFIED_LABEL;
}

/**
 * Why a model cannot be used, in words, and what (if anything) to do about it.
 *
 * Order: this client's own wording for codes it knows, then the server's
 * `reasons` entry for the code, then the bare code. An action the client does
 * not recognise becomes `none`, because a button must lead to a command the
 * client can actually run.
 */
export function describeUnavailable(
  model: ModelDescriptor,
  reasons?: Readonly<Record<string, unknown>> | null,
): ModelReason & { code: string | null } {
  const code =
    typeof model.unavailable_reason === 'string' && model.unavailable_reason.trim() !== ''
      ? model.unavailable_reason.trim()
      : null;

  if (code !== null && KNOWN_REASONS[code]) return { ...KNOWN_REASONS[code]!, code };

  const fromServer = code !== null && reasons ? reasons[code] : undefined;
  if (fromServer !== null && typeof fromServer === 'object') {
    const entry = fromServer as { message?: unknown; action?: unknown };
    const message = typeof entry.message === 'string' ? entry.message.trim() : '';
    if (message !== '') {
      const action =
        typeof entry.action === 'string' && ACTIONS.has(entry.action)
          ? (entry.action as ModelReasonAction)
          : 'none';
      return { message, action, code };
    }
  }

  return {
    message: code === null ? 'Not available right now.' : `Not available right now (${code}).`,
    action: 'none',
    code,
  };
}

/**
 * The workload label (Fast, Balanced, Advanced), or null.
 *
 * The catalogue's grouping for someone choosing a model, sent by the server.
 * Null or an unknown value renders nothing: this client keeps no list of its
 * own about which model is which.
 */
export function modelWorkloadLabel(model: ModelDescriptor): string | null {
  const value = typeof model.workload_class === 'string' ? model.workload_class : '';
  return WORKLOAD_LABELS[value] ?? null;
}

/** One line of secondary facts: workload, funding and certification, joined. */
export function modelFacts(model: ModelDescriptor): string {
  return [modelWorkloadLabel(model), modelFundingLabel(model), modelCertificationLabel(model)]
    .filter((part): part is string => part !== null)
    .join(' · ');
}

/**
 * The caller's allowance in one line, or null when there is nothing to say.
 *
 * Absent fields say nothing: no number is shown that the service did not
 * send. `tokens_limit_today: null` is the service saying no daily limit
 * applies, which is different from not reporting one.
 */
export function describeAllowance(
  allowance: CallerAllowance | null | undefined,
  formatTime: (iso: string) => string = (iso) =>
    new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
): string | null {
  if (!allowance) return null;
  const parts: string[] = [];
  const count = (value: number) => value.toLocaleString('en-US');
  if (typeof allowance.tokens_used_today === 'number') {
    if (allowance.tokens_limit_today === null) {
      parts.push(`${count(allowance.tokens_used_today)} tokens used today, no daily limit`);
    } else if (typeof allowance.tokens_limit_today === 'number') {
      parts.push(
        `${count(allowance.tokens_used_today)} of ${count(allowance.tokens_limit_today)} tokens used today, ` +
          'including calls in progress',
      );
    }
    if (parts.length > 0 && allowance.window_resets_at) {
      parts.push(`resets ${formatTime(allowance.window_resets_at)}`);
    }
  }
  if (typeof allowance.concurrency_limit === 'number' && typeof allowance.concurrency_in_flight === 'number') {
    parts.push(`${allowance.concurrency_in_flight} of ${allowance.concurrency_limit} model calls in use`);
  }
  return parts.length === 0 ? null : parts.join(' · ');
}

/**
 * How many children a subagent batch may run at once.
 *
 * The free slots the service reports for this caller, `concurrency_limit -
 * concurrency_in_flight`, never more than the client's own cap and never
 * fewer than one: with no slot free a batch still runs, one child at a time,
 * and a refusal backs off on Retry-After. Without a report, the cap.
 */
export function subagentPoolSize(allowance: CallerAllowance | null | undefined, cap: number): number {
  const limit = allowance?.concurrency_limit;
  const inFlight = allowance?.concurrency_in_flight;
  if (typeof limit !== 'number' || typeof inFlight !== 'number') return cap;
  return Math.max(1, Math.min(cap, limit - inFlight));
}
