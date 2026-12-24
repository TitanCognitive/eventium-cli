/**
 * `eventium mcp access` — read, grant and revoke external MCP authority.
 *
 * ## Why this exists at all
 *
 * The MCP developer lane needs an `mcp_user_roles` row plus an
 * `atlas_api_access` row, written together from one grant. Without them an API
 * key reaches `mcp.eventium.ai` and is refused 401 with nothing in the product
 * explaining why — which is exactly what `eventium doctor` measured against
 * production for **both** credential kinds.
 *
 * The route, the writer, the revocation and the server-side tests all already
 * exist. **The gap was discovery**: no product surface linked to the
 * external-access route, and no account had ever used it. So the capability
 * was reachable only by someone who
 * already knew the URL. These three commands are this surface's half of
 * closing that; the Developer Portal page is the other half.
 *
 * ## 🔴 Only the read is unprompted
 *
 * The server's own documentation argues the point in writing: the grant is
 * *"an EXPLICIT developer action, never a side effect of loading a page…
 * granting it on page load would hand out standing authority to people who
 * never asked for an external integration."* Closing a discovery gap by making
 * the grant automatic would be precisely the change its author rejected, so:
 *
 *  - `access` performs the **GET only**, which is licensed as side-effect-free
 *    by the server's own `test_reading_writes_no_authority`;
 *  - `access enable` asks first, defaults to **no**, and refuses outright
 *    without a TTY unless `--yes` is passed — an explicit act, never the mere
 *    absence of a terminal;
 *  - `access revoke` is **surfaced, not hidden**, and asks the same way.
 */

import {
  EXTERNAL_ACCESS_PORTAL_URL,
  ExternalAccessRefusal,
  diagnoseExternalAccess,
  enableExternalAccess,
  readExternalAccess,
  revokeExternalAccess,
  type ExternalAccessDiagnosis,
  type ExternalAccessState,
} from '@eventium/agent-runtime';

import { flagBoolean, type ParsedArgs } from '../args.js';
import { requireApiKey, type Context } from '../context.js';
import { wrapText } from '../ui/terminal.js';

export async function runMcpAccess(context: Context, args: ParsedArgs): Promise<number> {
  // `args.positionals[0]` is `access`; the verb is the one after it.
  const verb = args.positionals[1] ?? 'status';

  switch (verb) {
    case 'status':
    case 'show':
      return showAccess(context);
    case 'enable':
    case 'grant':
      return changeAccess(context, args, 'enable');
    case 'revoke':
    case 'disable':
      return changeAccess(context, args, 'revoke');
    default:
      context.write(
        `${context.style.danger(`Unknown action ‘${verb}’.`)} ${context.style.dim(
          'Try: eventium mcp access [status | enable | revoke]',
        )}\n`,
      );
      return 2;
  }
}

/**
 * Render a diagnosis.
 *
 * The state name is for scripts; the sentence is what a developer reads, and
 * the five disabled conditions have genuinely different remedies. Printing
 * `enabled: false` and stopping — which is all the raw response supports —
 * would send four developers out of five to the wrong fix.
 */
function render(context: Context, diagnosis: ExternalAccessDiagnosis, state: ExternalAccessState): void {
  const { style, glyphs, write, width } = context;

  const mark =
    diagnosis.state === 'enabled' ? style.ok(glyphs.check) : style.warn(glyphs.warn);
  write(`\n${mark} ${style.bold(diagnosis.state)}\n`);
  write(`  ${wrapText(diagnosis.detail, width - 2, '  ')}\n`);

  if ('remedy' in diagnosis) {
    write(`  ${style.dim(`→ ${wrapText(diagnosis.remedy, width - 4, '    ')}`)}\n`);
    write(`  ${style.dim('  or run: eventium mcp access enable')}\n`);
  }

  // The raw fields, because a developer comparing this against the portal page
  // or a support thread needs the values and not only the verdict. `""` is
  // printed as `(absent)` rather than as an empty gap, since the server's
  // absent value IS the empty string and a blank line reads as a rendering
  // fault rather than as data.
  const absent = style.dim('(absent)');
  write(
    `\n  ${style.dim('role')}            ${state.role === '' ? absent : state.role}\n` +
      `  ${style.dim('plan')}            ${state.plan === '' ? absent : state.plan}\n` +
      `  ${style.dim('authority kind')}  ${
        state.authorityKind === '' ? absent : state.authorityKind
      }\n` +
      `  ${style.dim('kinds agree')}     ${state.authorityKindsAgree ? 'yes' : 'no'}\n\n`,
  );
}

