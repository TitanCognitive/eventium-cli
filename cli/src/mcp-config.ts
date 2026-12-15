/**
 * `eventium memory init` — generate and SAFELY MERGE native MCP client
 * configuration so AI coding clients reach Eventium's governed Atlas memory
 * over the hosted MCP endpoint.
 *
 * This module is the correctness-critical core, kept pure (no filesystem, no
 * process) so every invariant below is unit-testable without a client
 * installed. The command layer in `commands/memory.ts` does the IO.
 *
 * Non-negotiable invariants, because the worst failure here is destroying a
 * developer's OTHER MCP servers or leaking a credential:
 *
 *  1. **Never clobber.** Merging only ever touches the `eventium` server entry.
 *     Every other server and every unrelated key in the file is preserved.
 *  2. **Refuse, do not overwrite, a malformed file.** If an existing config is
 *     not parseable, the merge fails BY NAME and writes nothing — a developer's
 *     broken-but-recoverable file is never replaced with ours.
 *  3. **No plaintext credential.** The token is referenced by ENVIRONMENT
 *     VARIABLE name only (`EVENTIUM_MCP_TOKEN`); its value never appears in any
 *     file this module produces.
 *  4. **Idempotent.** Running twice is a no-op the second time: an identical
 *     existing entry reports `unchanged`, not a rewrite.
 *
 * The client formats here are VERIFIED, not guessed (fetched Dec 2026; see the
 * memory note `memory-init-client-mcp-configs`). Claude Code and VS Code
 * (Copilot, portable harness) share one `mcpServers` / `type: "http"` shape.
 * Codex uses TOML `[mcp_servers.<id>]` with `url` + `bearer_token_env_var`.
 * Cursor is deliberately ABSENT: its docs redirected off-domain and were not
 * verifiable, so writing its file from memory is refused until confirmed.
 */

/** The hosted MCP endpoint and the governed Atlas memory tools it exposes. */
export const EVENTIUM_MCP = {
  /** Resolved from `GET /api/public-config.mcp_url` at runtime; this is the fallback. */
  url: 'https://mcp.eventium.ai/mcp',
  /** The key the server is registered under in every client's config. */
  serverKey: 'eventium',
  /**
   * The NAME of the environment variable holding the bearer token — never the
   * token itself. Chosen to avoid the Claude Code trap where credential-style
   * names (anything containing `ANTHROPIC_`, or `NPM_TOKEN`, …) are read as
   * EMPTY inside a remote `url`/`headers`. `EVENTIUM_MCP_TOKEN` is outside that
   * set, so `${EVENTIUM_MCP_TOKEN}` expands normally.
   */
  tokenEnvVar: 'EVENTIUM_MCP_TOKEN',
} as const;

/** How a client stores its MCP configuration. */
export type ConfigFormat = 'json-mcpServers' | 'toml-codex';

export interface ClientConfigTarget {
  /** Where this file lives, relative to the project root or `~`. */
  readonly path: string;
  readonly scope: 'project' | 'user';
  /** Human label for prompts and dry-run output. */
  readonly label: string;
}

export interface SupportedClient {
  readonly id: 'claude-code' | 'vscode' | 'codex';
  readonly label: string;
  readonly format: ConfigFormat;
  /** Candidate config files, most-specific (project) first. */
  readonly targets: readonly ClientConfigTarget[];
  /** Notes surfaced to the user (gotchas, approval steps). */
  readonly note?: string;
}

/**
 * The VERIFIED client registry. `~` is the user home; `{project}` the workspace
 * root — the command layer resolves both. Cursor is intentionally not here.
 */
export const SUPPORTED_CLIENTS: readonly SupportedClient[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    format: 'json-mcpServers',
    targets: [
      { path: '{project}/.mcp.json', scope: 'project', label: 'project .mcp.json' },
      { path: '~/.claude.json', scope: 'user', label: 'user ~/.claude.json' },
    ],
    note: 'A project-scoped server needs one-time approval in Claude Code (it prompts; or `claude mcp reset-project-choices`).',
  },
  {
    id: 'vscode',
    label: 'VS Code (Copilot)',
    format: 'json-mcpServers',
    targets: [
      { path: '{project}/.mcp.json', scope: 'project', label: 'workspace .mcp.json' },
      { path: '~/.copilot/mcp-config.json', scope: 'user', label: 'user mcp-config.json' },
    ],
    note: 'Targets the current portable mcpServers format, not the deprecated .vscode/mcp.json (removed Feb 2027).',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    format: 'toml-codex',
    targets: [
      { path: '~/.codex/config.toml', scope: 'user', label: 'user ~/.codex/config.toml' },
      { path: '{project}/.codex/config.toml', scope: 'project', label: 'project .codex/config.toml (trusted projects only)' },
    ],
  },
];

