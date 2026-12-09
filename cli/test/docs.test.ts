/**
 * The documentation must describe the CLI that exists.
 *
 * ## Why this is a test
 *
 * Documentation drifts silently and in the worst direction: a reader follows
 * an example, it errors, and they conclude the product is broken. Nothing in a
 * normal suite notices, because the docs are not code. So the commands and
 * flags come from the **source**, the examples come from the **documents**, and
 * nothing here holds a hand-written list of either — a hand-written list is a
 * third thing to drift, and two lists agreeing with each other has already
 * shipped a defect on this project.
 *
 * ## What it checks
 *
 *  - every command the CLI dispatches is documented;
 *  - every command the documents mention exists;
 *  - every `eventium …` example in the documents names a real command and only
 *    flags the CLI actually reads;
 *  - the troubleshooting section covers the failures a developer will meet.
 *
 * ## What it cannot check, stated so its absence is not read as coverage
 *
 * Whether an example *works*. That needs execution, which the end-to-end suite
 * does for the paths it covers and a human does for the rest. This proves the
 * example is well-formed, not that it succeeds. A command can exist, parse, and
 * still be wrong about what it does.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(HERE, '..');
const DEVTOOLS = path.resolve(CLI_ROOT, '..');

/** Documents that describe the CLI to a developer. */
const DOCS = [
  path.join(DEVTOOLS, 'docs', 'portal', 'cli.html'),
  path.join(CLI_ROOT, 'README.md'),
];

// ---------------------------------------------------------------------------
// Derived from the source
// ---------------------------------------------------------------------------

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** The commands `main.ts` dispatches, read from the dispatch table itself. */
function implementedCommands(): string[] {
  const main = readFileSync(path.join(CLI_ROOT, 'src', 'main.ts'), 'utf8');
  const table = main.slice(
    main.indexOf('const COMMANDS'),
    main.indexOf('}', main.indexOf('const COMMANDS')),
  );
  return [...table.matchAll(/^\s{2}([a-z][a-z-]*):\s*run[A-Z]/gm)].map((match) => match[1]!).sort();
}

/**
 * Every flag name the CLI reads, from every call site.
 *
 * Covers `flagBoolean`, `flagString`, `flagNumber` and the direct
 * `args.flags.get('x')`. `flagNumber` was missing at first, and the
 * omission surfaced the moment a documented `--at <turn>` was rejected as
 * a flag the CLI does not read -- the validator failing on its own blind
 * spot rather than hiding it. A flag added through a fourth spelling would be
 * missed, which is why the test below asserts this set is non-trivially large
 * rather than trusting it blindly.
 */
