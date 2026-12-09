/**
 * No credential may be representable in `CliConfig`.
 *
 * ## Why this is a test and not a convention
 *
 * There are two config write paths with deliberately different permissions:
 *
 * ```
 * saveUserConfig     ~/.eventium/config.json      mkdir 0o700, writeFile 0o600
 * saveProjectConfig  .eventium/config.json        no mode at all
 * ```
 *
 * The asymmetry is correct. The project file is meant to be committed and
 * shared, and 0o600 there breaks teammates and CI. Phase 1 reviewed it
 * expecting a defect and found the opposite: it is safe because `CliConfig`
 * has no credential field, so a secret cannot be written world-readable
 * because a secret cannot be represented.
 *
 * That guarantee is structural rather than conventional, which makes it
 * strong — and makes the person who adds the next field the only one who can
 * break it. They will be adding something plausible, to a type that has
 * nothing to do with credentials, in a file whose dangerous write path is
 * forty lines away.
 *
 * So the type is read and its field names are checked. A source scan rather
 * than a hand-written list of allowed keys, because a second list is a second
 * opinion: the point is that a NEW name must pass, not that today's names do.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// `fileURLToPath`, not `new URL(...).pathname`: this workspace lives under
// "Eventium Platform" and a URL pathname keeps the space percent-encoded,
// which resolves to a directory that does not exist and makes every
// assertion below pass over an empty file.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.join(HERE, '..', 'src', 'config.ts');

/** Field names declared on the `CliConfig` interface. */
function configFields(): string[] {
  const source = readFileSync(CONFIG, 'utf8');
  const start = source.indexOf('export interface CliConfig {');
  if (start === -1) throw new Error('CliConfig is not declared the way this test reads it');

  const body = source.slice(start, source.indexOf('\n}', start));
  return [...body.matchAll(/^\s{2}(\w+)\??:/gm)].map((match) => match[1]!);
}

/**
 * Names that would make a world-readable project config a credential leak.
 *
 * Deliberately broad. A false positive costs one rename or one line in this
 * comment; a false negative is a secret in a file people commit.
 */
const SECRET_SHAPED = /key|token|secret|password|passwd|credential|auth|bearer|cookie|session/i;

/**
 * Every field permitted in a committed config, and why each is safe there.
 *
 * **Exact-key matching, not a blocklist**, after Phase 8's finding reached me
 * via Phase 2: a forbidden-name pattern is correct today and one invented word
 * from a gap. Measured rather than assumed — the pattern above misses `jwt`,
 * `pat`, `nonce`, `signature`, `assertion`, `dsn`, `connectionString` and
 * `sasUrl`. The last two are the ones that matter: a connection string in
 * `.eventium/config.json`, a file written *without* 0o600 because it is meant
 * to be committed, is a credential in a repository.
 *
 * So a new field fails until someone writes a line here saying why it may be
 * shared. That line is the reviewing moment the blocklist never forced, and
 * the reason this is a map rather than a set.
 */
