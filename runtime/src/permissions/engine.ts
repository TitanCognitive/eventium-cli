/**
 * Permission enforcement for tool calls.
 *
 * Three rules make this safe rather than decorative:
 *
 *  1. **No prompter means deny.** A non-interactive run with nothing to ask
 *     denies every gated action. The engine never escalates to "allow" because
 *     asking was impossible. This is the same posture the platform supervisor
 *     runs under (`--permission-prompts none` → prompts auto-DENIED, never
 *     bypassed).
 *  2. **Deny rules beat allow rules**, always, regardless of order.
 *  3. **Remembered answers are scoped to the session**, keyed on tool plus a
 *     normalised target, so "yes to editing src/index.ts" is not "yes to
 *     editing anything".
 */

import type {
  PermissionSource,
  PermissionMode,
  PermissionOutcome,
  PermissionPrompter,
  PermissionRequest,
  ToolRisk,
} from '../types.js';

export interface PermissionRule {
  /** Tool name, or `*` for any tool. */
  tool: string;
  /**
   * Optional target matcher. For file tools it matches the workspace-relative
   * path; for `exec` it matches the command line. A leading `!` is not special
   * — use `effect: 'deny'`.
   */
  pattern?: string;
  effect: 'allow' | 'deny';
  reason?: string;
}

export interface PermissionEngineOptions {
  mode: PermissionMode;
  rules?: readonly PermissionRule[];
  prompter?: PermissionPrompter;
  /** Called for every decision, allow or deny. */
  onDecision?: (request: PermissionRequest, outcome: PermissionOutcome) => void;
  /** Pre-seeded remembered keys, e.g. restored from a session checkpoint. */
  remembered?: readonly string[];
}

/**
 * Commands refused outright in every mode. These are not a complete list of
 * dangerous commands — no such list exists — but each one is destructive beyond
 * the workspace, and an agent has no business issuing them unprompted.
 */