async function showAccess(context: Context): Promise<number> {
  const apiKey = await requireApiKey(context);
  let state: ExternalAccessState;
  try {
    state = await readExternalAccess({ baseUrl: context.endpoint.baseUrl, apiKey });
  } catch (error) {
    return reportRefusal(context, error, 'read');
  }
  render(context, diagnoseExternalAccess(state), state);
  return 0;
}

/**
 * What the developer is agreeing to, stated before they are asked.
 *
 * Approving a word like "enable" is not consent to standing authority usable
 * outside the website, so the prompt names the three facts that make this
 * different from a setting: it is durable, it reaches Atlas memory from any
 * client holding the key, and it is revocable with one command.
 */
function describeGrant(context: Context): void {
  const { style, write, width } = context;
  write(
    `\n${style.bold('This grants external MCP authority to this account.')}\n` +
      `${wrapText(
        'Any client holding one of this account’s API keys can then reach Atlas ' +
          'memory over MCP from outside the Eventium website. The grant is durable — ' +
          'it does not expire — but it is not irrevocable: the MCP server re-reads the ' +
          'authority rows on every request, so ‘eventium mcp access revoke’ takes ' +
          'effect on the next one.',
        width,
      )}\n\n`,
  );
}

async function changeAccess(
  context: Context,
  args: ParsedArgs,
  action: 'enable' | 'revoke',
): Promise<number> {
  const { style, glyphs, write } = context;

  if (action === 'enable') describeGrant(context);

  const question =
    action === 'enable'
      ? '  Grant external MCP authority to this account?'
      : '  Revoke external MCP authority for this account?';

  if (flagBoolean(args, 'yes') !== true) {
    // NO TTY IS NOT CONSENT. `eventium memory remember` skips its prompt when
    // non-interactive and writes anyway, which is defensible for text the
    // developer typed in the same command; it is not defensible for standing
    // authority, where the thing being authorised is not in the command line.
    // A script says `--yes`, which is an explicit act.
    if (!context.interactive) {
      write(
        `${style.danger('This needs confirmation and there is no terminal to ask on.')}\n` +
          `${style.dim(`  Pass --yes to ${action} it unattended.`)}\n`,
      );
      return 2;
    }
    const confirmed = await context.prompter.confirm(question, false);
    if (!confirmed) {
      write(`  ${style.dim('Nothing changed.')}\n`);
      return 0;
    }
  }

  const apiKey = await requireApiKey(context);
  const options = { baseUrl: context.endpoint.baseUrl, apiKey };

  try {
    if (action === 'enable') {
      const grant = await enableExternalAccess(options);
      write(`${style.ok(glyphs.check)} Granted. ${style.dim(`project ${grant.projectId}`)}\n`);
      render(context, diagnoseExternalAccess(grant), grant);
      // WHAT THE DEVELOPER CAN DO NEXT, which is the only thing that belongs
      // here.
      //
      // 🔴 This line used to read "If this was the first grant on the
      // platform, mcp_user_roles moves 0 → 1." That is true, and it is
      // PROJECT STATUS POINTED AT THE WRONG AUDIENCE: it names an internal
      // table, states an internal acceptance signal,
      // is conditional on a platform fact the developer cannot know, and
      // there is nothing they can do with it. The criterion applies to any
      // user-facing copy: a diagnostic that tells a
      // developer about something only the platform's maintainers can resolve
      // is a status report wearing a terminal's clothes.
      //
      // The acceptance signal still matters, so it is recorded where its
      // audience is maintainers: `EXTERNAL_ACCESS_REACHABILITY_NOTE` in the runtime.
      write(
        style.dim('  Check it reached MCP with: eventium mcp tools\n'),
      );
      return 0;
    }

    const state = await revokeExternalAccess(options);
    write(`${style.ok(glyphs.check)} Revoked.\n`);
    // Deliberately rendered rather than announced as "off": revocation
    // DEACTIVATES the role row and keeps Atlas access, so the state it leaves
    // still shows both rows present and agreeing. Saying "no access" here
    // would contradict the very response that proves the revocation worked.
    render(context, diagnoseExternalAccess(state), state);
    return 0;
  } catch (error) {
    return reportRefusal(context, error, action);
  }
}

