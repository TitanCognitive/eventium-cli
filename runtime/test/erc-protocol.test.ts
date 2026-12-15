/**
 * The ERC-02 spec's invariants, made executable.
 *
 * `ERC-02-PROTOCOL.md` §4 states these in prose. Prose is a record that must
 * be found; these are records that fire. The most expensive available mistake
 * is adding a second mutating message, and the only reason anybody would is
 * that they did not re-read §4.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ERC_MESSAGES,
  ERC_PROTOCOL_VERSION,
  mutatingMessages,
  speaksProtocol,
} from '../src/erc/protocol.js';

describe('ERC-02 §2.1 — the attach-only invariant is auditable', () => {
  it('🔴 exactly TWO messages mutate, and the list is closed', () => {
    // THE INVARIANT, and this test was first written as "exactly ONE" because
    // that is what §4's prose claimed — beside a table marking
    // `execution.cancel` as mutating too. Enumerating the list as data is
    // what exposed the contradiction, and the title is corrected rather than
    // left as a claim the body disproves: a test name is a claim.
    //
    // What is actually invariant is narrower and true: §2.1 forbids
    // PROVISIONING, not mutation. `execution.cancel` mutates and can only
    // ever reduce what is running; `approval.decide` is the only message that
    // can change a decision.
    const mutating = mutatingMessages().map((message) => message.name);
    expect(mutating, 'adding a mutating message needs a spec change, not a test change')
      .toEqual(['approval.decide', 'execution.cancel']);
  });

  it('every mutating message has a retry story', () => {
    for (const message of mutatingMessages()) {
      expect(message.idempotency, message.name).not.toBe('n/a');
    }
  });

  it('the decision message is protected by a SERVER-minted id', () => {
    // A client-minted id would let a client that retried with a fresh id
    // double-decide, which is the one outcome an approval must not have.
    const decide = ERC_MESSAGES.find((message) => message.name === 'approval.decide')!;
    expect(decide.idempotency).toBe('server-minted-id');
  });

  it('session.attach does not mutate — the whole point of attach-only', () => {
    const attach = ERC_MESSAGES.find((message) => message.name === 'session.attach')!;
    expect(attach.mutates).toBe(false);
    expect(attach.idempotency).toBe('inherent');
  });

  it('no relay-to-client message mutates server state', () => {
    // A notification that mutated would mean the server changed state and then
    // told the client, with the client unable to refuse or retry it.
    for (const message of ERC_MESSAGES.filter((m) => m.direction === 'relay-to-client')) {
      expect(message.mutates, message.name).toBe(false);
    }
  });

  it('every message is fully specified — no field left to inference', () => {
    expect(ERC_MESSAGES.length).toBeGreaterThan(0);
    const names = new Set<string>();
    for (const message of ERC_MESSAGES) {
      expect(message.name, 'a message with no name').not.toBe('');
      expect(names.has(message.name), `duplicate message ${message.name}`).toBe(false);
      names.add(message.name);
      expect(['client-to-relay', 'relay-to-client']).toContain(message.direction);
      expect(typeof message.mutates).toBe('boolean');
      expect(['inherent', 'server-minted-id', 'n/a']).toContain(message.idempotency);
      // The note is where the REASON lives. A message whose note is empty is
      // a message whose rationale exists only in someone's memory.
      expect(message.note.trim().length, `${message.name} has no rationale`).toBeGreaterThan(40);
    }
  });
});

describe('ERC-02 §3 — version negotiation', () => {
  it('is an integer, and not the package version', () => {
    expect(Number.isInteger(ERC_PROTOCOL_VERSION)).toBe(true);
    const pkg = JSON.parse(
      readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
    ) as { version?: string };
    // The spec's whole argument: two served OpenAPI documents carry two
    // DIFFERENT hardcoded `info.version` literals, so a wire version tied to
    // a package version is ambiguous before it is stale.
    expect(String(ERC_PROTOCOL_VERSION)).not.toBe(pkg.version);
  });

  it('🔴 compatibility is EXACT, and a future version is not "compatible"', () => {
    // The decision most likely to be loosened by someone being helpful. A
    // `>=` comparison would report compatible for a wire this build has never
    // seen — the same failure as a release label baked into a predicate,
    // which returns a verdict where it should say it cannot tell.
    expect(speaksProtocol(ERC_PROTOCOL_VERSION)).toBe(true);
    expect(speaksProtocol(ERC_PROTOCOL_VERSION + 1), 'a newer peer is NOT compatible').toBe(false);
    expect(speaksProtocol(ERC_PROTOCOL_VERSION - 1)).toBe(false);
  });

  it('rejects non-integers rather than coercing them', () => {
    for (const value of [1.5, NaN, Infinity]) {
      expect(speaksProtocol(value), String(value)).toBe(false);
    }
  });
});

describe('🔴 ERC is later-release work and must not reach the published surface of this release', () => {
  it('is not exported from the package entry', () => {
    // This release's surface is `src/index.ts`. If ERC appears there it becomes part of
    // a release candidate's API, which is a scope change nobody approved.
    const index = readFileSync(path.join(process.cwd(), 'src', 'index.ts'), 'utf8');
    // Any ERC module, not only protocol: the client SDK (erc/client) is later-release work too,
    // and re-exporting it would be the same unapproved scope change.
    expect(index, 'ERC must not be re-exported from the entry point of this release').not.toMatch(
      /erc\//,
    );
  });

  it('is absent from the built bundle, when one exists', () => {
    // "It should be tree-shaken" is a claim about a BUILD, not about the
    // source — exactly the kind of unexercised claim that silently stops
    // being true. So it is asserted against the artifact.
    const bundle = path.join(process.cwd(), 'dist', 'index.js');
    if (!existsSync(bundle)) {
      // Reported, not silently passed: a missing bundle means UNMEASURED.
      console.warn('[erc] bundle absence UNVERIFIED: dist/index.js not built');
      expect(existsSync(path.join(process.cwd(), 'src', 'erc', 'protocol.ts'))).toBe(true);
      return;
    }
    const built = readFileSync(bundle, 'utf8');
    expect(built, 'an ERC message name reached the shipped bundle of this release').not.toContain(
      'approval.decide',
    );
    // The client SDK (ERC-02 c) must be tree-shaken out too, not just the
    // message data. `ErcClient` is its unique marker; asserting its absence
    // exercises the build claim for the new file rather than assuming it.
    expect(built, 'the ERC client SDK reached the shipped bundle of this release').not.toContain('ErcClient');
    // Positive control: the bundle really is the runtime, so the absence
    // above is an exclusion rather than an empty or wrong file.
    expect(built).toContain('memory_recall');
  });
});