/**
 * Marker written INTO the entry this tool manages, so a later run can tell its
 * OWN prior write (safe to refresh after an endpoint change) from a user's
 * unrelated MCP server that merely shares the name `eventium` (must never be
 * silently overwritten). `x-` / `x_` is the conventional "extension field,
 * ignore if unknown" prefix, so a client that does not understand it drops it
 * rather than rejecting the config.
 */
export const MANAGED_MARKER = 'x-eventium-managed';
/** TOML spelling of {@link MANAGED_MARKER} (keys cannot contain `-` unquoted). */
export const MANAGED_MARKER_TOML = 'x_eventium_managed';

/** Options common to both merges. */
export interface MergeOptions {
  /**
   * Overwrite an existing `eventium` entry even when it carries no managed
   * marker — i.e. one this tool did not write. Off by default: a collision is
   * a visible refusal, not a silent loss.
   */
  readonly force?: boolean;
  /**
   * The MCP endpoint URL to write. The command layer resolves this from
   * `GET /api/public-config.mcp_url` at init time (falling back to
   * {@link EVENTIUM_MCP.url}); when omitted here, the compiled-in default is
   * used. Resolving at init time is what lets a client config written today
   * point at a moved endpoint tomorrow.
   */
  readonly url?: string;
}

/**
 * The `mcpServers` entry for the JSON clients (Claude Code + VS Code).
 *
 * `type: "http"` is required — a url with no type is treated as stdio and
 * silently skipped. The token is an env reference, never a literal. The
 * {@link MANAGED_MARKER} is what lets a re-run refresh its own entry without
 * clobbering a same-named server the user created.
 */
export function eventiumJsonServerEntry(url: string = EVENTIUM_MCP.url): Record<string, unknown> {
  return {
    type: 'http',
    url,
    headers: {
      Authorization: `Bearer \${${EVENTIUM_MCP.tokenEnvVar}}`,
    },
    [MANAGED_MARKER]: true,
  };
}

/** The outcome of a merge, so the command layer can report accurately. */
export type MergeOutcome = 'created' | 'added' | 'updated' | 'unchanged';

export interface MergeResult {
  /** The full text to write. Absent when `outcome` is `unchanged` (nothing to do). */
  readonly text?: string;
  readonly outcome: MergeOutcome;
}

export class MalformedConfigError extends Error {
  constructor(
    readonly file: string,
    readonly detail: string,
    /** The config syntax this file is expected to be, for the message. */
    syntax: string = 'JSON',
  ) {
    super(
      `${file} exists but could not be safely merged as ${syntax} (${detail}). ` +
        `Refusing to overwrite it — fix or remove the file, then re-run. Nothing was changed.`,
    );
    this.name = 'MalformedConfigError';
  }
}

/**
 * A server named `eventium` already exists that this tool did not write (no
 * {@link MANAGED_MARKER}). Overwriting it would silently destroy a developer's
 * own configuration, so the merge refuses by name — the same shape as the
 * malformed-file refusal — unless {@link MergeOptions.force} is set.
 */
export class ManagedEntryCollisionError extends Error {
  constructor(
    readonly file: string,
    readonly serverKey: string,
  ) {
    super(
      `${file} already defines an MCP server named "${serverKey}" that Eventium did not create ` +
        `(it carries no ${MANAGED_MARKER} marker). Refusing to overwrite your own configuration — ` +
        `nothing was changed. Re-run with --force to replace it, or rename that server first.`,
    );
    this.name = 'ManagedEntryCollisionError';
  }
}

/**
 * The file's dominant line ending, so a merge preserves it instead of rewriting
 * every line. JSON.stringify and the TOML block both emit `\n`; the caller maps
 * `\n` to this. CRLF wins only when it strictly outnumbers bare LFs, so a new or
 * LF file stays LF. This is the common Windows case, not an exotic one.
 */
