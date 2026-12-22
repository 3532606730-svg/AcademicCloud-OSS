import {validResearchRules} from "./manuscript-research-table.js";
import { XMLParser } from "fast-xml-parser";
import { fontFace, isParagraphSpacing, standardParagraphSpacing, wordLayoutFallbacks } from "./manuscript-page-layout.js";
import {defaultRoleBold, DEFAULT_MANUSCRIPT_PAGE_SETTINGS, resolveAcademicStyle, validParagraphFormat, type ParagraphFormat, type ManuscriptTextAlign,
  academicStyleRoles,validAcademicStyles,type AcademicStyles,type AcademicStyleRole,validTypography,type ManuscriptTypography,type ManuscriptPageSettings} from "./manuscript-types.js";
import { isNoteMarkerPosition, validTableFormat, type CellAlignment, type ManuscriptTableFormat, type NoteMarkerPosition } from "./manuscript-footnote-layout.js";

const languageSlots = [["lang","@val"],["langEastAsia","@eastAsia"],["langBidi","@bidi"]] as const;
const parser = new XMLParser({
  ignoreAttributes: false, removeNSPrefix: true, attributeNamePrefix: "@",
  parseTagValue: false, parseAttributeValue: false, processEntities: false, maxNestedTags: 48,
});
type Attributes = Record<string, string | undefined>;
interface Properties {
  numPr?: {numId?: Attributes};
  jc?: Attributes;
  b?: Attributes | "";
  color?: Attributes;
  i?: Attributes | "";
  u?: Attributes | "";
  vertAlign?: Attributes;
  sz?: Attributes;
  szCs?: Attributes;
  strike?: Attributes | "";
  lang?: Attributes;
  rFonts?: Attributes;
  spacing?: Attributes;
  ind?: Attributes;
  widowControl?: Attributes | "";
  keepNext?: Attributes | "";
  keepLines?: Attributes | "";
  pageBreakBefore?: Attributes | "";
  tabs?: {tab?: Attributes | Attributes[]};
}
interface NamedStyle {
  "@type"?: string;
  "@default"?: string;
  "@styleId"?: string;
  name?: Attributes;
  basedOn?: Attributes;
  tblPr?: {tblBorders?: unknown; tblCellMar?: MarginAttrs};
  tcPr?: {tcBorders?: unknown; tcMar?: MarginAttrs};
  tblStylePr?: unknown;
  rPr?: Properties;
  pPr?: Properties;
}
interface ThemeFonts { cs?: Attributes; latin?: Attributes; ea?: Attributes; font?: Attributes | Attributes[]; }
interface Theme { majorFont?: ThemeFonts; minorFont?: ThemeFonts; }

function numberAttribute(attribute: string | undefined) {
  return attribute !== undefined && /^\d+$/u.test(attribute) ? Number(attribute) : undefined;
}

