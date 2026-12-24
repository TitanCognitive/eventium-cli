/**
 * Argument parsing.
 *
 * Hand-written rather than taken from a dependency, for two reasons: the
 * surface is small, and a CLI that holds credentials is a place to keep the
 * dependency count low. The grammar is the conventional one — `--flag`,
 * `--key value`, `--key=value`, `-abc` as combined short flags, and `--` to
 * stop parsing — with no clever inference about what a bare value belongs to.
 */

export interface ParsedArgs {
  command: string;
  /** Positional arguments after the command. */
  positionals: string[];
  flags: Map<string, string | true>;
  /** Everything after a literal `--`, passed through untouched. */
  passthrough: string[];
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  const passthrough: string[] = [];

  let index = 0;
  let command = '';

  // Leading flags before a command are allowed: `eventium --version`.
  while (index < argv.length) {
    const token = argv[index]!;
    if (token === '--') {
      passthrough.push(...argv.slice(index + 1));
      index = argv.length;
      break;
    }
    if (token.startsWith('-')) {
      index = readFlag(argv, index, flags);
      continue;
    }
    command = token;
    index += 1;
    break;
  }

  while (index < argv.length) {
    const token = argv[index]!;
    if (token === '--') {
      passthrough.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith('-') && token !== '-') {
      index = readFlag(argv, index, flags);
      continue;
    }
    positionals.push(token);
    index += 1;
  }

  return { command, positionals, flags, passthrough };
}

/** Flags that take a value; everything else is boolean. */
const VALUE_FLAGS = new Set([
  'model',
  'base-url',
  'permission-mode',
  'workspace',
  'workspace-id',
  'project-id',
  'max-steps',
  'session',
  'cwd',
  'scope',
  // `eventium memory init --client codex,claude-code`: the client(s) to
  // configure. Without this, `--client codex` parses `codex` as a positional
  // and the selection silently falls back to the default set.
  'client',
  // `eventium exec --attach notes.md "<task>"`: without this, `notes.md`
  // would parse as part of the task and the flag as a bare boolean.
  'attach',
  'tool',
  'limit',
  'format',
  'name',
  'base',
  'api-key',
  'fork',
  'at',
  // Cross-surface handoff: `--handle "session=... request=... cursor=..."`,
  // the text the VS Code picker copies. A VALUE flag -- without this,
  // `--handle "..."` parses as a boolean and the handle becomes a positional.
  'handle',
  // The execution to cancel, when not taken from a handle.
  'request',
  // Replay position: the Last-Event-ID to resume a session's events from.
  'since',
  // The project a session belongs to. Request recovery addresses one exact
  // (project, session, request) tuple and the server checks them against each
  // other, so this is not inferable from the other two.
  'project',
  // `eventium exec --remote --create-project my-app`: the name for a project created inline with
  // the session. Without this, `--create-project my-app` parses `my-app` as a positional (the task).
  'create-project',
  // Session management. Without these, `--rename x --title y` parses
  // `--rename` as a BOOLEAN and `x` as a positional, so the command
  // silently falls through to the listing — which is how it first behaved,
  // printing the list footer and reporting success.
  'rename',
  'title',
  'delete',
  'note',
  'turn',
]);

function readFlag(argv: readonly string[], index: number, flags: Map<string, string | true>): number {
  const token = argv[index]!;

  if (token.startsWith('--')) {
    const body = token.slice(2);
    const equals = body.indexOf('=');
    if (equals !== -1) {
      flags.set(body.slice(0, equals), body.slice(equals + 1));
      return index + 1;
    }
    // `--no-foo` is the negation of `--foo`, which is the convention users
    // expect and avoids inventing `--foo=false`.
    if (body.startsWith('no-')) {
      flags.set(body.slice(3), '');
      return index + 1;
    }
    if (VALUE_FLAGS.has(body)) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags.set(body, next);
        return index + 2;
      }
    }
    flags.set(body, true);
    return index + 1;
  }

  // Short flags: `-h`, and `-abc` as three.
  for (const character of token.slice(1)) {
    flags.set(character, true);
  }
  return index + 1;
}

export function flagString(args: ParsedArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = args.flags.get(name);
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

export function flagBoolean(args: ParsedArgs, ...names: string[]): boolean | undefined {
  for (const name of names) {
    if (!args.flags.has(name)) continue;
    const value = args.flags.get(name);
    // `--no-x` sets an empty string, which reads as false.
    if (value === '') return false;
    if (value === true) return true;
    if (typeof value === 'string') return value !== 'false' && value !== '0';
  }
  return undefined;
}

export function flagNumber(args: ParsedArgs, ...names: string[]): number | undefined {
  const raw = flagString(args, ...names);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}
