/**
 * `eventium config` — read and change settings.
 *
 * `list` shows where every value came from, because "why is it using that
 * model?" is the question this command exists to answer, and a flat dump of
 * merged values cannot.
 */

import {
  authorizationHeaders,
  normaliseGatewayError,
  routeNotServed,
} from '@eventium/agent-runtime';
import { promises as fs } from 'node:fs';

import {
  AUTO_MODEL_LABEL,
  EventiumRuntimeError,
  MODELS_PATH,
  MODEL_MEMORY_NOTE,
  describeAllowance,
  describeUnavailable,
  modelDisplayName,
  modelFacts,
  readAllowance,
  type ModelDescriptor,
} from '@eventium/agent-runtime';

import { flagBoolean, type ParsedArgs } from '../args.js';
import {
  projectConfigPath,
  saveProjectConfig,
  saveUserConfig,
  userConfigPath,
  type CliConfig,
} from '../config.js';
import { requireApiKey, type Context } from '../context.js';

/**
 * Every preference `eventium config set` accepts.
 *
 * Exported for `config-keys.test.ts`, which asserts this covers every key the
 * loader HONOURS. `subtasks` was missing: `loadUserConfig` read it and
 * `agent.ts` passed it to the runtime, so the preference worked only for
 * someone who hand-edited `config.json` and was invisible to `config list`.
 * A working preference with no way to reach it through the product's own
 * interface is the same defect as a control that does not perform its
 * operation, approached from the other side.
 */
export const SETTABLE: Record<string, (value: string) => unknown> = {
  model: (value) => value,
  baseUrl: (value) => value,
  permissionMode: (value) => value,
  workspaceId: (value) => value,
  projectId: (value) => value,
  maxSteps: (value) => Number(value),
  showDiffs: (value) => value === 'true',
  subtasks: (value) => value === 'true',
  ascii: (value) => value === 'true',
  memory: (value) => value,
  allowInsecureLoopback: (value) => value === 'true',
  responseStyle: (value) => value,
  // Settable, and `eventium config get customInstructions` shows it back.
  // It is not a secret — it is the developer's own text, written by them —
  // but it IS sent with every turn, which `eventium config` now states.
  customInstructions: (value) => value,
};

export async function runConfig(context: Context, args: ParsedArgs): Promise<number> {
  const action = args.positionals[0] ?? 'list';

  switch (action) {
    case 'list':
      return listConfig(context);
    case 'get':
      return getConfig(context, args.positionals[1]);
    case 'set':
      return setConfig(context, args);
    case 'path':
      return showPaths(context);
    case 'models':
      return listModels(context);
    default:
      context.write(
        `${context.style.danger(`Unknown action ‘${action}’.`)} ` +
          `${context.style.dim('Try list, get, set, path or models.')}\n`,
      );
      return 2;
  }
}

/**
 * A displayable value, or a stated reason there is none.
 *
 * A blank table cell reads as a value the product failed to render rather
 * than as "unset". `?? '(none)'` only catches `undefined`, and several of
 * these settings arrive as the EMPTY STRING instead -- `context.model` does
 * exactly that when nothing is configured.
 */
function shown(value: string | undefined, reason = 'none'): string {
  return (value ?? '').trim() === '' ? `(${reason})` : value!;
}

