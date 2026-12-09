import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ATLAS-FIRST §5 item 8 — the agent "cannot silently switch to a competing
 * persistent semantic memory system".
 *
 * ## Why this file exists, and what was wrong with the previous answer
 *
 * Audited 2026-11-29, this item PASSED — there is no embedding, vector or
 * similarity code anywhere in the three packages. But it passed **by
 * absence**: nothing could switch because there was nothing to switch to, and
 * **no test would have failed** if a contributor had added a local vector
 * store next week.
 *
 * An absence is not a control. A requirement phrased "cannot silently" is a
 * requirement for a **guard**, because the word doing the work is *silently*.
 * So this file turns the accident into a check.
 *
 * ## Two instruments, because each misses what the other catches
 *
 * 1. **The dependency manifest.** All three packages declare ZERO production
 *    dependencies, which is the strong instrument: a real vector store almost
 *    always arrives as a package, and this check is exact rather than
 *    heuristic. It cannot be evaded by renaming.
 * 2. **A source scan.** Catches a hand-rolled store that uses only the
 *    standard library and would never appear in a manifest.
 *
 * ## What this does NOT establish, said plainly
 *
 * A determined contributor who hand-rolls a store and names nothing after
 * what it is will pass both. This raises the cost of doing it silently; it
 * does not make it impossible. And **passing this file says nothing about
 * whether Atlas is actually integrated** — items 1 to 5 of the same directive
 * FAIL in this lane, and a reader finding item 8 green here must not read it
 * as Atlas-first compliance. It is one item of eight, and the narrowest.
 */

const PACKAGE_ROOT = process.cwd();
const DEVTOOLS = path.join(PACKAGE_ROOT, '..');
const PACKAGES = ['runtime', 'cli', 'vscode'] as const;

/**
 * Identifiers that would name a competing semantic memory.
 *
 * Deliberately NOT the bare word "semantic": it appears throughout this
 * codebase in prose about HTTP method semantics ("a GET cannot have
 * create-if-absent semantics"), and a pattern that matches documentation
 * measures the documentation.
 */
const COMPETING_MEMORY_PATTERNS: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: 'embeddings', re: /\bembedding(s)?\b/i },
  { name: 'vector store', re: /\bvector[_\s]?(store|db|index|search)\b/i },
  { name: 'similarity search', re: /\bcosine[_\s]?similarity\b/i },
  { name: 'nearest neighbour index', re: /\b(hnsw|faiss|annoy|ivfflat)\b/i },
];

/** Packages that ARE a competing persistent semantic memory. */
const FORBIDDEN_DEPENDENCIES: readonly RegExp[] = [
  /^chromadb$/,
  /^@pinecone-database\//,
  /^hnswlib/,
  /^faiss/,
  /^@?lancedb/,
  /^@qdrant\//,
  /^weaviate/,
  /^@zilliz\//,
  /^sqlite-vec$/,
  /^vectra$/,
  /^@xenova\/transformers$/,
  /^langchain$/,
  /^@langchain\//,
  /^llamaindex$/,
  /^mem0ai$/,
];

/** Strip comments, so prose about code is not mistaken for code. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function sourceFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== 'node_modules' && entry !== 'dist') walk(full);
      } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
        found.push(full);
      }
    }
  };
  walk(root);
  return found;
}

describe('ATLAS-FIRST item 8 — no competing persistent semantic memory', () => {
  it('finds the source of all three packages — the control', () => {
    // Without this, a moved directory would make every scan below pass
    // against an empty file list, which is the shape of a vacuous green.
    for (const pkg of PACKAGES) {
      const files = sourceFiles(path.join(DEVTOOLS, pkg, 'src'));
      expect(files.length, `${pkg} source files`).toBeGreaterThan(5);
    }
  });

  it('the scanner detects a planted needle — the control for the scan', () => {
    // A scanner that matches nothing passes everything. This proves the
    // patterns fire on text that should trip them.
    const planted = 'const index = new VectorStore(); const e = await embeddings(text);';
    const hits = COMPETING_MEMORY_PATTERNS.filter((p) => p.re.test(planted));
    expect(hits.map((h) => h.name)).toContain('embeddings');
    expect(hits.map((h) => h.name)).toContain('vector store');
  });

  it('does NOT match this codebase’s prose about HTTP semantics', () => {
    // The specific false positive avoided. If a future pattern starts
    // matching this sentence, the scan is measuring documentation.
    const prose = 'A GET cannot have create-if-absent semantics, so it cannot dispatch.';
    for (const pattern of COMPETING_MEMORY_PATTERNS) {
      expect(pattern.re.test(prose), pattern.name).toBe(false);
    }
  });

  it('no package declares a production dependency at all', () => {
    // THE STRONG INSTRUMENT. Exact, not heuristic, and unevadable by
    // renaming. If this ever becomes non-empty the addition is deliberate and
    // someone must justify it against this item.
    for (const pkg of PACKAGES) {
      const manifest = JSON.parse(
        readFileSync(path.join(DEVTOOLS, pkg, 'package.json'), 'utf8'),
      ) as { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
      expect(Object.keys(manifest.dependencies ?? {}), `${pkg} dependencies`).toEqual([]);
      expect(Object.keys(manifest.peerDependencies ?? {}), `${pkg} peerDependencies`).toEqual([]);
    }
  });

  it('no manifest anywhere names a known vector or memory package', () => {
    // Belt and braces: catches a devDependency too, since a store pulled in
    // "for tests" is still a store someone can reach for.
    for (const pkg of PACKAGES) {
      const manifest = JSON.parse(
        readFileSync(path.join(DEVTOOLS, pkg, 'package.json'), 'utf8'),
      ) as Record<string, unknown>;
      const names = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
        .flatMap((field) => Object.keys((manifest[field] as Record<string, string>) ?? {}));
      for (const name of names) {
        for (const forbidden of FORBIDDEN_DEPENDENCIES) {
          expect(forbidden.test(name), `${pkg} declares ${name}`).toBe(false);
        }
      }
    }
  });

  it('no source file implements embeddings, a vector store or similarity search', () => {
    const offences: string[] = [];
    for (const pkg of PACKAGES) {
      for (const file of sourceFiles(path.join(DEVTOOLS, pkg, 'src'))) {
        const body = code(readFileSync(file, 'utf8'));
        for (const pattern of COMPETING_MEMORY_PATTERNS) {
          if (pattern.re.test(body)) {
            offences.push(`${path.relative(DEVTOOLS, file)} -> ${pattern.name}`);
          }
        }
      }
    }
    expect(
      offences,
      'Atlas is the memory. A local semantic store here would be a second, ' +
        'competing persistent memory — which ATLAS-FIRST item 8 forbids.',
    ).toEqual([]);
  });
});
