import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { createRequire } from "node:module";
import { localOfficeEngine, renderOfficePdf } from "./office-pdf.mjs";

const packagedExport = new URL(
  "../compute-runtime/node_modules/@academiccloud/compute-contracts/dist/manuscript-export.js",
  import.meta.url,
);
const {
  buildZipArchive, buildZipArchiveFromChunks,
  RESEARCH_TABLE_LIMITS, BODY_TABLE_LIMITS,
  validManuscriptTableGrid,
  manuscriptCellText,
  manuscriptNoteTargets,
  exportManuscriptToDocx,
  exportManuscriptForWriterPdf,
  exportManuscriptToPrintHtml,
  HTML_PRINT_ENGINE_VERSION,
  importDocxToManuscript,
  manuscriptBlockRuns,
  captionTargets,
  wordLayoutFallbacks,
  OOXML_EXPORT_ENGINE_VERSION,
  summarizeManuscriptMetrics,
} = await import(
  existsSync(packagedExport)
    ? packagedExport
    : new URL("../../compute-contracts/dist/manuscript-export.js", import.meta.url)
);

export { buildZipArchive, buildZipArchiveFromChunks, RESEARCH_TABLE_LIMITS, BODY_TABLE_LIMITS, validManuscriptTableGrid, manuscriptCellText, manuscriptNoteTargets };

const PRINT_URL = "ac-print://manuscript/";
const MAX_HTML_BYTES = 16 * 1024 * 1024;
const MAX_DOCX_BYTES = 16 * 1024 * 1024;
const MAX_BLOCKS = 20_000;
const MAX_BIB_ENTRIES = 2_000;
const PRINT_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export const DESKTOP_PDF_ENGINE_ID = "desktop_chromium_print";
export const DESKTOP_DOCX_ENGINE_ID = "desktop_ooxml_native";

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isValidDocument(doc) {
  return Boolean(
    doc && typeof doc === "object" && doc.schemaVersion === 1
    && Array.isArray(doc.blocks) && doc.blocks.length <= MAX_BLOCKS,
  );
}

function isValidBibEntries(entries) {
  if (entries === undefined) return true;
  if (!Array.isArray(entries) || entries.length > MAX_BIB_ENTRIES) return false;
  return entries.every(item => typeof item === "string" && item.length <= 4000);
}

export function isPrintableManuscript(input) {
  if (!input || typeof input !== "object") return false;
  if (typeof input.title !== "string" || input.title.length > 240) return false;
  if (input.manuscriptId !== undefined && input.manuscriptId !== null
    && (typeof input.manuscriptId !== "string" || input.manuscriptId.length > 128)) return false;
  if (input.manuscriptRevision !== undefined && input.manuscriptRevision !== null
    && (!Number.isSafeInteger(input.manuscriptRevision) || input.manuscriptRevision < 1)) return false;
  if (input.citationStyle !== undefined && input.citationStyle !== null
    && (typeof input.citationStyle !== "string" || input.citationStyle.length > 40)) return false;
  if (input.author !== undefined && input.author !== null
    && (typeof input.author !== "string" || input.author.length > 240)) return false;
  if (input.bibliographyHeading !== undefined
    && (typeof input.bibliographyHeading !== "string" || input.bibliographyHeading.length > 120)) return false;
  if (!isValidBibEntries(input.bibliographyEntries)) return false;

  const hasHtml = typeof input.html === "string" && input.html.length > 0 && Buffer.byteLength(input.html) <= MAX_HTML_BYTES;
  const hasDoc = isValidDocument(input.document);
  return hasHtml || hasDoc;
}