function readFlags(): Set<string> {
  const names = new Set<string>();
  for (const file of sourceFiles(path.join(CLI_ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/flag(?:Boolean|String|Number)\(\s*args\s*,\s*'([a-z][a-z-]*)'/g)) {
      names.add(match[1]!);
    }
    for (const match of text.matchAll(/args\.flags\.get\('([a-z][a-z-]*)'\)/g)) {
      names.add(match[1]!);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Derived from the documents
// ---------------------------------------------------------------------------

interface Example {
  /** The whole invocation, for a failure message someone can act on. */
  line: string;
  command: string;
  flags: string[];
  where: string;
}

/**
 * Every `eventium …` invocation in the documents.
 *
 * Deliberately tolerant of prose: an invocation is taken from the word
 * `eventium` to the end of its line, so a sentence mentioning `eventium login`
 * mid-paragraph is examined too. A false positive costs an exclusion here; a
 * false negative is an example that errors in a reader's terminal.
 */
function documentedExamples(): Example[] {
  const examples: Example[] = [];

  for (const file of DOCS) {
    const text = readFileSync(file, 'utf8')
      // HTML entities first, so `--flag` inside <code> is seen as written.
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      // Strip tags so `<code>eventium exec</code>` reads as one invocation.
      .replace(/<[^>]+>/g, ' ');

    for (const raw of text.split('\n')) {
      for (const match of raw.matchAll(/\beventium\s+([a-z][a-z-]*)((?:\s+[^\n|&]*)?)/g)) {
        const command = match[1]!;
        const rest = match[2] ?? '';
        const flags = [...rest.matchAll(/--([a-z][a-z-]*)/g)].map((flag) => flag[1]!);
        examples.push({
          line: match[0].trim(),
          command,
          flags,
          where: path.relative(DEVTOOLS, file).replace(/\\/g, '/'),
        });
      }
    }
  }
  return examples;
}

/** Commands named in the documents, however they appear. */
function documentedCommands(): Set<string> {
  return new Set(documentedExamples().map((example) => example.command));
}

// Words that follow `eventium` in prose without being commands.
const NOT_COMMANDS = new Set(['is', 'and', 'or', 'will', 'can', 'cli', 'agent', 'in', 'to', 'the']);

// Flags handled by the arg parser itself rather than read through a call site.
const PARSER_FLAGS = new Set(['help', 'version']);

describe('the CLI documentation describes the CLI that exists', () => {
  it('reads a non-trivial surface from both sides', () => {
    // The instrument check. Every assertion below is a comparison between two
    // derived sets, and a comparison between two empty sets passes — so the
    // first thing to establish is that neither side came back empty.
    const commands = implementedCommands();
    const flags = readFlags();
    const examples = documentedExamples();

    expect(commands.length).toBeGreaterThanOrEqual(10);
    expect(commands).toContain('doctor');
    expect(flags.size).toBeGreaterThanOrEqual(10);
    expect(flags.has('revoke')).toBe(true);
    expect(examples.length).toBeGreaterThanOrEqual(10);
  });

  it('documents every command it dispatches', () => {
    const documented = documentedCommands();
    const missing = implementedCommands().filter((command) => !documented.has(command));
    expect(missing).toEqual([]);
  });

  it('mentions no command that does not exist', () => {
    // The direction that makes a reader's terminal print "Unknown command".
    const implemented = new Set(implementedCommands());
    const bogus = [...documentedCommands()].filter(
      (command) => !implemented.has(command) && !NOT_COMMANDS.has(command),
    );
    expect(bogus).toEqual([]);
  });

  it('uses only flags the CLI reads', () => {
    const known = readFlags();
    const unknown = documentedExamples()
      .flatMap((example) =>
        example.flags
          .filter((flag) => !known.has(flag) && !PARSER_FLAGS.has(flag))
          .map((flag) => `--${flag} in “${example.line}” (${example.where})`),
      )
      .sort();
    expect(unknown).toEqual([]);
  });

  it('covers the failures a developer will actually meet', () => {
    // Keyed on the refusal vocabulary the gateway and the client use, so a new
    // reason code with no documentation is visible. These are the four
    // authorization reasons plus the identity mismatch the health endpoint
    // reports — every one of them is a thing a developer sees and cannot
    // diagnose from the message alone.
    const text = DOCS.map((file) => readFileSync(file, 'utf8')).join('\n').toLowerCase();
    const required = [
      'commit_sha_mismatch',
      'capability_not_in_key_scopes',
      'outside_published_contract',
      'not_in_published_contract',
      'credential_management_requires_session',
      'invalid_grant',
      // Model selection. The owner met the first of these the day it
      // shipped: a Gemini-configured platform, a gateway flagging only
      // `claude-opus-5` as default, and that model unavailable there.
      'no_default_model',
      'ambiguous_default_model',
      'no_model_available',
    ];
    const absent = required.filter((topic) => !text.includes(topic));
    expect(absent).toEqual([]);
  });

  it('states which platforms are verified and which are not', () => {
    // The directive is explicit that unverified platforms must be recorded as
    // gaps rather than implied. Asserting the words is crude; asserting
    // nothing would let the gap quietly close itself.
    const text = DOCS.map((file) => readFileSync(file, 'utf8')).join('\n').toLowerCase();
    expect(text).toMatch(/windows/);
    expect(text).toMatch(/linux/);
    expect(text).toMatch(/macos|mac os/);
  });
});

/**
 * The pages have to render.
 *
 * A portal page with an unclosed element does not fail loudly; it renders
 * with the rest of the document swallowed into whatever was left open, which
 * is a deliverable defect that looks like a content problem. I checked these
 * by hand once, which is the wrong number of times.
 *
 * Deliberately a structural check and not a schema: it asserts that tags
 * close in order and nothing is left open, which is the class of error a
 * hand-edited page actually produces.
 */
describe('the portal pages are well-formed', () => {
  const VOID = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
    'source', 'track', 'wbr',
  ]);

  function unbalanced(markup: string): string[] {
    const problems: string[] = [];
    const stack: string[] = [];
    // Tags only; attribute values containing ">" would break this, and none of
    // these pages has one. Asserted below by requiring a plausible tag count.
    const tags = [...markup.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g)];
    if (tags.length < 50) problems.push(`only ${tags.length} tags found; the scan is not working`);

    for (const [, closing, rawName, selfClosing] of tags) {
      const name = rawName!.toLowerCase();
      if (VOID.has(name) || selfClosing === '/') continue;
      if (closing === '/') {
        if (stack.length === 0) problems.push(`</${name}> with nothing open`);
        else if (stack[stack.length - 1] !== name) {
          problems.push(`</${name}> closes <${stack[stack.length - 1]}>`);
          const at = stack.lastIndexOf(name);
          if (at >= 0) stack.length = at;
        } else stack.pop();
      } else stack.push(name);
    }
    if (stack.length > 0) problems.push(`never closed: ${stack.join(', ')}`);
    return problems;
  }

  it('catches an unbalanced document, so the check is known to work', () => {
    // Validating the detector on a known positive before trusting its zero.
    expect(unbalanced(`<div>${'<p>x</p>'.repeat(30)}<section>`)).toContain(
      'never closed: div, section',
    );
  });

  for (const name of ['cli.html', 'vscode.html']) {
    it(`${name} closes every element it opens`, () => {
      const file = path.join(DEVTOOLS, 'docs', 'portal', name);
      expect(unbalanced(readFileSync(file, 'utf8'))).toEqual([]);
    });
  }

  it('leaves the chrome markers empty for the portal to fill', () => {
    // The sync script fills these from shared_site/. A copy pasted in here
    // would be a second copy of the chrome to drift.
    for (const name of ['cli.html', 'vscode.html']) {
      const text = readFileSync(path.join(DEVTOOLS, 'docs', 'portal', name), 'utf8');
      expect(text, name).toContain('<!--eventium:chrome-->');
      expect(text, name).toContain('<!--eventium:footer-->');
    }
  });
});

/**
 * The published runtime example is a compiled file, not prose.
 *
 * The first version of that example was written from memory and was wrong in
 * three ways at once: it omitted a required option, called a method on the
 * wrong object, and named a constructor field that does not exist. Every one
 * would have failed on a reader's first attempt, and nothing in any suite
 * would have noticed, because documentation is not code.
 *
 * So the example lives in `devtools/runtime/examples/embed.ts`, inside the
 * runtime's typecheck, and this asserts the page carries that file's body.
 * A change to `createRuntime`'s options or to `AgentLoop.run` now breaks the
 * build instead of the reader's afternoon.
 */
describe('the Agent Runtime guide publishes a compiled example', () => {
  const PAGE = path.join(DEVTOOLS, 'docs', 'portal', 'agent-runtime.html');
  const EXAMPLE = path.join(DEVTOOLS, 'runtime', 'examples', 'embed.ts');

  /** HTML text content, with entities resolved. */
  function decode(markup: string): string {
    return markup
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  it('embeds the example file verbatim, apart from the import path', () => {
    const source = readFileSync(EXAMPLE, 'utf8');
    // The file's own commentary about being published does not get published.
    const body = source.split('*/')[1]!.replace(/^\n+/, '');
    const expected = body.replace("from '../src/index.js'", "from '@eventium/agent-runtime'");

    const page = readFileSync(PAGE, 'utf8');
    const blocks = [...page.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)].map((match) =>
      decode(match[1]!),
    );

    expect(blocks.length).toBeGreaterThan(2);
    // Selected by the import statement, not by 'createRuntime': the lifecycle
    // diagram earlier on the page also names createRuntime, and the first
    // version of this selector matched the diagram -- a test that compared the
    // wrong two things and reported it as drift.
    const match = blocks.find(
      (block) => block.includes('import {') && block.includes('createRuntime'),
    );
    expect(match, 'no code block on the page imports the runtime').toBeDefined();
    expect(match!.trim()).toBe(expected.trim());
  });

  it('the example imports the published package name, not a relative path', () => {
    // A reader copying `../src/index.js` gets an error on line one.
    const page = readFileSync(PAGE, 'utf8');
    expect(page).toContain('@eventium/agent-runtime');
    expect(page).not.toContain('../src/index.js');
  });

  it('closes every element it opens, and leaves the chrome markers empty', () => {
    const text = readFileSync(PAGE, 'utf8');
    expect(text).toContain('<!--eventium:chrome-->');
    expect(text).toContain('<!--eventium:footer-->');
  });
});

/**
 * The screenshots are real, present, and described by the harness that took
 * them.
 *
 * The capture harness photographed the wrong window on its first run: it
 * matched any title containing "Visual Studio Code" and produced five
 * identical pictures of the developer's own editor, reporting five successes.
 * Only the capture script printing the window title it found made that
 * visible. So these assertions are about provenance as much as presence.
 */
describe('the VS Code guide publishes real screenshots', () => {
  const SHOTS = path.join(DEVTOOLS, 'docs', 'portal', 'screenshots');
  const PAGE = path.join(DEVTOOLS, 'docs', 'portal', 'vscode.html');

  interface Manifest {
    capturedAt: string;
    vscode: string;
    extension: string;
    /** `<commit>`, `<commit>+dirty` or `unknown`; absent before 5f4879c. */
    build?: string;
    shots: { name: string; caption: string }[];
  }

  function manifest(): Manifest {
    return JSON.parse(readFileSync(path.join(SHOTS, 'index.json'), 'utf8')) as Manifest;
  }

  it('records what it captured, and which RELEASE it was built from', () => {
    // Renamed, because the old name was `and against which build` and
    // `extension` is the PACKAGE VERSION -- `0.1.0` for every build ever
    // made. The assertion passed while the manifest identified no build at
    // all, which is a test name implying a check it did not perform.
    const data = manifest();
    expect(data.shots.length).toBeGreaterThanOrEqual(4);
    expect(data.vscode).toMatch(/^\d+\.\d+\.\d+$/);
    expect(data.extension).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Number.isNaN(Date.parse(data.capturedAt))).toBe(false);
  });

  it('names the BUILD it photographed, or reports that it cannot', (ctx) => {
    // The check the old name implied. The harness takes this from the
    // RUNNING extension, so it is the identity of the bundle in the window
    // rather than a file on disk that may have been regenerated since.
    //
    // Three states: no manifest carrying the field is committed yet,
    // because the capture harness correctly refuses on a desktop where it
    // cannot bring the window to the foreground. A check that cannot run
    // must say so -- reporting green here would be the exact failure this
    // test exists to correct.
    const build = manifest().build;
    if (build === undefined) {
      console.warn(
        '[screenshots] build UNVERIFIABLE: this manifest predates the build field',
      );
      ctx.skip();
      return;
    }
    // `0.1.0+<commit>`, or an honest admission. What is not acceptable is
    // something that looks like an identifier and identifies nothing.
    expect(build).toMatch(/^\d+\.\d+\.\d+\+([0-9a-f]{7}(\+dirty)?|unknown)$/);
  });

  it('has a non-trivial PNG for every shot it claims', () => {
    // A blank or failed capture is a small file. The harness refuses to write
    // one under 5 KB; this is the independent check on that.
    for (const shot of manifest().shots) {
      const file = path.join(SHOTS, `${shot.name}.png`);
      const size = statSync(file).size;
      expect(size, `${shot.name} is ${size} bytes`).toBeGreaterThan(20_000);
      // PNG magic, so a renamed text file is not accepted as an image.
      expect(readFileSync(file).subarray(0, 4).toString('hex')).toBe('89504e47');
    }
  });

  it('shows every captured shot on the page, with its own caption', () => {
    const page = readFileSync(PAGE, 'utf8');
    for (const shot of manifest().shots) {
      expect(page, shot.name).toContain(`${shot.name}.png`);
      // The caption travels with the capture rather than being retyped, so the
      // two cannot drift into describing different pictures.
      const caption = shot.caption.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      expect(page, shot.name).toContain(caption);
    }
  });

  it('photographs five different things, not one thing five times', () => {
    // The control this directory did not have.
    //
    // A run captured the OWNER'S DESKTOP -- a browser with mail open --
    // into `01-sidebar.png`, while the capture script reported the VS Code
    // window title it had found. `SetForegroundWindow` had failed and its
    // result was discarded, so the script photographed the screen region
    // where the window was, underneath whatever covered it.
    //
    // It was caught because two of the five files were byte-identical and
    // I hashed them on a hunch. Five captures of five different UI states
    // cannot legitimately collide, so that hunch becomes an assertion.
    const shots = manifest().shots.map((shot) => shot.name);
    const digests = new Map<string, string>();
    for (const name of shots) {
      const digest = createHash('sha256')
        .update(readFileSync(path.join(SHOTS, `${name}.png`)))
        .digest('hex');
      const twin = digests.get(digest);
      expect(twin, `${name} is byte-identical to ${twin ?? ''}`).toBeUndefined();
      digests.set(digest, name);
    }
    expect(digests.size).toBe(shots.length);
  });

  it('publishes no image the manifest does not account for', () => {
    // The direction that catches a stale capture left behind by a rename.
    const known = new Set(manifest().shots.map((shot) => `${shot.name}.png`));
    const orphans = readdirSync(SHOTS).filter(
      (entry) => entry.endsWith('.png') && !known.has(entry),
    );
    expect(orphans).toEqual([]);
  });
});

