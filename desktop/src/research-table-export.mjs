import { writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { buildZipArchiveFromChunks, RESEARCH_TABLE_LIMITS, BODY_TABLE_LIMITS, manuscriptCellText, manuscriptNoteTargets, sanitizeExportBaseName, validManuscriptTableGrid } from "./print-pdf.mjs";

const statuses = {
  unsearched: ["尚未检索", "Not searched"], attested: ["有据", "Attested"],
  negated: ["明确否定", "Explicitly negated"], not_found: ["未见", "Not found"],
  inferred: ["推断", "Inferred"], disputed: ["争议", "Disputed"], label: ["标签", "Label"],
};

function fail(code = "invalid_input") {
  throw Object.assign(new Error(code), { code });
}

function checkedText(value, max = 32767) {
  if (typeof value !== "string" || value.length > max) fail();
  return value;
}

function columnName(index) {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

// Project only printable fields. Internal identifiers are used solely to resolve native note references.
function project({ table, title, notes = [], zh = true, format }) {
  checkedText(title, 400);
  const limits = table?.research ? RESEARCH_TABLE_LIMITS : BODY_TABLE_LIMITS;
  if (!["xlsx", "csv"].includes(format) || typeof zh !== "boolean" || table?.type !== "table" ||
      !Array.isArray(table.rows) || !table.rows.length || table.rows.length > limits.rows ||
      !table.rows.every(row => Array.isArray(row) && row.length && row.length <= limits.columns) ||
      !validManuscriptTableGrid(table) || !Array.isArray(notes) || notes.length > 20000) fail();
  // validManuscriptTableGrid also checks metadata shape, unique IDs, statuses and rule widths.
  const { rows, columnSpans, columnWidthsTwips, research } = table;
  const targets = new Map();
  function register(run) {
    if (run.type === "footnote" && !run.referenceTo) targets.set(checkedText(run.id, 128), run);
  }
  if (notes.some(run => run?.type !== "footnote" || run.referenceTo)) fail();
  notes.forEach(register);
  let runs = 0;
  for (const row of rows) for (const cell of row) {
    if (typeof cell === "string") continue;
    if (!Array.isArray(cell) || (runs += cell.length) > 100000) fail();
    for (const run of cell) {
      if (run.type === "text") checkedText(run.text, 10000);
      else if (run.type === "footnote") register(run);
      else fail();
    }
  }
  // A reference must follow a unique target in the same note series, just as in Word.
  try {
    manuscriptNoteTargets([{ type: "paragraph", children: notes }, table]);
  } catch {
    fail("missing_note");
  }
  const caption = checkedText(table.caption || title || (zh ? "研究表" : "Research table"), 400);
  const headings = zh
    ? ["行", "列", "跨列数", "内容", "认识状态", "人工编辑", "注释类型", "注释正文", "出处", "原件页码", "定位"]
    : ["Row", "Column", "Column span", "Content", "Evidence status", "Manual edit", "Note type", "Note text", "Source", "Physical page", "Locator"];
  const records = [];
  // One record per cell is part of the grid. Bound extra source expansion separately.
  let extraSources = 20000;
  let budget = 16 * 1024 * 1024;
  const grid = rows.map((row, r) => {
    let column = 0;
    return row.map((cell, c) => {
      const text = checkedText(manuscriptCellText(cell), 10000);
      const state = research?.cells[r][c];
      const span = columnSpans?.[r][c] ?? 1;
      const facts = [String(r + 1), String(column + 1), String(span), text,
        state ? statuses[state.status][zh ? 0 : 1] : "", state ? (state.manual ? (zh ? "是" : "Yes") : (zh ? "否" : "No")) : ""];
      const anchors = typeof cell === "string" ? [] : cell.filter(run => run.type === "footnote");
      extraSources -= Math.max(0, anchors.length - 1);
      if (extraSources < 0) fail("too_large");
      for (const anchor of anchors.length ? anchors : [null]) {
        const note = anchor?.referenceTo ? targets.get(anchor.referenceTo) : anchor;
        const link = note?.sourceLink;
        const kind = !note ? "" : note.placement === "endnote" ? (zh ? "尾注" : "Endnote") : (zh ? "脚注" : "Footnote");
        const record = [...facts, kind, note ? checkedText(note.text) : "", checkedText(link?.citationLabel ?? ""),
          Number.isSafeInteger(link?.physicalPage) ? String(link.physicalPage) : "", checkedText(link?.locator ?? "")];
        if (format === "csv") budget -= Buffer.byteLength(caption);
        for (const field of record) budget -= Buffer.byteLength(field);
        if (budget < 0) fail("too_large");
        records.push(record);
      }
      const item = { column, span, text };
      column += span;
      return item;
    });
  });
  return { caption, headings, grid, records, zh, widths: columnWidthsTwips, header: table.headerRow,
    rules: table.tableFormat?.rules ?? (table.tableFormat?.borderless ? {} : { top: 6, header: 6, bottom: 6, insideH: 4 }) };
}

function csv({ caption, headings, records, zh }) {
  // Quoting alone does not stop spreadsheets from evaluating a CSV field as a formula.
  function field(text) {
    const prefix = /^[\s\p{Cf}\p{Cc}]*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(text) ? "'" : "";
    return '"' + prefix + text.replaceAll('"', '""') + '"';
  }
  const header = [zh ? "题注" : "Caption", ...headings].map(field).join(",");
  const prefix = field(caption) + ",";
  const lines = records.map(row => prefix + row.map(field).join(","));
  return Buffer.from("\uFEFF" + header + "\r\n" + lines.join("\r\n") + "\r\n");
}

const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageNs = "http://schemas.openxmlformats.org/package/2006";

function inlineCell(ref, value, style) {
  // Escape literal SpreadsheetML control sequences as well as XML metacharacters.
  const text = value.toWellFormed().replace(/_x[\da-f]{4}_/giu, s => "_x005F_" + s.slice(1))
    .replace(/[\x00-\x08\x0B-\x1F\uFFFE\uFFFF]/gu, c => "_x" + c.charCodeAt(0).toString(16).padStart(4, "0") + "_")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

// Excel uses named line weights, not Word's eighths of a point.
function styles() {
  const borders = [];
  const formats = [];
  function style(font, left = 0, right = 0, top = 0, bottom = 0) {
    function edge(side, width) {
      const weight = width >= 16 ? "thick" : width >= 8 ? "medium" : "thin";
      return width ? `<${side} style="${weight}"><color rgb="FF283D4A"/></${side}>` : `<${side}/>`;
    }
    const border = "<border>" + edge("left", left) + edge("right", right) + edge("top", top) + edge("bottom", bottom) + "<diagonal/></border>";
    if (!borders.includes(border)) borders.push(border);
    const xf = `<xf numFmtId="0" fontId="${font}" fillId="0" borderId="${borders.indexOf(border)}" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${font ? "center" : "left"}" vertical="center" wrapText="1"/></xf>`;
    if (!formats.includes(xf)) formats.push(xf);
    return formats.indexOf(xf);
  }
  style(0);
  return { style, render() {
    return xml + `<styleSheet xmlns="${sheetNs}"><fonts count="3">` +
      [10, 10, 14].map((size, i) => `<font>${i ? "<b/>" : ""}<sz val="${size}"/><name val="Calibri"/></font>`).join("") +
      '</fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      `<borders count="${borders.length}">${borders.join("")}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
      `<cellXfs count="${formats.length}">${formats.join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  } };
}

function* worksheet({ grid, header, rules, widths, caption }, style, filter = false) {
  const count = widths?.length ?? Math.max(...grid.map(row => row.length));
  const cols = Array.from({ length: count }, (_, i) => {
    const width = filter ? widths[i] : widths ? Math.min(72, Math.max(14, widths[i] / 108)) : 26;
    return `<col min="${i+1}" max="${i+1}" width="${width}" customWidth="1"/>`;
  });
  const merges = [];
  if (count > 1) merges.push("A1:" + columnName(count - 1) + "1");
  const title = `<row r="1" ht="32" customHeight="1">${inlineCell("A1", caption, style(2))}</row>`;
  const frozen = header ? 2 : 1;
  yield xml + `<worksheet xmlns="${sheetNs}"><sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane ySplit="${frozen}" topLeftCell="A${frozen + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${cols.join("")}</cols><sheetData>${title}`;
  for (const [r, row] of grid.entries()) {
    const heading = header && r === 0;
    const cells = row.map((item, i) => {
      const { column, text, span } = filter ? {column:i,text:item,span:1} : item;
      const end = column + span - 1;
      const ref = columnName(column) + (r + 2);
      if (span > 1) merges.push(ref + ":" + columnName(end) + (r + 2));
      return Array.from({ length: span }, (_, offset) => {
        const fmt = style(heading ? 1 : 0, column + offset === 0 ? rules.sides : 0,
          offset + 1 < span ? 0 : end === count - 1 ? rules.sides : rules.insideV,
          !r ? rules.top : 0, r === grid.length - 1 ? rules.bottom : heading ? rules.header : rules.insideH);
        return offset ? `<c r="${columnName(column + offset)}${r+2}" s="${fmt}"/>` : inlineCell(ref, text, fmt);
      }).join("");
    });
    yield `<row r="${r+2}">${cells.join("")}</row>`;
  }
  yield "</sheetData>" +
    (filter ? `<autoFilter ref="A2:${columnName(count-1)}${grid.length+1}"/>` : "") +
    (merges.length ? `<mergeCells count="${merges.length}">${merges.map(ref => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>` : "") +
    "</worksheet>";
}

function xlsx(data) {
  const formats = styles();
  const grid = [data.headings, ...data.records];
  const sources = { caption: data.caption, grid, header: true, rules: { header: 8 },
    widths: [8, 8, 14, 32, 22, 16, 16, 48, 34, 16, 22] };
  const names = data.zh ? ["研究表", "逐格出处"] : ["Research table", "Cell sources"];
  const relationships = entries => xml + `<Relationships xmlns="${packageNs}/relationships">` +
    entries.map(([type, target], i) => `<Relationship Id="rId${i+1}" Type="${relNs}/${type}" Target="${target}"/>`).join("") + "</Relationships>";
  const parts = [
    ["workbook.xml", "sheet.main", xml + `<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><sheets>` +
      names.map((name, i) => `<sheet name="${name}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join("") + "</sheets></workbook>"],
    ["worksheets/sheet1.xml", "worksheet", worksheet(data, formats.style)],
    ["worksheets/sheet2.xml", "worksheet", worksheet(sources, formats.style, true)],
    // Both sheets register their styles as their rows are consumed.
    ["styles.xml", "styles", (function* () { yield formats.render(); })()],
  ];
  const types = xml + `<Types xmlns="${packageNs}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    parts.map(([path, type]) => `<Override PartName="/xl/${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${type}+xml"/>`).join("") + "</Types>";
  const entry = (name, value) => ({ name, data: typeof value === "string" ? [value] : value });
  return buildZipArchiveFromChunks([
    entry("[Content_Types].xml", types),
    entry("_rels/.rels", relationships([["officeDocument", "xl/workbook.xml"]])),
    entry("xl/_rels/workbook.xml.rels", relationships(parts.slice(1).map(([path, type]) => [type, path]))),
    ...parts.map(([path, , value]) => entry("xl/" + path, value)),
  ]);
}

export async function saveResearchTable(input, chooseFile, stillCurrent) {
  try {
    const data = project(input);
    const { format } = input;
    const selected = await chooseFile({
      title: data.zh ? "导出研究表" : "Export research table",
      defaultPath: sanitizeExportBaseName(data.caption) + "." + format,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (selected.canceled || !selected.filePath || !stillCurrent()) return { status: "cancelled" };
    if (extname(selected.filePath).toLowerCase() !== "." + format) fail("invalid_extension");
    const bytes = format === "csv" ? csv(data) : await xlsx(data);
    if (!stillCurrent()) return { status: "cancelled" };
    await writeFile(selected.filePath, bytes, { flag: "wx", mode: 0o600 });
    return { status: "saved" };
  } catch (error) {
    if (error?.code === "EEXIST") return { status: "exists" };
    return { status: "failed", code: typeof error?.code === "string" ? error.code : "export_failed" };
  }
}