export function detectEol(source: string): '\r\n' | '\n' {
  const crlf = (source.match(/\r\n/g) ?? []).length;
  const lf = (source.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

/** Whether a parsed server entry was written by this tool (safe to refresh). */
function isManagedJsonEntry(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)[MANAGED_MARKER] === true
  );
}

/**
 * Refresh a managed entry WITHOUT discarding what the user added to it. The
 * marker makes the entry look collaborative, so it is: our canonical fields
 * (type/url/headers.Authorization/marker) win, but any extra top-level key the
 * user set — and any extra header — survives. A custom timeout or header on the
 * eventium entry must not vanish on the next `memory init`.
 */
function preserveManagedJsonEntry(
  current: Record<string, unknown>,
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const currentHeaders =
    typeof current.headers === 'object' && current.headers !== null && !Array.isArray(current.headers)
      ? (current.headers as Record<string, unknown>)
      : {};
  const entryHeaders = (entry.headers as Record<string, unknown> | undefined) ?? {};
  return { ...current, ...entry, headers: { ...currentHeaders, ...entryHeaders } };
}

/**
 * Detect the indentation an existing JSON document uses, so a merge preserves
 * the file's own style instead of imposing one. Defaults to two spaces.
 */
export function detectJsonIndent(source: string): string | number {
  const indent = /\n([ \t]+)"/.exec(source)?.[1];
  if (indent === undefined) return 2;
  return indent.includes('\t') ? '\t' : indent.length;
}

/**
 * Merge the Eventium server into a JSON `mcpServers` config, preserving every
 * other server and key.
 *
 * `existing` is the current file text, or `null`/empty for a new file. Returns
 * the text to write and what changed. Throws {@link MalformedConfigError} when
 * an existing file is present but unparseable — it is never overwritten.
 *
 * Only `mcpServers.eventium` is ever touched. Other servers are carried through
 * by object identity on the parsed value, so they cannot be dropped or
 * reordered by this function; re-serialisation matches the file's own indent.
 */
export function mergeJsonMcpServers(
  existing: string | null,
  fileLabel: string,
  entry?: Record<string, unknown>,
  opts: MergeOptions = {},
): MergeResult {
  const rawSource = existing ?? '';
  // Preserve the file's own bytes around our edit: a leading BOM and the
  // dominant line ending. `.trim()` already drops a leading BOM for parsing,
  // so detect it from the raw source and re-add it on output.
  const hadBom = rawSource.charCodeAt(0) === 0xfeff;
  const eol = detectEol(rawSource);
  const trimmed = rawSource.trim();
  // An explicit entry wins; otherwise build one at the resolved URL (opts.url),
  // falling back to the compiled-in default when the caller did not resolve it.
  const theEntry = entry ?? eventiumJsonServerEntry(opts.url);

  let root: Record<string, unknown>;
  let indent: string | number = 2;

  if (trimmed === '') {
    root = {};
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new MalformedConfigError(fileLabel, error instanceof Error ? error.message : String(error));
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new MalformedConfigError(fileLabel, 'the top level is not a JSON object');
    }
    root = parsed as Record<string, unknown>;
    indent = detectJsonIndent(rawSource);
  }

  // `mcpServers` may be absent, or present-but-not-an-object in a damaged file.
  const serversRaw = root.mcpServers;
  if (serversRaw !== undefined && (serversRaw === null || typeof serversRaw !== 'object' || Array.isArray(serversRaw))) {
    throw new MalformedConfigError(fileLabel, '"mcpServers" is present but is not an object');
  }
  const servers = (serversRaw as Record<string, unknown> | undefined) ?? {};

  const current = servers[EVENTIUM_MCP.serverKey];
  const alreadyPresent = current !== undefined;
  const currentManaged = alreadyPresent && isManagedJsonEntry(current);

  // COLLISION: a same-named entry this tool did not write is the user's own
  // server. Overwriting it (the previous behaviour) silently destroyed their
  // configuration. Refuse unless forced; a managed entry is ours to refresh.
  if (alreadyPresent && !currentManaged && opts.force !== true) {
    throw new ManagedEntryCollisionError(fileLabel, EVENTIUM_MCP.serverKey);
  }

  // On a MANAGED refresh, keep the user's own additions; a forced overwrite of
  // an UNMANAGED entry is wholesale, which is what --force asks for.
  const nextEntry = currentManaged ? preserveManagedJsonEntry(current as Record<string, unknown>, theEntry) : theEntry;

  // Idempotence: writing would not change the entry.
  if (alreadyPresent && JSON.stringify(current) === JSON.stringify(nextEntry)) {
    return { outcome: 'unchanged' };
  }

  const nextServers = { ...servers, [EVENTIUM_MCP.serverKey]: nextEntry };
  const nextRoot = { ...root, mcpServers: nextServers };
  // JSON.stringify emits `\n`; map to the file's own EOL, then re-add the BOM.
  // String-internal newlines are escaped as `\n` text by stringify, so only
  // structural newlines are real `\n` and this replacement is safe.
  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol);
  const text = `${hadBom ? '﻿' : ''}${serialized}${eol}`;

  const outcome: MergeOutcome =
    trimmed === '' ? 'created' : alreadyPresent ? 'updated' : 'added';
  return { text, outcome };
}

