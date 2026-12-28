import type { CatalogueMatchHolding } from "./api.ts";
import { extractAttachment } from "./assistant-attachment.ts";

const aliases = {
  filename: "文件名 原文件名 原始文件名 文件名称 文件路径 PDF文件名 文件 filename file filepath pdf pdfname pdffilename originalfilename",
  title: "题名 正题名 标题 书名 文献题名 文章标题 篇名 名称 title booktitle articletitle",
  author: "作者 责任者 著者 编者 主要责任者 author authors creator",
  translator: "译者 translator translators",
  collator: "校者 校订者 collator",
  journal: "刊名 期刊名 期刊 journal journaltitle",
  volume: "卷 卷号 volume vol",
  issue: "期 期号 issue",
  pages: "页 页码 pages page",
  originalIssue: "原卷期 originalissue",
  doi: "doi",
  reviewNote: "核对提示 reviewnote",
  expectedBytes: "字节数 sizebytes expectedbytes bytes",
  sha256: "sha256",
  year: "年份 出版年 出版年份 出版日期 年 日期 year publicationyear date publicationdate published",
  publisher: "出版社 出版者 出版单位 publisher press publishinghouse",
  kind: "类型 文献类型 资料类型 文献类别 类别 资源类型 kind type itemtype materialtype documenttype",
};
type Field = keyof typeof aliases;
const fields = new Map<string, Field>();
for (const key of Object.keys(aliases) as Field[]) {
  for (const label of aliases[key].split(" ")) fields.set(label, key);
}
type Row = { resourceId: string; filename: string; title: string; row: number } &
  Partial<Record<Exclude<Field, "filename" | "title" | "expectedBytes">, string>> & {expectedBytes?: number};

export type ExtractedTable = Awaited<ReturnType<typeof extractAttachment>> & { notes: string[] };
function comparableHash(file: CatalogueMatchHolding["file"]) {
  const { sha256, checksum, checksumAlgorithm } = file as typeof file & {sha256?:string; checksum?:string; checksumAlgorithm?:string};
  const hex = sha256 ?? (checksumAlgorithm?.toLowerCase().replace("-", "") === "sha256" ? checksum : undefined);
  return hex && /^[0-9a-f]{64}$/i.test(hex) ? hex.toLowerCase() : undefined;
}

function* records(text: string, delimiter: string) {
  let cells: string[] = [], value = "", quoted = false, closed = false, invalid = false;
  let row = 1, line = 1;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted && c !== undefined) {
      if (c === '"') {
        if (text[i + 1] === '"') { value += '"'; i++; }
        else { quoted = false; closed = true; }
      } else {
        if (c === "\n" || c === "\r" && text[i + 1] !== "\n") line++;
        value += c;
      }
    } else if (c === delimiter || c === "\n" || c === "\r" || c === undefined) {
      cells.push(value.trim());
      value = "";
      closed = false;
      if (c === delimiter) continue;
      yield { cells, row, invalid: invalid || quoted };
      if (c === "\r" && text[i + 1] === "\n") i++;
      row = ++line;
      cells = [];
      invalid = false;
    } else if (c === '"' && !value && !closed) quoted = true;
    else {
      if (closed && c.trim()) invalid = true;
      value += c;
    }
  }
}

const norm = (s: string) => s.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ");

// Column identity is a format check. Never infer a write request from prose.
export function hasCatalogueHeader(file: ExtractedTable): boolean {
  for (const {cells,invalid} of records(file.text, file.format === "tsv" ? "\t" : ",")) {
    if (invalid || cells.length < 2) continue;
    const keys = cells.map(cell => fields.get(norm(cell).replace(/[\s_-]/gu, "")));
    if (keys.includes("title") && keys.some(key => key && key !== "title")) return true;
    if (file.format !== "xlsx") return false;
  }
  return false;
}

