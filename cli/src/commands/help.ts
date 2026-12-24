/**
 * Help text.
 *
 * Written as prose a developer can act on rather than a generated flag dump.
 * Every command says what it does and what it needs; where something is not
 * yet available, the help says so instead of implying it works.
 */

import type { Style } from '../ui/terminal.js';
import { VERSION } from '../version.js';
import { memoryDetail, memoryUsageActions } from './memory-actions.js';

interface CommandHelp {
  usage: string;
  summary: string;
  detail?: string;
  flags?: [string, string][];
}

const COMMANDS: Record<string, CommandHelp> = {
  '': {
    usage: 'eventium',
    summary: 'Start the interactive coding agent in this repository.',
    detail:
      'Reads the repository, proposes changes, and asks before writing or running anything. ' +
      'Ctrl-C stops after the current step and checkpoints the session; press it twice to exit now.',
    flags: [
      ['--model <id>', 'Model to use. See `eventium config models`.'],
      ['--permission-mode <mode>', 'strict | standard | trusted | deny. Default: standard.'],
      ['--diff', 'Print the full diff of every change, not a summary.'],
      ['--max-steps <n>', 'Stop after this many model calls. Default: 40. One request can take several, one per tool round.'],
    ],
  },
  feedback: {
    usage: 'eventium feedback good|poor [--turn N] [--note "…"]',
    summary: 'Mark an answer good or poor in this session’s trail.',
    detail:
      'Written to the session’s activity trail, so it survives the window and can be read ' +
      'back later by the person who wrote it. NOTHING IS SENT ANYWHERE — there is no ' +
      'feedback endpoint on this surface, and a control that looked like it reported something ' +
      'while discarding it would be worse than none. Defaults to the last request.',
    flags: [
      ['--turn <n>', 'Mark the nth request in the session (1 is the first) rather than the last.'],
      ['--note "…"', 'Why. Trimmed at 500 characters.'],
      ['--session <id>', 'A session other than the most recent.'],
    ],
  },
  compact: {
    usage: 'eventium compact [session-id] [--dry-run]',
    summary: 'Fold the earlier turns into a summary to free context.',
    detail:
      'The recent turns are kept word for word and a tool call is never separated from its ' +
      'result, so the agent does not lose the thread of what it is doing. If the summary ' +
      'cannot be produced the conversation is left exactly as it was — a failed compaction ' +
      'must not cost the history it was meant to preserve.',
    flags: [
      ['--dry-run', 'Say what would be folded, without calling the model.'],
      ['--session <id>', 'Compact a session other than the most recent.'],
    ],
  },
  login: {
    usage: 'eventium login',
    summary: 'Sign in.',
    detail:
      'Opens a browser for Eventium memory access (OAuth, PKCE, loopback redirect) and can store a ' +
      'developer API key for the Eventium API. Credentials are kept in your OS keystore where one ' +
      'is available, and the command tells you which backend it used.',
    flags: [
      ['--api-key <key>', 'Store a key you already have, without opening a browser.'],
      ['--no-browser', 'Print the URL instead of launching a browser. For SSH and containers.'],
      ['--scope <scopes>', 'Space-separated memory scopes. Default: read, write, timeline.'],
    ],
  },
  logout: {
    usage: 'eventium logout [--revoke]',
    summary: 'Remove stored credentials for the current API origin.',
    detail:
      'Credentials are keyed per origin, so this signs you out of one endpoint, not all of them. ' +
      'By default it only forgets the credential locally — it stays valid on the server. Use ' +
      '--revoke to also end the sign-in token on the server. It revokes the one token this ' +
      'machine holds and nothing else; an API key is revoked in the Developer Portal.',
    flags: [
      [
        '--revoke',
        'Also revoke this machine’s sign-in token on the server. If the server cannot confirm, ' +
          'the credential is kept and the command says the token may still work.',
      ],
    ],
  },
  init: {
    usage: 'eventium init',
    summary: 'Set up this repository for the agent.',
    detail:
      'Writes .eventium/config.json with the project settings, detects the project type and test ' +
      'command, and offers to create an EVENTIUM.md for instructions the agent should follow here.',
  },
  exec: {
    usage: 'eventium exec "<task>"',
    summary: 'Run one task without the interactive session.',
    detail:
      'For scripts and CI. Streams progress to stderr and the final answer to stdout, so the answer ' +
      'can be piped. Non-interactive by default, which means every action needing confirmation is ' +
      'DENIED rather than assumed: grant what the task needs with --permission-mode or allow rules. ' +
      'With --remote the task runs ON Apex (its workspace) instead of the local runtime.',
    flags: [
      ['--quiet', 'Suppress tool activity; print only the final answer.'],
      ['--attach <path>', 'Send a text file with the task (up to 200,000 bytes; binary files are refused, not converted).'],
      ['--json', 'Emit the result as JSON, including the session id and usage.'],
      ['--permission-mode <mode>', 'Use trusted to permit workspace writes without prompting. Writes to project memory still ask.'],
      ['--max-steps <n>', 'Stop after this many model calls. Default: 40. One request can take several, one per tool round, and each is metered.'],
      ['--remote', 'Run the task on Apex rather than locally. Requires a plan with apex_workspace.'],
      ['--project <id-or-name>', 'With --remote: the existing project to run in (resolved by id or name).'],
      ['--create-project <name>', 'With --remote: create a project inline for this run (first-run path).'],
      ['--engineer', 'With --remote: engineer mode (may write). Needs the artifact_execution capability.'],
    ],
  },
  resume: {
    usage: 'eventium resume [session-id]',
    summary: 'Continue a previous session.',
    detail:
      'With no id, resumes the most recent session in this repository. A short id prefix works, ' +
      'like a git sha. `eventium sessions` lists them.',
  },
  regenerate: {
    usage: 'eventium regenerate [session-id]',
    summary: 'Answer the last request again, in a new branch.',
    detail:
      'Forks the session one request before the end and asks the last request again there, ' +
      'word for word. The original session and its answer are unchanged, so you can resume ' +
      'either. With no id, the most recent session in this repository. Uses the model the ' +
      'session ran with unless --model is given.',
  },
  reattach: {
    usage: 'eventium reattach --handle "<text>" | --session <id> --request <id> --project <id>',
    summary: 'Read one exact execution back, without restarting it.',
    detail:
      'Reattaches to a single execution and shows what the server has durably ' +
      'recorded for it. It CANNOT restart anything: the route is a GET, so it ' +
      'has no create-if-absent semantics and cannot dispatch even if the ' +
      'request id is wrong -- which is exactly when re-posting the same ' +
      'client_request_id WOULD dispatch. ' +
      'Needs all three ids, because the server checks them against each other ' +
      'before any lookup; a handle supplies them in one paste, though a handle ' +
      'minted before projects were carried has no project in it. ' +
      '--since is a SEQUENCE, not a cursor id: this pages on after_sequence ' +
      'while `eventium events` resumes on Last-Event-ID, and a value from one ' +
      'means nothing to the other. ' +
      'IT SAYS WHEN THE HISTORY IS PARTIAL, before showing it: the server caps ' +
      'after_sequence at 10000 and a longer execution cannot be paged to its ' +
      'end through this route. ABSENT means nothing is RECORDED for those ids, ' +
      'which is not a statement about whether work ran.',
  },
  events: {
    usage: 'eventium events --session <id> | --handle "<text>" [--since <cursor>]',
    summary: "Replay a session's durable events from a cursor.",
    detail:
      'Durable replay, and it cannot start anything: the route is a GET, so it ' +
      'has no way to dispatch an execution -- which is what makes replaying ' +
      'safe rather than merely careful. Takes a session id or the whole handle ' +
      'text from the VS Code picker, and with a handle the CURSOR comes along ' +
      'too, so continuing where you left off is one paste rather than two ' +
      'values. Duplicates are dropped and COUNTED, events arriving out of ' +
      'order are reported rather than hidden (the server orders its durable ' +
      'history, so that means something upstream is wrong), and events with no ' +
      'id are counted because they cannot be deduplicated at all. ' +
      'ONE WARNING IT PRINTS FIRST: the server cursor fails OPEN -- an ' +
      'unrecognised position returns the whole history with nothing saying so ' +
      '-- so if the first event is not past your cursor this says the events ' +
      'are NOT new, before printing them. ' +
      'AND IT IS A SNAPSHOT, NOT A LIVE FEED: the server closes the stream ' +
      'after the durable history, so re-run to see anything newer. Replaying ' +
      'a running session shows you where it had got to, not where it is.',
  },
  cancel: {
    usage: 'eventium cancel --request <id> | --handle "<text>"',
    summary: 'Explicitly stop a remote execution.',
    detail:
      'The EXPLICIT half of cancellation, and the distinction matters: losing ' +
      'the connection no longer ends remote work -- a disconnected execution ' +
      'keeps running and can be reattached -- so stopping it is a deliberate ' +
      'act with its own command. Takes the execution id, or the whole handle ' +
      'text copied from the VS Code session picker, which carries it. ' +
      'Two results are kept apart: `cancelled` means the execution is ' +
      'cancelled, while `completed` means it had ALREADY FINISHED ' +
      'SUCCESSFULLY and nothing was stopped -- reported as such rather than as ' +
      'a cancellation. It never claims to be the call that stopped the work, ' +
      'because the server answers a replay identically. And a cancel whose ' +
      'result could not be read reports the outcome as UNKNOWN rather than ' +
      'guessing either way: it is sent once and not retried, since re-sending ' +
      'a write whose outcome is unknown is your decision, not this CLI\'s.',
  },
  approvals: {
    usage: 'eventium approvals --session <id> | --handle "<text>"',
    summary: 'Show what is waiting on a human decision in a session.',
    detail:
      'Approval RECOVERY: a session whose run started on another surface can ' +
      'be read here, so a developer who never saw the approval prompt still ' +
      'learns what is blocked on them. Takes a session id, or the whole ' +
      'handle text copied from the VS Code session picker -- the handle ' +
      'carries the session id, which is the point of it being transferable. ' +
      'Shows awaiting approvals with the execution each one blocks, and ' +
      'already-decided ones too, because "it was already answered" explains a ' +
      'stalled run as often as a pending approval does. It READS ONLY: ' +
      'deciding an approval needs interactive authority and is not available ' +
      'from this client -- answer it in Apex or the web console.',
  },
  projects: {
    usage: 'eventium projects',
    summary: 'List the projects this credential may work in, with repository state.',
    detail:
      'Discovery only -- it creates nothing. Shows each project and the ' +
      'repository binding it carries, keeping three states apart: no ' +
      'repository bound, a binding that has NOT been verified against the ' +
      'provider, and a binding that failed to provision. A project with no ' +
      'repository is a supported state; memory-only work needs no Git ' +
      'repository at all. `*` marks the project this repository is scoped ' +
      'to; set it with `eventium config set projectId <id>`, or per-command ' +
      'with --project-id / EVENTIUM_PROJECT_ID.',
  },
  workspaces: {
    usage: 'eventium workspaces',
    summary: 'List the remote workspaces this credential may use.',
    detail:
      'Discovery only. `workspaceId` was already settable by config, by ' +
      'EVENTIUM_WORKSPACE_ID and by --workspace-id, and the gateway sends it ' +
      'on every turn -- but nothing told you what yours ARE. Listing them is ' +
      'not remote execution and this says nothing about whether a remote task ' +
      'can run. Scope a repository with `eventium config set workspaceId <id>`.',
  },
  sessions: {
    usage: 'eventium sessions',
    summary: 'List sessions for this repository.',
    flags: [['--limit <n>', 'How many to show. Default: 15.']],
  },
  undo: {
    usage: 'eventium undo [--session <id>] [--dry-run] [--yes]',
    summary: "Put back what the last session changed.",
    detail:
      'Restores each file to how the session found it, and deletes files the agent created. ' +
      'A file you have edited since the agent wrote it is listed and LEFT ALONE: the baseline ' +
      'predates your edit as well as the agent\u2019s, so undoing it would discard your work too. ' +
      'Resolve those by hand and run undo again.',
    flags: [
      ['--session <id>', 'Undo this session rather than the most recent.'],
      ['--dry-run', 'Print what would change and stop.'],
      ['--yes', 'Skip the confirmation. For scripts; this deletes files.'],
    ],
  },
  review: {
    usage: 'eventium review [--base <ref>]',
    summary: 'Review the current changes.',
    detail:
      'Reads the working-tree diff and comments on it. With --base, reviews the diff against that ' +
      'commit or branch instead. Read-only: it never edits or commits.',
    flags: [['--base <ref>', 'Compare against this ref rather than the index.']],
  },
  agents: {
    usage: 'eventium agents',
    summary: 'Inspect the agent configuration for this workspace.',
    detail: 'Shows the active model, permission mode, the tools the agent may use, and their risk tiers.',
  },
  memory: {
    // Generated from the dispatcher's own table. A hand-written line here listed
    // three of eight actions and said nothing was uploaded, above `remember`.
    // The command name is written out here, as for every other entry; only the
    // list of actions is generated.
    usage: `eventium memory [${memoryUsageActions()}]`,
    summary: 'Read, store and configure the project memory the agent can reach.',
    detail: memoryDetail(),
  },
  mcp: {
    usage: 'eventium mcp [tools | call <tool> | endpoint | access [enable | revoke]]',
    summary: 'Inspect and exercise MCP integrations.',
    detail:
      'Lists the hosted MCP services and tools your credential can reach, and invokes one. ' +
      '`access` reports whether this account holds the external MCP authority the developer ' +
      'lane requires, and can grant or revoke it. The report is read-only; `enable` grants ' +
      'durable authority and asks first, and `revoke` takes effect on the next request.',
    flags: [
      ['--tool <name>', 'The tool to call.'],
      ['--yes', 'Skip the confirmation for `access enable` or `access revoke`.'],
    ],
  },
  config: {
    usage: 'eventium config [get <key> | set <key> <value> | list | models | path]',
    summary: 'Read and change configuration.',
    detail:
      'Layers, lowest first: ~/.eventium/config.json, then .eventium/config.json in the repository, ' +
      'then environment variables, then flags. `list` shows the resolved values and where each came from.',
    flags: [['--project', 'Write to the repository config rather than the user config.']],
  },
  doctor: {
    usage: 'eventium doctor',
    summary: 'Check that everything the CLI depends on actually works.',
    detail:
      'Probes the API, the agent gateway, the OAuth server and MCP, and reports what each one really ' +
      'answered. It reports an endpoint as unavailable rather than inferring availability from ' +
      'anything else.',
  },
};