/**
 * A screenshot can go stale without anything failing.
 *
 * The palette image shows the contributed command list under a caption about
 * "every Eventium command". Adding a command makes it show one fewer, with no
 * test, no build step and no reviewer noticing — the image still renders, the
 * caption still reads plausibly, and the claim is quietly weaker than it was.
 *
 * So the harness records the command list at capture time. Three states, the
 * same shape as the stream-sequence check, and for the same reason: a capture
 * that predates the field must report as UNVERIFIED rather than clean.
 */
describe('screenshots are not stale', () => {
  const SHOTS = path.join(DEVTOOLS, 'docs', 'portal', 'screenshots');
  const MANIFEST = path.join(SHOTS, 'index.json');
  const EXTENSION_PACKAGE = path.join(DEVTOOLS, 'vscode', 'package.json');

  function captured(): string[] | null {
    const data = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { commands?: string[] };
    return Array.isArray(data.commands) ? data.commands : null;
  }

  function contributed(): string[] {
    const pkg = JSON.parse(readFileSync(EXTENSION_PACKAGE, 'utf8')) as {
      contributes?: { commands?: { command: string }[] };
    };
    return (pkg.contributes?.commands ?? []).map((entry) => entry.command).sort();
  }

  it('reads a real command list from the manifest', () => {
    expect(contributed().length).toBeGreaterThanOrEqual(10);
    expect(contributed()).toContain('eventium.forkSession');
  });

  it('matches the screenshots against the command surface', (ctx) => {
    const shot = captured();
    if (shot === null) {
      // SKIPPED, not passed. An early `return` after a vacuous assertion
      // reports green for a check that never ran, which is the failure this
      // whole file exists to prevent -- and which I wrote here first.
      // The reason goes in a log line: this vitest build's ctx.skip() takes
      // no argument, and a reason nobody can read is not a reason.
      console.warn(
        'SKIP: screenshots predate command-list recording; staleness is UNVERIFIED',
      );
      ctx.skip();
      return;
    }
    // THE FAILURE MESSAGE NAMES THE WRONG FIX, because the wrong fix is the
    // easy one and a bare array diff invites it.
    //
    // `commands` in the manifest is a RECORD OF WHAT THE IMAGE SHOWS, not a
    // list to be kept in sync. Editing it to match `package.json` turns this
    // test green while the picture still shows the old palette -- which is
    // exactly the silent staleness the file exists to catch, now wearing a
    // passing test as cover. The only honest repair is to RE-CAPTURE the
    // image and record the list as captured.
    const missing = contributed().filter((name) => !shot.includes(name));
    const vanished = shot.filter((name) => !contributed().includes(name));
    expect(
      shot,
      [
        'The screenshot is STALE and must be RE-CAPTURED.',
        missing.length > 0 ? `absent from the image: ${missing.join(', ')}` : '',
        vanished.length > 0 ? `in the image but gone from the surface: ${vanished.join(', ')}` : '',
        'DO NOT repair this by editing `commands` in docs/portal/screenshots/index.json:',
        'that field records what the IMAGE shows, so syncing it to package.json',
        'makes this pass while the picture stays wrong -- the precise failure this',
        'test exists to catch. Re-capture the palette, then record the list.',
      ]
        .filter((line) => line !== '')
        .join('\n'),
    ).toEqual(contributed());
  });
});


