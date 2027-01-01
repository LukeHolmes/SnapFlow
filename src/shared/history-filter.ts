/**
 * History screen text filter.
 *
 * Every whitespace-separated term must appear (case-insensitive) in the
 * capture's filename or OCR text, in any order. A single term behaves like
 * the previous substring match. Terms may be split across the filename and
 * the OCR text, e.g. "invoice paid" matches filename "invoice-042.png" with
 * OCR text "Status: paid".
 */
export function historyQueryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function matchesHistoryQuery(
  capture: { filename: string; ocrText?: string | null },
  query: string,
): boolean {
  const terms = historyQueryTerms(query);
  if (terms.length === 0) return true;
  const haystack = (capture.filename + '\n' + (capture.ocrText ?? '')).toLowerCase();
  return terms.every((term) => haystack.includes(term));
}
