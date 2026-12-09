/**
 * `eventium init` — prepare a repository for the agent.
 *
 * Writes `.eventium/config.json` with what was detected rather than a
 * template full of placeholders, and offers an `EVENTIUM.md` for instructions
 * the agent should follow in this repository.
 *
 * It does not index the repository, upload anything, or scan for secrets. The
 * only thing that leaves the machine is whatever a later turn's context
 * requires, and that is the developer's decision each time.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { detectProjects } from '@eventium/agent-runtime';

import { flagBoolean, type ParsedArgs } from '../args.js';
import { projectConfigPath, saveProjectConfig, type CliConfig } from '../config.js';
import type { Context } from '../context.js';

const INSTRUCTIONS_FILE = 'EVENTIUM.md';

export async function runInit(context: Context, args: ParsedArgs): Promise<number> {
  const { style, glyphs, write } = context;
  const force = flagBoolean(args, 'force') === true;

  write(`\n${style.bold('Setting up')} ${context.workspaceRoot}\n\n`);

  const projects = await detectProjects(context.workspaceRoot);
  if (projects.length === 0) {
    write(`  ${style.warn(glyphs.warn)} No project manifest found in the repository root.\n`);
    write(`    ${style.dim('The agent will run detect_project itself rather than assuming a build system.')}\n`);
  } else {
    for (const project of projects) {
      write(`  ${style.ok(glyphs.check)} ${style.bold(project.label)} ${style.dim(`(${project.evidence})`)}\n`);
      if (project.testCommand) write(`      ${style.dim(`tests: ${project.testCommand}`)}\n`);
      if (project.lintCommand) write(`      ${style.dim(`lint:  ${project.lintCommand}`)}\n`);
      if (project.buildCommand) write(`      ${style.dim(`build: ${project.buildCommand}`)}\n`);
    }
  }

  const configFile = projectConfigPath(context.workspaceRoot);
  const configExists = await exists(configFile);

  if (configExists && !force) {
    write(`\n  ${style.dim(`${path.relative(context.workspaceRoot, configFile)} already exists; left alone. Use --force to overwrite.`)}\n`);
  } else {
    const config: CliConfig = {
      model: context.model,
      permissionMode: context.permissionMode,
      // A starting point that is useful without being permissive: reading is
      // already free, so this only saves prompts on the project's own sources.
      permissionRules: [
        { tool: 'read_file', effect: 'allow' },
        { tool: 'glob_search', effect: 'allow' },
        { tool: 'grep_search', effect: 'allow' },
      ],
    };
    const written = await saveProjectConfig(context.workspaceRoot, config);
    write(`\n  ${style.ok(glyphs.check)} Wrote ${path.relative(context.workspaceRoot, written)}\n`);
  }

  const instructionsFile = path.join(context.workspaceRoot, INSTRUCTIONS_FILE);
  if (await exists(instructionsFile)) {
    write(`  ${style.dim(`${INSTRUCTIONS_FILE} already exists; left alone.`)}\n`);
  } else {
    const create = context.interactive
      ? await context.prompter.confirm(`  Create ${INSTRUCTIONS_FILE} for project instructions?`, true)
      : false;
    if (create) {
      await fs.writeFile(instructionsFile, instructionsTemplate(projects), 'utf8');
      write(`  ${style.ok(glyphs.check)} Wrote ${INSTRUCTIONS_FILE}\n`);
    } else {
      write(
        `  ${style.dim(
          `Skipped ${INSTRUCTIONS_FILE}. The agent also reads AGENTS.md, CLAUDE.md and CONTRIBUTING.md.`,
        )}\n`,
      );
    }
  }

  await noteGitignore(context);

  write(`\n${style.dim('Next: ‘eventium login’ if you have not, then ‘eventium’ to start.')}\n\n`);
  return 0;
}

/**
 * Point out that session data is local and uncommitted.
 *
 * Sessions live under `~/.eventium`, not the repository, so there is nothing
 * to ignore for them — but `.eventium/config.json` IS in the repository and
 * people reasonably assume anything in a dot directory is private. Saying so
 * prevents someone putting a secret there.
 */
async function noteGitignore(context: Context): Promise<void> {
  context.write(
    `  ${context.style.dim(
      '.eventium/config.json is meant to be committed. Sessions and credentials are not in the repository.',
    )}\n`,
  );
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function instructionsTemplate(projects: Awaited<ReturnType<typeof detectProjects>>): string {
  const commands = projects
    .map((project) => {
      const lines = [`- **${project.label}** (detected from \`${project.evidence}\`)`];
      if (project.testCommand) lines.push(`  - tests: \`${project.testCommand}\``);
      if (project.lintCommand) lines.push(`  - lint: \`${project.lintCommand}\``);
      if (project.buildCommand) lines.push(`  - build: \`${project.buildCommand}\``);
      return lines.join('\n');
    })
    .join('\n');

  return `# Project instructions

The Eventium agent reads this file at the start of every session. Write what
someone joining the project would need to know and could not work out from the
code in five minutes.

## Build and test

${commands || '- No project manifest was detected. Add the commands the agent should run.'}

## Conventions

<!-- Naming, error handling, test style, anything the agent should match. -->

## Boundaries

<!--
Things the agent should not touch: generated code, vendored directories,
migrations that have already run. Enforce the important ones with deny rules in
.eventium/config.json as well -- this file is guidance, those are enforcement.
-->
`;
}
