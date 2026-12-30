// Helpers for showing where a history search matched.
// The terms mirror HistoryStore's FTS5 query builder: lowercase runs of
// [a-z0-9_], each matched as a prefix. Pure functions, no DOM or Electron.

export interface TextSegment {
  text: string;
  match: boolean;
}

/** Same tokenisation as the FTS query builder in src/main/history/store.ts. */
export function searchTerms(query: string): string[] {
  const terms = query.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  return [...new Set(terms)];
}

const WORD_CHAR = /[a-z0-9_]/i;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch);
}

interface Range { start: number; end: number }

/**
 * Ranges in `text` where a word starts with one of the query terms
 * (prefix match, case-insensitive), merged when they overlap.
 */
export function matchRanges(text: string, query: string): Range[] {
  const terms = searchTerms(query);
  if (!text || !terms.length) return [];
  const lower = text.toLowerCase();
  const ranges: Range[] = [];
  const word = /[a-z0-9_]+/g;
  let m: RegExpExecArray | null;
  while ((m = word.exec(lower))) {
    const w = m[0];
    // Highlight the whole word that matched by prefix, as FTS5 prefix search does.
    if (terms.some(t => w.startsWith(t))) ranges.push({ start: m.index, end: m.index + w.length });
  }
  return ranges;
}

/** Split text into plain and matched segments for rendering highlights. */
export function highlightSegments(text: string, query: string): TextSegment[] {
  const ranges = matchRanges(text, query);
  if (!ranges.length) return text ? [{ text, match: false }] : [];
  const out: TextSegment[] = [];
  let pos = 0;
  for (const r of ranges) {
    if (r.start > pos) out.push({ text: text.slice(pos, r.start), match: false });
    out.push({ text: text.slice(r.start, r.end), match: true });
    pos = r.end;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), match: false });
  return out;
}

/**
 * Excerpt of `text` around the first match of any query term. Falls back to the
 * start of the text when nothing matches (for example a filename-only hit).
 */
export function matchSnippet(text: string, query: string, window = 120): string {
  if (!text) return '';
  const ranges = matchRanges(text, query);
  if (!ranges.length) return text.length > window ? text.slice(0, window) + '…' : text;
  const first = ranges[0];
  let start = Math.max(0, first.start - 40);
  let end = Math.min(text.length, Math.max(first.end + 80, start + window));
  // Avoid cutting words at the edges when possible.
  while (start > 0 && first.start - start < 60 && isWordChar(text[start - 1]) && isWordChar(text[start])) start -= 1;
  while (end < text.length && end - first.end < 100 && isWordChar(text[end - 1]) && isWordChar(text[end])) end += 1;
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}