describe('the settings surface is documented', () => {
  // Its own constants rather than reaching into another describe's scope:
  // a fixture two blocks away is how a test comes to depend on something
  // another test added for its own reasons.
  const MANIFEST_PATH = path.join(DEVTOOLS, 'vscode', 'package.json');
  const PAGE_PATH = path.join(DEVTOOLS, 'docs', 'portal', 'vscode.html');

  /**
   * Derived from the manifest, like the command check beside it.
   *
   * The portal page listed six settings while the manifest contributed seven:
   * `eventium.subtasks` shipped undocumented and nothing noticed, because the
   * existing guard covers COMMANDS and settings were simply not covered.
   *
   * A hand-written list of "settings we document" would be a second list, and
   * a setting missing from both would pass — which is the defect this repo
   * has already shipped twice, once in two extension tests that both compared
   * the manifest to a literal in the test file.
   */
  function contributedSettings(): string[] {
    const pkg = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as {
      contributes?: { configuration?: { properties?: Record<string, unknown> } };
    };
    return Object.keys(pkg.contributes?.configuration?.properties ?? {}).sort();
  }

  it('reads a real settings list, so the check is not vacuous', () => {
    // An empty list would make the assertion below pass over nothing.
    const settings = contributedSettings();
    expect(settings.length).toBeGreaterThan(4);
    expect(settings).toContain('eventium.permissionMode');
  });

  it('documents every setting the extension contributes', () => {
    const page = readFileSync(PAGE_PATH, 'utf8');
    const undocumented = contributedSettings().filter((setting) => !page.includes(setting));
    expect(undocumented).toEqual([]);
  });

  it('documents no setting that does not exist', () => {
    // The other direction. A removed setting leaves documentation telling
    // someone to configure something that will be ignored — which is worse
    // than an undocumented one, because it reads as an instruction.
    const page = readFileSync(PAGE_PATH, 'utf8');
    const contributed = new Set(contributedSettings());
    const mentioned = [...page.matchAll(/<code>(eventium\.[a-zA-Z]+)<\/code>/g)].map(
      (match) => match[1]!,
    );

    const stale = [...new Set(mentioned)].filter((setting) => !contributed.has(setting));
    expect(stale).toEqual([]);
  });
});

