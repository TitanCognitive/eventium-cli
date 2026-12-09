/**
 * The fold prompt must ask for user-supplied values to be kept verbatim.
 *
 * WHAT THIS IS AND IS NOT. This is a **drift guard on wording**, not a
 * guarantee of summary quality. Quality was measured against the real
 * gateway and cannot be asserted here: 1 of 3 runs preserved a planted
 * passphrase before the prompt was widened, 4 of 4 after. A unit test cannot
 * reproduce that, and pretending otherwise would be the mechanism-evidence
 * mistake this repository keeps catching.
 *
 * What it CAN do is fail if someone narrows the preserve list again, which is
 * how the defect arrived: the list said "facts established ABOUT THE
 * CODEBASE", and a value the developer supplied is not one — so the model
 * dropping it was arguably compliance rather than error.
 *
 * Re-measure with `scripts/p5-clause3-recall.mjs` if this file is touched.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = readFileSync(
  fileURLToPath(new URL('../src/agent/loop.ts', import.meta.url)),
  'utf8',
);

/** The summariser's system prompt, as one string with the concatenation gone. */
function foldSystemPrompt(): string {
  const start = source.indexOf('You are summarising the earlier part');
  expect(start, 'the fold prompt moved; this guard is reading nothing').toBeGreaterThan(-1);
  const end = source.indexOf('messages: [', start);
  return source
    .slice(start, end)
    .replace(/'\s*\+\s*'/g, '')
    .replace(/\s+/g, ' ');
}

describe('the compaction fold prompt', () => {
  it('asks for things the user said to remember', () => {
    const prompt = foldSystemPrompt();

    // The specific omission that lost the passphrase.
    expect(prompt).toMatch(/asked you to remember/i);
  });

  it('asks for them VERBATIM, because a paraphrased identifier is a lost one', () => {
    const prompt = foldSystemPrompt();

    expect(prompt).toMatch(/verbatim/i);
    // Named kinds, so "values" alone cannot be narrowed back to codebase
    // facts without this failing.
    for (const kind of ['identifiers', 'values', 'paths', 'constraints']) {
      expect(prompt.toLowerCase()).toContain(kind);
    }
  });

  it('still carries the original preserve list', () => {
    const prompt = foldSystemPrompt();

    // THE NEGATIVE CONTROL for the two above: the widening must be additive.
    // A prompt that dropped the original duties to make room would satisfy
    // every assertion above while being a regression.
    expect(prompt).toMatch(/decisions taken/i);
    expect(prompt).toMatch(/files and symbols touched/i);
    expect(prompt).toMatch(/not yet done/i);
    // And it must still say what to drop, or summaries grow without bound.
    expect(prompt).toMatch(/omit/i);
    expect(prompt).toMatch(/full file contents/i);
  });

  it('reads a prompt at all, so the assertions cannot pass vacuously', () => {
    const prompt = foldSystemPrompt();

    // Every check above is a substring match, and all of them hold trivially
    // against a string that failed to extract. Length is the floor.
    expect(prompt.length).toBeGreaterThan(300);
    expect(prompt).toContain('summarising the earlier part');
  });
});
