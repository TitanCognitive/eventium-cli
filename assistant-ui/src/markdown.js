// The Eventium Assistant's Markdown, shared by every surface: Eventium Chat,
// Apex Web, VS Code and the CLI.
//
// ONE parser, several emitters. The subset is Eventium Chat's (the canonical
// reference): every character is escaped before markup is produced, and only a
// closed set of blocks (paragraphs, headings, lists, quotes, fenced code,
// tables, rules) and inlines (code, strong, emphasis, https/mailto links) is
// rendered. It is stable for every prefix of a streamed answer: an
// unterminated fence stays an open code block, and a table without its
// separator row stays text.
//
// - renderMarkdownHtml(source): an escaped HTML string, conformance-tested
//   against Chat's own renderMarkdown.
// - renderMarkdownDom(source, document): DOM nodes built with createElement
//   and text nodes only. No HTML string is ever parsed, so a host that renders
//   model output in a privileged origin needs no HTML sink.
// - parseMarkdown(source): the tree both use, for emitters such as a terminal.
// - markdownStreamCuts(source): where a streamed answer can be cut so the part
//   before the cut never changes, however the answer continues -- reported by
//   the parser itself, so an emitter that prints once (a terminal) cannot drift
//   from the parser on where a block ends.
//
// No imports and no dependencies, so a webview, a browser page and Node can all
// load it unchanged.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const LIST_ITEM = /^\s{0,3}([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const FENCE_LINE = /^\s{0,3}(```|~~~)/;
/** The longest source rendered; the rest is dropped, as in Chat. */
export const MAX_SOURCE = 200_000;

export function escapeMarkdownHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

const UNESCAPES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
/** The exact inverse of escapeMarkdownHtml, for text that it produced. */
function unescapeHtml(value) {
  return value.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => UNESCAPES[entity]);
}

// ── inline ──────────────────────────────────────────────────────────────────
//
// Inline nodes: { t: 'text', v } · { t: 'code', v } · { t: 'strong', c: [...] }
// · { t: 'em', c: [...] } · { t: 'a', url, c: [...] }. Text values are RAW;
// emitters escape. The passes run in Chat's order (code spans, then links, then
// strong, then emphasis), so the same source yields the same structure.

