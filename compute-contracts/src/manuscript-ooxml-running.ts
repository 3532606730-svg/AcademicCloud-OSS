import { XMLParser } from "fast-xml-parser";
import {
  isRunningContent, isRunningLineFormat, resolveRunningLine, type RunningLineFormat, runningNumberFormats, wordLayoutFallbacks,
  type RunningContent, type RunningElements, type RunningLine, type RunningLineKey,
} from "./manuscript-page-layout.js";
import { runningXml } from "./manuscript-ooxml-export.js";

export type RunningRelation = {kind:"header"|"footer"; path:string};
type OrderedElement = Record<string, unknown> & {":@"?:Record<string,string>; "#text"?:string};

// A cached field value is never a literal page number. Word can use fldSimple
// and split complex instructions across several runs in a single footer.
function readLine(xml:string, kind:RunningRelation["kind"], alignment:(id:string)=>string|undefined, decode:(s:string)=>string, warn:()=>void): RunningLine {
  const tree:OrderedElement[] = new XMLParser({
    preserveOrder:true, ignoreAttributes:false, processEntities:false,
    parseTagValue:false, trimValues:false, maxNestedTags:48,
  }).parse(xml,true);
  const root = tree.find(el => el[kind === "header" ? "w:hdr" : "w:ftr"]);
  if (!root) throw new Error("invalid_running_part");
  const line:RunningLine = {align:"left",parts:[]};
  const format:RunningLineFormat={};
  let seenText=false;
  // Only visible runs (including cached field results) participate. Field
  // instructions and paragraph marks can carry unrelated formatting.
  let paragraphMark:OrderedElement[]|undefined;
  function readRun(nodes:OrderedElement[]) {
    const properties=nodes.find(n=>n["w:rPr"])?.["w:rPr"] as OrderedElement[]|undefined;
    const prop=(tag:string)=>properties?.find(n=>n[tag])?.[":@"]?.["@_w:val"];
    const size=prop("w:sz"), complex=prop("w:szCs"), color=prop("w:color");
    const run:RunningLineFormat={};
    if (size!==undefined) {
      if (/^\d+$/u.test(size) && isRunningLineFormat({fontSizePt:Number(size)/2})) run.fontSizePt=Number(size)/2;
      else warn();
    }
    if (complex!==undefined && complex!==size) warn();
    if (color!==undefined) {
      if (/^[a-fA-F0-9]{6}$/u.test(color)) run.color="#"+color.toUpperCase();
      else if (color!=="auto") warn();
    }
    if (properties?.some(n=>n["w:color"] && n[":@"]?.["@_w:themeColor"] ||
        n["w:rFonts"] && Object.keys(n[":@"] ?? {}).some(k=>k!=="@_w:hint") ||
        n["w:b"] || n["w:i"] || n["w:u"] || n["w:rStyle"])) warn();
    if (!seenText) Object.assign(format,run);
    else for (const key of ["color","fontSizePt"] as const) {
      if (format[key]!==run[key]) { delete format[key]; warn(); }
    }
    seenText=true;
  }
  function readBorder(nodes:OrderedElement[]) {
    const attrs=nodes[0]?.["w:bottom"] ? nodes[0][":@"] : undefined;
    if (nodes.length!==1 || !attrs || attrs["@_w:val"]!=="single" ||
        !/^\d+$/u.test(attrs["@_w:sz"] ?? "") || !/^\d+$/u.test(attrs["@_w:space"] ?? "0") ||
        Object.keys(attrs).some(k=>!["@_w:val","@_w:sz","@_w:space","@_w:color"].includes(k))) return warn();
    const bottomBorder={widthEighths:Number(attrs["@_w:sz"]),spacePt:Number(attrs["@_w:space"] ?? 0),
      color:"#"+(attrs["@_w:color"] ?? "").toUpperCase()};
    if (!isRunningLineFormat({bottomBorder})) return warn();
    format.bottomBorder=bottomBorder;
  }
  let paragraphs = 0;
  let instruction:string | undefined;
  let cached = false;
  function append(text:string) {
    const last = line.parts.at(-1);
    if (typeof last === "string") line.parts[line.parts.length-1] = last + text;
    else if (text) line.parts.push(text);
  }
  function field(code:string) {
    const match = /^\s*(PAGE|NUMPAGES)\s*(?:\\\*\s*(?:MERGEFORMAT|CHARFORMAT)\s*)?$/iu.exec(code);
    if (/^\s*NUMPAGES\s+\\\*\s*Arabic\s*$/iu.test(code)) { line.parts.push({field:"pages"}); return true; }
    if (!match) { warn(); return false; }
    line.parts.push({field:match[1]!.toUpperCase() === "PAGE" ? "page" : "pages"});
    return true;
  }
  function visit(nodes:OrderedElement[]) {
    for (const node of nodes) {
      const tag = Object.keys(node)[0]!;
      const children = node[tag];
      if (!Array.isArray(children)) continue;
      const attrs = node[":@"];
      if (tag === "w:r" && children.some(n=>n["w:t"])) readRun(children);
      if (tag === "w:pPr" && children.some(n=>n["w:rPr"])) paragraphMark=children;
      if (tag === "w:pBdr") readBorder(children);
      else if (tag === "w:fldChar") {
        const marker = attrs?.["@_w:fldCharType"];
        if (marker === "begin" && instruction === undefined && !cached) instruction = "";
        else if (marker === "separate" && instruction !== undefined) {
          cached = field(instruction);
          instruction = undefined;
        } else if (marker === "end") {
          if (instruction !== undefined) field(instruction);
          instruction = undefined;
          cached = false;
        } else throw new Error("nested_running_field");
      } else if (cached) { visit(children); continue; }
      else if (tag === "w:fldSimple") {
        if (!field(decode(attrs?.["@_w:instr"] ?? ""))) visit(children);
        else for (const run of children) if (Array.isArray(run["w:r"]) && run["w:r"].some(n=>n["w:t"])) readRun(run["w:r"]);
      } else if (tag === "w:instrText" || tag === "w:t") {
        const text = decode(children.map(el=>el["#text"] ?? "").join(""));
        if (tag === "w:t") append(text);
        else if (instruction !== undefined) instruction += text;
      } else if (tag === "w:jc" || tag === "w:pStyle") {
        const align = tag === "w:jc" ? attrs?.["@_w:val"] : alignment(attrs?.["@_w:val"] ?? "");
        if (!align) continue;
        if (align === "left" || align === "right" || align === "center") line.align = align;
        else warn();
      } else if (tag === "w:br" || tag === "w:tab" || tag === "w:cr") {
        append(" "); warn();
      } else if (tag === "w:drawing" || tag === "w:pict" || tag === "w:object") warn();
      else {
        if (tag === "w:p" && ++paragraphs > 1) { append(" "); warn(); }
        if (tag === "w:tbl" || tag === "w:hyperlink") warn();
        visit(children);
      }
    }
  }
  visit([root]);
  if (!seenText && paragraphMark) readRun(paragraphMark);
  if (Object.keys(format).length) line.format=format;
  if (cached || instruction !== undefined || !isRunningContent({header:line})) throw new Error("invalid_running_line");
  return line;
}