export function sanitizeExportBaseName(title, fallback = "AcademicCloud") {
  const leaf = String(title ?? "").replace(/[<>:"/\\|?*\x00-\x1f]/gu, "_").trim().replace(/[. ]+$/u, "");
  if (!leaf) return fallback;
  // Windows reserves these base names even if an extension is appended.
  return (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(leaf) ? "_" : "") + leaf.slice(0, 118);
}

export function printFileName(title) {
  return sanitizeExportBaseName(title) + ".pdf";
}

export function docxFileName(title) {
  return sanitizeExportBaseName(title) + ".docx";
}

/**
 * Count leaf PDF pages from a Chromium/Skia PDF buffer without extra dependencies.
 * Reads `/Type /Pages ... /Count N` (choosing the root page tree maximum) and falls back
 * to counting `/Type /Page` object dictionaries.
 */
export function countPdfPages(pdfBuffer) {
  const latin = Buffer.isBuffer(pdfBuffer) ? pdfBuffer.toString("latin1") : Buffer.from(pdfBuffer).toString("latin1");
  let maxTreeCount = 0;
  for (const match of latin.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/gu)) {
    const n = Number(match[1]);
    if (Number.isSafeInteger(n) && n > maxTreeCount) maxTreeCount = n;
  }
  if (maxTreeCount > 0) return maxTreeCount;
  let leafPages = 0;
  for (const _ of latin.matchAll(/\/Type\s*\/Page(?![A-Za-z0-9_])/gu)) leafPages += 1;
  return leafPages;
}

export function prepareManuscriptPrintJob(input) {
  if (!isPrintableManuscript(input)) throw Object.assign(new Error("Invalid manuscript print input"), { code: "invalid_input" });
  const title = input.title.trim() || "未命名文稿";
  const useLocalDoc = isValidDocument(input.document) && !input.html;
  const html = useLocalDoc
    ? exportManuscriptToPrintHtml({
        title,
        author: input.author ?? null,
        document: input.document,
        ...(input.bibliographyHeading ? { bibliographyHeading: input.bibliographyHeading } : {}),
        ...(input.bibliographyEntries ? { bibliographyEntries: input.bibliographyEntries } : {}),
      })
    : input.html;
  if (typeof html !== "string" || html.length === 0 || Buffer.byteLength(html) > MAX_HTML_BYTES) {
    throw Object.assign(new Error("Rendered HTML exceeds print budget"), { code: "limit_exceeded" });
  }
  const metrics = isValidDocument(input.document) ? summarizeManuscriptMetrics(input.document) : null;
  const characterCount = metrics?.characterCount
    ?? (Number.isSafeInteger(input.characterCount) && input.characterCount >= 0 ? input.characterCount : 0);
  const footnoteCount = metrics?.footnoteCount
    ?? (Number.isSafeInteger(input.footnoteCount) && input.footnoteCount >= 0 ? input.footnoteCount : 0);
  const sourceSha256 = sha256Hex(
    useLocalDoc
      ? JSON.stringify({ title, document: input.document, bibliographyEntries: input.bibliographyEntries ?? [] })
      : html,
  );
  return {
    sourceKind: "manuscript",
    title,
    html,
    officeInput: useLocalDoc ? prepareManuscriptDocxJob(input) : null,
    manuscriptId: input.manuscriptId ?? null,
    manuscriptRevision: input.manuscriptRevision ?? null,
    citationStyle: input.citationStyle ?? null,
    sourceSha256,
    characterCount,
    footnoteCount,
  };
}

export function prepareDocxBufferPrintJob(docxBytes, fallbackTitle = "未命名文档") {
  if (!Buffer.isBuffer(docxBytes) || docxBytes.length < 22 || docxBytes.length > MAX_DOCX_BYTES) {
    throw Object.assign(new Error("DOCX file size out of bounds"), { code: "invalid_docx" });
  }
  const imported = importDocxToManuscript(docxBytes, { maxArchiveBytes: MAX_DOCX_BYTES });
  const title = (imported.inferredTitle || fallbackTitle || "未命名文档").trim().slice(0, 240);
  const html = exportManuscriptToPrintHtml({ title, document: imported.document });
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) {
    throw Object.assign(new Error("Converted HTML exceeds print budget"), { code: "limit_exceeded" });
  }
  const metrics = summarizeManuscriptMetrics(imported.document);
  return {
    sourceKind: "docx",
    title,
    html,
    officeInput: { title, document: imported.document },
    manuscriptId: null,
    manuscriptRevision: null,
    citationStyle: null,
    sourceSha256: sha256Hex(docxBytes),
    characterCount: metrics.characterCount,
    footnoteCount: metrics.footnoteCount,
    fidelityReport: imported.fidelityReport,
  };
}

