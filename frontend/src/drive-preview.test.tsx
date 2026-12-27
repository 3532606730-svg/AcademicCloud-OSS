import { DriveApp } from "./drive-app.tsx";
import { StrictMode } from "react";
import { deflateRawSync } from "node:zlib";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DrivePreviewDialog, startPdfPreview } from "./drive-preview.tsx";
import { drivePreviewKind, isDrivePreviewable } from "./drive-preview-capabilities.ts";
import { MAX_DOCX_PREVIEW_BYTES, parseDocxPreview, readBoundedPreviewBody } from "./drive-docx-preview.ts";
import { LanguageProvider } from "./i18n-react.tsx";
import { ApiError, type DownloadAuthorization, type AcademicCloudApi } from "./api.ts";

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const file = { id: "file-one", displayName: "paper.pdf", mediaType: "application/pdf", sizeBytes: 1024 };
const wordFile = { ...file, displayName: "document.docx", mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
const signed: DownloadAuthorization = { method: "GET", url: "https://storage.invalid/signed-original", expiresAt: "2030-01-01T00:00:00Z" };
const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD_NS}"><w:body>${body}</w:body></w:document>`;

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function docx(documentXml: string, compressed = false): Uint8Array<ArrayBuffer> {
  const name = new TextEncoder().encode("word/document.xml");
  const content = new TextEncoder().encode(documentXml);
  const payload = compressed ? deflateRawSync(content) : content;
  const directoryStart = 30 + name.length + payload.length;
  const directorySize = 46 + name.length;
  const end = directoryStart + directorySize;
  const bytes = new Uint8Array(end + 22);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(8, compressed ? 8 : 0, true);
  view.setUint32(14, crc32(content), true);
  view.setUint32(18, payload.length, true);
  view.setUint32(22, content.length, true);
  view.setUint16(26, name.length, true);
  bytes.set(name, 30);
  bytes.set(payload, 30 + name.length);
  view.setUint32(directoryStart, 0x02014b50, true);
  view.setUint16(directoryStart + 10, compressed ? 8 : 0, true);
  view.setUint32(directoryStart + 16, crc32(content), true);
  view.setUint32(directoryStart + 20, payload.length, true);
  view.setUint32(directoryStart + 24, content.length, true);
  view.setUint16(directoryStart + 28, name.length, true);
  bytes.set(name, directoryStart + 46);
  view.setUint32(end, 0x06054b50, true);
  view.setUint16(end + 8, 1, true);
  view.setUint16(end + 10, 1, true);
  view.setUint32(end + 12, directorySize, true);
  view.setUint32(end + 16, directoryStart, true);
  return bytes;
}

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

function showPreview(props: Partial<Parameters<typeof DrivePreviewDialog>[0]> = {}) {
  localStorage.setItem("academiccloud.language", "en");
  const authorize = vi.fn().mockResolvedValue(signed);
  const onClose = vi.fn();
  const onDownload = vi.fn();
  const rendered = render(<LanguageProvider><DrivePreviewDialog file={file} authorize={authorize} onClose={onClose} onDownload={onDownload} {...props} /></LanguageProvider>);
  return { ...rendered, authorize, onClose, onDownload };
}

