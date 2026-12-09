/**
 * A turn that returns no text must not look like a success.
 *
 * ## Found in production, not in review
 *
 * On 2026-11-28, five live turns were issued against `api.eventium.ai` at
 * digest `c45dbc465d93`. All five returned HTTP 200. **One produced zero bytes
 * on stdout AND stderr with exit code 0** — request id
 * `9f29e96208a2421eb20d8572c8a64c77`, 3134ms. Verified with `od`, not by eye.
 *
 * The mechanism, reproduced against a stub that ends a turn with no
 * `text_delta` at all:
 *
 *   1. `finalMessage` was empty;
 *   2. the output branch was guarded on `finalMessage.trim() !== ''`, so stdout
 *      got nothing;
 *   3. `--quiet` suppresses the stderr summary, so stderr got nothing either;
 *   4. `result.exitCode` was 0.
 *
 * `exec` documents "Progress goes to stderr, the answer to stdout" so that
 * `eventium exec "..." > out.txt` contains the answer. A caller doing
 * `ANSWER=$(eventium exec ...)` received an empty string, exit 0, and no way to
 * distinguish "the model said nothing" from "something broke".
 *
 * Measured after the repair: empty answer → exit 75 with a stderr line in both
 * modes; non-empty answer → exit 0 and the answer on stdout, unchanged.
 *
 * ## Why 75 rather than 1
 *
 * `EX_TEMPFAIL`, already published in this CLI's documentation as "a transient
 * failure worth retrying, so CI can tell them apart". An empty completion is
 * exactly that: retrying is the right response. Reusing the published
 * vocabulary beats inventing a code, and 1 would have conflated it with a real
 * failure.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const EXEC_SRC = new URL('../src/commands/exec.ts', import.meta.url);
const MAIN_SRC = new URL('../src/main.ts', import.meta.url);
const CLI_DOC = new URL('../../docs/portal/cli.html', import.meta.url);

/** The documented transient-failure code. */
const EX_TEMPFAIL = 75;

describe('an empty answer is reported, not swallowed', () => {
  it('declares EX_TEMPFAIL as the SAME number main.ts produces', () => {
    // THE DRIFT GUARD, and the reason this is asserted rather than assumed:
    // `75` was a bare literal in main.ts with a comment, and this change added
    // a second site. Two spellings of one protocol constant is how they come
    // apart. If either moves, this fails and names both.
    const exec = readFileSync(EXEC_SRC, 'utf8');
    const main = readFileSync(MAIN_SRC, 'utf8');

    expect(exec).toContain(`const EX_TEMPFAIL = ${EX_TEMPFAIL};`);
    // main.ts returns it inline for retryable runtime errors.
    expect(main).toMatch(/return error\.retryable \? 75 : 1;/);
  });

  it('keeps the published exit-code table in step with the code', () => {
    // A code the docs do not list is a code a CI author cannot act on, which
    // defeats the entire reason for choosing 75 over 1.
    const doc = readFileSync(CLI_DOC, 'utf8');
    expect(doc).toContain('<code>75</code>');
    expect(doc.toLowerCase()).toContain('transient');
  });

  it('routes the empty case to EX_TEMPFAIL and leaves real failures alone', () => {
    const exec = readFileSync(EXEC_SRC, 'utf8');

    // The decision, asserted as written: only a turn that OTHERWISE succeeded
    // is reclassified. A run that already failed keeps its own exit code, so
    // this cannot mask a genuine error as merely retryable.
    expect(exec).toContain(
      'const exitCode = result.exitCode === 0 && !answered ? EX_TEMPFAIL : result.exitCode;',
    );
    expect(exec).toContain("const answered = result.finalMessage.trim() !== '';");
  });

  it('writes the diagnostic UNCONDITIONALLY, which is the whole point', () => {
    const exec = readFileSync(EXEC_SRC, 'utf8');

    // The production occurrence was unreadable because --quiet suppressed the
    // only other output. So the diagnostic must NOT be inside a `!quiet`
    // branch. Asserted by checking the guard is on `answered` alone.
    expect(exec).toContain('if (!answered && result.exitCode === 0) {');

    // And it must not have been nested into the quiet-gated summary block.
    // Anchored on `progress.summary(`, which occurs ONCE. The first version of
    // this assertion used `if (!quiet && !asJson) {` -- which appears THREE
    // times in this file -- so indexOf found an earlier, unrelated one and the
    // test failed against correct code. A position assertion is only as good
    // as the uniqueness of what it anchors to.
    const diagnosticAt = exec.indexOf('if (!answered && result.exitCode === 0) {');
    const summaryAt = exec.indexOf('progress.summary(');
    expect(exec.split('progress.summary(').length - 1).toBe(1);
    expect(diagnosticAt).toBeGreaterThan(-1);
    expect(summaryAt).toBeGreaterThan(-1);
    expect(diagnosticAt).toBeLessThan(summaryAt);
  });

  it('reports `ok` from the EFFECTIVE code, so --json cannot disagree with $?', () => {
    // `ok: result.exitCode === 0` would have said true for an empty answer
    // while the process exited 75 — a JSON consumer and a shell consumer
    // reading the same run and reaching opposite conclusions.
    const exec = readFileSync(EXEC_SRC, 'utf8');
    expect(exec).toContain('ok: exitCode === 0,');
    expect(exec).not.toContain('ok: result.exitCode === 0,');
    expect(exec).toContain('return exitCode;');
  });
});