/**
 * Safely read a user-selected local .docx file with inode/dev verification
 * (blocks symlink swaps and enforces the 16 MiB ceiling). Zero network calls.
 */
async function readLocalDocx(docxPath) {
  const leaf = await lstat(docxPath);
  if (!leaf.isFile() || leaf.size < 22 || leaf.size > MAX_DOCX_BYTES) {
    throw Object.assign(new Error("DOCX file size out of bounds"), { code: "invalid_docx" });
  }
  const handle = await open(docxPath, "r");
  let bytes;
  try {
    const stat = await handle.stat();
    if (stat.ino !== leaf.ino || stat.dev !== leaf.dev || stat.size !== leaf.size) {
      throw Object.assign(new Error("DOCX file changed during read"), { code: "invalid_docx" });
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  return bytes;
}

export async function readLocalDocxPrintJob(docxPath) {
  const bytes = await readLocalDocx(docxPath);
  const fallbackTitle = basename(docxPath).replace(/\.docx$/iu, "") || "未命名文档";
  return prepareDocxBufferPrintJob(bytes, fallbackTitle);
}

// Word renumbers comments and paragraphs and rounds comment times to
// minutes on Save As. Compare the two native readings, never file identities.
function reviewReading(bytes) {
  const {document, fidelityReport} = importDocxToManuscript(bytes, {maxArchiveBytes: MAX_DOCX_BYTES});
  const {comments, revisions, partialComments, partialRevisions, paragraphRevisions} = wordLayoutFallbacks;
  if (!document.wordReview || [comments,revisions,partialComments,partialRevisions,paragraphRevisions]
    .some(warning => fidelityReport.warnings.includes(warning.en))) return null;
  const blocks = new Map(document.blocks.map((b,i)=>[b.id,i]));
  const threads = new Map(document.wordReview.comments.map((c,i)=>[c.id,i]));
  const anchor = a => a && [blocks.get(a.blockId),a.row,a.column,a.start,a.end,a.context];
  const location = item => [item.author,(item.dateUtc ?? item.date)?.slice(0,16),item.text,anchor(item.anchor)];
  // Word may rename bookmarks. Compare REF destinations and ranges within the document.
  const targets = new Map();
  const fields = [];
  for (const [index, block] of document.blocks.entries()) {
    if (!block.captionNumber) continue;
    const {sequence, offset, value} = block.captionNumber;
    fields.push({block:index, sequence, offset, value});
    for (const [name, , part] of captionTargets(block.caption, block.captionNumber)) {
      targets.set(name.toLowerCase(), [index, part]);
    }
  }
  // DOCX import assigns new note IDs. Compare the original anchor's ordinal
  // rather than the transient ID or a possibly locked display number.
  const noteAnchors = new Map();
  let passage = 0;
  const reading = runs => {
    passage++;
    if (typeof runs === "string") return [runs];
    const parts=[""];
    for (const run of runs) {
      if (run.type !== "text") {
        if (!run.referenceTo) noteAnchors.set(run.id, noteAnchors.size);
        parts.push([run.placement,run.text,run.referenceTo ? noteAnchors.get(run.referenceTo) : null,
          run.lockedReferenceText],"");
        continue;
      }
      if (run.captionReference) {
        const {bookmark, hyperlink} = run.captionReference;
        fields.push({passage, segment:parts.length, start:parts.at(-1).length, length:run.text.length,
          target:targets.get(bookmark.toLowerCase()), hyperlink:!!hyperlink});
      }
      parts[parts.length-1] += run.text;
    }
    return parts;
  };
  return {
    fields,
    body:document.blocks.map(b=>[b.type,b.caption,b.children && reading(b.children),
      b.rows?.map(row=>row.map(reading)),b.items?.map(reading)]),
    comments:document.wordReview.comments.map(c=>[...location(c),anchor(c.endAnchor),threads.get(c.parentId),c.done]),
    changes:document.wordReview.revisions.map(r=>[...location(r),r.kind,anchor(r.moveFrom),blocks.get(r.paragraphBreak),r.formatChange]),
  };
}

export async function checkLocalReviewCopy(path, input) {
  const job = prepareManuscriptDocxJob(input);
  const returned = reviewReading(await readLocalDocx(path));
  if (!returned) return {status:"incomplete"};
  const shared = reviewReading(exportManuscriptToDocx(job).buffer);
  if (!shared || (!shared.comments.length && !shared.changes.length)) return {status:"incomplete"};
  const {fields:expected, ...original} = shared;
  const {fields:actual, ...copy} = returned;
  if (!isDeepStrictEqual(original,copy)) return {status:"different"};
  if (!isDeepStrictEqual(expected,actual)) return {status:"different",reason:"caption_fields"};
  return {status:"matched",comments:shared.comments.length,changes:shared.changes.length};
}

export async function renderHtmlToPdfBuffer(html, signal) {
  signal?.throwIfAborted();
  const { BrowserWindow, session } = await import("electron");
  const isolated = session.fromPartition("academiccloud-print");
  isolated.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_, callback) => {
    callback({ cancel: true });
  });
  const print = new BrowserWindow({
    show: false,
    webPreferences: {
      session: isolated,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
    },
  });
  isolated.protocol.handle("ac-print", request => {
    if (request.url !== PRINT_URL) return new Response(null, { status: 404 });
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": PRINT_POLICY },
    });
  });
  print.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  print.webContents.on("will-frame-navigate", event => event.preventDefault());
  const close = () => { if (!print.isDestroyed()) print.destroy(); };
  signal?.addEventListener("abort", close, { once: true });
  try {
    signal?.throwIfAborted();
    await print.loadURL(PRINT_URL);
    return await print.webContents.printToPDF({
      pageSize: "A4",
      preferCSSPageSize: true,
      printBackground: true,
    });
  } finally {
    signal?.removeEventListener("abort", close);
    close();
    isolated.protocol.unhandle("ac-print");
  }
}

