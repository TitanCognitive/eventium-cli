/**
 * CLI configuration.
 *
 * Three layers, in precedence order: command-line flags, environment
 * variables, then `~/.eventium/config.json`. A project may also carry
 * `.eventium/config.json`, which sits between the file and the environment —
 * so a repository can pin a model or a permission mode without anyone's global
 * settings leaking into it.
 *
 * Nothing secret lives here. Credentials go through `CredentialStore`, which
 * is OS-backed; a config file is world-readable often enough that putting a
 * key in one is a mistake waiting to be copied into a bug report.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { RESPONSE_STYLES } from '@eventium/agent-runtime';
import type { PermissionMode, PermissionRule, ResponseStyle } from '@eventium/agent-runtime';

import { storeDirectory } from './credentials.js';

/**
 * Project and user configuration. **No credential may ever be a field here.**
 *
 * This is not a style rule, it is what makes `saveProjectConfig` safe. The
 * user config is written 0o700/0o600; the project config deliberately is NOT,
 * because `.eventium/config.json` is meant to be committed and shared, and a
 * restrictive mode there breaks teammates and CI.
 *
 * So the separation is enforced by this type rather than by anyone
 * remembering: a credential cannot be written world-readable because a
 * credential cannot be represented. A security review of the asymmetry went
 * looking for it as a defect and found the guarantee is the stronger kind --
 * structural rather than conventional.
 *
 * The person at risk is whoever adds the next field. `config.test.ts` asserts
 * no field name here looks like a secret, so that addition fails rather than
 * ships.
 */
export interface CliConfig {
  /** Eventium API base URL. Production is the default, not a literal. */
  baseUrl?: string;
  model?: string;
  permissionMode?: PermissionMode;
  permissionRules?: PermissionRule[];
  /** Permit `http://` to a loopback host. Never inferred. */
  allowInsecureLoopback?: boolean;
  workspaceId?: string;
  projectId?: string;
  maxSteps?: number;
  /** Print full diffs rather than summaries. */
  showDiffs?: boolean;
  /**
   * Let the agent delegate independent work to child agents in parallel.
   *
   * Off by default. The MODEL decides when to use it, so turning it on
   * accepts a spend the developer does not individually approve.
   */
  subtasks?: boolean;
  /** Use ASCII glyphs even where Unicode would render. */
  ascii?: boolean;
  /** Opt out of Atlas memory entirely for this workspace. */
  memory?: 'on' | 'off';
  /**
   * How much the agent explains. Wording only; never capability.
   *
   * A closed set, so no developer text reaches the prompt through it.
   */
  responseStyle?: ResponseStyle;
  /**
   * Standing instructions sent with every turn.
   *
   * Fenced, labelled and length-bounded in the prompt, and structurally
   * unable to widen permissions: the permission engine never reads a
   * prompt. Deliberately has NO environment variable — see the env layer.
   */
  customInstructions?: string;
}

export const CONFIG_FILENAME = 'config.json';
export const PROJECT_CONFIG_DIR = '.eventium';

const VALID_MODES: PermissionMode[] = ['strict', 'standard', 'trusted', 'deny'];

/**
 * Whether a string names a permission mode.
 *
 * Exported so the FLAG path uses the same list as the config and env
 * paths. It previously had none: `--permission-mode bogus` passed the raw
 * string straight through and `bogus` became the active mode.
 */
export function isPermissionMode(value: string): value is PermissionMode {
  return (VALID_MODES as string[]).includes(value);
}

/**
 * Whether a string names a response style.
 *
 * Exported for the same reason `isPermissionMode` is: one list, used by
 * every layer that can set the value, so the flag path cannot accept
 * something the config path rejects.
 */
export function isResponseStyle(value: string): value is ResponseStyle {
  return (RESPONSE_STYLES as readonly string[]).includes(value);
}

/** The valid values, for an error message that tells the user what to type. */
export const PERMISSION_MODES: readonly PermissionMode[] = VALID_MODES;

export function userConfigPath(): string {
  return path.join(storeDirectory(), CONFIG_FILENAME);
}