export async function matchCatalogueTable(file: File | ExtractedTable, holdings: CatalogueMatchHolding[], signal: AbortSignal, zh: boolean):
  Promise<{ rows: Row[]; notes: string[]; verified: Set<string> }> {
  signal.throwIfAborted();
  if ("name" in file && !/\.(xlsx|csv|tsv)$/iu.test(file.name)) throw new Error("format");
  const notes: string[] = "notes" in file ? [...file.notes] : [];
  const { format, text } = "notes" in file ? file :
    await extractAttachment(file, signal, zh, undefined, list => notes.push(...list));
  if (!["csv","tsv","xlsx"].includes(format)) throw new Error("format");
  const verified = new Set<string>();
  const excel = format === "xlsx";
  const summary = excel && notes.length > 0;
  const index = new Map<string, CatalogueMatchHolding["file"] | null>();
  for (const { file: item } of holdings) {
    const name = norm(item.displayName);
    if (!name.endsWith(".pdf") && item.mediaType !== "application/pdf") continue;
    const key = name.replace(/\.pdf$/u, "");
    if (!index.has(key)) index.set(key, item);
    else if (index.get(key)?.id !== item.id) index.set(key, null);
  }
  const matches = new Map<string, { row: Row; explicit: boolean; location: string }[]>();
  let sheet = "", number = 0;
  let columnLabels: string[] = [];
  let columns: Partial<Record<Field, number>> | undefined;
  for (const record of records(text, format === "tsv" ? "\t" : ",")) {
    signal.throwIfAborted();
    if (summary && record.row === 1) continue;
    const { cells } = record;
    if (excel && cells.length === 1 && /^\[(工作表|Sheet) .+\]$/u.test(cells[0]!)) {
      sheet = cells[0]! + " ";
      number = 0;
      columns = undefined;
      continue;
    }
    const row = excel ? ++number : record.row;
    if (!cells.some(Boolean) && !record.invalid) continue;
    const location = sheet + (zh ? "第 " + row + " 行" : "Row " + row);
    const warn = (message: string) => notes.push(location + " · " + message);
    if (record.invalid) { warn(zh ? "引号格式错误" : "Malformed quotes"); continue; }
    if (!columns) {
      const header: Partial<Record<Field, number>> = {};
      let conflict = false;
      cells.forEach((cell, i) => {
        const field = fields.get(norm(cell).replace(/[\s_-]/gu, ""));
        if (!field) return;
        if (header[field] !== undefined) conflict = true;
        header[field] = i;
      });
      if (conflict || header.title === undefined) {
        warn(conflict ? (zh ? "列名重复，无法判断" : "Ambiguous column headings") :
          (zh ? "缺少题名列，已跳过" : "Missing title column, skipped"));
        continue;
      }
      columnLabels = cells;
      columns = header;
      continue;
    }
    const data: Partial<Record<Field, string>> = {};
    for (const key of Object.keys(columns) as Field[]) {
      const value = cells[columns[key]!];
      if (value) data[key] = value;
    }
    // A broken optional formula is not a reason to discard the rest of a
    // citation. Missing identity checks must never silently become weaker.
    const unreadable = (Object.keys(data) as Field[]).filter(key =>
      /^(【公式无缓存值】|【单元格无法读取】|\[Formula without cached value\]|\[Unreadable cell\])$/u.test(data[key]!));
    if (unreadable.length) {
      const labels = unreadable.map(key => columnLabels[columns![key]!]).join("、");
      if (unreadable.some(key => ["filename","title","expectedBytes","sha256","kind"].includes(key))) {
        warn((zh ? "无法核对，已跳过该行。请检查列 " : "Cannot verify row. Check columns ") + labels);
        continue;
      }
      for (const key of unreadable) delete data[key];
      const issue = (zh ? "未读取这些列，已保留其余字段。请检查 " : "Other fields retained. Check unreadable columns ") + labels;
      warn(issue);
      data.reviewNote = [data.reviewNote, issue].filter(Boolean).join(" · ");
    }
    const { filename, title, expectedBytes, ...optional } = data;
    if (!title) { warn(zh ? "缺少题名" : "Missing title"); continue; }
    const label = filename ? filename.split(/[\\/]/u).at(-1)! : title;
    const item = index.get(norm(label).replace(/\.pdf$/u, ""));
    if (!item) {
      warn((item === null ? (zh ? "匹配多个 PDF，已跳过" : "Ambiguous PDF match") :
        (zh ? "未匹配 PDF" : "No matching PDF")) + " · " + label);
      continue;
    }
    if (expectedBytes && (!/^\d+$/u.test(expectedBytes) || !Number.isSafeInteger(Number(expectedBytes)) || Number(expectedBytes) !== item.sizeBytes)) {
      warn(zh ? "字节数无效或与馆藏不符" : "Invalid or mismatched byte count");
      continue;
    }
    if (optional.sha256) {
      const hash = comparableHash(item);
      optional.sha256 = optional.sha256.toLowerCase();
      if (!/^[0-9a-f]{64}$/u.test(optional.sha256) || hash && hash !== optional.sha256) {
        warn(zh ? "SHA-256 无效或与馆藏不符" : "Invalid or mismatched SHA-256");
        continue;
      }
      if (hash) verified.add(item.id);
    }
    const group = matches.get(item.id) ?? [];
    group.push({ row: { resourceId: item.id, filename: item.displayName, title, row, ...optional,
      ...(expectedBytes && {expectedBytes:Number(expectedBytes)}) },
      explicit: !!filename, location });
    matches.set(item.id, group);
  }
  const rows: Row[] = [];
  for (const group of matches.values()) {
    const explicit = group.filter(m => m.explicit);
    const preferred = explicit.length ? explicit : group;
    for (const match of group) {
      if (preferred.length === 1 && preferred[0] === match) rows.push(match.row);
      else notes.push(match.location + " · " + (zh ? "多行指向同一 PDF，已跳过" : "Multiple rows for this PDF, skipped") + " · " + match.row.filename);
    }
  }
  return { rows, notes, verified };
}