export async function renderManuscriptPdf(job, renderPdf, signal) {
  const lifetime = new AbortController();
  const combined = signal ? AbortSignal.any([signal,lifetime.signal]) : lifetime.signal;
  const action = renderPdfJob(job,renderPdf,combined);
  activePrints.set(lifetime,action);
  try { return await action; }
  finally { activePrints.delete(lifetime); }
}

// Preview and both local export entry points share this lifetime. App shutdown
// waits for the Office process tree and private temporary directory to close.
const activePrints = new Map();
export function stopPendingPrints() {
  if (!activePrints.size) return null;
  const pending = Array.from(activePrints.entries());
  for (const [controller] of pending) controller.abort();
  return Promise.allSettled(pending.map(([,promise]) => promise));
}

async function choosePdfRecovery(signal) {
  if (!process.versions.electron) return "cancel";
  const { app, dialog, BrowserWindow } = await import("electron");
  signal.throwIfAborted();
  const zh = app.getLocale().startsWith("zh");
  const options = {
    type: "warning", signal, defaultId: 0, cancelId: 1, noLink: true,
    message: zh ? "未能完成逐页排版" : "Page layout could not be completed",
    detail: zh ? "简化排版会将脚注集中到文末，分栏、目录页码和跳转链接也可能变化。仅对本次 PDF 生效。"
      : "Simplified layout collects footnotes at the end and may change columns, contents page numbers and links. This applies to this PDF only.",
    buttons: zh ? ["重试", "取消", "接受简化排版"] : ["Retry", "Cancel", "Use simplified layout"],
  };
  const window = BrowserWindow.getFocusedWindow();
  const result = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
  return result.response === 0 ? "retry" : result.response === 2 ? "simplify" : "cancel";
}

// Only the main process can supply the recovery decision. Never accept a
// downgrade flag from a renderer, a background job or a saved preference.
export async function withPdfRecovery(attempt, choose, signal) {
  for (let retry = false; ; retry = true) {
    signal.throwIfAborted();
    try { return await attempt(retry); }
    catch (error) {
      signal.throwIfAborted();
      if (!["office_unavailable", "office_timeout", "office_conversion_failed"].includes(error?.code)) throw error;
      const action = await choose();
      signal.throwIfAborted();
      if (action === "simplify") return null;
      if (action !== "retry") throw Object.assign(new Error("cancelled"), { code: "cancelled" });
    }
  }
}