function listConfig(context: Context): number {
  const { style, write } = context;
  const config = context.config;

  write(`\n${style.bold('Resolved configuration')}\n`);
  write(
    `${style.dim(
      `Layers, lowest first: user config, project config, environment, flags. Sources in effect: ${
        context.configSources.join(', ') || 'defaults only'
      }`,
    )}\n\n`,
  );

  const rows: [string, string][] = [
    // `context.model` is the EMPTY STRING when nothing is configured, and
    // `?? '(none)'` does not catch that -- only `undefined`. So this table
    // rendered `model` as whitespace while the row below it said `(none)`,
    // and a reader cannot tell "unset" from "the product failed to render
    // it". Found by running `eventium config` for the first time, in the
    // same sweep that found `agents` dying on invocation.
    //
    // `shown()` closes the CLASS rather than this one row: every value here
    // is a string, and any of them can arrive empty.
    ['model', shown(context.model, 'none — the gateway chooses at turn time')],
    ['permissionMode', shown(context.permissionMode)],
    ['baseUrl', `${context.endpoint.baseUrl} (${context.endpoint.source})`],
    ['workspaceId', shown(config.workspaceId)],
    ['projectId', shown(config.projectId)],
    ['maxSteps', String(config.maxSteps ?? 40)],
    ['showDiffs', String(config.showDiffs ?? false)],
    // Shown because it changes how a turn EXECUTES, not just how it looks: it
    // registers `run_subtasks`, which spawns bounded child agents. A developer
    // reading this table to understand what their agent will do needs it.
    ['subtasks', String(config.subtasks ?? false)],
    ['memory', config.memory ?? 'on'],
    ['ascii', String(config.ascii ?? false)],
    ['responseStyle', config.responseStyle ?? 'balanced (default)'],
    // Summarised rather than dumped: a 2000-character paragraph in a
    // settings table buries every row after it. The length is the useful
    // number anyway, because it is what costs context on every turn.
    [
      'customInstructions',
      (config.customInstructions ?? '').trim() === ''
        ? '(none)'
        : `${(config.customInstructions ?? '').trim().length} characters, sent with every turn`,
    ],
  ];

  for (const [key, value] of rows) {
    write(`  ${style.bold(key.padEnd(20))} ${value}\n`);
  }

  const rules = config.permissionRules ?? [];
  write(`  ${style.bold('permissionRules'.padEnd(20))} ${rules.length} rule${rules.length === 1 ? '' : 's'}\n`);
  for (const rule of rules) {
    const effect = rule.effect === 'deny' ? style.danger('deny ') : style.ok('allow');
    write(`    ${effect} ${rule.tool}${rule.pattern ? ` ${rule.pattern}` : ''}\n`);
  }

  write('\n');
  return 0;
}

function getConfig(context: Context, key?: string): number {
  if (!key) {
    context.write(`${context.style.danger('A key is required.')} eventium config get model\n`);
    return 2;
  }
  const value = (context.config as Record<string, unknown>)[key];
  if (value === undefined) {
    context.write(`${context.style.dim(`${key} is not set.`)}\n`);
    return 1;
  }
  context.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
  return 0;
}

async function setConfig(context: Context, args: ParsedArgs): Promise<number> {
  const { style, write } = context;
  const key = args.positionals[1];
  const rawValue = args.positionals[2];

  if (!key || rawValue === undefined) {
    write(`${style.danger('Both a key and a value are required.')} eventium config set model claude-opus-5\n`);
    return 2;
  }

  const coerce = SETTABLE[key];
  if (!coerce) {
    write(
      `${style.danger(`‘${key}’ is not a settable key.`)} ` +
        `${style.dim(`Settable: ${Object.keys(SETTABLE).join(', ')}`)}\n`,
    );
    return 2;
  }

  const value = coerce(rawValue);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    write(`${style.danger(`‘${rawValue}’ is not a number.`)}\n`);
    return 2;
  }

  const toProject = flagBoolean(args, 'project') === true;
  const file = toProject ? projectConfigPath(context.workspaceRoot) : userConfigPath();

  let existing: CliConfig = {};
  try {
    existing = JSON.parse(await fs.readFile(file, 'utf8')) as CliConfig;
  } catch {
    /* a new file */
  }

  const updated = { ...existing, [key]: value } as CliConfig;
  const written = toProject
    ? await saveProjectConfig(context.workspaceRoot, updated)
    : await saveUserConfig(updated);

  write(`${style.ok(context.glyphs.check)} ${key} = ${JSON.stringify(value)} in ${written}\n`);

  if (key === 'baseUrl') {
    write(
      style.dim(
        '  Credentials are keyed per origin, so you may need to sign in again for the new endpoint.\n',
      ),
    );
  }
  return 0;
}

function showPaths(context: Context): number {
  const { style, write } = context;
  write(`${style.dim('user    ')} ${userConfigPath()}\n`);
  write(`${style.dim('project ')} ${projectConfigPath(context.workspaceRoot)}\n`);
  return 0;
}

/**
 * The model catalogue, from the gateway.
 *
 * A model the gateway reports as unavailable is shown with its reason rather
 * than hidden, so "why can I not use Gemini?" has an answer in the output
 * instead of requiring a support thread.
 */
