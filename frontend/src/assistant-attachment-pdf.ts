import type { PDFDocumentProxy } from "pdfjs-dist";

function ranges(numbers: number[]) {
  numbers.sort((a,b)=>a-b);
  const parts: string[] = [];
  for (let i = 0; i < numbers.length; i++) {
    const start = numbers[i]!;
    while (numbers[i+1] === numbers[i]! + 1) i++;
    parts.push(start === numbers[i] ? String(start) : start + "–" + numbers[i]);
  }
  return parts.join(", ");
}

// An idle deadline applies to one stream read only. A long book or a long
// page that keeps making progress never exhausts a shared time/character budget.
export async function extractPdfPages(document: PDFDocumentProxy, signal: AbortSignal, zh: boolean,
  progress?: (page: number, total: number) => void) {
  const pages: string[] = [], blank: number[] = [], failed: number[] = [], partial: number[] = [];
  let nextPage = 1, processed = 0;
  async function readPage(n: number) {
    signal.throwIfAborted();
    const segments: string[] = [];
    let interruptedPage = false;
    let cancel: (()=>void) | undefined;
    let cleanup: (()=>void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let stop!: (error: unknown) => void;
    const interrupted = new Promise<never>((_, reject) => { stop = reject; });
    const abort = () => stop(signal.reason);
    signal.addEventListener("abort", abort, {once:true});
    const wait = <T,>(work: Promise<T>) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => stop(new Error("pdf_stalled")), 60_000);
      return Promise.race([work, interrupted]);
    };
    try {
      const page = await wait(document.getPage(n));
      cleanup = () => page.cleanup();
      const reader = page.streamTextContent().getReader();
      cancel = () => { void reader.cancel().catch(() => {}); };
      while (true) {
        const next = await wait(reader.read());
        if (next.done) break;
        for (const item of next.value.items) {
          if ("str" in item) segments.push(item.str + (item.hasEOL ? "\n" : " "));
        }
      }
    } catch {
      signal.throwIfAborted();
      interruptedPage = true;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      cancel?.();
      try { cleanup?.(); } catch { /* A broken page must not discard previously read text. */ }
    }
    // Some PDF fonts produce nulls for unmapped glyphs. Keep neighbouring
    // text and report the damaged page instead of rejecting the entire file.
    const raw = segments.join("");
    const text = raw.replaceAll("\0", " ").toWellFormed();
    // Some scans contain only positioning controls. Don't count a generated
    // page heading as readable content or strip marks from actual passages.
    if (/[^\s\p{Cc}\p{Cf}]/u.test(text)) {
      if (interruptedPage || text !== raw) partial.push(n);
      pages[n-1] = (zh ? "【第 " + n + " 页】" : "[Page " + n + "]") + "\n" + text;
    } else {
      (interruptedPage ? failed : blank).push(n);
    }
  }
  // Bound open page streams independently of book length. Slow pages leave
  // other slots available, and completed text stays in physical page order.
  async function consume() {
    while (nextPage <= document.numPages) {
      await readPage(nextPage++);
      signal.throwIfAborted();
      progress?.(++processed, document.numPages);
    }
  }
  await Promise.all(Array.from({length:Math.min(4,document.numPages)},consume));
  const read = document.numPages - failed.length - blank.length;
  if (!read) throw new Error(failed.length ? "pdf" : "empty");
  const notes = [zh ? "PDF 共 " + document.numPages + " 页，提取到文字 " + read + " 页，仅含文字层。" :
    "PDF text layer only. Extracted text from " + read + " of " + document.numPages + " pages."];
  if (blank.length) notes.push((zh ? "无文字页 " : "No text on pages ") + ranges(blank));
  if (failed.length) notes.push((zh ? "读取失败页 " : "Unreadable pages ") + ranges(failed));
  if (partial.length) notes.push((zh ? "仅读取部分文字的页 " : "Partially read pages ") + ranges(partial));
  return { text: pages.filter(Boolean).join("\n\n"), notes };
}

export async function pdfText(data: Uint8Array<ArrayBuffer>, signal: AbortSignal, zh: boolean,
  progress?: (page: number, total: number) => void) {
  const { loadPdfEngine, pdfDocumentOptions } = await import("./pdf-engine.ts");
  const engine = await loadPdfEngine();
  signal.throwIfAborted();
  const task = engine.getDocument({ ...pdfDocumentOptions, data, stopAtErrors: true });
  const cancel = () => { void task.destroy().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await extractPdfPages(await task.promise, signal, zh, progress);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) cancel();
  }
}