async function renderPdfJob(job, renderPdf, signal) {
  signal.throwIfAborted();
  const startedAt = Date.now();
  const tableNotes = job.officeInput?.document.blocks.some(block => block.type === "table" &&
    manuscriptBlockRuns(block).some(run => run.type === "footnote"));
  const writer = !renderPdf && (job.officeInput || job.footnoteCount) ? await withPdfRecovery(async retry => {
    const office = job.officeInput && await localOfficeEngine(retry);
    signal.throwIfAborted();
    if (!office) throw Object.assign(new Error("office_unavailable"), { code: "office_unavailable" });
    const printCopy = exportManuscriptForWriterPdf(job.officeInput, measurePrintText(job.officeInput.document.pageSettings));
    const pdfBuffer = await renderOfficePdf(printCopy.buffer, office, signal, tableNotes || printCopy.hasNoteLinks, printCopy.tocLinks, printCopy.columnLayouts);
    return { office, printCopy, pdfBuffer };
  }, () => choosePdfRecovery(signal), signal) : null;
  const { office, printCopy } = writer ?? {};
  const pdfBuffer = writer?.pdfBuffer ?? await (renderPdf ?? renderHtmlToPdfBuffer)(job.html, signal);
  signal?.throwIfAborted();
  const chromeVersion = process.versions.chrome || "node-test";
  const manuscript = job.officeInput?.document;
  const customColumns = manuscript?.pageSettings.columns?.custom || manuscript?.blocks.some(
    block => block.type === "page_break" && block.section?.columns?.custom);
  const numberedToc = job.officeInput?.document.blocks.some(block => block.type === "toc" && block.pageNumbers);
  const receipt = {
    format: "pdf",
    sourceKind: job.sourceKind,
    engine: office ? "libreoffice_headless" : DESKTOP_PDF_ENGINE_ID,
    engineVersion: office?.version ?? `chromium/${chromeVersion} (${HTML_PRINT_ENGINE_VERSION})`,
    ...(job.footnoteCount ? { noteLayout: office ? "native" : "collected" } : {}),
    ...(printCopy?.noteTableLayout && {noteTableLayout:printCopy.noteTableLayout}),
    ...(customColumns && {columnLayout:office ? "writer" : "equalized"}),
    ...(numberedToc && {tocPagination:!office ? "omitted" : office.python && printCopy.tocLinks.length ? "refreshed" : "unverified"}),
    ...(office && tableNotes && {tableNotePagination:office.python ? "refreshed" : "unverified"}),
    title: job.title,
    outputFileName: printFileName(job.title),
    manuscriptId: job.manuscriptId ?? null,
    manuscriptRevision: job.manuscriptRevision ?? null,
    citationStyle: job.citationStyle ?? null,
    sourceSha256: job.sourceSha256,
    outputSha256: sha256Hex(pdfBuffer),
    bytes: pdfBuffer.length,
    pageCount: countPdfPages(pdfBuffer),
    characterCount: job.characterCount,
    footnoteCount: job.footnoteCount,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    exportedAt: new Date().toISOString(),
    ...(job.fidelityReport ? { fidelityReport: job.fidelityReport } : {}),
  };
  return { pdfBuffer, receipt };
}

function measurePrintText(settings) {
  const faces = [settings.latinFontFamily ?? "Times New Roman", settings.fontFamily].map(face => JSON.stringify(face)).join(", ");
  let context, previousSize, unavailable = false;
  return (text, size) => {
    if (unavailable) return Infinity;
    try {
      if (!context) {
        const requireCanvas = createRequire(existsSync(packagedExport) ? packagedExport : import.meta.url);
        context = requireCanvas("@napi-rs/canvas").createCanvas(1, 1).getContext("2d");
      }
      if (size !== previousSize) {
        context.font = `${size * 4}px ${faces}, serif`;
        previousSize = size;
      }
      return context.measureText(text).width * 5; // four pixels per point, twenty twips per point
    } catch {
      unavailable = true;
      return Infinity;
    }
  };
}