// ---------------------------------------------------------------------------
// Codex CLI — TOML
// ---------------------------------------------------------------------------
//
// Schema VERIFIED verbatim from OpenAI's own docs (learn.chatgpt.com
// /docs/extend/mcp, Dec 2026): a Streamable-HTTP MCP server is a
// `[mcp_servers.<name>]` table with `url` (required) and `bearer_token_env_var`
// (optional, the NAME of the env var sent as the Authorization bearer). No
// `experimental_*` / transport flag is required by the current release — the
// docs list Streamable HTTP under supported features with no flag.
//
// Why this is NOT done by parsing-and-reserialising with a TOML library: every
// round-trip TOML serialiser reflows the whole document, dropping comments and
// key ordering. That would VIOLATE invariant 1 (never clobber the rest of the
// file). So the Codex merge is a surgical text edit with a stronger property
// than the JSON one: when the eventium table is absent it is **append-only** and
// touches no existing byte; it never re-serialises the user's other tables.

/** The canonical `[mcp_servers.eventium]` TOML block (no trailing newline). */
export function eventiumCodexTomlBlock(url: string = EVENTIUM_MCP.url): string {
  return [
    `[mcp_servers.${EVENTIUM_MCP.serverKey}]`,
    `url = "${url}"`,
    `bearer_token_env_var = "${EVENTIUM_MCP.tokenEnvVar}"`,
    `${MANAGED_MARKER_TOML} = true`,
  ].join('\n');
}

/** Whether the lines of an existing eventium table were written by this tool. */
function isManagedTomlTable(tableLines: readonly string[]): boolean {
  const marker = new RegExp(`^\\s*${MANAGED_MARKER_TOML}\\s*=\\s*true\\b`);
  return tableLines.some((line) => marker.test(line));
}

/**
 * Refresh a managed Codex table without discarding the user's own additions to
 * it (e.g. `startup_timeout_sec`, a comment). Our canonical keys are re-emitted
 * from {@link eventiumCodexTomlBlock}; any other key line or comment the user
 * added inside the table is carried through after them. The TOML analogue of
 * {@link preserveManagedJsonEntry}.
 */