export function readRunningContent(
  section:string, enabled:RunningElements, relations:ReadonlyMap<string,RunningRelation>, entries:ReadonlyMap<string,Buffer>,
  title:string, alignment:(id:string)=>string|undefined, readPart:(xml:string,path:string)=>string, decode:(s:string)=>string, warnings:string[],
  useEven:boolean, cache:Map<string,RunningLine>, prior?:RunningElements,
): RunningContent {
  const content:RunningContent = {};
  function warn() {
    if (!warnings.includes(wordLayoutFallbacks.running.en)) warnings.push(wordLayoutFallbacks.running.en);
  }
  const pgNum = /<w:pgNumType\b[^>]*>/u.exec(section)?.[0] ?? "";
  const start = /\bw:start=["']([^"']+)["']/u.exec(pgNum)?.[1];
  const fmt = /\bw:fmt=["']([^"']+)["']/u.exec(pgNum)?.[1];
  if (start !== undefined) {
    if (/^\d+$/u.test(start) && isRunningContent({start:Number(start)})) content.start = Number(start);
    else warn();
  }
  if (fmt) {
    const valid = runningNumberFormats.find(item=>item===fmt);
    if (valid) content.numberFormat = valid;
    else warn();
  }
  if (/\bw:chap(?:Style|Sep)=/u.test(pgNum)) warn();
  const refs = new Map<RunningLineKey,string>();
  for (const [,kind,attrs] of section.matchAll(/<w:(header|footer)Reference\b([^>]*)>/gu)) {
    const mode = /\bw:type=["']([^"']+)["']/u.exec(attrs!)?.[1];
    const id = /\br:id=["']([^"']+)["']/u.exec(attrs!)?.[1];
    if (!id || (mode !== "default" && mode !== "first" && mode !== "even")) { warn(); continue; }
    const suffix = kind === "header" ? "Header" : "Footer";
    refs.set(mode === "default" ? kind as "header"|"footer" : (mode + suffix) as RunningLineKey, id);
  }
  for (const kind of ["header","footer"] as const) {
    if (!enabled[kind]) continue;
    const suffix = kind === "header" ? "Header" : "Footer";
    for (const key of [kind,"first"+suffix,"even"+suffix] as RunningLineKey[]) {
      const id = refs.get(key);
      if (key.startsWith("even") && (!useEven || (!prior && id && id === refs.get(kind)))) continue;
      if (!id && (prior?.[kind] || key.startsWith("first"))) continue;
      // An absent primary or even part in Word means blank, not the title or
      // default page fields generated for newly authored AcademicCloud drafts.
      const blank:RunningLine = {align:kind==="header" ? "right" : "center",parts:[]};
      if (!id) { content[key] = blank; continue; }
      const rel = relations.get(id);
      const bytes = rel?.kind === kind && entries.get(rel.path);
      if (!rel || !bytes) { warn(); content[key] = blank; continue; }
      // Many sections may reference the same header or footer part.
      const saved = cache.get(rel.path);
      if (saved) { content[key] = saved; continue; }
      const xml = readPart(bytes.toString("utf8"),rel.path);
      if (!prior && key === kind && rel.path === "word/"+kind+"1.xml") {
        const standard = resolveRunningLine({},key,title);
        if (xml === runningXml(kind,standard,kind==="header") ||
            (kind === "footer" && xml === runningXml(kind,standard,false,true))) continue;
      }
      try { content[key] = readLine(xml,kind,alignment,decode,warn); }
      catch { warn(); content[key] = blank; }
      cache.set(rel.path,content[key]!);
    }
  }
  return content;
}