const HARD_DENIED_COMMAND_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /\brm\s+(-[a-zA-Z]*\s+)*-?[a-zA-Z]*[rf][a-zA-Z]*\s+\/(?:\s|$)/, reason: 'recursive delete of the filesystem root' },
  { pattern: /\b(mkfs|fdisk|diskpart)\b/i, reason: 'disk formatting' },
  { pattern: /\bdd\s+[^|]*\bof=\/dev\//, reason: 'raw write to a block device' },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/, reason: 'fork bomb' },
  { pattern: /\bshutdown\b|\breboot\b|\bhalt\b/i, reason: 'host power state change' },
  { pattern: /\bgit\s+push\b[^\n]*--force(?!-with-lease)/, reason: 'non-lease force push' },
  { pattern: /\bchmod\s+(-[a-zA-Z]*\s+)*777\s+\//, reason: 'world-writable filesystem root' },
  // The platform runs on a saturated shared host; never let the agent reap
  // production containers or services.
  { pattern: /\bdocker\s+(system\s+prune|rm\b|kill\b)/i, reason: 'destructive Docker operation on a shared host' },
  { pattern: /\b(systemctl|service)\s+(stop|disable|mask)\b/i, reason: 'stopping a host service' },
];

/** Reading is unrestricted in every mode except `deny`. */
/**
 * What a mode permits, before rules, memory or a prompt.
 *
 * ## `strict` used to be `standard` wearing a different name
 *
 * The previous version hoisted `if (risk === 'read') return 'allow'` above the
 * switch, so `strict` could never ask about a read -- making it byte-for-byte
 * identical to `standard` across all four risk tiers. Four modes, three
 * behaviours, and a UI offering both as distinct safety levels.
 *
 * The tell was already in the code: `standard` read
 * `risk === 'write' ? 'ask' : 'ask'`, a conditional whose arms agree. Someone
 * wrote that while intending a distinction and left the shape behind.
 *
 * `strict` now asks before reading too, which is what the name promises and
 * what anyone selecting it over the default was asking for. It is not the
 * default, so this changes behaviour only for someone who explicitly chose
 * more strictness than `standard` and was not getting any.
 *
 * `permissions.test.ts` asserts no two modes produce the same policy, probing
 * through the public API rather than this function -- a guard that fails if
 * two modes ever collapse again.
 */
/**
 * A risk that ALWAYS asks, except in `deny` mode where it is denied; that an
 * allow rule cannot grant; and whose answer is never remembered.
 *
 * Today that is `memory_write`: a write to shared project memory, which later
 * turns and other people read back. A remembered "allow for this session" is
 * keyed `tool:risk:paths`, and a memory write has no paths, so one answer would
 * cover every later write in the session; `trusted` mode would allow it with no
 * question at all. Either way text could reach memory that no person read,
 * which is the planted-instruction path. Security review,
 * 2026-12-23. Exported so a prompt can leave out "always allow" for these.
 */
export function isAlwaysAskRisk(risk: ToolRisk): boolean {
  return risk === 'memory_write';
}

function baselineDecision(mode: PermissionMode, risk: ToolRisk): 'allow' | 'ask' | 'deny' {
  if (isAlwaysAskRisk(risk)) return mode === 'deny' ? 'deny' : 'ask';
  switch (mode) {
    // Reads only, and never a question: the point of this mode is that it
    // cannot block on a prompt nobody is there to answer.
    case 'deny':
      return risk === 'read' ? 'allow' : 'deny';
    // Everything is a question, reads included.
    case 'strict':
      return 'ask';
    case 'standard':
      return risk === 'read' ? 'allow' : 'ask';
    case 'trusted':
      return risk === 'read' || risk === 'write' ? 'allow' : 'ask';
    // An unrecognised mode asks rather than allows: the runtime never
    // escalates its own privileges on the strength of a typo.
    default:
      return 'ask';
  }
}

export class PermissionEngine {
  private readonly mode: PermissionMode;
  private readonly rules: readonly PermissionRule[];
  private readonly prompter?: PermissionPrompter;
  private readonly onDecision?: PermissionEngineOptions['onDecision'];
  private readonly remembered: Set<string>;

  constructor(options: PermissionEngineOptions) {
    this.mode = options.mode;
    this.rules = options.rules ?? [];
    this.prompter = options.prompter;
    this.onDecision = options.onDecision;
    this.remembered = new Set(options.remembered ?? []);
  }

  get currentMode(): PermissionMode {
    return this.mode;
  }

  /** Remembered keys, for persisting into a session checkpoint. */
  rememberedKeys(): string[] {
    return [...this.remembered].sort();
  }

  async check(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> {
    const outcome = await this.evaluate(request, signal);
    this.onDecision?.(request, outcome);
    return outcome;
  }

  /**
   * The return type requires `source`, unlike {@link PermissionOutcome}.
   *
   * That is the whole enforcement mechanism: a branch added here without a
   * source does not compile, so the field cannot quietly go missing on the
   * path a UI depends on. A test could only have covered the branches
   * someone remembered to write one for.
   */
  private async evaluate(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionOutcome & { source: PermissionSource }> {
    // 1. Hard denials — not overridable by rules, mode or the user.
    const hard = hardDenial(request);
    if (hard) {
      return {
        decision: 'deny',
        reason: `Refused: ${hard}. This is blocked unconditionally.`,
        source: 'hard-deny',
      };
    }

    // 2. Explicit deny rules beat everything that follows.
    const denyRule = this.rules.find((rule) => rule.effect === 'deny' && ruleMatches(rule, request));
    if (denyRule) {
      return {
        decision: 'deny',
        reason: denyRule.reason ?? `Denied by rule ${describeRule(denyRule)}.`,
        source: 'rule',
      };
    }

    // 3. Explicit allow rules. Not for an always-ask risk: a rule (even `*`)
    // granting a memory write would be the unread write the tier exists to stop.
    // Deny rules above still apply to it.
    const allowRule = isAlwaysAskRisk(request.risk)
      ? undefined
      : this.rules.find((rule) => rule.effect === 'allow' && ruleMatches(rule, request));
    if (allowRule) {
      return {
        decision: 'allow',
        reason: allowRule.reason ?? `Allowed by rule ${describeRule(allowRule)}.`,
        source: 'rule',
      };
    }

    // 4. Already answered this session.
    const key = rememberKey(request);
    if (!isAlwaysAskRisk(request.risk) && this.remembered.has(key)) {
      return {
        decision: 'allow',
        reason: 'Allowed earlier in this session.',
        source: 'remembered',
      };
    }

    // 5. Mode baseline.
    const baseline = baselineDecision(this.mode, request.risk);
    if (baseline === 'allow') {
      return {
        decision: 'allow',
        reason: `Permitted by the ${this.mode} permission mode.`,
        source: 'mode',
      };
    }
    if (baseline === 'deny') {
      return {
        decision: 'deny',
        reason: `The ${this.mode} permission mode denies ${request.risk} actions.`,
        source: 'mode',
      };
    }

    // 6. Ask — and if we cannot, deny.
    if (!this.prompter) {
      return {
        decision: 'deny',
        reason:
          'This action needs confirmation and the session is non-interactive, so it was denied. ' +
          'Re-run interactively, or grant it explicitly with an allow rule.',
        source: 'non-interactive',
      };
    }

    if (signal.aborted) {
      return {
        decision: 'deny',
        reason: 'Cancelled before the permission prompt was answered.',
        source: 'cancelled',
      };
    }

    const answer = await this.prompter(request, signal);
    // An always-ask answer is never cached, whatever the prompter sent.
    if (answer.decision === 'allow' && answer.remember && !isAlwaysAskRisk(request.risk)) {
      this.remembered.add(key);
    }
    // The source is stamped here rather than taken from the answer: the
    // prompter reports what the USER said, and the policy branch is this
    // engine's fact about how the question came to be asked. A prompter
    // setting its own source would be asserting something it cannot know,
    // so whatever it sent is overwritten.
    return { ...answer, source: 'prompt' };
  }
}

function hardDenial(request: PermissionRequest): string | undefined {
  const command = request.command ?? '';
  if (command === '') return undefined;
  for (const entry of HARD_DENIED_COMMAND_PATTERNS) {
    if (entry.pattern.test(command)) return entry.reason;
  }
  return undefined;
}

/**
 * Key a remembered answer on tool plus target, so consent stays narrow.
 * For exec, the first token (the program) is the target: remembering every
 * distinct command line would mean remembering nothing.
 */
export function rememberKey(request: PermissionRequest): string {
  if (request.risk === 'exec') {
    const program = (request.command ?? '').trim().split(/\s+/)[0] ?? '';
    return `${request.tool}:exec:${program}`;
  }
  const targets = (request.paths ?? []).slice().sort().join(',');
  return `${request.tool}:${request.risk}:${targets}`;
}

function describeRule(rule: PermissionRule): string {
  return rule.pattern ? `${rule.tool} ${rule.pattern}` : rule.tool;
}

function ruleMatches(rule: PermissionRule, request: PermissionRequest): boolean {
  if (rule.tool !== '*' && rule.tool !== request.tool) return false;
  if (!rule.pattern) return true;

  const matcher = globToRegExp(rule.pattern);
  if (request.risk === 'exec') {
    return matcher.test(request.command ?? '');
  }
  const paths = request.paths ?? [];
  if (paths.length === 0) return false;
  // Every touched path must match, so a rule allowing `src/**` does not let a
  // multi-file patch slip a change to `package.json` through alongside it.
  return paths.every((candidate) => matcher.test(candidate));
}

/**
 * Translate a glob to a regular expression.
 *
 * `**` crosses separators, `*` does not, `?` is one non-separator character.
 * Everything else is literal. A pattern with no glob character is treated as a
 * prefix for exec commands and an exact path otherwise — handled by the caller
 * via the anchoring here.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        source += '.*';
        index += 1;
        // Swallow a separator directly after `**` so `src/**` matches `src`.
        if (pattern[index + 1] === '/') index += 1;
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}