function preserveManagedTomlTable(tableLines: readonly string[], block: string): string {
  const canonical = ['url', 'bearer_token_env_var', MANAGED_MARKER_TOML];
  const isCanonical = (line: string): boolean =>
    canonical.some((key) => new RegExp(`^\\s*${key}\\s*=`).test(line));
  // Drop the header (line 0) and our canonical keys; keep the user's extras.
  const extras = tableLines
    .slice(1)
    .filter((line) => line.trim() !== '' && !isCanonical(line) && !/^\s*\[/.test(line));
  return extras.length > 0 ? `${block}\n${extras.join('\n')}` : block;
}

/**
 * A TOML table/array-of-tables header: a line whose first non-space character is
 * `[`, bracketing a dotted/quoted key path, optionally trailed by a comment.
 * This is how the merge finds the BOUNDARIES of the eventium table. It is
 * deliberately strict (no `]` inside the brackets) so a multiline inline-array
 * continuation line like `[1, 2,` is not mistaken for a header.
 */
const TOML_HEADER = /^\s*\[\[?[^\]\n]*\]\]?\s*(?:#.*)?$/;

/** The eventium table header specifically, accepting the quoted-key variant. */
const EVENTIUM_TOML_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"eventium"|eventium)\s*\]\s*(?:#.*)?$/;

/**
 * Merge the Eventium server into a Codex `config.toml`, preserving every other
 * table, comment and key.
 *
 * - **Absent** → the canonical block is APPENDED; no existing byte is touched
 *   (only trailing blank lines at EOF are normalised). Outcome `added`, or
 *   `created` for an empty/new file.
 * - **Present and identical** → `unchanged`, nothing to write.
 * - **Present and stale** → only the span from the `[mcp_servers.eventium]`
 *   header to the next table header (or EOF) is replaced; blank padding
 *   immediately around our block is normalised to one line, and all other
 *   tables' own content is preserved verbatim. Outcome `updated`.
 *
 * Throws {@link MalformedConfigError} if the eventium table appears more than
 * once — replacing one of several is ambiguous, so it refuses rather than guess.
 */
export function mergeCodexToml(
  existing: string | null,
  fileLabel: string,
  opts: MergeOptions = {},
): MergeResult {
  const rawSource = existing ?? '';
  const hadBom = rawSource.charCodeAt(0) === 0xfeff;
  const eol = detectEol(rawSource);
  const block = eventiumCodexTomlBlock(opts.url);
  // Work in `\n` space (split on either EOL), then map back to the file's own
  // EOL and re-add any BOM on the way out, so a CRLF/BOM file keeps its bytes.
  const body = hadBom ? rawSource.slice(1) : rawSource;
  const lines = body.split(/\r?\n/);
  const emit = (text: string): string => `${hadBom ? '﻿' : ''}${text.replace(/\n/g, eol)}`;

  const eventiumHeaders = lines
    .map((line, i) => (EVENTIUM_TOML_HEADER.test(line) ? i : -1))
    .filter((i) => i >= 0);

  if (eventiumHeaders.length > 1) {
    throw new MalformedConfigError(
      fileLabel,
      `the [mcp_servers.eventium] table appears ${eventiumHeaders.length} times`,
      'TOML',
    );
  }

  // --- Absent: append (or create). No existing byte is rewritten. ---
  if (eventiumHeaders.length === 0) {
    if (body.trim() === '') {
      return { text: emit(`${block}\n`), outcome: 'created' };
    }
    const base = body.replace(/\s*$/, '');
    return { text: emit(`${base}\n\n${block}\n`), outcome: 'added' };
  }

  // --- Present: bound the table and compare / replace. ---
  const start = eventiumHeaders[0]!;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (TOML_HEADER.test(lines[i]!)) {
      end = i;
      break;
    }
  }

  const tableLines = lines.slice(start, end);
  const currentBlock = tableLines.join('\n').replace(/\s*$/, '');
  const managed = isManagedTomlTable(tableLines);

  // COLLISION: a `[mcp_servers.eventium]` table this tool did not write is the
  // user's own. Refuse unless forced; a managed table is ours to refresh.
  if (!managed && opts.force !== true) {
    throw new ManagedEntryCollisionError(fileLabel, EVENTIUM_MCP.serverKey);
  }

  // On a MANAGED refresh, keep the user's own keys in the table. A forced
  // overwrite of an UNMANAGED table is wholesale, as --force asks.
  const newBlock = managed ? preserveManagedTomlTable(tableLines, block) : block;
  if (currentBlock === newBlock) {
    return { outcome: 'unchanged' };
  }

  const beforePart = lines.slice(0, start).join('\n').replace(/\s*$/, '');
  const afterPart = lines.slice(end).join('\n').replace(/^\s*/, '');

  let out = '';
  if (beforePart !== '') out += `${beforePart}\n\n`;
  out += newBlock;
  if (afterPart !== '') out += `\n\n${afterPart}`;
  out = `${out.replace(/\s*$/, '')}\n`;

  return { text: emit(out), outcome: 'updated' };
}

// ---------------------------------------------------------------------------
// Inspection — read-only, for `eventium memory clients` and the status summary
// ---------------------------------------------------------------------------
//
// These answer "what is the state of the eventium entry in this file?" without
// touching disk or throwing. A malformed file is REPORTED as malformed, never
// an exception — the status view wants to show the problem, not abort on it.

/** The state of the eventium MCP entry within one config file. */
export type InstallState = 'absent' | 'managed' | 'foreign' | 'malformed';

