/**
 * `eventium login` prints why execution was refused, from the gateway's body.
 *
 * The entitlement gate has answered in two shapes: a flat string
 * (`{"error": "Atlas access required"}`) and, after the API's entitlement-envelope
 * fix, the standard envelope (`{"error": {"code", "message", ...}}`).
 * Before this test the probe read only the string form, so the envelope printed
 * the first 200 characters of raw JSON where the reason belongs.
 */
import { describe, expect, it } from 'vitest';

import { refusalMessage } from '../src/commands/login.js';

describe('refusalMessage', () => {
  it('reads the flat string the entitlement gate used to send', () => {
    const body = JSON.stringify({ error: 'Atlas access required', reason: 'atlas_entitlement_missing' });
    expect(refusalMessage(body)).toBe('Atlas access required');
  });

  it('reads the standard envelope message, not the raw JSON', () => {
    const body = JSON.stringify({
      error: {
        code: 'ATLAS_ENTITLEMENT_REQUIRED',
        message: 'Atlas access required',
        retryable: false,
        details: { reason: 'atlas_entitlement_missing' },
      },
      reason: 'atlas_entitlement_missing',
    });
    expect(refusalMessage(body)).toBe('Atlas access required');
    expect(refusalMessage(body)).not.toContain('{');
  });

  it('falls back to the envelope code when the message is empty', () => {
    const body = JSON.stringify({ error: { code: 'ATLAS_ENTITLEMENT_REQUIRED', message: '' } });
    expect(refusalMessage(body)).toBe('ATLAS_ENTITLEMENT_REQUIRED');
  });

  it('uses a non-JSON body as-is, bounded', () => {
    expect(refusalMessage('Bad Gateway')).toBe('Bad Gateway');
    expect(refusalMessage('x'.repeat(500))).toHaveLength(200);
  });

  it('uses the raw body when the JSON carries no usable error', () => {
    expect(refusalMessage('{"detail":"nope"}')).toBe('{"detail":"nope"}');
    expect(refusalMessage('{"error":null}')).toBe('{"error":null}');
    expect(refusalMessage('')).toBe('');
  });
});
