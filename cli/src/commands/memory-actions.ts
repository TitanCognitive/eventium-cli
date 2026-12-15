/**
 * The actions `eventium memory` understands: ONE table, read by the dispatcher,
 * by the help text and by the tests.
 *
 * The help used to be a hand-written line, "[recall <query> | list | status]",
 * beside a dispatcher that also knew init, clients, repair, remove and
 * remember. It listed three of eight actions, hid that `recent` is `list`, and
 * said "Nothing is uploaded by this command" above an action that stores text.
 * A reader concluded the CLI could not write to memory at all.
 *
 * `writes` is stated per action so the help can say truthfully what each one
 * changes, and so a test can refuse a blanket "this command does not write"
 * while any action here does.
 */
export interface MemoryAction {
  name: string;
  aliases: readonly string[];
  /** Argument synopsis shown in usage; empty when the action takes none. */
  args: string;
  summary: string;
  /** What running it changes. `nothing` means it only reads. */
  writes: 'nothing' | 'project memory' | 'MCP client configuration on this machine';
}

export const MEMORY_ACTIONS: readonly MemoryAction[] = [
  { name: 'status', aliases: [], args: '', summary: 'Show which credential and endpoint memory would use.', writes: 'nothing' },
  { name: 'recall', aliases: [], args: '<query>', summary: 'Search project memory. Ask in a full sentence.', writes: 'nothing' },
  { name: 'list', aliases: ['recent'], args: '[--limit <n>]', summary: 'Show the most recently stored memories.', writes: 'nothing' },
  { name: 'remember', aliases: [], args: '<text>', summary: 'Store text in project memory. Asks first in a terminal.', writes: 'project memory' },
  { name: 'init', aliases: [], args: '', summary: 'Add the Eventium MCP server to your installed MCP clients.', writes: 'MCP client configuration on this machine' },
  { name: 'clients', aliases: [], args: '', summary: 'Show which MCP clients are configured.', writes: 'nothing' },
  { name: 'repair', aliases: [], args: '', summary: 'Fix an Eventium entry in an MCP client configuration.', writes: 'MCP client configuration on this machine' },
  { name: 'remove', aliases: ['uninstall'], args: '', summary: 'Remove the Eventium entry from MCP client configurations.', writes: 'MCP client configuration on this machine' },
];

/** The action a word names, by name or alias; undefined when it names none. */
export function resolveMemoryAction(word: string): MemoryAction | undefined {
  return MEMORY_ACTIONS.find((action) => action.name === word || action.aliases.includes(word));
}

/** Every word the dispatcher accepts, names first, for the "unknown action" message. */
export function memoryActionWords(): string[] {
  return MEMORY_ACTIONS.flatMap((action) => [action.name, ...action.aliases]);
}

/** The bracketed part of the usage line: every action with its arguments. */
export function memoryUsageActions(): string {
  return MEMORY_ACTIONS.map((action) => (action.args ? `${action.name} ${action.args}` : action.name)).join(' | ');
}

export function memoryUsage(): string {
  return `eventium memory [${memoryUsageActions()}]`;
}

/** The help paragraph: what reads, what writes, and where. Built from the table. */
export function memoryDetail(): string {
  const reads = MEMORY_ACTIONS.filter((a) => a.writes === 'nothing').map((a) => a.name);
  const byTarget = new Map<string, string[]>();
  for (const action of MEMORY_ACTIONS) {
    if (action.writes === 'nothing') continue;
    byTarget.set(action.writes, [...(byTarget.get(action.writes) ?? []), action.name]);
  }
  const list = (names: string[]): string =>
    names.length === 1 ? `\`${names[0]}\`` : `${names.slice(0, -1).map((n) => `\`${n}\``).join(', ')} and \`${names.at(-1)}\``;
  const writes = [...byTarget.entries()].map(([target, names]) => `${list(names)} ${names.length === 1 ? 'writes' : 'write'} ${target}`);
  const aliases = MEMORY_ACTIONS.filter((a) => a.aliases.length > 0).map((a) => `\`${a.aliases.join('`, `')}\` is another name for \`${a.name}\``);
  return (
    'Memory lives in Atlas and is reached through the governed Eventium MCP tools, never directly. ' +
    `${list(reads)} only read. ${writes.join('; ')}. ` +
    `${aliases.join('; ')}.`
  );
}
