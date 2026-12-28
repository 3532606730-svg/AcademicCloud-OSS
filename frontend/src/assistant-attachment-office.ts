import { readOfficeXml } from "./drive-docx-preview.ts";

function xml(text: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("invalid");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("invalid");
  return doc;
}
const nodes = (root: Document | Element, name: string) => Array.from(root.getElementsByTagNameNS("*", name));
const richText = (node: Element) => nodes(node,"t").filter(t => t.parentElement?.localName !== "rPh").map(t => t.textContent).join("");
export const csvCell = (value: string) => /[",\r\n]/u.test(value) ? '"' + value.replaceAll('"','""') + '"' : value;
const on = (value: string | null) => value !== null && !/^(false|0|off)$/iu.test(value);

function sheetText(grid: Document, shared: string[], zh: boolean) {
  const hidden = new Set<number>();
  for (const col of nodes(grid,"col")) {
    if (!on(col.getAttribute("hidden")) && !(col.hasAttribute("width") && Number(col.getAttribute("width")) === 0)) continue;
    const min = Number(col.getAttribute("min")), max = Number(col.getAttribute("max"));
    // XFD is the last valid OOXML column.
    if (!Number.isInteger(min) || min < 1 || !Number.isInteger(max) || max > 16384 || max < min) throw new Error("sheet");
    for (let i=min-1;i<max;i++) hidden.add(i);
  }
  const defaultHidden = on(nodes(grid,"sheetFormatPr")[0]?.getAttribute("zeroHeight") ?? null);
  const rows: string[] = [];
  let hiddenRows=0, formulas=0, missing=0, invalid=0;
  for (const row of nodes(grid,"row")) {
    if (on(row.getAttribute("hidden")) || (row.hasAttribute("ht") && Number(row.getAttribute("ht"))===0) ||
        (defaultHidden && !row.hasAttribute("hidden") && !row.hasAttribute("ht"))) {
      hiddenRows++;
      continue;
    }
    const values: string[] = [];
    let next = 0;
    for (const cell of nodes(row,"c")) {
      const ref = cell.getAttribute("r");
      const letters = ref?.match(/^([A-Z]{1,3})\d+$/u)?.[1];
      const index = letters ? [...letters].reduce((n,c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : next;
      if ((ref && !letters) || index < next || index >= 16384) { invalid++; break; }
      next = index+1;
      if (hidden.has(index)) continue;
      const kind = cell.getAttribute("t");
      const raw = nodes(cell, "v")[0]?.textContent ?? "";
      const formula = nodes(cell,"f").length > 0;
      if (formula) formulas++;
      let value = kind === "inlineStr" && !formula ? richText(cell) :
        kind === "s" ? (/^\d+$/u.test(raw) ? shared[Number(raw)] : undefined) : raw;
      if (formula && !raw) {
        missing++;
        value = zh ? "【公式无缓存值】" : "[Formula without cached value]";
      } else if (value === undefined) {
        invalid++;
        value = zh ? "【单元格无法读取】" : "[Unreadable cell]";
      }
      if (value) values[index] = csvCell(value);
    }
    if (values.length) rows.push(values.join(","));
  }
  const notes: string[] = [];
  if (hidden.size || hiddenRows) notes.push(zh ? "已跳过隐藏行 " + hiddenRows + " 行、隐藏列 " + hidden.size + " 列" :
    "Skipped hidden rows (" + hiddenRows + ") and columns (" + hidden.size + ")");
  if (formulas) notes.push(zh ? "公式未执行，仅取缓存值，可能已过时。无缓存 " + missing + " 处" :
    "Formulas not executed. Cached values may be outdated. Missing caches: " + missing);
  if (invalid) notes.push((zh ? "单元格或行尾读取异常 " : "Unreadable cells or row endings: ") + invalid);
  return {text:rows.join("\n"),notes};
}

export async function worksheet(data: Uint8Array<ArrayBuffer>, signal: AbortSignal, zh: boolean) {
  const part = (path: string, optional = false) => readOfficeXml(data, signal, "xl/" + path, Infinity, optional);
  const sheets = nodes(xml(await part("workbook.xml")), "sheet");
  const links = nodes(xml(await part("_rels/workbook.xml.rels")), "Relationship");
  const sections: string[] = [], notes: string[] = [];
  let shared: string[] = [];
  try {
    const strings = await part("sharedStrings.xml", true);
    if (strings) shared = nodes(xml(strings),"si").map(richText);
  } catch { signal.throwIfAborted(); }
  let hidden = 0;
  for (const sheet of sheets) {
    signal.throwIfAborted();
    if ((sheet.getAttribute("state") ?? "visible") !== "visible") { hidden++; continue; }
    const label = (zh ? "工作表 " : "Sheet ") + (sheet.getAttribute("name") ?? String(sections.length+1));
    try {
      const rid = Array.from(sheet.attributes).find(a => a.localName === "id")?.value;
      const target = links.find(link => link.getAttribute("Id") === rid && (link.getAttribute("TargetMode") ?? "Internal")==="Internal")
        ?.getAttribute("Target")?.replace(/^(?:\/xl\/|\.\/)/u,"");
      if (!target || !/^worksheets\/[\p{L}\p{M}\p{N}_.-]+\.xml$/u.test(target)) throw new Error("sheet");
      const result = sheetText(xml(await part(target)),shared,zh);
      if (result.text) sections.push((sheets.length>1 ? csvCell("[" + label + "]") + "\n" : "") + result.text);
      else notes.push(label + (zh ? " 无可见文字" : " contains no visible text"));
      notes.push(...result.notes.map(note => label+" · "+note));
    } catch {
      signal.throwIfAborted();
      notes.push(label + (zh ? " 读取失败" : " could not be read"));
    }
  }
  if (hidden) notes.push((zh ? "跳过隐藏工作表 " : "Skipped hidden worksheets: ") + hidden);
  if (!sections.length) throw new Error("sheet");
  return {text:sections.join("\n"), notes};
}

export async function wordText(data: Uint8Array<ArrayBuffer>, signal: AbortSignal, zh: boolean) {
  const doc = xml(await readOfficeXml(data, signal, "word/document.xml", Infinity));
  const body = nodes(doc,"body")[0];
  if (!body) throw new Error("invalid");
  const result: string[] = [], notes: string[] = [];
  let skipped = false, drawings = false;
  const walker = doc.createTreeWalker(body, 1, {acceptNode(node) {
    const element = node as Element;
    if (element.namespaceURI !== body.namespaceURI) return NodeFilter.FILTER_REJECT;
    if (["del","moveFrom","instrText","delText"].includes(element.localName) ||
        (element.localName==="r" && ["vanish","webHidden"].some(name=>nodes(element,name)
          .some(tag=>on(tag.getAttributeNS(body.namespaceURI,"val") ?? "true"))))) {
      skipped = true;
      return NodeFilter.FILTER_REJECT;
    }
    if (["drawing","object","pict","altChunk"].includes(element.localName)) {
      drawings = true;
      return NodeFilter.FILTER_REJECT;
    }
    return NodeFilter.FILTER_ACCEPT;
  }});
  let node: Node | null;
  while ((node=walker.nextNode())) {
    const el=node as Element;
    if (el.localName==="t") result.push(el.textContent ?? "");
    else if (el.localName==="tab") result.push("\t");
    else if (el.localName==="br" || el.localName==="cr") result.push("\n");
    else if (el.localName==="tc" && el.previousElementSibling?.localName==="tc") result.push("\t");
    else if (el.localName==="p" && result.length && result.at(-1)!=="\t") result.push("\n");
  }
  if (skipped) notes.push(zh ? "已跳过隐藏文字、删除修订或域指令。" : "Skipped hidden text, deleted revisions or field instructions.");
  if (drawings) notes.push(zh ? "图片和嵌入对象未提取。" : "Images and embedded objects omitted.");
  return {text:result.join(""),notes};
}
