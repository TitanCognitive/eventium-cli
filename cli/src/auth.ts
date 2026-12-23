/**
 * Browser sign-in for the CLI.
 *
 * The OAuth client itself (PKCE, discovery, the loopback listener, the code
 * exchange and revocation) lives in `@eventium/agent-runtime` so the CLI and
 * the VS Code extension share ONE implementation. This module re-exports it
 * for the CLI's existing imports and keeps the one CLI-specific piece: opening
 * a browser from a terminal.
 */

import { spawn } from 'node:child_process';

export {
  CLIENT_ID,
  DEFAULT_SCOPES,
  EXECUTION_SCOPES,
  signInScopes,
  buildAuthorizeUrl,
  createPkce,
  discover,
  exchangeCode,
  newState,
  revokeToken,
  startLoopbackServer,
} from '@eventium/agent-runtime';
export type {
  AuthorizationServerMetadata,
  LoopbackResult,
  LoopbackServer,
  Pkce,
  RevocationOutcome,
  TokenResponse,
} from '@eventium/agent-runtime';

/**
 * Open a URL in the user's browser, best effort.
 *
 * Returns whether the launcher started. The URL is always printed as well:
 * on a headless machine, over SSH, or in a container there is no browser, and
 * a flow that only works with one is a flow that strands people.
 */
/**
 * The command that opens a URL, per platform.
 *
 * Exported so the choice can be tested without launching a browser. The
 * property that matters is not which program runs but that **no shell parses
 * the URL**.
 *
 * ## Why not `cmd /c start`
 *
 * It was `spawn('cmd.exe', ['/c', 'start', '', url])`, and `&` is a command
 * separator in cmd. An OAuth authorize URL is almost entirely `&`, so the
 * browser received:
 *
 *     ?response_type=code
 *
 * and nothing else -- no `client_id`, no `redirect_uri`, no `code_challenge`.
 * The authorization server then answered `unauthorized_client`, which sent two
 * sessions looking for a client-registration problem that did not exist.
 *
 * Measured against a server that records what arrives:
 *
 *     cmd /c start "" <url>          1 parameter
 *     cmd /c start "" "<url>"        0 parameters -- nothing arrived
 *     rundll32 url.dll,...  <url>    7 parameters -- complete
 *
 * Quoting does not rescue it: Node adds its own quoting for `cmd.exe`, and the
 * two layers together produce a command that opens nothing. The fix is to use
 * no shell at all.
 */
export function browserCommand(
  platform: NodeJS.Platform,
  url: string,
): readonly [string, readonly string[]] {
  if (platform === 'win32') {
    // No shell, so no character in the URL is interpreted. `url.dll`'s
    // FileProtocolHandler is the documented way to hand a URL to the default
    // browser without `start`.
    return ['rundll32.exe', ['url.dll,FileProtocolHandler', url]];
  }
  if (platform === 'darwin') return ['open', [url]];
  return ['xdg-open', [url]];
}

export function openBrowser(url: string): boolean {
  const [command, args] = browserCommand(process.platform, url);

  try {
    const child = spawn(command, [...args], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