// Only promote a property shared by the content of this table or note.
// Styling a reference number must not resize the surrounding text.
export function readDirectFormat(xml:string, table:boolean) {
  const sizes = new Set<number|undefined>();
  for (const [,run] of xml.matchAll(/<w:r\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:r>)/gu)) {
    if (!run || !/<w:t\b[^>]*>[^<]+/u.test(run) || /<w:vertAlign\b[^>]*\bw:val=["'](?:superscript|subscript)["']/u.test(run)) continue;
    const size = numberAttribute(/<w:sz\b[^>]*\bw:val=["'](\d+)["']/u.exec(run)?.[1]);
    sizes.add(size && size >= 8 && size <= 144 ? size/2 : undefined);
  }
  const [fontSizePt] = sizes.size===1 ? sizes : [];
  const spaces = new Map<string,ManuscriptTableFormat["spacing"]>();
  for (const [,p] of xml.matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/gu)) {
    const props = /<w:pPr\b[^>]*?>([\s\S]*?)<\/w:pPr>/u.exec(p ?? "")?.[1] ?? "";
    const s = /<w:spacing\b[^>]*>/u.exec(props)?.[0] ?? "";
    const before = numberAttribute(/\bw:before=["'](\d+)["']/u.exec(s)?.[1]);
    const after = numberAttribute(/\bw:after=["'](\d+)["']/u.exec(s)?.[1]);
    const line = table ? numberAttribute(/\bw:line=["'](\d+)["']/u.exec(s)?.[1]) : undefined;
    if (before===undefined || after===undefined || !isParagraphSpacing({before,after}) ||
        /w:(?:before|after)(?:Autospacing|Lines)=/u.test(s) ||
        (line!==undefined && (line<240 || line>720 || /w:lineRule=["'](?!auto)/u.test(s)))) {
      spaces.clear();
      break;
    }
    spaces.set([before,after,line].join("/"),{before,after,...(line && {line})});
    if (spaces.size>1) break;
  }
  const [spacing] = spaces.size===1 ? spaces.values() : [];
  return {...(fontSizePt && {fontSizePt}),...(spacing && {spacing})};
}

/** Accept uniform single-line/absent borders. Keep existing import behavior for
 * decorative, tinted and asymmetric styles that cannot be represented by widths. */
function tableRules(props:string,xml:string,plainDefault:boolean) {
  const borders=/<w:tblBorders\b[^>]*>([\s\S]*?)<\/w:tblBorders>/u.exec(props)?.[1];
  if (!borders || /<w:(?:start|end)\b/u.test(borders)) return;
  for (const [,override] of xml.matchAll(/<w:tblPrEx\b[^>]*>([\s\S]*?)<\/w:tblPrEx>/gu))
    if (/<w:tblBorders\b/u.test(override!)) return;
  // Omitted edges inherit from the table style. Only treat them as absent
  // when the default has no border declarations or inherited variants.
  const missing=plainDefault && !/<w:tblStyle\b/u.test(props) ? 0 : NaN;
  function width(source:string,side:string,fallback=missing) {
    const attrs=new RegExp("<w:"+side+"\\b([^>]*)>","u").exec(source)?.[1];
    if (attrs===undefined) return fallback;
    if (/w:val=["'](?:nil|none)["']/u.test(attrs)) return 0;
    if (!/w:val=["']single["']/u.test(attrs) || /w:themeColor=|w:color=["'](?!(?:auto|000000)["'])/u.test(attrs)) return NaN;
    return Number(/\bw:sz=["'](\d+)["']/u.exec(attrs)?.[1]);
  }
  const sides=width(borders,"left");
  if (sides!==width(borders,"right")) return;
  const insideH=width(borders,"insideH");
  const top=width(borders,"top"), bottom=width(borders,"bottom"), insideV=width(borders,"insideV");
  const grid=Array.from(xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gu),([,row])=>
    Array.from(row!.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gu),([,cell])=>
      /<w:tcBorders\b[^>]*>([\s\S]*?)<\/w:tcBorders>/u.exec(cell!)?.[1] ?? ""));
  // Word can write the separator on either row or mirror it on both.
  const first=grid[0]?.map(cell=>width(cell,"bottom",insideH)) ?? [];
  const second=grid[1]?.map(cell=>width(cell,"top",insideH)) ?? [];
  const header=grid.length>1 ? first.find(n=>n!==insideH) ?? second[0] ?? insideH : insideH;
  if (header!==insideH && ![first,second].some(row=>row.length && row.every(n=>n===header))) return;
  for (const [i,row] of grid.entries()) for (const [j,cell] of row.entries()) {
    if (!cell) continue;
    const expected={top:i===0 ? top : i===1 ? header : insideH,
      bottom:i===grid.length-1 ? bottom : i===0 ? header : insideH,
      left:j===0 ? sides : insideV,right:j===row.length-1 ? sides : insideV};
    if (/<w:(?:start|end|tl2br|tr2bl|insideH|insideV)\b/u.test(cell) ||
        Object.entries(expected).some(([side,n])=>width(cell,side,n)!==n)) return;
  }
  const rules={top,bottom,insideV,header,insideH,sides};
  return validResearchRules(rules) ? rules : undefined;
}

type MarginAttrs = Record<string,Attributes>;
interface TableDefaults {
  plainBorders:boolean;
  margins?:MarginAttrs;
  spacing?:ManuscriptTableFormat["spacing"];
}
const marginSides=["top","bottom","left","right"] as const;

// Resolve each edge independently. A row exception may supply just the two
// vertical edges while the horizontal padding comes from Normal Table.
function uniformMargins(xml:string,props:string,inherited?:MarginAttrs) {
  const read=(fragment:string):MarginAttrs|undefined=>{
    const tag=/<w:tblCellMar\b[^>]*?(?:\/>|>[\s\S]*?<\/w:tblCellMar>)/u.exec(fragment)?.[0];
    return tag ? parser.parse(tag).tblCellMar : undefined;
  };
  const base={...inherited,...read(props)};
  const decode=(attrs:MarginAttrs)=>{
    if (attrs.start || attrs.end) return;
    const result={top:0,bottom:0,left:0,right:0};
    for (const side of marginSides) {
      const edge=attrs[side];
      const size=numberAttribute(edge?.["@w"]);
      if (size===undefined || size>31680 || (edge?.["@type"] ?? "dxa")!=="dxa") return;
      result[side]=size;
    }
    return result;
  };
  const common=decode(base);
  // The model has no per-cell padding. Never promote a local exception to
  // other cells, or erase an independently specified table-level format.
  if (/<w:tcMar\b/u.test(xml) || !/<w:tblPrEx\b/u.test(xml)) return common;
  let first:typeof common;
  for (const [,row] of xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gu)) {
    const exception=/<w:tblPrEx\b[^>]*>([\s\S]*?)<\/w:tblPrEx>/u.exec(row!)?.[1];
    const next=exception ? decode({...base,...read(exception)}) : common;
    if (!next || (first && marginSides.some(side=>first![side]!==next[side]))) return common;
    first=next;
  }
  return first ?? common;
}

export function readTableFormat(xml:string, rows:readonly (readonly unknown[])[],defaults?:TableDefaults) {
  const direct = readDirectFormat(xml,true);
  const {fontSizePt} = direct;
  const props = /<w:tblPr\b[^>]*>([\s\S]*?)<\/w:tblPr>/u.exec(xml)?.[1] ?? "";
  const inherited = /<w:tblStyle\b/u.test(props) ? undefined : defaults;
  const margins = uniformMargins(xml,props,inherited?.margins);
  const spacing = direct.spacing ?? (/<w:(?:pStyle|spacing)\b/u.test(xml) ? undefined : inherited?.spacing);
  const alignments = Array.from(xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gu),([,row])=>
    Array.from(row!.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gu),([,cell])=>{
      const values = new Set(Array.from(cell!.matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/gu),
        ([,p])=>/<w:jc\b[^>]*\bw:val=["'](left|right|center|both)["']/u.exec(p ?? "")?.[1]));
      return values.size===1 ? (values.values().next().value as CellAlignment|undefined) ?? null : null;
    }));
  const borderless = !/<w:(?:tblStyle|tblBorders)\b/u.test(props) && !/<w:tcBorders\b/u.test(xml);
  const rules=tableRules(props,xml,defaults?.plainBorders ?? false);
  const tableFormat:ManuscriptTableFormat = {
    ...(rules && {rules}),
    ...(fontSizePt && {fontSizePt}),
    ...(spacing && (spacing.before!==20 || spacing.after!==20 || spacing.line || xml.includes(academicStyleId("table"))) && {spacing}),
    ...(margins && (margins.top!==60 || margins.bottom!==60 || margins.left!==100 || margins.right!==100) && {margins}),
    ...(borderless && /<w:(?:tblLayout|tblCellMar)\b/u.test(props) && {borderless:true}),
    ...(alignments.some(row=>row.some(Boolean)) && {alignments}),
  };
  return Object.keys(tableFormat).length && validTableFormat(tableFormat,rows) ? {tableFormat} : {};
}

function themeFont(key: string | undefined, theme: Theme, language: string) {
  if (!key) return undefined;
  const group = key.startsWith("minor") ? theme.minorFont : key.startsWith("major") ? theme.majorFont : undefined;
  if (!group) return undefined;
  if (key.endsWith("HAnsi") || key.endsWith("Ascii")) return fontFace(group.latin?.["@typeface"]);
  if (key.endsWith("Bidi")) return fontFace(group.cs?.["@typeface"]);
  if (!key.endsWith("EastAsia")) return undefined;
  const eastAsian = fontFace(group.ea?.["@typeface"]);
  if (eastAsian) return eastAsian;
  let script: string | undefined;
  try { script = new Intl.Locale(language).maximize().script; } catch { return undefined; }
  if (script === "Kore") script = "Hang";
  const fonts = Array.isArray(group.font) ? group.font : [group.font];
  return fontFace(fonts.find(font => font?.["@script"] === script)?.["@typeface"]);
}

// Only authored overrides are stored. Built-in Word defaults remain inherited.
export function academicStyleId(role:AcademicStyleRole) {
  return "Academic"+role.charAt(0).toUpperCase()+role.slice(1);
}

// Word derives a fresh ID from the style's display name on Save As.
const roles = new Map(academicStyleRoles.flatMap(role => [
  [academicStyleId(role),role] as const, ["Academic"+role,role] as const,
]));
export function academicRole(id:string) {
  return roles.get(id);
}

type HeadingMap = ReadonlyMap<string,{headingLevel?:1|2|3;isTitle?:boolean;isCaption?:boolean;standalone?:"title"|"caption"}>;

// Prefer editable native paragraph styles over hard-coded output defaults.
// A level used with several named styles has no single safe definition.
function importedParagraphRoles(body:string, known:HeadingMap, warnings:string[]) {
  let titleCount = 0;
  const used = new Map<AcademicStyleRole,string>();
  for (const [,styleId] of body.matchAll(/<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/gu)) {
    const info = known.get(styleId!);
    // Keep parallel titles in the manuscript, including translated titles.
    if (styleId === "Title" || info?.isTitle || info?.standalone === "title" || academicRole(styleId!) === "title") titleCount++;
    const role = info?.isTitle ? "title" : info?.isCaption ? "caption" :
      info?.headingLevel ? `heading${info.headingLevel}` as const : undefined;
    if (!role) continue;
    if (used.has(role) && used.get(role)!==styleId) {
      used.set(role,"");
      if (!warnings.includes(wordLayoutFallbacks.paragraphs.en)) warnings.push(wordLayoutFallbacks.paragraphs.en);
    } else used.set(role,styleId!);
  }
  const roles = new Map<string,AcademicStyleRole>();
  for (const [role,id] of used) if (id) roles.set(id,role);
  return {nativeRoles:roles,titleCount};
}

function readAcademicStyles(paragraphs:NamedStyle[], theme:Theme, language:string, warnings:string[], native:Map<string,AcademicStyleRole>) {
  const styles:AcademicStyles = {};
  const byId = new Map(paragraphs.map(p=>[p["@styleId"],p]));
  for (const style of paragraphs) {
    const id = style["@styleId"] ?? "";
    const authored = academicRole(id);
    const role = authored ?? native.get(id);
    if (!role) continue;
    // Native headings, titles and captions can inherit from another named style.
    // Our own role definitions store only explicit overrides.
    const chain:Properties[] = [];
    const visited = new Set<NamedStyle>();
    for (let parent:NamedStyle|undefined = style; parent; ) {
      if (visited.has(parent) || visited.size>=48) { warnings.push(wordLayoutFallbacks.paragraphs.en); break; }
      visited.add(parent);
      if (parent.rPr) chain.push(parent.rPr);
      const baseId:string|undefined = parent.basedOn?.["@val"];
      parent = !authored && baseId ? byId.get(baseId) : undefined;
    }
    const fonts = chain.find(p=>p.rFonts)?.rFonts;
    const latinFontFamily = themeFont(fonts?.["@asciiTheme"] ?? fonts?.["@hAnsiTheme"],theme,language)
      ?? fontFace(fonts?.["@ascii"] ?? fonts?.["@hAnsi"]);
    const fontFamily = themeFont(fonts?.["@eastAsiaTheme"],theme,style.rPr?.lang?.["@eastAsia"] ?? language)
      ?? fontFace(fonts?.["@eastAsia"]);
    const spacing = style.pPr?.spacing;
    const before = numberAttribute(spacing?.["@before"]), after = numberAttribute(spacing?.["@after"]);
    const line = numberAttribute(spacing?.["@line"]);
    const size = numberAttribute(chain.find(p=>p.sz)?.sz?.["@val"]);
    const b = chain.find(p=>p.b !== undefined)?.b;
    const bold = b === "" || (b !== undefined && !["0","off","false"].includes(b["@val"] ?? ""));
    // Use the actual RGB fallback cached by Word. Theme references are not
    // portable when the destination manuscript has no source theme.
    const color = chain.find(p=>p.color)?.color?.["@val"];
    const value = {
      ...(color && /^[0-9a-f]{6}$/iu.test(color) && {color:"#"+color}),
      ...((authored ? b !== undefined : bold !== defaultRoleBold(role)) && {bold}),
      ...(latinFontFamily && {latinFontFamily}), ...(fontFamily && {fontFamily}),
      ...(size !== undefined && {fontSizePt:size/2}),
      ...(line !== undefined && (spacing?.["@lineRule"] ?? "auto")==="auto" && {lineSpacing:line/240}),
      ...((before !== undefined || after !== undefined) && {paragraphSpacing:{before:before ?? 0,after:after ?? 0}}),
    };
    if (!authored) {
      // Omit attributes already supplied by the built-in definition. They
      // must remain inherited when the editor later changes a role.
      const defaults = resolveAcademicStyle(DEFAULT_MANUSCRIPT_PAGE_SETTINGS,role);
      if (value.fontSizePt===defaults.fontSizePt && role!=="caption") delete value.fontSizePt;
      if (value.paragraphSpacing && (before===undefined || after===undefined ||
        before===defaults.paragraphSpacing.before && after===defaults.paragraphSpacing.after)) delete value.paragraphSpacing;
      if (!Object.keys(value).length) continue;
    }
    if (Object.keys(value).length && validAcademicStyles({[role]:value})) styles[role] = value;
    else if (style.rPr || spacing) warnings.push("Check unsupported Word paragraph formatting for "+role+".");
  }
  if (!Object.keys(styles).length) return {};
  const shared = paragraphs.find(s => s["@styleId"] === "FootnoteText")?.pPr?.spacing;
  const height = numberAttribute(shared?.["@line"]);
  const noteLineSpacing = (styles.footnote?.lineSpacing || styles.endnote?.lineSpacing) &&
    shared?.["@lineRule"]==="auto" && height && height>240 && height<=720 ? height/240 : undefined;
  return {academicStyles:styles,...(noteLineSpacing && {noteLineSpacing})};
}

export function readWordBodyStyle(stylesXml: string, themeXml: string | undefined, body: string, warnings: string[], headings:HeadingMap) {
  const styles = parser.parse(stylesXml).styles;
  const theme: Theme = themeXml ? parser.parse(themeXml).theme?.themeElements?.fontScheme ?? {} : {};
  const named: NamedStyle[] = Array.isArray(styles?.style) ? styles.style : styles?.style ? [styles.style] : [];
  const paragraphs = named.filter(s => s["@type"] === "paragraph");
  const normal = paragraphs.find(s => ["1","true","on"].includes(s["@default"] ?? "")) ??
    paragraphs.find(s => s.name?.["@val"]?.toLowerCase() === "normal");
  const parents = new Map(paragraphs.map(s => [s["@styleId"], s]));
  const chain: NamedStyle[] = [];
  const seen = new Set<NamedStyle>();
  for (let style = normal; style; style = parents.get(style.basedOn?.["@val"])) {
    if (seen.has(style) || chain.length >= 48) {
      warnings.push("The default Word paragraph style has an invalid inheritance chain.");
      break;
    }
    seen.add(style);
    chain.unshift(style);
    if (!style.basedOn?.["@val"]) break;
  }
  const defaults = styles?.docDefaults;
  const layers: NamedStyle[] = [{rPr: defaults?.rPrDefault?.rPr, pPr: defaults?.pPrDefault?.pPr}, ...chain];
  const paragraph = Object.assign({}, ...layers.map(s => s.pPr?.spacing)) as Attributes;
  const ind = Object.assign({}, ...layers.map(s => s.pPr?.ind)) as Attributes;
  const language = layers.map(s => s.rPr?.lang?.["@eastAsia"]).findLast(Boolean) ?? "";
  const tags = defaults?.rPrDefault?.rPr?.lang;
  const defaultLanguages: Record<string,string> = {};
  let languageLoss = false;
  for (const [field,attr] of languageSlots) {
    const value = tags?.[attr];
    if (value === undefined) continue;
    if (validTypography({[field]:value})) defaultLanguages[field] = value;
    else languageLoss = true;
  }
  // A Normal override has narrower scope than docDefaults.
  if (languageLoss || chain.some(s => languageSlots.some(([,attr]) =>
      s.rPr?.lang?.[attr] !== undefined && s.rPr.lang[attr] !== tags?.[attr])) ||
      layers.some(s => s.rPr?.rFonts?.["@cs"] && s.rPr.rFonts["@cs"] !== "Times New Roman" ||
      s.rPr?.rFonts?.["@hAnsi"] && s.rPr.rFonts["@ascii"] && s.rPr.rFonts["@hAnsi"] !== s.rPr.rFonts["@ascii"])) {
    warnings.push(wordLayoutFallbacks.languages.en);
  }
  const size = numberAttribute(layers.map(s => s.rPr?.sz?.["@val"]).findLast(Boolean));
  const line = numberAttribute(paragraph["@line"]);
  const inheritedFont = (script: "latin" | "eastAsia") => {
    for (const s of [...layers].reverse()) {
      const f = s.rPr?.rFonts;
      if (!f) continue;
      const face = script === "latin" ? f["@ascii"] ?? f["@hAnsi"] : f["@eastAsia"];
      const key = script === "latin" ? f["@asciiTheme"] ?? f["@hAnsiTheme"] : f["@eastAsiaTheme"];
      if (key || face) return themeFont(key, theme, language) ?? fontFace(face);
    }
    return undefined;
  };
  const latin = inheritedFont("latin"), east = inheritedFont("eastAsia");
  const before = numberAttribute(paragraph["@before"]) ?? 0, after = numberAttribute(paragraph["@after"]) ?? 0;
  const spacing = {before, after};
  const lineRule = paragraph["@lineRule"] ?? "auto";
  const lineBased = paragraph["@beforeLines"] !== undefined || paragraph["@afterLines"] !== undefined ||
    ["@beforeAutospacing","@afterAutospacing"].some(a => ["true","1","on"].includes(paragraph[a] ?? ""));
  if (lineBased || (line !== undefined && (lineRule !== "auto" || line < 240 || line > 720))) {
    warnings.push("The manuscript cannot reproduce the original fixed, automatic, or line-based paragraph spacing exactly.");
  }
  const chars = numberAttribute(ind["@firstLineChars"]);
  const widow = layers.map(s => s.pPr?.widowControl).findLast(v => v !== undefined);
  // A locally indented paragraph does not change the default of its neighbours.
  // Legacy drafts encoded the document indent on every normal paragraph as
  // paired character and point measurements. Infer it only for a uniform set.
  const legacyChars = new Set<number>();
  let hasBody = false, hasUnindented = false;
  if (normal || defaults) {
    for (const match of body.matchAll(/<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/gu)) {
      const paragraph = match[1];
      if (!paragraph || !/<w:t\b/u.test(paragraph) || /<w:numPr\b/u.test(paragraph)) continue;
      const style = /<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/u.exec(paragraph)?.[1];
      if (style && style !== normal?.["@styleId"] && style !== "Normal") continue;
      hasBody = true;
      const direct = /<w:ind\b[^>]*>/u.exec(paragraph)?.[0] ?? "";
      const pair = /\bw:firstLineChars=["'](\d+)["']/u.exec(direct);
      if (pair && /\bw:firstLine=/u.test(direct)) legacyChars.add(Number(pair[1]));
      else if (!/\bw:(?:firstLine|hanging)(?:Chars)?=/u.test(direct)) hasUnindented=true;
    }
  }
  const legacy = !hasUnindented && legacyChars.size===1 ? [...legacyChars][0] : undefined;
  const {nativeRoles,titleCount} = importedParagraphRoles(body,headings,warnings);
  const settings: Partial<ManuscriptPageSettings> = {
    ...readAcademicStyles(paragraphs,theme,language,warnings,nativeRoles),
    ...(Object.keys(defaultLanguages).length && {defaultLanguages}),
    ...(east && {fontFamily:east}),
    ...(widow && ["false","0","off"].includes(widow["@val"] ?? "") && {widowControl:false}),
    ...(latin && latin !== "Times New Roman" && {latinFontFamily:latin}),
    ...(size !== undefined && size >= 16 && size <= 48 && {fontSizePt:size / 2}),
    ...(line !== undefined && lineRule === "auto" && line >= 240 && line <= 720 && {lineSpacing:line / 240}),
    ...(!lineBased && (normal || defaults) && isParagraphSpacing(spacing) &&
      (before !== standardParagraphSpacing.before || after !== standardParagraphSpacing.after) && {paragraphSpacing:spacing}),
    ...(chars !== undefined && chars <= 800 ? {firstLineIndentChars:chars / 100} :
      hasBody ? {firstLineIndentChars:legacy !== undefined && legacy <= 800 ? legacy/100 : 0} : {}),
  };
  const characterStyles = new Map(named.filter(s => s["@type"] === "character").map(s => [s["@styleId"],s]));
  function characterPosition(id:string): NoteMarkerPosition | undefined {
    let style = characterStyles.get(id);
    for (let depth = 0; style && depth < 48; depth++) {
      const value = style.rPr?.vertAlign?.["@val"];
      if (isNoteMarkerPosition(value)) return value;
      const parent = style.basedOn?.["@val"];
      if (!parent) return "inherit";
      style = characterStyles.get(parent);
    }
    return undefined;
  }
  // Word bold and italic are toggles within a style hierarchy. Direct formatting overrides them.
  const direct = new Map<string,Properties>();
  const warn = () => {
    const message = "Some Word character formatting could not be resolved or is outside the supported range.";
    if (!warnings.includes(message)) warnings.push(message);
  };
  // Defaults remain editable at page level. Each local slot has its own inheritance chain.
  function readTypography(xml:string, inherited?:Properties[]): ManuscriptTypography | undefined {
    let local:Properties|undefined;
    if (/<w:(?:rFonts|lang|sz|szCs|spacing|strike|vertAlign)\b/u.test(xml)) {
      local = direct.get(xml);
      if (!local) {
        local = parser.parse("<w:rPr>"+xml+"</w:rPr>").rPr as Properties;
        if (direct.size < 128 && xml.length < 2048) direct.set(xml,local);
      }
    }
    if (!local && !inherited?.length) return;
    const props = local ? [local,...(inherited ?? [])] : inherited!;
    const result:Record<string,unknown> = {};
    function add(key:keyof ManuscriptTypography, value:unknown) {
      if (validTypography({[key]:value})) result[key] = value;
      else warn();
    }
    function first(key:Exclude<keyof Properties,"tabs"|"numPr">, attr="@val") {
      for (const p of props) {
        const attrs = p[key];
        if (attrs && attrs[attr] !== undefined) return attrs[attr];
      }
      return undefined;
    }
    for (const [field,attr] of languageSlots) {
      const value = first("lang",attr);
      if (value !== undefined) add(field,value);
    }
    for (const field of ["ascii","hAnsi","eastAsia","cs"] as const) {
      const attr = "@"+field;
      const key = field === "cs" ? "@cstheme" : attr+"Theme";
      const f = props.find(p => p.rFonts?.[attr] || p.rFonts?.[key])?.rFonts;
      if (!f) continue;
      const resolved = themeFont(f[key],theme,first("lang","@eastAsia") ?? language);
      if (f[key] && !resolved) warn();
      add(field,resolved ?? f[attr]?.replace(/&apos;/gu,"'"));
    }
    for (const [key,field] of [["sz","fontSizePt"],["szCs","fontSizeCsPt"],["spacing","spacingTwips"]] as const) {
      const value = first(key);
      if (value !== undefined) add(field,/^-?\d+$/u.test(value) ? Number(value)/(key==="spacing" ? 1 : 2) : NaN);
    }
    const align = first("vertAlign");
    if (align !== undefined) add("verticalAlign",align);
    let struck = false;
    for (const p of props) {
      if (p.strike === undefined) continue;
      const enabled = p.strike === "" || !["0","false","off"].includes(p.strike["@val"] ?? "");
      if (local === p) { result.strike = enabled; break; }
      if (enabled) struck = !struck;
    }
    if (struck && result.strike === undefined) result.strike = true;
    return Object.keys(result).length ? result as ManuscriptTypography : undefined;
  }
  function characterFormatting(id:string|undefined, paragraphId?:string) {
    const properties:Properties[] = [];
    let bold = false, italic = false, underline: boolean | undefined;
    const seen = new Set<NamedStyle>();
    const enabled = (v:Attributes | "" | undefined) => v === "" ||
      (v !== undefined && !["0","false","off"].includes(v["@val"] ?? ""));
    function inherit(style:NamedStyle|undefined, source:ReadonlyMap<string|undefined,NamedStyle>) {
      while (style && style !== normal) {
        if (seen.has(style) || seen.size >= 48) { warn(); break; }
        seen.add(style);
        const props = style.rPr;
        if (props) properties.push(props);
        if (enabled(props?.b)) bold = !bold;
        if (enabled(props?.i)) italic = !italic;
        if (props?.u !== undefined) underline ??= props.u === "" || props.u["@val"] !== "none";
        const parent = style.basedOn?.["@val"];
        if (!parent) break;
        style = source.get(parent);
      }
    }
    if (id) inherit(characterStyles.get(id),characterStyles);
    // Only when a reviewed label cannot be represented by the document's plain title/caption.
    if (paragraphId) {
      const start = properties.length;
      const characterBold = bold;
      inherit(parents.get(paragraphId),parents);
      const role = nativeRoles.get(paragraphId);
      if (role === "title" || role === "caption") {
        // Style edits must still reach inherited runs. Keep only the slots the role cannot express.
        const style = settings.academicStyles?.[role];
        bold = characterBold;
        for (let i=start;i<properties.length;i++) {
          const props = {...properties[i]};
          if (style?.fontSizePt !== undefined) delete props.sz;
          if (props.rFonts) {
            const fonts = {...props.rFonts};
            if (style?.fontFamily) { delete fonts["@eastAsia"]; delete fonts["@eastAsiaTheme"]; }
            if (style?.latinFontFamily) for (const key of ["@ascii","@asciiTheme","@hAnsi","@hAnsiTheme"]) delete fonts[key];
            props.rFonts = fonts;
          }
          properties[i]=props;
        }
      }
    }
    return {bold, italic, underline, properties};
  }
  function paragraphAlignment(id:string) {
    let style = parents.get(id);
    for (let depth = 0; style && depth < 48; depth++) {
      const align = style.pPr?.jc?.["@val"];
      if (align) return align;
      const parent = style.basedOn?.["@val"];
      if (!parent) break;
      style = parents.get(parent);
    }
    return undefined;
  }
  // Resolve named styles once. Keep defaults and editable role styles inherited,
  // carrying only the additional layout that the destination style cannot express.
  const layouts = new Map<string,{format:ParagraphFormat; numId:string|undefined}>();
  function warnLayout() {
    if (!warnings.includes(wordLayoutFallbacks.paragraphs.en)) warnings.push(wordLayoutFallbacks.paragraphs.en);
  }
  function applyProperties(base:ParagraphFormat, p:Properties):ParagraphFormat {
    const format = {...base};
    const add = (change:ParagraphFormat) => {
      if (validParagraphFormat(change)) Object.assign(format,change);
      else warnLayout();
    };
    const integer = (value:string|undefined) => value && /^-?\d+$/u.test(value) ? Number(value) : NaN;
    const ind = p.ind;
    if (ind) {
      for (const [key,logical] of [["left","@start"],["right","@end"]] as const) {
        const value = ind[logical] ?? ind["@"+key];
        if (value !== undefined) add({[key]:integer(value)});
        if (ind[logical+"Chars"] !== undefined || ind["@"+key+"Chars"] !== undefined) warnLayout();
      }
      const hanging = ind["@hangingChars"] !== undefined || ind["@hanging"] !== undefined;
      const name = hanging ? "@hanging" : "@firstLine";
      const chars = ind[name+"Chars"];
      const raw = chars ?? ind[name];
      if (raw !== undefined) {
        const value = integer(raw) * (hanging ? -1 : 1);
        const change = chars !== undefined ? {firstLineChars:value} : {firstLine:value};
        if (validParagraphFormat(change)) {
          delete format.firstLine; delete format.firstLineChars;
          add(change);
        } else warnLayout();
      }
    }
    const s = p.spacing;
    if (s) {
      for (const key of ["before","after"] as const) {
        const raw = s["@"+key];
        if (raw !== undefined) add({[key]:integer(raw)});
        if (s["@"+key+"Lines"] !== undefined || ["1","on","true"].includes(s["@"+key+"Autospacing"] ?? "")) warnLayout();
      }
      const line = s["@line"] === undefined ? format.line : integer(s["@line"]);
      const rule = s["@lineRule"] ?? format.lineRule ?? "auto";
      if (line !== undefined && (rule==="auto" || rule==="exact" || rule==="atLeast")) add({line,lineRule:rule});
      else if (s["@lineRule"] !== undefined) warnLayout();
    }
    for (const key of ["keepNext","keepLines","pageBreakBefore","widowControl"] as const) {
      const value = p[key];
      if (value !== undefined) format[key] = value === "" || !["false","off","0"].includes(value["@val"] ?? "");
    }
    const stops = p.tabs?.tab;
    if (stops) {
      const merged = new Map(base.tabs?.map(tab=>[tab.pos,tab]));
      for (const stop of Array.isArray(stops) ? stops : [stops]) {
        const tab = {pos:integer(stop["@pos"]),align:stop["@val"],...(stop["@leader"] && {leader:stop["@leader"]})};
        const candidate = {tabs:[tab]};
        if (validParagraphFormat(candidate)) merged.set(tab.pos,candidate.tabs[0]!);
        else warnLayout();
      }
      add({tabs:[...merged.values()].sort((a,b)=>a.pos-b.pos)});
    }
    return format;
  }
  const effective = {...DEFAULT_MANUSCRIPT_PAGE_SETTINGS,...settings};
  function inheritedLayout(styleId:string,role:AcademicStyleRole) {
    const key = role+"/"+styleId;
    const cached = layouts.get(key);
    if (cached) return cached;
    const inheritance:NamedStyle[] = [];
    const visited = new Set<NamedStyle>();
    let current = styleId ? parents.get(styleId) : normal;
    while (current) {
      if (visited.has(current) || inheritance.length>=48) { warnLayout(); break; }
      visited.add(current);
      inheritance.unshift(current);
      const parent = current.basedOn?.["@val"];
      current = parent ? parents.get(parent) : undefined;
    }
    let result:ParagraphFormat = {};
    let numId:string|undefined;
    for (const style of [layers[0]!,...inheritance]) {
      if (style.pPr) result = applyProperties(result,style.pPr);
      numId=style.pPr?.numPr?.numId?.["@val"] ?? numId;
    }
    const defaults = resolveAcademicStyle(effective,role);
    if (result.before===defaults.paragraphSpacing.before) delete result.before;
    if (result.after===defaults.paragraphSpacing.after) delete result.after;
    if (result.lineRule==="auto" && result.line===Math.round(defaults.lineSpacing*240)) {
      delete result.line; delete result.lineRule;
    }
    if (result.firstLineChars===effective.firstLineIndentChars*100 && role==="body") delete result.firstLineChars;
    if (result.widowControl===(effective.widowControl ?? true)) delete result.widowControl;
    if (role==="quote") {
      if (result.left===420) delete result.left;
      if (result.right===420) delete result.right;
    }
    if (role.startsWith("heading") && result.keepNext) delete result.keepNext;
    const layout={format:result,numId};
    layouts.set(key,layout);
    return layout;
  }
  function paragraphLayout(xml:string,styleId:string,role:AcademicStyleRole) {
    const {format:inherited,numId} = inheritedLayout(styleId,role);
    const source = /<w:pPr\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:pPr>)/u.exec(xml)?.[1];
    let props:Properties | undefined;
    if (source && /<w:(?:spacing|ind|tabs|keepNext|keepLines|pageBreakBefore|widowControl|jc|numPr)\b/u.test(source)) {
      props = parser.parse("<w:pPr>"+source+"</w:pPr>").pPr as Properties;
    }
    // Word often links an outline list only through the heading style.
    // A direct numId of zero cancels inherited numbering for this paragraph.
    const numbering=props?.numPr?.numId?.["@val"] ?? numId;
    const local = props ? applyProperties(inherited,props) : {...inherited};
    // Keep the legacy on/off switch for an explicit zero in ordinary text.
    const noIndent = local.firstLine===0 && !role.startsWith("heading") && role!=="quote";
    if (noIndent) delete local.firstLine;
    if (legacy && local.firstLineChars === legacy && props?.ind?.["@firstLine"] !== undefined &&
        (role==="body" || role==="abstract" || role==="bibliography")) delete local.firstLineChars;
    const jc = props?.jc?.["@val"] ?? paragraphAlignment(styleId || normal?.["@styleId"] || "");
    const align = jc==="both" ? "justify" : jc==="left" || jc==="center" || jc==="right" ? jc : undefined;
    if (jc && !align) warnLayout();
    return {noIndent,numbering,align:align as ManuscriptTextAlign|undefined,
      ...(Object.keys(local).length && {paragraphFormat:local})};
  }
  const tables = named.filter(s=>s["@type"]==="table" && ["1","true","on"].includes(s["@default"] ?? ""));
  const table = tables[0];
  const simple = tables.length<=1 && table?.basedOn===undefined && table?.tblStylePr===undefined;
  const tableDefaults:TableDefaults = {
    plainBorders:simple && table?.tblPr?.tblBorders===undefined && table?.tcPr?.tcBorders===undefined,
    ...(simple && !table?.tcPr?.tcMar && table?.tblPr?.tblCellMar && {margins:table.tblPr.tblCellMar}),
    ...(simple && !table?.pPr?.spacing && !lineBased && isParagraphSpacing(spacing) &&
      (paragraph["@before"]!==undefined || paragraph["@after"]!==undefined) &&
      ["@before","@after"].every(k=>paragraph[k]===undefined || numberAttribute(paragraph[k])!==undefined) && {spacing}),
  };
  return {settings, titleCount, nativeRoles, paragraphLayout, paragraphAlignment, normalId:normal?.["@styleId"], characterPosition, characterFormatting, readTypography, tableDefaults};
}
