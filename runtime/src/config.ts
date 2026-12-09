/**
 * Endpoint resolution.
 *
 * The CLI and the extension both hold a developer API key and both have to
 * decide where to send it. The failure mode this module exists to prevent is
 * the one Phase 2 found in `shared_site/`: an origin hardcoded to production
 * with a localhost carve-out. That shape is correct on exactly the hosts that
 * exist today, has no symptom, and sends a live credential to production from
 * anywhere else.
 *
 * It is worse for a developer tool than for a web page, because a web page at
 * least has `Sec-Fetch-Site` behind it. An API key in a dotfile has nothing.
 * So:
 *
 *  - the base URL comes from explicit configuration or `EVENTIUM_BASE_URL`,
 *    and production is a *default*, never a literal with an exemption;
 *  - plaintext HTTP is refused unless the host is loopback **and** the caller
 *    passed `allowInsecureLoopback` — there is no implicit carve-out, so a
 *    test or a local gateway has to say so deliberately;
 *  - a credential is stored against the origin it was issued for, so a key
 *    minted for production is not reachable when the base URL points
 *    somewhere else. A misconfigured base then fails to authenticate instead
 *    of leaking the key.
 */

import { EventiumRuntimeError } from './errors.js';

/** Where Eventium's developer API lives. A default, not an assumption. */
export const PRODUCTION_BASE_URL = 'https://api.eventium.ai';

export const ENV_BASE_URL = 'EVENTIUM_BASE_URL';
export const ENV_API_KEY = 'EVENTIUM_API_KEY';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

export interface ResolveBaseUrlOptions {
  /** An explicit base URL, from a flag or a settings file. Wins over the environment. */
  explicit?: string;
  /** Environment to read, injected for tests. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Permit `http://` when the host is loopback. Never inferred: a caller has
   * to opt in, which is what keeps it out of a shipped default.
   */
  allowInsecureLoopback?: boolean;
}

export interface ResolvedEndpoint {
  /** Normalised, no trailing slash. */
  baseUrl: string;
  /** `scheme://host[:port]` — the key a credential is stored under. */
  origin: string;
  source: 'explicit' | 'environment' | 'default';
  isProduction: boolean;
}

export function resolveBaseUrl(options: ResolveBaseUrlOptions = {}): ResolvedEndpoint {
  const env = options.env ?? (process.env as Record<string, string | undefined>);

  let raw: string;
  let source: ResolvedEndpoint['source'];

  if (options.explicit !== undefined && options.explicit.trim() !== '') {
    raw = options.explicit.trim();
    source = 'explicit';
  } else {
    const fromEnv = env[ENV_BASE_URL];
    if (fromEnv !== undefined && fromEnv.trim() !== '') {
      raw = fromEnv.trim();
      source = 'environment';
    } else {
      raw = PRODUCTION_BASE_URL;
      source = 'default';
    }
  }

  const url = parse(raw, source);
  assertUsable(url, raw, options.allowInsecureLoopback === true);

  const baseUrl = `${url.origin}${stripTrailingSlash(url.pathname)}`;
  return {
    baseUrl,
    origin: url.origin,
    source,
    isProduction: url.origin === new URL(PRODUCTION_BASE_URL).origin,
  };
}

function parse(raw: string, source: ResolvedEndpoint['source']): URL {
  try {
    return new URL(raw);
  } catch {
    throw new EventiumRuntimeError(
      `The Eventium base URL from ${describeSource(source)} is not a valid URL: ${raw}`,
      { code: 'INVALID_BASE_URL' },
    );
  }
}

function assertUsable(url: URL, raw: string, allowInsecureLoopback: boolean): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new EventiumRuntimeError(
      `The Eventium base URL must be http or https, not ${url.protocol} (${raw}).`,
      { code: 'INVALID_BASE_URL' },
    );
  }

  // Credentials in the URL would be logged by every proxy on the way.
  if (url.username !== '' || url.password !== '') {
    throw new EventiumRuntimeError(
      'The Eventium base URL must not embed credentials. Pass the API key separately.',
      { code: 'INVALID_BASE_URL' },
    );
  }

  if (url.search !== '' || url.hash !== '') {
    throw new EventiumRuntimeError(
      `The Eventium base URL must not carry a query or fragment: ${raw}`,
      { code: 'INVALID_BASE_URL' },
    );
  }

  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new EventiumRuntimeError(
        `Refusing to send a developer credential over plaintext HTTP to ${url.host}. ` +
          'Use https, or point at a loopback address for local development.',
        { code: 'INSECURE_BASE_URL' },
      );
    }
    if (!allowInsecureLoopback) {
      throw new EventiumRuntimeError(
        `The base URL ${raw} is plaintext HTTP. Loopback HTTP is allowed only when it is ` +
          'asked for explicitly — pass --allow-insecure-loopback, so that running against a ' +
          'local gateway is a deliberate act rather than a default.',
        { code: 'INSECURE_BASE_URL' },
      );
    }
  }
}

function stripTrailingSlash(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '/' ? '' : trimmed;
}

function describeSource(source: ResolvedEndpoint['source']): string {
  switch (source) {
    case 'explicit':
      return 'configuration';
    case 'environment':
      return `the ${ENV_BASE_URL} environment variable`;
    default:
      return 'the built-in default';
  }
}

/**
 * The key a credential is filed under.
 *
 * Binding the credential to its origin is what turns a misconfigured base URL
 * into an authentication failure rather than a credential disclosure: the key
 * for `https://api.eventium.ai` simply is not found when the base points
 * elsewhere.
 */
export function credentialKey(origin: string): string {
  return `eventium:${origin.toLowerCase()}`;
}

/**
 * Whether `candidate` is the same origin a credential was issued for.
 * Compared on parsed origins, so `https://api.eventium.ai:443/` and
 * `https://api.eventium.ai` are the same and a lookalike host is not.
 */
export function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin.toLowerCase() === new URL(right).origin.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Where a developer manages credentials in a browser.
 *
 * Derived from the configured base URL rather than hardcoded, so a
 * non-production endpoint points at its own portal instead of sending someone
 * to production — the same reason credentials are keyed on origin.
 *
 * It lives here, in the runtime, because both clients need it and both tell a
 * developer to go there when an operation is session-only. Two copies were
 * written first; the second was given a comment promising a test that the two
 * agreed, which is the weaker fix and one I have already been caught making
 * today. One implementation has no drift to detect.
 *
 * Not a UI concern despite being a destination shown to a user: it is URL
 * arithmetic, and it imports nothing (see `test/no-ui-imports.test.ts`).
 */
export function portalKeysUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    // Only the leading `api.` label, so `api.eventium.ai` becomes
    // `developer.eventium.ai` while a host that merely contains "api" is left
    // alone. A host with no `api.` prefix keeps its own name rather than being
    // rewritten into a guess.
    url.hostname = url.hostname.replace(/^api\./, 'developer.');
    url.pathname = '/docs/keys/';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    // An unparseable base URL is not a reason to show nothing: production is
    // the right default for a destination a human will read and click.
    return 'https://developer.eventium.ai/docs/keys/';
  }
}