async function listModels(context: Context): Promise<number> {
  const { style, write } = context;
  const apiKey = await requireApiKey(context);

  const response = await fetch(`${context.endpoint.baseUrl}${MODELS_PATH}`, {
    headers: { ...authorizationHeaders(apiKey, 'api-key'), Accept: 'application/json' },
  });

  // 🔴 `=== 404` HERE COULD NEVER FIRE AGAINST THIS API. Absence under `/api`
  // is expressed as 405, because a CORS catch-all makes every such path match
  // a rule and a GET then fails METHOD matching. So this branch was dead on
  // production and the developer got the generic refusal path instead -- which
  // points them at their credential rather than at the deployment.
  // `MODELS_PATH` is a GET route, which is what makes reading 405 as absence
  // sound; on a POST-only path it would mean `wrong method`.
  if (routeNotServed(response.status, MODELS_PATH)) {
    throw new EventiumRuntimeError(
      `${MODELS_PATH} is not served by ${context.endpoint.origin} (HTTP ${response.status}). The agent gateway is not deployed there.`,
      { code: 'MODEL_NOT_AVAILABLE' },
    );
  }
  if (!response.ok) {
    // READ THE BODY. This threw a self-made error with a synthesised
    // `HTTP_<status>` code and never looked at what the service sent, so
    // every fact in the refusal was discarded at the call site — before the
    // normaliser, the advice table or the quota classifier could see any of
    // it.
    //
    // Measured live on 2026-11-27, with the account's daily allowance
    // genuinely spent. The service answered:
    //
    //   {"accounting":"account","day":"2026-11-27",
    //    "error":"Daily limit reached","limit":200,"plan":null}
    //
    // and this command printed "The gateway returned 429 for the model list"
    // followed by "the service did not say whether this is a rate limit or a
    // spent budget". Both sentences were wrong about the same response:
    // `doctor`, which parses the body, printed "Daily limit reached" from the
    // very same refusal in the same minute.
    //
    // Worth stating why it matters beyond tidiness: this is the command a
    // developer runs to find out WHY the gateway refused them, so it is
    // precisely the wrong place to drop the explanation.
    const text = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
    throw normaliseGatewayError({
      status: response.status,
      payload,
      // Keeps an unparseable body from becoming a silent empty message.
      fallbackText: text,
    });
  }

  const body = (await response.json()) as {
    models?: ModelDescriptor[];
    reasons?: Record<string, unknown> | null;
    allowance?: unknown;
  };

  const models = (body.models ?? []).filter((model) => typeof model?.id === 'string');
  if (models.length === 0) {
    write(`${style.dim('The gateway reported no models.')}\n`);
    return 1;
  }

  // Same words as the extension's picker, from the same runtime module.
  // Available models first, then the unavailable ones with the reason in
  // words; the raw code is shown only when nothing better is known.
  const auto = !context.model;
  const ordered = [...models.filter((m) => m.available), ...models.filter((m) => !m.available)];
  write('\n');
  for (const model of ordered) {
    const marker = model.available
      ? style.ok(context.glyphs.check)
      : style.warn(context.glyphs.cross);
    const label = modelDisplayName(model);
    const active = model.id === context.model || (auto && model.default === true && model.available);
    const name = style.bold(active ? `${label} (active)` : label);
    const parts = [model.provider, label !== model.id ? model.id : undefined].filter(Boolean);
    write(`  ${marker} ${name.padEnd(32)} ${style.dim(parts.join(' · '))}`);
    if (model.available) {
      if (model.default) write(style.dim(` · ${AUTO_MODEL_LABEL.toLowerCase()}`));
      write(style.dim(` · ${modelFacts(model)}`));
    } else {
      write(` ${style.warn(describeUnavailable(model, body.reasons ?? null).message)}`);
    }
    write('\n');
  }
  write('\n');
  write(
    style.dim(
      auto
        ? `  Using ${AUTO_MODEL_LABEL.toLowerCase()}: the model the platform recommends. Pin one with \`eventium config set model <id>\`.\n`
        : `  Pinned to ${context.model}. Return to ${AUTO_MODEL_LABEL.toLowerCase()} with \`eventium config set model auto\`.\n`,
    ),
  );
  // The caller's allowance, only when the service reports it.
  const allowanceLine = describeAllowance(readAllowance(body.allowance));
  if (allowanceLine) write(style.dim(`  ${allowanceLine}\n`));
  write(style.dim(`  ${MODEL_MEMORY_NOTE}\n\n`));
  return 0;
}
