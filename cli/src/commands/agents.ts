/**
 * `eventium agents` — what the agent is, and what it may do here.
 *
 * Honest about scope: this reports the local agent's configuration. Managing
 * the hosted agents in the Eventium marketplace is a separate surface behind
 * an entitlement gate, and this command says so rather than showing an empty
 * list that looks like "you have none".
 */

import type { ParsedArgs } from '../args.js';
import { buildRuntime } from '../agent.js';
import type { Context } from '../context.js';
import { rule } from '../ui/brand.js';

export async function runAgents(context: Context, _args: ParsedArgs): Promise<number> {
  const { style, write } = context;

  write(`\n${style.bold('Local coding agent')}\n\n`);
  // A blank field reads as a value the product failed to render. When
  // nothing is configured the gateway chooses at turn time, and saying so
  // is the honest rendering of "unset".
  write(
    `  ${style.dim('model')}            ` +
      `${context.model || style.dim('(none configured \u2014 the gateway chooses at turn time)')}\n`,
  );
  write(`  ${style.dim('permission mode')}  ${context.permissionMode}\n`);
  write(`  ${style.dim('workspace')}        ${context.workspaceRoot}\n`);
  write(`  ${style.dim('endpoint')}         ${context.endpoint.baseUrl}\n`);

  const rules = context.config.permissionRules ?? [];
  if (rules.length > 0) {
    write(`\n  ${style.bold('Permission rules')}\n`);
    for (const permissionRule of rules) {
      const effect =
        permissionRule.effect === 'deny' ? style.danger('deny ') : style.ok('allow');
      write(`    ${effect} ${permissionRule.tool}${permissionRule.pattern ? ` ${permissionRule.pattern}` : ''}\n`);
    }
  }

  // Build the runtime only to enumerate the tool set; no transport is needed
  // for that, and requiring a credential to answer "what can it do?" would be
  // a poor trade.
  const runtime = await buildRuntime(context, {
    surface: 'cli',
    nonInteractive: true,
    // Listing tools needs no model, and this transport has none to offer.
    withoutModel: true,
    transport: {
      id: 'inspection',
      description: 'no inference; listing tools only',
      async listModels() {
        return [];
      },
      // eslint-disable-next-line require-yield
      async *turn() {
        throw new Error('The inspection transport does not run turns.');
      },
    },
  });

  try {
    write(`\n${rule(context.style, context.width, 'tools')}\n\n`);
    for (const tool of runtime.tools.list()) {
      const risk =
        tool.risk === 'read'
          ? style.dim('[read] ')
          : tool.risk === 'write'
            ? style.warn('[write]')
            : style.danger('[exec] ');
      write(`  ${risk} ${style.bold(tool.name.padEnd(16))} ${tool.description.split('.')[0]}.\n`);
    }

    write(`\n${style.dim('Hosted marketplace agents are managed in the Developer Portal and need an entitlement.')}\n\n`);
  } finally {
    await runtime.close();
  }

  return 0;
}