export function projectConfigPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, PROJECT_CONFIG_DIR, CONFIG_FILENAME);
}

async function readConfigFile(file: string): Promise<CliConfig> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return sanitise(parsed as Record<string, unknown>);
  } catch {
    // A missing file is normal; a malformed one must not take the CLI down, so
    // it reads as empty and `eventium config` reports it.
    return {};
  }
}

/** Keep only fields we recognise, with the right types. */
function sanitise(raw: Record<string, unknown>): CliConfig {
  const config: CliConfig = {};

  if (typeof raw.baseUrl === 'string') config.baseUrl = raw.baseUrl;
  if (typeof raw.model === 'string') config.model = raw.model;
  if (typeof raw.workspaceId === 'string') config.workspaceId = raw.workspaceId;
  if (typeof raw.projectId === 'string') config.projectId = raw.projectId;
  if (typeof raw.allowInsecureLoopback === 'boolean') {
    config.allowInsecureLoopback = raw.allowInsecureLoopback;
  }
  if (typeof raw.showDiffs === 'boolean') config.showDiffs = raw.showDiffs;
  if (typeof raw.subtasks === 'boolean') config.subtasks = raw.subtasks;
  if (typeof raw.ascii === 'boolean') config.ascii = raw.ascii;
  if (raw.memory === 'on' || raw.memory === 'off') config.memory = raw.memory;
  if (typeof raw.customInstructions === 'string') {
    config.customInstructions = raw.customInstructions;
  }
  if (typeof raw.responseStyle === 'string') {
    if (isResponseStyle(raw.responseStyle)) {
      config.responseStyle = raw.responseStyle;
    } else {
      // Refused with a message, like an unknown permission mode. A stated
      // preference that is silently dropped leaves the developer believing
      // a setting is in effect when it is not.
      process.stderr.write(
        `eventium: ignoring responseStyle="${raw.responseStyle}" in the config — ` +
          `expected one of: ${RESPONSE_STYLES.join(', ')}.\n`,
      );
    }
  }
  if (typeof raw.maxSteps === 'number' && Number.isFinite(raw.maxSteps) && raw.maxSteps > 0) {
    config.maxSteps = Math.floor(raw.maxSteps);
  }
  if (typeof raw.permissionMode === 'string') {
    if (isPermissionMode(raw.permissionMode)) {
      config.permissionMode = raw.permissionMode;
    } else {
      // SAID, not silently dropped. A permission mode is a stated intent,
      // and falling back to the default without a word means the developer
      // believes a policy is in force that is not.
      //
      // A warning rather than a refusal: a config file that blocked startup
      // would also block `doctor`, which is where someone would go to find
      // out why.
      process.stderr.write(
        `eventium: ignoring permissionMode "${raw.permissionMode}" in configuration — ` +
          `expected one of ${VALID_MODES.join(', ')}\n`,
      );
    }
  }
  if (Array.isArray(raw.permissionRules)) {
    const rules: PermissionRule[] = [];
    for (const entry of raw.permissionRules) {
      if (entry === null || typeof entry !== 'object') continue;
      const rule = entry as Record<string, unknown>;
      if (typeof rule.tool !== 'string') continue;
      if (rule.effect !== 'allow' && rule.effect !== 'deny') continue;
      rules.push({
        tool: rule.tool,
        effect: rule.effect,
        ...(typeof rule.pattern === 'string' ? { pattern: rule.pattern } : {}),
        ...(typeof rule.reason === 'string' ? { reason: rule.reason } : {}),
      });
    }
    config.permissionRules = rules;
  }

  return config;
}

