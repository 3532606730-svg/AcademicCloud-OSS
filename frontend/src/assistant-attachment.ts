import { RESEARCH_ATTACHMENT_FORMATS, type ResearchAttachment } from "../../backend/src/research-agent/contracts.ts";
import { csvCell, wordText, worksheet } from "./assistant-attachment-office.ts";
import { pdfText } from "./assistant-attachment-pdf.ts";

type Contents = Pick<ResearchAttachment, "format" | "text">;

const errors = {
  format: ["请选择 TXT、MD、CSV、TSV、XLSX、BibTeX、RIS、JSON、DOCX 或 PDF 文件。","Choose TXT, MD, CSV, TSV, XLSX, BibTeX, RIS, JSON, DOCX or PDF."],
  sheet: ["没有可读的可见表格。请检查隐藏设置或文件完整性。","No readable visible worksheets. Check visibility or file integrity."],
  empty: ["没有可读文字。扫描件请先做文字识别。","No readable text. Run OCR on scanned pages first."],
  pdf: ["PDF 文字提取不完整。请分段导出文字后重试。","Could not extract all PDF text. Export smaller sections as text."],
  invalid: ["读取失败。请检查文件是否加密、损坏或编码有误，也可另存为 UTF-8 文本。","Cannot read file. Check encryption, corruption or encoding, or save as UTF-8 text."],
} as const;
export function attachmentError(error: unknown, zh: boolean) {
  const key = error instanceof Error && Object.hasOwn(errors, error.message) ? error.message as keyof typeof errors : "invalid";
  return errors[key][zh ? 0 : 1];
}
function check(text: string) {
  if (!text.trim()) throw new Error("empty");
  if (text.includes("\0")) throw new Error("invalid");
  return text;
}
function decode(data: Uint8Array) {
  const read = (encoding: string) => new TextDecoder(encoding, { fatal: true }).decode(data);
  if (data[0] === 255 && data[1] === 254) return read("utf-16le");
  if (data[0] === 254 && data[1] === 255) return read("utf-16be");
  try { return read("utf-8"); } catch { return read("gb18030"); }
}

export async function extractAttachment(input: File | string, signal: AbortSignal, zh = true,
  progress?: (page: number, total: number) => void, report?: (notes: string[]) => void): Promise<Contents> {
  signal.throwIfAborted();
  if (typeof input === "string") return { format: "txt", text: check(input) };
  const format = RESEARCH_ATTACHMENT_FORMATS.find(ext => input.name.toLowerCase().endsWith("." + ext));
  if (!format) throw new Error("format");
  const data = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = reader.onabort = () => reject(reader.error ?? new Error("invalid"));
    reader.onloadend = () => signal.removeEventListener("abort", abort);
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    reader.readAsArrayBuffer(input);
  });
  signal.throwIfAborted();
  const { text, notes } = format === "xlsx" ? await worksheet(data, signal, zh) :
    format === "pdf" ? await pdfText(data, signal, zh, progress) :
    format === "docx" ? await wordText(data, signal, zh) : { text: decode(data), notes: [] };
  signal.throwIfAborted();
  check(text);
  const clean = text.replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/gu," ");
  if (clean !== text) notes.push(zh ? "不可显示的控制符已替换为空格。" : "Nonprinting controls replaced with spaces.");
  report?.(notes);
  const summary = notes.length ? "[" + (zh ? "提取说明" : "Extraction notes") + "] " + notes.join(" · ") : "";
  const header = format==="xlsx" ? csvCell(summary) : ["pdf","docx"].includes(format) ? summary : "";
  return { format, text: check(header ? header + "\n" + clean : clean) };
}
