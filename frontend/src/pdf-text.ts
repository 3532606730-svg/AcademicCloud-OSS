import type { PDFDocumentProxy } from "pdfjs-dist";

export const MAX_TEXT_PAGES = 500;
export const MAX_TEXT_CHARS = 5_000_000;

class TextDeadline extends Error {}
const aborted = () => new DOMException("PDF text reading cancelled", "AbortError");

/** Reads native page text only; callers retain ownership of the document and its page cache. */
export async function readPdfPageTexts(document: PDFDocumentProxy, options: {
  start: number; end: number; signal: AbortSignal; deadline: number; maxChars: number;
  onPage?: (page: number) => void;
}): Promise<{ pages: Array<{ page: number; text: string }>; reachedLimit: boolean }> {
  const { start, end, signal, deadline, onPage } = options;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > document.numPages
    || !Number.isSafeInteger(options.maxChars) || options.maxChars < 0 || !Number.isFinite(deadline)) throw new RangeError("Invalid PDF text range or budget");
  if (signal.aborted) throw aborted();
  const pages: Array<{ page: number; text: string }> = [];
  const last = Math.min(end, start + MAX_TEXT_PAGES - 1), maxChars = Math.min(options.maxChars, MAX_TEXT_CHARS);
  let reachedLimit = last < end, totalChars = 0;
  if (Date.now() > deadline) return { pages, reachedLimit: true };
  let cancelActive: (() => Promise<void>) | null = null;
  let interrupt!: (error: Error) => void;
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject; });
  // The deadline/abort can arrive between waits; keep its rejection handled until the next race.
  void interrupted.catch(() => {});
  const onAbort = () => { interrupt(aborted()); void cancelActive?.(); };
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { interrupt(new TextDeadline()); void cancelActive?.(); }, Math.min(2_147_483_647, deadline - Date.now() + 1));
  const wait = <T,>(promise: Promise<T>) => Promise.race([promise, interrupted]);
  try {
    for (let page = start; page <= last; page++) {
      if (signal.aborted) throw aborted();
      if (Date.now() > deadline) { reachedLimit = true; break; }
      const pdfPage = await wait(document.getPage(page));
      if (signal.aborted) throw aborted();
      const reader = pdfPage.streamTextContent().getReader();
      let cancellation: Promise<void> | null = null;
      const cancel = () => cancellation ??= reader.cancel().catch(() => {});
      cancelActive = cancel;
      let text = "", pageLimited = false;
      try {
        while (true) {
          const next = await wait(reader.read());
          if (next.done) break;
          for (const item of next.value.items) {
            if (!("str" in item)) continue;
            const part = item.str + (item.hasEOL ? "\n" : " ");
            if (Date.now() > deadline || totalChars + text.length + part.length > maxChars) { pageLimited = true; break; }
            text += part;
          }
          if (pageLimited) break;
        }
      } catch (error) {
        if (!(error instanceof TextDeadline)) throw error;
        pageLimited = true;
      } finally {
        await Promise.race([cancel(), interrupted.catch(() => {})]);
        cancelActive = null;
      }
      if (signal.aborted) throw aborted();
      totalChars += text.length;
      pages.push({ page, text });
      onPage?.(page);
      if (pageLimited) { reachedLimit = true; break; }
      if (page < last) await wait(new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
  } catch (error) {
    if (!(error instanceof TextDeadline)) throw error;
    reachedLimit = true;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
  return { pages, reachedLimit };
}
