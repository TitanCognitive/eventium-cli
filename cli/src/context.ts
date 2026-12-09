/**
 * Shared command context.
 *
 * Every command needs the same handful of things — resolved config, a style,
 * a renderer, a credential store, the workspace root — and assembling them in
 * each command is how they drift apart. This builds them once.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  EventiumRuntimeError,
  normaliseRoot,
  resolveBaseUrl,
  type PermissionMode,
  type ResolvedEndpoint,
} from '@eventium/agent-runtime';

import { CredentialStore, type StoredCredential } from './credentials.js';
import { DEFAULT_MODEL, DEFAULT_PERMISSION_MODE, loadConfig, type CliConfig } from './config.js';
import { glyphs, preferAscii, type Glyphs } from './ui/brand.js';
import { Renderer } from './ui/render.js';
import { Style, detectColour, terminalWidth } from './ui/terminal.js';
import { TerminalPrompter, isInteractive } from './ui/prompt.js';

export interface Context {
  config: CliConfig;
  configSources: string[];
  endpoint: ResolvedEndpoint;
  workspaceRoot: string;
  model: string;
  permissionMode: PermissionMode;
  style: Style;
  glyphs: Glyphs;
  width: number;
  renderer: Renderer;
  prompter: TerminalPrompter;
  interactive: boolean;
  credentials: CredentialStore;
  write: (text: string) => void;
  /** Load the credential for the resolved origin, if any. */
  credential(): Promise<StoredCredential | null>;
}

export interface ContextOptions {
  overrides?: CliConfig;
  /** Where to work. Defaults to the nearest repository root, else cwd. */
  cwd?: string;
  output?: NodeJS.WriteStream;
  input?: NodeJS.ReadStream;
}

/**
 * Find the workspace root.
 *
 * The nearest ancestor holding a `.git` directory, else the starting
 * directory. Using the repository root rather than the cwd means a developer
 * running `eventium` from `src/components` still gets the whole project in
 * scope, and the path confinement is anchored somewhere meaningful.
 */
export async function findWorkspaceRoot(start: string): Promise<string> {
  let current = path.resolve(start);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const stat = await fs.stat(path.join(current, '.git'));
      if (stat.isDirectory() || stat.isFile()) return current;
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(start);
}

export async function createContext(options: ContextOptions = {}): Promise<Context> {
  const output = options.output ?? process.stdout;
  const input = options.input ?? process.stdin;

  const workspaceRoot = normaliseRoot(await findWorkspaceRoot(options.cwd ?? process.cwd()));
  const { config, sources } = await loadConfig({
    workspaceRoot,
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
  });

  // Resolved on first READ, not here.
  //
  // `eventium undo` contacts nothing and used to fail on a plaintext
  // loopback `EVENTIUM_BASE_URL` it never calls; `sessions` has the same
  // shape. A misconfigured endpoint should not block a purely local
  // operation.
  //
  // A getter rather than a list of local-only commands: the correct
  // membership is already expressed exactly by whether a command reads the
  // field, and a list is a second thing to maintain that drifts the first
  // time someone adds a command and forgets.
  let resolvedEndpoint: ResolvedEndpoint | null = null;
  const endpointNow = (): ResolvedEndpoint => {
    resolvedEndpoint ??= resolveBaseUrl({
      ...(config.baseUrl === undefined ? {} : { explicit: config.baseUrl }),
      allowInsecureLoopback: config.allowInsecureLoopback === true,
    });
    return resolvedEndpoint;
  };

  const style = new Style(detectColour(output));
  const ascii = config.ascii ?? preferAscii();
  const marks = glyphs(ascii);
  const width = terminalWidth(output);
  const write = (text: string): void => {
    output.write(text);
  };

  const renderer = new Renderer({
    style,
    glyphs: marks,
    width,
    write,
    showDiffs: config.showDiffs ?? false,
  });

  const credentials = new CredentialStore();

  return {
    config,
    configSources: sources,
    get endpoint(): ResolvedEndpoint {
      return endpointNow();
    },
    workspaceRoot,
    // Empty when nothing is configured: the gateway is asked at the point a
    // turn is built. A client-side default here is a client choosing a vendor.
    model: config.model ?? DEFAULT_MODEL ?? '',
    permissionMode: config.permissionMode ?? DEFAULT_PERMISSION_MODE,
    style,
    glyphs: marks,
    width,
    renderer,
    prompter: new TerminalPrompter({ style, glyphs: marks, width, input, output }),
    interactive: isInteractive(input, output),
    credentials,
    write,
    async credential() {
      return credentials.load(endpointNow().origin);
    },
  };
}

/**
 * The API key for the resolved origin, or a refusal explaining how to get one.
 *
 * `EVENTIUM_API_KEY` is honoured, because CI has no keychain — but only when
 * it is not being sent somewhere other than production, which would be the
 * credentialed-origin mistake in a different coat.
 */
export async function requireApiKey(context: Context): Promise<string> {
  const fromEnvironment = process.env.EVENTIUM_API_KEY?.trim();
  if (fromEnvironment) return fromEnvironment;

  const stored = await context.credential();
  if (stored?.apiKey) return stored.apiKey;

  throw new EventiumRuntimeError(
    `Not signed in for ${context.endpoint.origin}. Run ‘eventium login’, or set EVENTIUM_API_KEY.`,
    { code: 'NOT_AUTHENTICATED' },
  );
}

export { DEFAULT_MODEL, DEFAULT_PERMISSION_MODE };