export interface InstallInspection {
  readonly state: InstallState;
  /** The configured endpoint URL, when a managed or foreign entry is present. */
  readonly url?: string;
  /** Count of OTHER MCP servers/tables in the file (context; 0 when none/malformed). */
  readonly otherServers: number;
  /** Parse-error detail when `state === 'malformed'`. */
  readonly detail?: string;
}

/** Inspect the eventium entry in a JSON `mcpServers` config. Never throws. */
export function inspectJsonMcpServer(existing: string | null): InstallInspection {
  const trimmed = (existing ?? '').trim();
  if (trimmed === '') return { state: 'absent', otherServers: 0 };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { state: 'malformed', otherServers: 0, detail: error instanceof Error ? error.message : String(error) };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { state: 'malformed', otherServers: 0, detail: 'the top level is not a JSON object' };
  }

  const root = parsed as Record<string, unknown>;
  const serversRaw = root.mcpServers;
  if (serversRaw !== undefined && (serversRaw === null || typeof serversRaw !== 'object' || Array.isArray(serversRaw))) {
    return { state: 'malformed', otherServers: 0, detail: '"mcpServers" is present but is not an object' };
  }
  const servers = (serversRaw as Record<string, unknown> | undefined) ?? {};
  const otherServers = Object.keys(servers).filter((k) => k !== EVENTIUM_MCP.serverKey).length;

  const entry = servers[EVENTIUM_MCP.serverKey];
  if (entry === undefined) return { state: 'absent', otherServers };

  const url =
    typeof entry === 'object' && entry !== null && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).url === 'string'
      ? ((entry as Record<string, unknown>).url as string)
      : undefined;
  return { state: isManagedJsonEntry(entry) ? 'managed' : 'foreign', otherServers, ...(url ? { url } : {}) };
}

/** A Codex `[mcp_servers.<name>]` header, capturing the server name. */
const CODEX_SERVER_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]*)"|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?$/;

/** Inspect the eventium table in a Codex `config.toml`. Never throws. */
export function inspectCodexToml(existing: string | null): InstallInspection {
  const rawSource = existing ?? '';
  const body = rawSource.charCodeAt(0) === 0xfeff ? rawSource.slice(1) : rawSource;
  if (body.trim() === '') return { state: 'absent', otherServers: 0 };

  const lines = body.split(/\r?\n/);
  const otherNames = new Set<string>();
  for (const line of lines) {
    const m = CODEX_SERVER_HEADER.exec(line);
    const name = m?.[1] ?? m?.[2];
    if (name !== undefined && name !== EVENTIUM_MCP.serverKey) otherNames.add(name);
  }
  const otherServers = otherNames.size;

  const eventiumHeaders = lines.map((l, i) => (EVENTIUM_TOML_HEADER.test(l) ? i : -1)).filter((i) => i >= 0);
  if (eventiumHeaders.length === 0) return { state: 'absent', otherServers };
  if (eventiumHeaders.length > 1) {
    return { state: 'malformed', otherServers, detail: `the [mcp_servers.eventium] table appears ${eventiumHeaders.length} times` };
  }

  const start = eventiumHeaders[0]!;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (TOML_HEADER.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const tableLines = lines.slice(start, end);
  const urlLine = tableLines.find((l) => /^\s*url\s*=/.test(l));
  const url = urlLine ? (urlLine.match(/"([^"]*)"/)?.[1] ?? urlLine.match(/'([^']*)'/)?.[1]) : undefined;
  return { state: isManagedTomlTable(tableLines) ? 'managed' : 'foreign', otherServers, ...(url ? { url } : {}) };
}

// ---------------------------------------------------------------------------
// Removal — the inverse of the merge, with the SAME never-clobber discipline
// ---------------------------------------------------------------------------
//
// Removal touches only the eventium entry, and only when it is one this tool
// wrote (carries the managed marker) — unless `--force` is given. A same-named
// server the user created is NEVER deleted silently: that is `refused-foreign`,
// the mirror of the merge's collision refusal. A malformed file is refused too,
// never rewritten. Every other server/table/comment is preserved byte-for-byte.

export type RemoveOutcome = 'removed' | 'absent' | 'refused-foreign' | 'refused-malformed';

export interface RemoveResult {
  /** The text to write. Absent for every outcome but `removed`. */
  readonly text?: string;
  readonly outcome: RemoveOutcome;
  /** Explanation for a refusal. */
  readonly detail?: string;
}

/** Remove the eventium server from a JSON `mcpServers` config, preserving the rest. */
export function removeJsonMcpServer(existing: string | null, _fileLabel: string, opts: MergeOptions = {}): RemoveResult {
  const rawSource = existing ?? '';
  const trimmed = rawSource.trim();
  if (trimmed === '') return { outcome: 'absent' };

  const hadBom = rawSource.charCodeAt(0) === 0xfeff;
  const eol = detectEol(rawSource);

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { outcome: 'refused-malformed', detail: error instanceof Error ? error.message : String(error) };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { outcome: 'refused-malformed', detail: 'the top level is not a JSON object' };
  }
  const root = parsed as Record<string, unknown>;
  const serversRaw = root.mcpServers;
  if (serversRaw !== undefined && (serversRaw === null || typeof serversRaw !== 'object' || Array.isArray(serversRaw))) {
    return { outcome: 'refused-malformed', detail: '"mcpServers" is present but is not an object' };
  }
  const servers = (serversRaw as Record<string, unknown> | undefined) ?? {};
  const entry = servers[EVENTIUM_MCP.serverKey];
  if (entry === undefined) return { outcome: 'absent' };

  // Never delete a same-named server the user created, unless forced.
  if (!isManagedJsonEntry(entry) && opts.force !== true) {
    return {
      outcome: 'refused-foreign',
      detail: `a server named "${EVENTIUM_MCP.serverKey}" that Eventium did not create (no ${MANAGED_MARKER} marker)`,
    };
  }

  const indent = detectJsonIndent(rawSource);
  const nextServers = { ...servers };
  delete nextServers[EVENTIUM_MCP.serverKey];
  // Keep the `mcpServers` key even when it becomes empty: only the eventium
  // entry is ours to touch, and removing the container would be a second edit.
  const nextRoot = { ...root, mcpServers: nextServers };
  const serialized = JSON.stringify(nextRoot, null, indent).replace(/\n/g, eol);
  return { text: `${hadBom ? '﻿' : ''}${serialized}${eol}`, outcome: 'removed' };
}