/**
 * Say which gate refused, or say that this response does not establish it.
 *
 * Three gates stand in front of this route with three different remedies, and
 * a confident wrong cause is worse than an honest "not established" — the same
 * conclusion `explainMcpRefusal` reached after getting it wrong once.
 */
function reportRefusal(context: Context, error: unknown, action: string): number {
  const { style, write, width } = context;

  if (!(error instanceof ExternalAccessRefusal)) throw error;

  write(`\n${style.danger(`Could not ${action} external MCP access.`)}\n`);
  if (error.said !== undefined) {
    write(`  ${style.dim(`the server said: “${error.said}”`)}\n`);
  }

  const advice = adviseOnRefusal(error);
  write(`  ${wrapText(advice, width - 2, '  ')}\n\n`);
  return 1;
}

export function adviseOnRefusal(error: ExternalAccessRefusal): string {
  // A key can no longer change its own MCP authority (security ruling, 2026-12-24):
  // POST and DELETE need a signed-in session, and a sandbox key is refused outright.
  // Both are stated by the server's own code, so they are routed first.
  if (error.reason === 'EXTERNAL_ACCESS_REQUIRES_SESSION') {
    return (
      'Changing MCP access needs a signed-in session: an API key cannot grant or revoke its ' +
      `own MCP authority. Open ${EXTERNAL_ACCESS_PORTAL_URL}, sign in, and use External access. ` +
      '‘eventium mcp access’ still reads the current state with this key.'
    );
  }
  if (error.reason === 'SANDBOX_CREDENTIAL_NOT_ACCEPTED') {
    return (
      'A sandbox key cannot read or change external MCP access. Use your own API key to ' +
      `read it, or change it on ${EXTERNAL_ACCESS_PORTAL_URL}, signed in.`
    );
  }

  if (error.status === 401) {
    return (
      'No usable credential reached the server. This route takes an API key in ' +
      'X-Api-Key — run ‘eventium login’ or set EVENTIUM_API_KEY, then retry.'
    );
  }

  // THE GATE, BY ITS OWN CODE. Not by status, which all three share.
  if (error.reason === 'outside_published_contract' || error.reason === 'not_in_published_contract') {
    return (
      'The API-key CONTRACT gate refused this, not Eventium’s MCP authority: the ' +
      'operation is withheld from API keys on this deployment. That says nothing ' +
      'about whether this account holds MCP access, so do not request a grant on ' +
      'the strength of it. Enable it from a signed-in session on the developer ' +
      'portal instead.'
    );
  }

  if (error.reason === 'capability_not_in_key_scopes') {
    return (
      'The SCOPE gate refused this: the key is recognised and this operation is ' +
      'outside the scopes it holds. A reissued key with the right scopes may still ' +
      'be refused separately, because MCP authority is a different object from scope.'
    );
  }

  if (error.reason?.startsWith('atlas_entitlement_') === true) {
    return (
      'The Atlas ENTITLEMENT gate refused this, which runs before authorization and ' +
      'is a separate grant again. Resolve the entitlement first; MCP authority may ' +
      'also be missing underneath it.\n' +
      // THE CONTRADICTION A DEVELOPER WILL ACTUALLY HIT, named before they
      // conclude one of the two surfaces is lying.
      //
      // Verified against the server implementation and corroborated here by
      // measurement: the entitlement gate and the key-authorization gate
      // both apply to requests authenticated with X-Api-Key, and not to
      // requests authenticated with a browser session. So the developer
      // portal passes through neither gate and a key-holding
      // client passes through both. A green panel and this 403 are both correct, and
      // without this sentence the only available conclusion is that one of
      // them is broken -- which sends someone to debug a product that is
      // working as designed.
      '    If the developer portal shows external access as ENABLED, that is not a\n' +
      '    contradiction: the portal signs in with a browser session, which this gate\n' +
      '    does not apply to, while an API key passes through it. Both readings are\n' +
      '    correct — the grant is on, and the entitlement is what is missing.'
    );
  }

  if (error.status >= 500) {
    return (
      'The server failed rather than refused. Eventium’s shared edge proxy returns ' +
      'intermittent 502s under load, so retry before concluding anything about this ' +
      'account’s access.'
    );
  }

  return (
    `This response does not name which gate refused (HTTP ${error.status}${
      error.reason === undefined ? '' : `, reason ${error.reason}`
    }), so the cause is not established here. Run ‘eventium doctor’ to narrow it.`
  );
}
