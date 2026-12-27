// Count source entries including invalid records. Only Core interprets metadata.
export const BIBLIOGRAPHY_IMPORT_BYTES = 8 * 1024 * 1024;
export const BIBLIOGRAPHY_PAGE_SIZE = 100;

export function bibtexEntries(text: string) {
  return text.split(/(?=@[A-Za-z]+\s*\{)/u).filter(chunk => chunk.trim().startsWith("@"));
}
export function risEntries(text: string) {
  return text.split(/\r?\nER\s*-\s*(?:\r?\n|$)/u).filter(block => block.trim());
}
export function jsonEntries(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  const items = (parsed as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? items : [parsed];
}

type Batch = { first: number; count: number; rawText: string; oversized: boolean };
export function* bibliographyBatches(text: string, projectId: string): Generator<Batch> {
  const raw = text.trim();
  let total = 1;
  let render = (_from: number, _to: number) => raw;
  if (/^[\[{]/u.test(raw)) {
    try {
      const entries = jsonEntries(JSON.parse(raw));
      total = entries.length;
      render = (from, to) => JSON.stringify(entries.slice(from, to));
    } catch { /* Core reports malformed input without guessing at individual records. */ }
  } else if (/^@[A-Za-z]+\s*\{/mu.test(raw)) {
    const entries = bibtexEntries(raw);
    total = entries.length;
    render = (from, to) => entries.slice(from, to).join("");
  } else if (/^TY\s*-\s*/mu.test(raw)) {
    const entries = risEntries(raw);
    total = entries.length;
    render = (from, to) => entries.slice(from, to).join("\nER  -\n") + "\nER  -";
  }
  const encoder = new TextEncoder();
  function* fit(first: number, count: number): Generator<Batch> {
    const rawText = render(first, first + count);
    // Allow for every possible page cursor, including JSON escaping and UTF-8.
    const oversized = encoder.encode(JSON.stringify({ projectId, rawText, offset: count })).length > BIBLIOGRAPHY_IMPORT_BYTES;
    if (oversized && count > 1) {
      const half = Math.floor(count / 2);
      yield* fit(first, half);
      yield* fit(first + half, count - half);
    } else yield { first, count, rawText, oversized };
  }
  for (let first = 0; first < total; first += BIBLIOGRAPHY_PAGE_SIZE) {
    yield* fit(first, Math.min(total - first, BIBLIOGRAPHY_PAGE_SIZE));
  }
}