/** Remove the eventium table from a Codex `config.toml`, preserving the rest. */
export function removeCodexToml(existing: string | null, _fileLabel: string, opts: MergeOptions = {}): RemoveResult {
  const rawSource = existing ?? '';
  const hadBom = rawSource.charCodeAt(0) === 0xfeff;
  const eol = detectEol(rawSource);
  const body = hadBom ? rawSource.slice(1) : rawSource;
  if (body.trim() === '') return { outcome: 'absent' };

  const lines = body.split(/\r?\n/);
  const emit = (text: string): string => `${hadBom ? '﻿' : ''}${text.replace(/\n/g, eol)}`;

  const eventiumHeaders = lines.map((l, i) => (EVENTIUM_TOML_HEADER.test(l) ? i : -1)).filter((i) => i >= 0);
  if (eventiumHeaders.length === 0) return { outcome: 'absent' };
  if (eventiumHeaders.length > 1) {
    return { outcome: 'refused-malformed', detail: `the [mcp_servers.eventium] table appears ${eventiumHeaders.length} times` };
  }

  const start = eventiumHeaders[0]!;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (TOML_HEADER.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const tableLines = lines.slice(start, end);
  if (!isManagedTomlTable(tableLines) && opts.force !== true) {
    return {
      outcome: 'refused-foreign',
      detail: `a [mcp_servers.${EVENTIUM_MCP.serverKey}] table that Eventium did not create (no ${MANAGED_MARKER_TOML} marker)`,
    };
  }

  const beforePart = lines.slice(0, start).join('\n').replace(/\s*$/, '');
  const afterPart = lines.slice(end).join('\n').replace(/^\s*/, '');
  let out = beforePart;
  if (beforePart !== '' && afterPart !== '') out += '\n\n';
  out += afterPart;
  out = out.replace(/\s*$/, '');
  // A file that held only our table becomes empty — left as a 0-byte file, not
  // deleted: deleting a config the developer still owns is not ours to do.
  return { text: emit(out === '' ? '' : `${out}\n`), outcome: 'removed' };
}