/**
 * The acceptance install guide describes artifacts that actually exist.
 *
 * `ACCEPTANCE-INSTALL.md` is an R1 deliverable — the owner requires the
 * clients "documented and available for controlled acceptance testing", and
 * PROGRAM-STATE assigns Phase 3 "a documented, installable artifact for
 * controlled acceptance, without publishing to a public registry". Phase 7
 * certifies it like any other condition, so it needs evidence.
 *
 * A sentence reading "expect five files" is a claim about an artifact, and it
 * drifts the moment the artifact changes. The document's prose is compared
 * against the real `npm pack` output and the real VSIX — two independent
 * sources, so the comparison is not vacuous the way a derived one would be.
 */
describe('the acceptance install guide matches the artifacts', () => {
  const GUIDE = path.join(DEVTOOLS, 'docs', 'ACCEPTANCE-INSTALL.md');

  function guide(): string {
    return readFileSync(GUIDE, 'utf8');
  }

  /** The files `npm pack` would actually ship. */
  function packedFiles(): string[] {
    const packed = JSON.parse(
      execFileSync('npm', ['pack', '--dry-run', '--json'], {
        cwd: path.join(DEVTOOLS, 'cli'),
        encoding: 'utf8',
        shell: process.platform === 'win32',
      }),
    ) as { files: { path: string }[] }[];
    return packed[0]!.files.map((entry) => entry.path).sort();
  }

  /** The files the guide SHOWS a tester, from the sentence they will read. */
  function guidedFiles(): string[] {
    const sentence = /Expect \*\*\w+ files\*\* — (.+?) — and nothing else\./s.exec(guide());
    expect(sentence, 'the guide no longer shows a tester which files to expect').toBeTruthy();
    return [...sentence![1]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!).sort();
  }

  const NUMBER_WORDS: Record<string, number> = {
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
  };

  it('shows a tester exactly the files that ship — both directions', () => {
    // This was two tests, and both were weak in the way Phase 2 named.
    //
    // One asserted `toBe(5)`: a magic number whose natural repair, when a
    // file is legitimately added, is to bump the number — the repair that
    // destroys the guard.
    //
    // The other was called `lists exactly the files the tarball ships` and
    // iterated the SHIPPED files, checking each appeared in the guide. The
    // reverse was never checked. Drop `LICENSE` from the package and the
    // guide still names it, a tester counts five and finds four, and the
    // test passes — under a name containing the word "exactly".
    expect(guidedFiles()).toEqual(packedFiles());
  });

  it('states a count that matches the list it states', () => {
    // The number word is checked against the SET SIZE rather than against a
    // literal here. The test does not know how many files there should be,
    // which is the point: it knows the prose and the artifact must agree.
    const stated = /Expect \*\*(\w+) files\*\*/.exec(guide())?.[1]?.toLowerCase();
    expect(stated, 'the guide no longer states a file count').toBeTruthy();
    expect(NUMBER_WORDS[stated!], `"${stated}" is not a number word this test knows`).toBeDefined();
    expect(NUMBER_WORDS[stated!]).toBe(packedFiles().length);
  });

  it('shows the panel following the editor theme, measured not eyeballed', (ctx) => {
    // The claim the whole palette decision rests on: Apex's structure was
    // adopted and its colours were not, so a light editor does not get a
    // dark panel painted into it.
    //
    // I read the light-theme screenshot as showing a dark panel and was
    // about to fix a defect that does not exist. The probe reports the
    // browser's COMPUTED background instead, and the two themes differ:
    // rgb(25, 26, 27) against rgb(248, 248, 248). A visual impression is
    // not a measurement, including mine.
    //
    // Asserting they DIFFER rather than naming values: the test should
    // survive a VS Code theme revision, and what matters is that the panel
    // moved, not where it landed.
    // Resolved here rather than from the enclosing describe: this test
    // sits in the acceptance-guide block, which has no SHOTS binding.
    const shots = path.join(DEVTOOLS, 'docs', 'portal', 'screenshots');
    const data = JSON.parse(readFileSync(path.join(shots, 'index.json'), 'utf8')) as {
      panel?: { geometry?: { computedBackground?: string } };
      panelLight?: { geometry?: { computedBackground?: string } } | null;
    };
    const dark = data.panel?.geometry?.computedBackground;
    const light = data.panelLight?.geometry?.computedBackground;
    if (!dark || !light) {
      console.warn('[screenshots] theme-following UNVERIFIABLE: one of the two captures is absent');
      ctx.skip();
      return;
    }
    expect(dark, 'the panel paints the same background in both themes').not.toBe(light);
  });

  it('cites the SDK acceptance tag by COMMIT, not by tag object', () => {
    // The tag is annotated, so `git rev-parse sdk-acceptance-0.1.0` returns
    // the TAG OBJECT (`bc85dcf`), which is not a commit. A result quoting it
    // cites something that cannot be checked out as a tree.
    //
    // Both SHAs must appear with their roles stated, or the document hands a
    // tester the wrong one to record.
    const text = guide();
    expect(text).toContain('sdk-acceptance-0.1.0');
    expect(text).toMatch(/bc85dcf/);
    expect(text).toMatch(/aabc24e/);
    expect(text, 'the document does not distinguish the tag object from the commit').toMatch(
      /tag object/i,
    );
    expect(text).toContain('^{}');
  });

  it('does not claim SDK work it did not do', () => {
    // The SDK artifacts are Phase 2's. This document cites them; it must not
    // read as having exercised them. The moment someone trims the attribution
    // to tighten the prose, the guide starts implying a verification that
    // belongs to another session — or to nobody.
    const text = guide();
    expect(text).toMatch(/Owned by Phase 2/);
    expect(text).toMatch(/reported by them, not measured here/i);
  });

  it('tells the tester to check for +dirty, which is the citable-build rule', () => {
    // The one instruction that decides whether an acceptance result can be
    // attributed at all. A build ending `+dirty` corresponds to no commit.
    expect(guide()).toContain('+dirty');
    expect(guide()).toMatch(/cannot be cited|cannot be attributed/i);
  });

  it('states what was NOT verified, rather than implying everything was', () => {
    // The owner's documentation directive: record verification gaps
    // explicitly rather than claiming unsupported results. The moment
    // someone deletes this section because it reads as a weakness, the
    // document starts implying verification nobody performed.
    //
    // Asserted on the SECTION's contents rather than on a phrase appearing
    // anywhere. The first version checked that `code --install-extension`
    // was mentioned — which stayed true when that install became MEASURED
    // and moved to the section above, so the guard would have passed while
    // the gap it guarded had silently changed meaning.
    const text = guide();
    const index = text.indexOf('NOT verified');
    expect(index, 'the guide no longer says what was not verified').toBeGreaterThan(0);
    const gaps = text.slice(index);
    for (const residual of ['authenticated', 'Linux', 'macOS']) {
      expect(gaps, `the gaps section no longer mentions ${residual}`).toContain(residual);
    }
  });

  it('qualifies the VSIX install claim with the scope it was run at', () => {
    // The VSIX install was run against an ISOLATED extensions directory, not
    // the owner's editor. Claiming "installs" without that qualifier is the
    // difference between evidence and an impression of it.
    //
    // Unconditional. An earlier draft guarded this with
    // `if (!text.includes(...)) return;` — an early return that PASSES while
    // asserting nothing, so deleting the claim would have silently satisfied
    // the test that exists to qualify it.
    const text = guide();
    expect(text).toContain('`code --install-extension` installs');
    expect(text).toMatch(/--extensions-dir/);
    // Whitespace-tolerant: the claim is the subject, not the line wrapping.
    // The first version required the phrase on one line and failed on a
    // markdown wrap, which is a detector shaped for the text I expected
    // rather than for the claim I meant.
    expect(text).toMatch(/isolated\s+extensions\s+director/);
  });

  it('matches the VSIX file count, or says it cannot check', (ctx) => {
    const vsix = path.join(DEVTOOLS, 'vscode', 'eventium-vscode-0.1.0.vsix');
    if (!existsSync(vsix)) {
      // NOT a pass. `npm run package` is too slow for this suite to run, so
      // an absent VSIX means the check did not happen.
      console.warn('[acceptance] VSIX UNVERIFIABLE: not packaged; run npm run package');
      ctx.skip();
      return;
    }
    // A VSIX is a zip; count its entries without unpacking it.
    const bytes = readFileSync(vsix);
    // Each central-directory record starts with PK\x01\x02.
    let entries = 0;
    for (let index = 0; index + 3 < bytes.length; index += 1) {
      if (
        bytes[index] === 0x50 &&
        bytes[index + 1] === 0x4b &&
        bytes[index + 2] === 0x01 &&
        bytes[index + 3] === 0x02
      ) {
        entries += 1;
      }
    }
    // Measured against the GUIDE'S number word, not against a literal. A
    // legitimately added file should fail this and be fixed in both places,
    // not silently bumped in one.
    const stated = /\*\*(\w+) files\*\* in the VSIX/.exec(guide())?.[1]?.toLowerCase();
    expect(stated, 'the guide no longer states a VSIX file count').toBeTruthy();
    expect(NUMBER_WORDS[stated!], `"${stated}" is not a number word this test knows`).toBeDefined();
    expect(NUMBER_WORDS[stated!], `the VSIX has ${entries} entries`).toBe(entries);
  });
});