describe("lightweight Drive preview", () => {
  it("uses the existing inline authorization for PDF without loading the research reader or fetching bytes", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const { authorize, onClose, onDownload } = showPreview();
    const frame = await screen.findByTitle("Preview of paper.pdf");
    expect(authorize).toHaveBeenCalledExactlyOnceWith("inline");
    expect(frame).toHaveAttribute("src", signed.url);
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(onDownload).toHaveBeenCalledOnce();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText("OCR")).not.toBeInTheDocument();
  });

  it("overlaps authorization with list rendering for the clicked PDF only", async () => {
    localStorage.setItem("academiccloud.language", "en");
    const files = Array.from({ length: 100 }, (_, i) => ({
      ...file, id: String(i), displayName: i + ".pdf", version: "v".repeat(43),
      state: "active", updatedAt: "2026-12-05T00:00:00Z",
    }));
    const order: boolean[] = [];
    const createDownload = vi.fn(async () => {
      order.push(document.querySelector(".drive-preview") === null);
      return signed;
    });
    const api = {
      getSession: async () => ({ id: "member", loginName: "Member", role: "member" }),
      listFavorites: async () => ({ folders: [], files: [], libraryHoldings: [] }),
      listEntries: async () => ({ folder: null, folders: [], files }),
      listLibraries: async () => [],
      createDownload,
    };
    render(<DriveApp api={api as unknown as AcademicCloudApi} />);
    const target = await screen.findByText("77.pdf");
    expect(createDownload).not.toHaveBeenCalled();
    fireEvent.click(target);
    expect(await screen.findByTitle("Preview of 77.pdf")).toHaveAttribute("src", signed.url);
    expect(order).toEqual([true]);
    expect(createDownload).toHaveBeenCalledExactlyOnceWith("77", "inline");
  });

  it("starts a single signed PDF request before mounting and reuses it across StrictMode effect replay", async () => {
    localStorage.setItem("academiccloud.language", "en");
    const authorize = vi.fn().mockResolvedValue(signed);
    expect(startPdfPreview(wordFile, authorize)).toBeNull();
    expect(authorize).not.toHaveBeenCalled();
    const initialPdf = startPdfPreview(file, authorize);
    expect(authorize).toHaveBeenCalledExactlyOnceWith("inline");
    render(<StrictMode><LanguageProvider>
      <DrivePreviewDialog file={file} initialPdf={initialPdf} authorize={authorize} onClose={vi.fn()} onDownload={vi.fn()} />
    </LanguageProvider></StrictMode>);
    expect(await screen.findByTitle("Preview of paper.pdf")).toHaveAttribute("src", signed.url);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it("handles an early denial before mounting and obtains fresh permission on retry", async () => {
    const authorize = vi.fn().mockRejectedValueOnce(new ApiError(404, "not_found")).mockResolvedValue(signed);
    const initialPdf = startPdfPreview(file, authorize);
    await initialPdf!.result;
    showPreview({ authorize, initialPdf });
    expect(await screen.findByRole("alert")).toHaveTextContent("not available to this account");
    expect(document.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
    expect(await screen.findByTitle("Preview of paper.pdf")).toHaveAttribute("src", signed.url);
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it("does not reuse another version's pending authorization", async () => {
    const first = Promise.withResolvers<DownloadAuthorization>();
    const authorize = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(signed);
    const initialPdf = startPdfPreview(file, authorize);
    showPreview({ authorize, initialPdf, file: { ...file, version: "new" } });
    const frame = await screen.findByTitle("Preview of paper.pdf");
    first.resolve({ ...signed, url: "https://storage.invalid/stale" });
    await initialPdf!.result;
    expect(frame).toHaveAttribute("src", signed.url);
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it("keeps unavailable/unauthorized files out of the frame and permits retry or download", async () => {
    const authorize = vi.fn().mockRejectedValue(new ApiError(404, "not_found"));
    showPreview({ authorize });
    expect(await screen.findByRole("alert")).toHaveTextContent("not available to this account");
    expect(document.querySelector("iframe")).toBeNull();
    authorize.mockResolvedValue(signed);
    fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
    await screen.findByTitle("Preview of paper.pdf");
  });

  it("shows Word paragraphs, formatting and tables from only the authorized original, with external links and HTML inert", async () => {
    const archive = docx(xml(`<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>敦煌文书</w:t></w:r></w:p><w:p><w:hyperlink xmlns:r="relationships" r:id="external"><w:r><w:t>&lt;img src=&quot;https://evil.invalid/image&quot;&gt;</w:t></w:r></w:hyperlink></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>纪年</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`), true);
    const fetcher = vi.fn().mockResolvedValue(new Response(archive));
    vi.stubGlobal("fetch", fetcher);
    const { authorize } = showPreview({ file: wordFile });
    const text = await screen.findByText("敦煌文书");
    expect(text.closest("strong")).not.toBeNull();
    expect(screen.getByRole("cell")).toHaveTextContent("纪年");
    expect(screen.getByText('<img src="https://evil.invalid/image">')).toBeInTheDocument();
    expect(document.querySelector("article img, article a, article iframe")).toBeNull();
    expect(authorize).toHaveBeenCalledExactlyOnceWith("attachment");
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(signed.url, expect.objectContaining({ method: "GET", credentials: "omit", referrerPolicy: "no-referrer", signal: expect.any(AbortSignal) }));
  });

  it("offers a download for old Word files without sending them to an external viewer", async () => {
    const { authorize } = showPreview({ file: { ...file, displayName: "legacy.doc", mediaType: "application/msword" } });
    expect(await screen.findByText("Download this Word format to view it.")).toBeInTheDocument();
    expect(authorize).not.toHaveBeenCalled();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("refuses oversized Word bytes before authorization or storage transfer", async () => {
    const { authorize } = showPreview({ file: { ...wordFile, displayName: "large.docx", sizeBytes: MAX_DOCX_PREVIEW_BYTES + 1 } });
    expect(await screen.findByText("This file is too large for preview. Download it to view.")).toBeInTheDocument();
    expect(authorize).not.toHaveBeenCalled();
  });

  it("cancels Word transfer when closing before authorization completes", async () => {
    let resolve!: (authorization: DownloadAuthorization) => void;
    const authorize = vi.fn(() => new Promise<DownloadAuthorization>(complete => { resolve = complete; }));
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const { unmount } = showPreview({ authorize, file: { ...wordFile, displayName: "pending.docx" } });
    await waitFor(() => expect(authorize).toHaveBeenCalledOnce());
    unmount();
    resolve(signed);
    await Promise.resolve();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("limits previewable formats to safe inline formats and local Word handling", () => {
    expect(isDrivePreviewable({ displayName: "scan.svg", mediaType: "image/svg+xml" })).toBe(false);
    expect(isDrivePreviewable({ displayName: "unsafe.html", mediaType: "text/html" })).toBe(false);
    expect(drivePreviewKind({ displayName: "PAPER.DOCX", mediaType: "application/octet-stream" })).toBe("docx");
  });
});

describe("bounded local DOCX parser", () => {
  it("rejects corrupt archives, modified payloads and external XML declarations", async () => {
    const signal = new AbortController().signal;
    await expect(parseDocxPreview(new Uint8Array([1, 2, 3]), signal)).rejects.toThrow();
    const corrupt = docx(xml("<w:p><w:r><w:t>Original</w:t></w:r></w:p>"));
    corrupt[60] = corrupt[60]! ^ 1;
    await expect(parseDocxPreview(corrupt, signal)).rejects.toThrow();
    await expect(parseDocxPreview(docx(`<!DOCTYPE a [<!ENTITY e SYSTEM "https://evil.invalid/data">]>${xml("<w:p/>")}`), signal)).rejects.toThrow();
  });

  it("cancels oversized streams even when Content-Length is absent", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(10)); }, cancel });
    await expect(readBoundedPreviewBody(new Response(body), 5, new AbortController().signal)).rejects.toThrow("preview_too_large");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("bounds expanded XML and fails closed for encrypted or unexpected compression", async () => {
    const signal = new AbortController().signal;
    const archive = docx(xml("<w:p/>"));
    const view = new DataView(archive.buffer);
    const end = archive.length - 22;
    const directory = view.getUint32(end + 16, true);
    view.setUint32(directory + 24, 9 * 1024 * 1024, true);
    await expect(parseDocxPreview(archive, signal)).rejects.toThrow();
    const encrypted = docx(xml("<w:p/>"));
    new DataView(encrypted.buffer).setUint16(directory + 8, 1, true);
    await expect(parseDocxPreview(encrypted, signal)).rejects.toThrow();
    const unexpected = docx(xml("<w:p/>"));
    new DataView(unexpected.buffer).setUint16(directory + 10, 99, true);
    await expect(parseDocxPreview(unexpected, signal)).rejects.toThrow();
  });
});