function fromEnvironment(env: NodeJS.ProcessEnv = process.env): CliConfig {
  const config: CliConfig = {};
  if (env.EVENTIUM_BASE_URL) config.baseUrl = env.EVENTIUM_BASE_URL;
  if (env.EVENTIUM_MODEL) config.model = env.EVENTIUM_MODEL;
  if (env.EVENTIUM_WORKSPACE_ID) config.workspaceId = env.EVENTIUM_WORKSPACE_ID;
  if (env.EVENTIUM_PROJECT_ID) config.projectId = env.EVENTIUM_PROJECT_ID;
  if (env.EVENTIUM_PERMISSION_MODE) {
    if (isPermissionMode(env.EVENTIUM_PERMISSION_MODE)) {
      config.permissionMode = env.EVENTIUM_PERMISSION_MODE;
    } else {
      process.stderr.write(
        `eventium: ignoring EVENTIUM_PERMISSION_MODE="${env.EVENTIUM_PERMISSION_MODE}" — ` +
          `expected one of ${VALID_MODES.join(', ')}\n`,
      );
    }
  }
  if (env.EVENTIUM_RESPONSE_STYLE) {
    if (isResponseStyle(env.EVENTIUM_RESPONSE_STYLE)) {
      config.responseStyle = env.EVENTIUM_RESPONSE_STYLE;
    } else {
      process.stderr.write(
        `eventium: ignoring EVENTIUM_RESPONSE_STYLE="${env.EVENTIUM_RESPONSE_STYLE}" — ` +
          `expected one of: ${RESPONSE_STYLES.join(', ')}.\n`,
      );
    }
  }

  // NO env variable for `customInstructions`, deliberately.
  //
  // Standing instructions reach every turn, and they belong to a project or
  // a person rather than to one shell invocation. An environment variable
  // is a way for a parent process to steer an agent without the developer
  // seeing it in any file they own, and the file layers already cover the
  // legitimate cases and are inspectable with `eventium config`.

  if (env.EVENTIUM_ALLOW_INSECURE_LOOPBACK === '1') config.allowInsecureLoopback = true;
  if (env.EVENTIUM_ASCII === '1') config.ascii = true;
  if (env.EVENTIUM_MEMORY === 'off') config.memory = 'off';
  return config;
}

/**
 * Merge the layers. Later layers win; `permissionRules` concatenate rather
 * than replace, with project rules first — a project may tighten what a user's
 * global config allows, and a deny rule beats an allow rule wherever it came
 * from.
 */
export async function loadConfig(options: {
  workspaceRoot?: string;
  overrides?: CliConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<{ config: CliConfig; sources: string[] }> {
  const sources: string[] = [];

  const user = await readConfigFile(userConfigPath());
  if (Object.keys(user).length > 0) sources.push(userConfigPath());

  const project = options.workspaceRoot
    ? await readConfigFile(projectConfigPath(options.workspaceRoot))
    : {};
  if (Object.keys(project).length > 0 && options.workspaceRoot) {
    sources.push(projectConfigPath(options.workspaceRoot));
  }

  const environment = fromEnvironment(options.env);
  if (Object.keys(environment).length > 0) sources.push('environment');

  const overrides = options.overrides ?? {};
  if (Object.keys(overrides).length > 0) sources.push('command line');

  const merged: CliConfig = {
    ...user,
    ...project,
    ...environment,
    ...overrides,
    permissionRules: [
      ...(project.permissionRules ?? []),
      ...(user.permissionRules ?? []),
      ...(overrides.permissionRules ?? []),
    ],
  };

  return { config: merged, sources };
}

export async function saveUserConfig(config: CliConfig): Promise<string> {
  const file = userConfigPath();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return file;
}

export async function saveProjectConfig(workspaceRoot: string, config: CliConfig): Promise<string> {
  const file = projectConfigPath(workspaceRoot);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return file;
}

/** The default permission mode: ask before writing, never guess. */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'standard';
/**
 * No client-side default model.
 *
 * This was `'claude-opus-5'`, which meant the CLI picked a vendor for a
 * platform that had configured a different one. The gateway is asked instead;
 * see `resolveDefaultModel` in the runtime, and
 * `eventium config set model <id>` to pin one.
 *
 * Kept as an exported symbol rather than deleted because `context.ts` and the
 * help text reference it, and because `null` states the intent -- there is no
 * default here -- more plainly than the symbol's absence would.
 */
export const DEFAULT_MODEL: string | null = null;