export function helpText(style: Style, command?: string): string {
  if (command && command in COMMANDS) {
    return commandHelp(style, command, COMMANDS[command]!);
  }

  const lines: string[] = [];
  lines.push('');
  lines.push(
    `${style.bold('eventium')} ${style.dim(`v${VERSION}`)} — Eventium Apex in the terminal: ` +
      'governed engineering and execution.',
  );
  lines.push('');
  lines.push(style.bold('Usage'));
  lines.push('  eventium                     start the interactive agent here');
  lines.push('  eventium <command> [options]');
  lines.push('');
  lines.push(style.bold('Commands'));

  // Editorial order: sign in, set up, work, inspect, diagnose. A better read
  // than alphabetical, which would open on `agents`.
  const curated = [
    'login',
    'logout',
    'init',
    'exec',
    'resume',
    'regenerate',
    'undo',
    'compact',
    'feedback',
    'sessions',
    'approvals',
    'cancel',
    'events',
    'reattach',
    'projects',
    'workspaces',
    'review',
    'agents',
    'memory',
    'mcp',
    'config',
    'doctor',
  ];

  // DERIVED COMPLETENESS, and not decoration. This list used to BE the
  // rendered set, and it omitted `undo` -- a command that existed, ran, and
  // printed its own `--help`, while being absent from `eventium --help`. A
  // command a developer cannot discover is one they do not have, and that
  // one is the safety feature.
  //
  // A curated array beside `COMMANDS` is a second copy of the registry, and
  // the two drifted the moment a command landed in one and not the other.
  // Appending the remainder keeps the curation and makes omission
  // impossible: a new command can be badly placed, never invisible.
  const order = [
    ...curated.filter((name) => name in COMMANDS),
    ...Object.keys(COMMANDS).filter((name) => name !== '' && !curated.includes(name)),
  ];
  for (const name of order) {
    const entry = COMMANDS[name]!;
    lines.push(`  ${style.bold(name.padEnd(10))} ${entry.summary}`);
  }

  lines.push('');
  lines.push(style.bold('Global options'));
  for (const [flag, description] of [
    ['--model <id>', 'Model to use.'],
    ['--permission-mode <mode>', 'strict | standard | trusted | deny.'],
    ['--base-url <url>', 'Eventium API endpoint. Defaults to https://api.eventium.ai.'],
    ['--diff', 'Print full diffs rather than summaries.'],
    ['--ascii', 'Use ASCII glyphs only.'],
    ['--help, -h', 'Help for a command.'],
    ['--version, -v', 'Print the version.'],
  ] as [string, string][]) {
    lines.push(`  ${style.dim(flag.padEnd(26))} ${description}`);
  }

  lines.push('');
  lines.push(style.dim('  eventium help <command>   for detail on one command'));
  lines.push(style.dim('  eventium doctor           to check your setup'));
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function commandHelp(style: Style, name: string, entry: CommandHelp): string {
  const lines: string[] = ['', `${style.bold(entry.usage)}`, '', `  ${entry.summary}`];
  if (entry.detail) {
    lines.push('');
    for (const line of wrap(entry.detail, 76)) lines.push(`  ${line}`);
  }
  if (entry.flags && entry.flags.length > 0) {
    lines.push('', style.bold('Options'));
    for (const [flag, description] of entry.flags) {
      lines.push(`  ${style.dim(flag.padEnd(28))} ${description}`);
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line === '') line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line !== '') out.push(line);
  return out;
}

export const COMMAND_NAMES = Object.keys(COMMANDS).filter((name) => name !== '');