const REVIEWED_FIELDS: Record<string, string> = {
  baseUrl: 'an endpoint, not a credential; credentials are keyed per origin elsewhere',
  model: 'a model id',
  permissionMode: 'a policy name, and sharing it across a team is the point',
  permissionRules: 'allow/deny rules, meant to be shared and reviewed in a diff',
  allowInsecureLoopback: 'a boolean opt-in for local development',
  workspaceId: 'an identifier the server already knows; not a bearer of anything',
  // Same reasoning as `workspaceId`, and the reviewing moment is worth
  // spending because a project id LOOKS more sensitive than it is.
  //
  // It is a SELECTOR, NOT A GRANT. The service resolves authorization from
  // the caller's own workspace and project memberships on every request
  // (`unified_chat/capabilities.py:884`), so this value confers nothing: a
  // teammate who checks out the repository and names the same project still
  // gets refused unless their own credential holds it. Committing it is the
  // point — it is how a team shares which project a repository works in,
  // exactly like `workspaceId`.
  //
  // What would NOT belong here is a repository or migration credential. Those
  // never reach this file: the server projects a repository binding through a
  // hand-curated allowlist (`PUBLIC_REPOSITORY_BINDING_FIELDS`), so no
  // provider secret is available to persist even by mistake.
  projectId: 'a scope selector the server authorizes independently; confers nothing on its own',
  maxSteps: 'a number',
  showDiffs: 'a rendering preference',
  subtasks: 'a boolean feature switch',
  ascii: 'a rendering preference',
  memory: "'on' or 'off'",
  responseStyle: 'one of three fixed words; no developer text reaches the prompt through it',
  // The reviewing moment this map exists to force, so the reasoning is here
  // rather than implied by the field's absence from a blocklist.
  //
  // SHARING IT IS THE POINT: a project config carrying team instructions is
  // the same idea as a checked-in instruction file, and a diff is where a
  // team should see them change.
  //
  // It is also the ONLY FREE-TEXT FIELD, which means it is the one a
  // developer could paste something sensitive into. It is not a credential
  // field and nothing here treats it as one — but that is why
  // `eventium config` reports its LENGTH rather than its value, so a
  // terminal, a screenshot or a support transcript does not carry whatever
  // someone happened to type.
  customInstructions:
    'the developer’s own prose, shared like a project instruction file; reported by length, never by value',
};

/** Fields present in the type that nobody has reviewed. Pure, so it can be driven. */
function unreviewed(fields: readonly string[], reviewed: Record<string, string>): string[] {
  return fields.filter((field) => !(field in reviewed));
}

describe('CliConfig cannot carry a credential', () => {
  it('reads real fields, so the check is not vacuous', () => {
    // An empty list would make the assertion below pass while measuring
    // nothing — which is exactly how a scanner anchored to the wrong path
    // once reported a clean result over zero files.
    const fields = configFields();
    expect(fields.length).toBeGreaterThan(5);
    expect(fields).toContain('baseUrl');
    expect(fields).toContain('permissionMode');
  });

  it('declares no field whose name looks like a secret', () => {
    const offending = configFields().filter((field) => SECRET_SHAPED.test(field));
    expect(offending).toEqual([]);
  });

  it('would catch one, so the pattern is known to discriminate', () => {
    // The regex is the instrument. Validated against names it must reject,
    // because a pattern that matches nothing passes this file forever.
    expect(SECRET_SHAPED.test('apiKey')).toBe(true);
    expect(SECRET_SHAPED.test('accessToken')).toBe(true);
    expect(SECRET_SHAPED.test('clientSecret')).toBe(true);
    expect(SECRET_SHAPED.test('sessionCookie')).toBe(true);
    // And against the real field names, so it is not simply matching
    // everything — which would be the other way to pass without measuring.
    expect(SECRET_SHAPED.test('baseUrl')).toBe(false);
    expect(SECRET_SHAPED.test('maxSteps')).toBe(false);
  });

  it('keeps the project write path free of a restrictive mode, on purpose', () => {
    // The other half of the invariant. If someone "fixes" the asymmetry by
    // adding 0o600 to the project write, the file stops being shareable and
    // the reason this type must stay credential-free quietly disappears with
    // it — leaving a rule nobody can explain.
    const source = readFileSync(CONFIG, 'utf8');
    const project = source.slice(source.indexOf('export async function saveProjectConfig'));
    const body = project.slice(0, project.indexOf('\n}'));

    expect(body).not.toMatch(/mode:\s*0o[67]00/);
    expect(source).toMatch(/mode:\s*0o600/); // the USER path still has one
  });
});


