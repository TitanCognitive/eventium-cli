import { describe, expect, it } from 'vitest';
import { renderMemoryReply } from '../src/commands/memory-render.js';

// The reply text below is the document memory_recent served in production on
// 2026-12-15, with the memory content replaced: pretty-printed JSON carrying
// the engine's row fields. The renderer must show the content and nothing else.
const servedRecent = JSON.stringify(
  {
    ok: true,
    count: 1,
    memories: [
      {
        bin_id: 38894,
        cog_flags: 0,
        concepts: 6,
        content: 'We deploy from main only.',
        len_x1000: 954,
        payload: '{}',
        permissions: 0,
        rule: '_undefined_',
        timestamp: '15/12/2026 4:35:25',
      },
    ],
    unsummarized_count: 1,
    consolidation_due: false,
    complete: true,
  },
  null,
  2,
);

describe('renderMemoryReply', () => {
  it('🔴 shows the content of each memory and none of the row fields', () => {
    const reply = renderMemoryReply(servedRecent);
    expect(reply.structured).toBe(true);
    expect(reply.memories).toEqual(['We deploy from main only.']);
    expect(JSON.stringify(reply)).not.toMatch(/bin_id|cog_flags|len_x1000|timestamp|38894/);
  });

  it('repeats the server’s sentence about an incomplete listing, verbatim', () => {
    const reason = '9 older memory source(s) could not be read; the rows shown are the newest available.';
    const reply = renderMemoryReply(
      JSON.stringify({ ok: true, memories: [{ content: 'a' }], complete: false, omitted_sources: 9, incomplete_reason: reason }),
    );
    expect(reply.incompleteReason).toBe(reason);
    expect(reply.complete).toBe(false);
  });

  it('🔴 never states completeness the server did not state', () => {
    // Absent is "not stated". It must not become true, and it must not become false.
    expect(renderMemoryReply(JSON.stringify({ memories: [] })).complete).toBeNull();
    expect(renderMemoryReply(JSON.stringify({ memories: [], complete: null })).complete).toBeNull();
    expect(renderMemoryReply(JSON.stringify({ memories: [], complete: true })).complete).toBe(true);
    expect(renderMemoryReply(JSON.stringify({ memories: [] })).incompleteReason).toBeNull();
  });

  it('an empty listing is understood as empty, not as unparseable', () => {
    const reply = renderMemoryReply(JSON.stringify({ ok: true, count: 0, memories: [], complete: true }));
    expect(reply).toEqual({ structured: true, memories: [], incompleteReason: null, complete: true });
  });

  it('reads the closed row shape and ignores identifiers and unknown fields', () => {
    const reply = renderMemoryReply(
      JSON.stringify({
        memories: [
          { content: ' one ', memory_id: 'opaque', memory_ref: 'ref', score: 0.4, stored_at: '2026-12-15T04:35:25Z' },
          { content: '' },
          { payload: 'no content' },
          { content: 'two', something_new: 'x' },
        ],
      }),
    );
    expect(reply.memories).toEqual(['one', 'two']);
  });

  it('prose, or JSON without a memories list, is left for verbatim display', () => {
    expect(renderMemoryReply('Nothing relevant.').structured).toBe(false);
    expect(renderMemoryReply('{"ok": false, "error": "x"}').structured).toBe(false);
    expect(renderMemoryReply('{not json').structured).toBe(false);
    expect(renderMemoryReply('[1,2]').structured).toBe(false);
  });
});