export async function writeRenderedPdf(outputPath, rendered) {
  await writeFile(outputPath, rendered.pdfBuffer, { flag: "wx", mode: 0o600 });
  return { ...rendered.receipt, outputFileName: basename(outputPath) };
}

export async function writeExportedPdf(outputPath, job, renderPdf) {
  return writeRenderedPdf(outputPath, await renderManuscriptPdf(job, renderPdf));
}

export function isExportableDocxManuscript(input) {
  if (!input || typeof input !== "object") return false;
  if (typeof input.title !== "string" || input.title.length > 240) return false;
  if (input.manuscriptId !== undefined && input.manuscriptId !== null
    && (typeof input.manuscriptId !== "string" || input.manuscriptId.length > 128)) return false;
  if (input.manuscriptRevision !== undefined && input.manuscriptRevision !== null
    && (!Number.isSafeInteger(input.manuscriptRevision) || input.manuscriptRevision < 1)) return false;
  if (input.citationStyle !== undefined && input.citationStyle !== null
    && (typeof input.citationStyle !== "string" || input.citationStyle.length > 40)) return false;
  if (input.author !== undefined && input.author !== null
    && (typeof input.author !== "string" || input.author.length > 240)) return false;
  if (input.bibliographyHeading !== undefined
    && (typeof input.bibliographyHeading !== "string" || input.bibliographyHeading.length > 120)) return false;
  if (!isValidBibEntries(input.bibliographyEntries)) return false;
  return isValidDocument(input.document);
}

export function prepareManuscriptDocxJob(input) {
  if (!isExportableDocxManuscript(input)) {
    throw Object.assign(new Error("Invalid manuscript DOCX export input"), { code: "invalid_input" });
  }
  const title = input.title.trim() || "未命名文稿";
  const metrics = summarizeManuscriptMetrics(input.document);
  const sourceSha256 = sha256Hex(
    JSON.stringify({ title, document: input.document, bibliographyEntries: input.bibliographyEntries ?? [] }),
  );
  return {
    sourceKind: "manuscript",
    title,
    author: input.author ?? null,
    document: input.document,
    ...(input.bibliographyHeading ? { bibliographyHeading: input.bibliographyHeading } : {}),
    ...(input.bibliographyEntries ? { bibliographyEntries: input.bibliographyEntries } : {}),
    manuscriptId: input.manuscriptId ?? null,
    manuscriptRevision: input.manuscriptRevision ?? null,
    citationStyle: input.citationStyle ?? null,
    sourceSha256,
    characterCount: metrics.characterCount,
    footnoteCount: metrics.footnoteCount,
  };
}

export async function writeExportedDocx(outputPath, job) {
  const startedAt = Date.now();
  const { buffer } = exportManuscriptToDocx({
    title: job.title,
    author: job.author ?? null,
    document: job.document,
    ...(job.bibliographyHeading ? { bibliographyHeading: job.bibliographyHeading } : {}),
    ...(job.bibliographyEntries ? { bibliographyEntries: job.bibliographyEntries } : {}),
  });
  await writeFile(outputPath, buffer, { flag: "wx" });
  return {
    format: "docx",
    sourceKind: "manuscript",
    engine: DESKTOP_DOCX_ENGINE_ID,
    engineVersion: OOXML_EXPORT_ENGINE_VERSION,
    title: job.title,
    outputFileName: basename(outputPath),
    manuscriptId: job.manuscriptId ?? null,
    manuscriptRevision: job.manuscriptRevision ?? null,
    citationStyle: job.citationStyle ?? null,
    sourceSha256: job.sourceSha256,
    outputSha256: sha256Hex(buffer),
    bytes: buffer.length,
    pageCount: null,
    characterCount: job.characterCount,
    footnoteCount: job.footnoteCount,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    exportedAt: new Date().toISOString(),
  };
}

export async function writeManuscriptPdf(path, html) {
  const pdf = await renderHtmlToPdfBuffer(html);
  await writeFile(path, pdf, { flag: "wx" });
  return pdf;
}