describe('a new config field must be reviewed, not merely not-suspicious', () => {
  it('refuses any field nobody has signed off', () => {
    expect(unreviewed(configFields(), REVIEWED_FIELDS)).toEqual([]);
  });

  it('refuses an INNOCENT-looking unknown field, which a blocklist would not', () => {
    // The complement, and the whole reason for the inversion. None of these
    // match the secret-shaped pattern; two of them carry credentials.
    expect(unreviewed(['dsn', 'connectionString', 'jwt', 'assertion'], REVIEWED_FIELDS)).toEqual([
      'dsn',
      'connectionString',
      'jwt',
      'assertion',
    ]);
  });

  it('does not refuse everything, which would pass the test above for free', () => {
    // A predicate that rejected its whole input would satisfy the complement
    // and be useless. Validated in the direction that can hide a broken
    // instrument.
    expect(unreviewed(['model', 'maxSteps'], REVIEWED_FIELDS)).toEqual([]);
  });

  it('reviews no field that no longer exists', () => {
    // The other direction, so the list cannot accumulate entries for fields
    // that were removed — which is how a reviewed list stops describing the
    // thing it reviews.
    const fields = new Set(configFields());
    expect(Object.keys(REVIEWED_FIELDS).filter((field) => !fields.has(field))).toEqual([]);
  });

  it('keeps the shape check as a second net over the reviewed list', () => {
    // Exactness forces a decision; it does not make the decision right. A
    // field called `apiKey` added here with a confident reason would pass
    // the exact-key check and must still fail.
    //
    // VERIFIED LOAD-BEARING, not assumed. Phase 5's point: a guard is only
    // verified by a mutant that can actually REACH it, and two mechanisms
    // guarding one property need two different mutants. The `dsn` mutant
    // reaches exactness and never touches this check.
    //
    // So: `apiKey` declared on the type AND listed here passes the exact-key
    // and stale checks and reaches this one alone. It fails. Then, with the
    // sibling `declares no field whose name looks like a secret` ALSO
    // disabled, it still fails — so this is a second net over a different
    // source (the reviewed list, not the type) rather than a redundant copy
    // whose mutation would be inert.
    const suspicious = Object.keys(REVIEWED_FIELDS).filter((field) => SECRET_SHAPED.test(field));
    expect(suspicious).toEqual([]);
  });
});

describe('every config key is documented', () => {
  /**
   * The symmetric half of the extension's settings guard.
   *
   * That one was added when `eventium.subtasks` shipped undocumented. The CLI
   * had the same gap and nobody had looked: four of eleven `CliConfig` fields
   * were missing from the page, and **three predate** the one that prompted
   * the check — `allowInsecureLoopback`, `workspaceId` and `showDiffs`. They
   * had been undocumented since they were added, with a full green suite.
   *
   * Derived from the type, so a new field fails here rather than shipping
   * silently. `configFields()` is the same extraction the credential-shape
   * check uses, which is the point of having written it once.
   */
  const PAGE = path.join(HERE, '..', '..', 'docs', 'portal', 'cli.html');

  /** Fields that are structure rather than a knob someone sets. */
  const NOT_A_SETTING = new Set([
    // A rendering flag, documented as `--ascii` and `EVENTIUM_ASCII` in
    // Troubleshooting. A key row would imply a config-file setting is the
    // normal way to reach it, and it is not.
    'ascii',
    // An array of rules with its own documented section, not a scalar value
    // belonging in the key table.
    'permissionRules',
  ]);

  it('documents every field a developer can set', () => {
    const page = readFileSync(PAGE, 'utf8');
    const undocumented = configFields()
      .filter((field) => !NOT_A_SETTING.has(field))
      .filter((field) => !page.includes(`<code>${field}</code>`));

    expect(undocumented).toEqual([]);
  });

  it('keeps the exception list honest', () => {
    // An exception for a field that no longer exists is a line nobody will
    // ever question again, which is how an exception list becomes a place a
    // real gap hides.
    const fields = new Set(configFields());
    const stale = [...NOT_A_SETTING].filter((field) => !fields.has(field));
    expect(stale).toEqual([]);
    // And `permissionRules` IS documented, just not as a key row — so the
    // exception is about table shape, not about coverage.
    expect(readFileSync(PAGE, 'utf8')).toContain('permissionRules');
  });
});
