/**
 * Turning a memory tool's reply into what a person reads.
 *
 * `memory_recall` and `memory_recent` answer with a JSON document serialised
 * into the tool's text content. The CLI used to print that text verbatim, so
 * `eventium memory recall` showed a wrapped JSON blob: braces, `"ok": true`
 * and the engine's row fields. The data was all there and none of it was
 * readable.
 *
 * The rule here is the same one the runtime's grounding step follows: take
 * `content` from each memory and render nothing else from a row. The row
 * shape is the server's to change, a memory's identifiers are not for
 * display, and an unknown field is ignored rather than printed.
 *
 * Three top-level fields ARE surfaced, because each changes what the reader
 * should conclude and the server wrote them for a person:
 *
 *   incomplete_reason   the listing left something out, in the server's words
 *   complete === false  the same fact when no sentence came with it
 *   answer_absent       recall found nothing relevant
 *
 * The CLI never invents a statement about completeness. It repeats the
 * server's, or says nothing.
 */

export interface RenderedMemories {
  /** True when the text was the JSON document and was understood. */
  readonly structured: boolean;
  /** One entry per memory: its content, trimmed. */
  readonly memories: readonly string[];
  /** The server's own sentence about an incomplete listing, when it sent one. */
  readonly incompleteReason: string | null;
  /** `false` only when the server said so. `null` is "not stated", never "complete". */
  readonly complete: boolean | null;
}

export function renderMemoryReply(text: string): RenderedMemories {
  const fallback: RenderedMemories = {
    structured: false,
    memories: [],
    incompleteReason: null,
    complete: null,
  };
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return fallback;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
  const doc = parsed as Record<string, unknown>;
  if (!Array.isArray(doc.memories)) return fallback;

  const memories: string[] = [];
  for (const entry of doc.memories) {
    if (entry === null || typeof entry !== 'object') continue;
    const content = (entry as { content?: unknown }).content;
    if (typeof content === 'string' && content.trim() !== '') memories.push(content.trim());
  }
  const reason = typeof doc.incomplete_reason === 'string' ? doc.incomplete_reason.trim() : '';
  return {
    structured: true,
    memories,
    incompleteReason: reason === '' ? null : reason,
    complete: typeof doc.complete === 'boolean' ? doc.complete : null,
  };
}