const LINK = /\[([^\]\n]{1,300})\]\((https:\/\/[^\s()<>"']{1,2000}|mailto:[^\s()<>"']{1,320})\)/g;

/** Apply a delimiter pass to the text nodes of a node list, recursing into containers. */
function pass(nodes, apply) {
  const out = [];
  for (const node of nodes) {
    if (node.t === 'text') out.push(...apply(node.v));
    else if (node.c) out.push({ ...node, c: pass(node.c, apply) });
    else out.push(node);
  }
  return out;
}

/** Split text on a regex whose group `inner` becomes a container of `type`. */
function delimit(text, regex, type, leadGroup) {
  const out = [];
  let last = 0;
  regex.lastIndex = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    const lead = leadGroup ? match[1] : '';
    const inner = leadGroup ? match[2] : match[1];
    const start = match.index + lead.length;
    if (start > last || lead) out.push({ t: 'text', v: text.slice(last, start) });
    out.push({ t: type, c: [{ t: 'text', v: inner }] });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ t: 'text', v: text.slice(last) });
  return out.filter((node) => node.t !== 'text' || node.v !== '');
}

export function parseInline(source) {
  const nodes = [];
  for (const part of String(source).split(/(`[^`\n]+`)/g)) {
    if (part === '') continue;
    if (/^`[^`\n]+`$/.test(part)) {
      nodes.push({ t: 'code', v: part.slice(1, -1) });
      continue;
    }
    // Links are matched on the ESCAPED text, as Chat matches them (so a quote in
    // a URL, escaped to &quot;, is a URL character, and a label's limit counts
    // escaped characters). A match starts at "[" and ends at ")", single raw
    // characters, so its ends map back to the raw text exactly.
    const rawAt = [];
    let escaped = '';
    for (let raw = 0; raw < part.length; raw += 1) {
      rawAt[escaped.length] = raw;
      escaped += escapeMarkdownHtml(part[raw]);
    }
    rawAt[escaped.length] = part.length;
    let last = 0;
    LINK.lastIndex = 0;
    for (let match = LINK.exec(escaped); match; match = LINK.exec(escaped)) {
      const start = rawAt[match.index];
      const end = rawAt[match.index + match[0].length];
      const label = part.slice(start + 1, start + 1 + unescapeHtml(match[1]).length);
      if (start > last) nodes.push({ t: 'text', v: part.slice(last, start) });
      nodes.push({ t: 'a', url: unescapeHtml(match[2]), c: [{ t: 'text', v: label }] });
      last = end;
    }
    if (last < part.length) nodes.push({ t: 'text', v: part.slice(last) });
  }
  let out = pass(nodes, (text) => delimit(text, /\*\*([^*\n]+)\*\*/g, 'strong', false));
  out = pass(out, (text) => delimit(text, /(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, 'em', true));
  out = pass(out, (text) => delimit(text, /(^|[^\w])_([^_\s][^_\n]*?)_(?!\w)/g, 'em', true));
  return out;
}

function tableCells(row) {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

// ── blocks ──────────────────────────────────────────────────────────────────
//
// Blocks: { t: 'p', lines: [inline[]] } · { t: 'h', level, c } · { t: 'hr' }
// · { t: 'code', lang, text, closed } · { t: 'table', head: [inline[]], rows:
// [[inline[]]] } · { t: 'list', ordered, items: [[inline[]]] } · { t: 'quote',
// lines: [inline[]] }. `level` is the rendered heading level (source + 2,
// capped at 6), as Chat renders it inside a message.

export function parseMarkdown(source) {
  const lines = String(source ?? '').slice(0, MAX_SOURCE).replace(/\r\n?/g, '\n').split('\n');
  return scanMarkdown(lines, null).blocks;
}

/**
 * Where a streamed answer can be cut without changing what is before the cut.
 *
 * `source` is already normalised to \n line endings. Returns:
 *  - `stable`: the length of the longest prefix that is FINAL -- parsing it
 *    alone yields exactly the blocks the whole answer yields for that text,
 *    whatever follows. Cuts fall only on whole lines, at the parser's own
 *    reset points: after a blank line at the top level, before a top-level
 *    fence opener, and after a fence closer. (A fence-looking line inside a
 *    list, quote or table is not a fence to the parser, so it is not one here.)
 *  - `fence`: when the text ends inside an unclosed top-level fence that
 *    starts at `stable`, its language and its COMPLETE code lines. Those can
 *    be shown before the fence closes: nothing after them can change them.
 *
 * The last line is ignored until its newline arrives: "```j" may still become
 * "```js x", which is not a fence at all.
 */
export function markdownStreamCuts(source) {
  const lines = String(source ?? '').split('\n');
  const resets = [];
  const { open } = scanMarkdown(lines, resets);
  const complete = lines.length - 1; // the last element has no newline yet
  let stableLine = 0;
  for (const { line, opener } of resets) {
    // A cut BEFORE a fence opener is final only once the opener line itself
    // is: "```j" may still become "```js x", which is not a fence, and then
    // the paragraph above it would run on into that line.
    const final = opener ? line < complete : line <= complete;
    if (final && line > stableLine) stableLine = line;
  }
  let fence = null;
  if (open && open.start === stableLine && open.start < complete) {
    fence = { lang: open.lang, lines: lines.slice(open.start + 1, complete) };
  }
  let stable = 0;
  for (let index = 0; index < stableLine; index += 1) stable += lines[index].length + 1;
  return { stable, fence };
}

/**
 * The one parser. `resets`, when given, receives every line index at which the
 * parser is at the top level with nothing pending, and whether that point is
 * the start of a fence opener: what came before it is final.
 */
function scanMarkdown(lines, resets) {
  const blocks = [];
  let open = null;
  let paragraph = [];
  const flush = () => {
    if (!paragraph.length) return;
    blocks.push({ t: 'p', lines: paragraph.map(parseInline) });
    paragraph = [];
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const fence = /^\s{0,3}(```|~~~)\s*([A-Za-z0-9_+.#-]{0,32})\s*$/.exec(line);
    if (fence) {
      flush();
      if (resets) resets.push({ line: index, opener: true });
      const start = index;
      const closing = new RegExp(`^\\s{0,3}${fence[1]}\\s*$`);
      const body = [];
      index += 1;
      while (index < lines.length && !closing.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      const closed = index < lines.length;
      if (closed) index += 1;
      else open = { start, lang: fence[2] || '' };
      if (closed && resets) resets.push({ line: index, opener: false });
      blocks.push({ t: 'code', lang: fence[2] || '', text: body.join('\n'), closed });
      continue;
    }
    if (!line.trim()) {
      flush();
      index += 1;
      if (resets) resets.push({ line: index, opener: false });
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ t: 'h', level: Math.min(6, heading[1].length + 2), c: parseInline(heading[2]) });
      index += 1;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push({ t: 'hr' });
      index += 1;
      continue;
    }
    if (TABLE_ROW.test(line) && index + 1 < lines.length && TABLE_SEPARATOR.test(lines[index + 1])) {
      flush();
      const head = tableCells(line);
      index += 2;
      const rows = [];
      while (index < lines.length && TABLE_ROW.test(lines[index])) {
        rows.push(tableCells(lines[index]));
        index += 1;
      }
      blocks.push({
        t: 'table',
        head: head.map(parseInline),
        rows: rows.map((row) => head.map((_, column) => parseInline(row[column] ?? ''))),
      });
      continue;
    }
    const firstItem = LIST_ITEM.exec(line);
    if (firstItem) {
      flush();
      const ordered = /\d/.test(firstItem[1]);
      const items = [];
      while (index < lines.length) {
        const item = LIST_ITEM.exec(lines[index]);
        if (!item || /\d/.test(item[1]) !== ordered) break;
        items.push([item[2]]);
        index += 1;
        while (index < lines.length && /^\s{2,}\S/.test(lines[index]) && !LIST_ITEM.test(lines[index])) {
          items[items.length - 1].push(lines[index].trim());
          index += 1;
        }
      }
      blocks.push({ t: 'list', ordered, items: items.map((parts) => parts.map(parseInline)) });
      continue;
    }
    if (QUOTE.test(line)) {
      flush();
      const body = [];
      while (index < lines.length && QUOTE.test(lines[index])) {
        body.push(QUOTE.exec(lines[index])[1]);
        index += 1;
      }
      blocks.push({ t: 'quote', lines: body.map(parseInline) });
      continue;
    }
    paragraph.push(line);
    index += 1;
  }
  flush();
  return { blocks, open };
}

/**
 * While text is still arriving, a trailing marker that has not yet met its
 * text or its closing partner (a bare "###", a lone list bullet, an unmatched
 * "**" or "`") is held back rather than flashing as literal punctuation. Code
 * inside an unterminated fence is shown exactly as received.
 */
export function streamingMarkdownSource(source) {
  const text = String(source ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (lines.filter((line) => FENCE_LINE.test(line)).length % 2 === 1) return text;
  let last = lines.pop();
  if (/^\s{0,3}#{1,6}\s*$/.test(last) || /^\s{0,3}([-*+]|\d{1,9}[.)])\s*$/.test(last)) {
    last = '';
  } else if (!FENCE_LINE.test(last)) {
    if ((last.match(/`/g) || []).length % 2 === 1) last = last.replace(/`([^`]*)$/, '$1');
    if ((last.match(/\*\*/g) || []).length % 2 === 1) last = last.replace(/\*\*((?:(?!\*\*).)*)$/, '$1');
  }
  return [...lines, last].join('\n');
}

// ── HTML emitter ────────────────────────────────────────────────────────────

function inlineHtml(nodes) {
  return nodes.map((node) => {
    switch (node.t) {
      case 'text': return escapeMarkdownHtml(node.v);
      case 'code': return `<code>${escapeMarkdownHtml(node.v)}</code>`;
      case 'strong': return `<strong>${inlineHtml(node.c)}</strong>`;
      case 'em': return `<em>${inlineHtml(node.c)}</em>`;
      case 'a': return `<a href="${escapeMarkdownHtml(node.url)}" rel="noopener noreferrer nofollow">${inlineHtml(node.c)}</a>`;
      default: return '';
    }
  }).join('');
}

export function renderMarkdownHtml(source) {
  return parseMarkdown(source).map((block) => {
    switch (block.t) {
      case 'p': return `<p>${block.lines.map(inlineHtml).join('<br>')}</p>`;
      case 'h': return `<h${block.level} class="md-h">${inlineHtml(block.c)}</h${block.level}>`;
      case 'hr': return '<hr>';
      case 'code': {
        const lang = escapeMarkdownHtml(block.lang);
        const head = `<div class="md-code-head"><span class="md-code-lang">${lang || 'Code'}</span>`
          + '<button type="button" class="md-code-copy" data-action="copy-code" aria-label="Copy code">Copy</button></div>';
        return `<div class="md-code-shell${block.closed ? '' : ' md-open'}">${head}`
          + `<pre class="md-code"${lang ? ` data-lang="${lang}"` : ''}><code>${escapeMarkdownHtml(block.text)}</code></pre></div>`;
      }
      case 'table': {
        const head = block.head.map((cell) => `<th>${inlineHtml(cell)}</th>`).join('');
        const body = block.rows.map((row) => `<tr>${row.map((cell) => `<td>${inlineHtml(cell)}</td>`).join('')}</tr>`).join('');
        return `<div class="md-table"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
      }
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul';
        return `<${tag}>${block.items.map((parts) => `<li>${parts.map(inlineHtml).join('<br>')}</li>`).join('')}</${tag}>`;
      }
      case 'quote': return `<blockquote>${block.lines.map(inlineHtml).join('<br>')}</blockquote>`;
      default: return '';
    }
  }).join('');
}

// ── DOM emitter ─────────────────────────────────────────────────────────────
//
// createElement, setAttribute and text nodes only. A link's URL comes only from
// the parser's closed https/mailto match.
//
// links: 'anchor' (default) builds <a href rel>, as Chat does. links: 'inert'
// builds <span class="md-link" role="link" data-url> with NO href, for a host
// that renders model output in a privileged origin: nothing navigates unless
// the host's own click handler reads data-url and decides.

function element(doc, tag, className) {
  const node = doc.createElement(tag);
  if (className) node.setAttribute('class', className);
  return node;
}

function appendInline(doc, parent, nodes, links) {
  for (const node of nodes) {
    if (node.t === 'text') parent.appendChild(doc.createTextNode(node.v));
    else if (node.t === 'code') parent.appendChild(element(doc, 'code')).appendChild(doc.createTextNode(node.v));
    else if (node.t === 'strong' || node.t === 'em') appendInline(doc, parent.appendChild(element(doc, node.t)), node.c, links);
    else if (node.t === 'a' && links === 'inert') {
      const link = element(doc, 'span', 'md-link');
      link.setAttribute('role', 'link');
      link.setAttribute('data-url', node.url);
      appendInline(doc, link, node.c, links);
      parent.appendChild(link);
    } else if (node.t === 'a') {
      const link = element(doc, 'a');
      link.setAttribute('href', node.url);
      link.setAttribute('rel', 'noopener noreferrer nofollow');
      appendInline(doc, link, node.c, links);
      parent.appendChild(link);
    }
  }
}

function appendLines(doc, parent, lines, links) {
  lines.forEach((nodes, index) => {
    if (index > 0) parent.appendChild(element(doc, 'br'));
    appendInline(doc, parent, nodes, links);
  });
}

/** Append the rendered blocks to `parent`, and return it. `options.links`: 'anchor' (default) or 'inert'. */
export function renderMarkdownDom(source, doc, parent, options = {}) {
  const links = options.links === 'inert' ? 'inert' : 'anchor';
  for (const block of parseMarkdown(source)) {
    if (block.t === 'p') appendLines(doc, parent.appendChild(element(doc, 'p')), block.lines, links);
    else if (block.t === 'h') appendInline(doc, parent.appendChild(element(doc, `h${block.level}`, 'md-h')), block.c, links);
    else if (block.t === 'hr') parent.appendChild(element(doc, 'hr'));
    else if (block.t === 'code') {
      const shell = parent.appendChild(element(doc, 'div', `md-code-shell${block.closed ? '' : ' md-open'}`));
      const head = shell.appendChild(element(doc, 'div', 'md-code-head'));
      head.appendChild(element(doc, 'span', 'md-code-lang')).appendChild(doc.createTextNode(block.lang || 'Code'));
      // Attributes in the HTML emitter's order, so the two serialise identically.
      const copy = head.appendChild(element(doc, 'button'));
      copy.setAttribute('type', 'button');
      copy.setAttribute('class', 'md-code-copy');
      copy.setAttribute('data-action', 'copy-code');
      copy.setAttribute('aria-label', 'Copy code');
      copy.appendChild(doc.createTextNode('Copy'));
      const pre = shell.appendChild(element(doc, 'pre', 'md-code'));
      if (block.lang) pre.setAttribute('data-lang', block.lang);
      pre.appendChild(element(doc, 'code')).appendChild(doc.createTextNode(block.text));
    } else if (block.t === 'table') {
      const table = parent.appendChild(element(doc, 'div', 'md-table')).appendChild(element(doc, 'table'));
      const headRow = table.appendChild(element(doc, 'thead')).appendChild(element(doc, 'tr'));
      for (const cell of block.head) appendInline(doc, headRow.appendChild(element(doc, 'th')), cell, links);
      const body = table.appendChild(element(doc, 'tbody'));
      for (const row of block.rows) {
        const tr = body.appendChild(element(doc, 'tr'));
        for (const cell of row) appendInline(doc, tr.appendChild(element(doc, 'td')), cell, links);
      }
    } else if (block.t === 'list') {
      const list = parent.appendChild(element(doc, block.ordered ? 'ol' : 'ul'));
      for (const parts of block.items) appendLines(doc, list.appendChild(element(doc, 'li')), parts, links);
    } else if (block.t === 'quote') appendLines(doc, parent.appendChild(element(doc, 'blockquote')), block.lines, links);
  }
  return parent;
}
