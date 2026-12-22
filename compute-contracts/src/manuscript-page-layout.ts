import type { ManuscriptPageSettings } from "./manuscript-types.js";

/** OOXML stores paper and margins in twentieths of a point. */
export type PaperSize = "A4" | "Letter" | {width: number; height: number};
export type PageMargins = {top:number; right:number; bottom:number; left:number; header:number; footer:number; gutter:number};
export type ParagraphSpacing = {before: number; after: number}; // twentieths of a point
export const runningLineKeys = ["header","footer","firstHeader","firstFooter","evenHeader","evenFooter"] as const;
export const noteNumberFormats = ["decimal","lowerRoman","upperRoman"] as const;
export type NoteNumberFormat = typeof noteNumberFormats[number];
type NoteKind = "footnote" | "endnote" | undefined;
function noteFormat(kind: NoteKind, settings: ManuscriptPageSettings) {
  return kind === "endnote" ? settings.endnoteNumberFormat : settings.footnoteNumberFormat;
}
export function noteListStyle(kind: NoteKind, settings: ManuscriptPageSettings) {
  const format = noteFormat(kind,settings);
  return format === "lowerRoman" ? "lower-roman" : format === "upperRoman" ? "upper-roman" : "decimal";
}
export function formatNoteNumber(value: number, kind: NoteKind, settings: ManuscriptPageSettings): string {
  return formatRunningNumber(value, noteFormat(kind,settings));
}
export function isNoteNumberFormat(value: unknown): value is NoteNumberFormat {
  return noteNumberFormats.some(format => format === value);
}
export const runningNumberFormats = ["decimal","lowerRoman","upperRoman","lowerLetter","upperLetter"] as const;
export type RunningLineKey = typeof runningLineKeys[number];
export type RunningLineFormat = {
  fontSizePt?:number;
  color?:string;
  bottomBorder?:{widthEighths:number;spacePt:number;color:string};
};
const rgb=(value:unknown)=>typeof value==="string" && /^#[0-9a-f]{6}$/iu.test(value);
export function isRunningLineFormat(value:unknown):value is RunningLineFormat {
  if (!onlyKeys(value,["fontSizePt","color","bottomBorder"])) return false;
  const {fontSizePt,color,bottomBorder:b}=value as RunningLineFormat;
  return (fontSizePt===undefined || (typeof fontSizePt==="number" && Number.isInteger(fontSizePt*2) && fontSizePt>=4 && fontSizePt<=72)) &&
    (color===undefined || rgb(color)) &&
    (b===undefined || (onlyKeys(b,["widthEighths","spacePt","color"]) &&
      Number.isInteger(b.widthEighths) && b.widthEighths>=2 && b.widthEighths<=96 &&
      Number.isInteger(b.spacePt) && b.spacePt>=0 && b.spacePt<=31 && rgb(b.color)));
}
export type RunningLine = {
  format?:RunningLineFormat;
  align: "left" | "center" | "right";
  parts: (string | {field:"page" | "pages"})[];
};
export type RunningContent = Partial<Record<RunningLineKey, RunningLine>> & {
  start?: number;
  numberFormat?: typeof runningNumberFormats[number];
};

export function isRunningContent(value: unknown): value is RunningContent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const [key, item] of Object.entries(value)) {
    if (key === "start") {
      if (!Number.isInteger(item) || item < 0 || item > 32767) return false;
    } else if (key === "numberFormat") {
      if (!runningNumberFormats.includes(item)) return false;
    } else {
      if (!runningLineKeys.includes(key as RunningLineKey) || !item || typeof item !== "object" ||
        !onlyKeys(item,["align","parts","format"]) || (item.format!==undefined && !isRunningLineFormat(item.format)) || !Object.hasOwn(item,"parts") || !Object.hasOwn(item,"align") ||
        !["left","center","right"].includes(item.align) || !Array.isArray(item.parts) || item.parts.length > 32) return false;
      let length = 0;
      for (const part of item.parts) {
        if (typeof part === "string") {
          length += part.length;
          if (length > 512 || /[\p{Cc}\p{Cs}\u2028\u2029\ufffe\uffff]/u.test(part)) return false;
        } else if (!part || typeof part !== "object" || Array.isArray(part) ||
          Object.keys(part).length !== 1 || !Object.hasOwn(part,"field") ||
          (part.field !== "page" && part.field !== "pages")) return false;
      }
    }
  }
  return true;
}

/** Replacing text or alignment preserves the line's explicit formatting.
 * A supplied format replaces all overrides, including an explicit empty reset. */
export function mergeRunningContent(base:RunningContent|undefined,patch:RunningContent) {
  const next={...base,...patch};
  for (const key of runningLineKeys) {
    const line=patch[key], prior=base?.[key]?.format;
    if (line && prior && line.format===undefined) next[key]={...line,format:prior};
  }
  return next;
}

/** An absent line inherits a default. An explicitly empty line stays blank. */
export function resolveRunningLine(content: RunningContent, key: RunningLineKey, title: string): RunningLine {
  if (content[key]) return content[key];
  const header = key.toLowerCase().endsWith("header");
  if (key.startsWith("first")) return {align:header ? "right" : "center",parts:[]};
  if (header) return content.header ?? {align:"right",parts:[title.trim()]};
  return content.footer ?? {align:"center",parts:[{field:"page"}," / ",{field:"pages"}]};
}

/** Preview only. Word and Writer paginate using native fields. */
export function formatRunningNumber(value:number, format?:RunningContent["numberFormat"]):string {
  if (!format || format === "decimal" || !Number.isSafeInteger(value) || value <= 0 || value > 32767) return String(value);
  let label = "";
  if (format === "lowerLetter" || format === "upperLetter") {
    for (let n = value; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  } else {
    for (const [size, symbol] of [[1000,"M"],[900,"CM"],[500,"D"],[400,"CD"],[100,"C"],[90,"XC"],[50,"L"],[40,"XL"],[10,"X"],[9,"IX"],[5,"V"],[4,"IV"],[1,"I"]] as const) {
      label += symbol.repeat(Math.floor(value / size));
      value %= size;
    }
  }
  return format.startsWith("lower") ? label.toLowerCase() : label;
}

export type RunningElements = {header: boolean; footer: boolean; differentFirstPage: boolean};
export const standardRunningElements: RunningElements = {header:true, footer:true, differentFirstPage:true};
export function isRunningElements(value: unknown): value is RunningElements {
  return typeof value === "object" && value !== null && "header" in value && typeof value.header === "boolean" &&
    "footer" in value && typeof value.footer === "boolean" && "differentFirstPage" in value && typeof value.differentFirstPage === "boolean";
}
// Word can merge two adjacent tables. Only this exact empty separator is generated by our exporter.
export const wordTableSeparator = '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="1" w:lineRule="exact"/></w:pPr></w:p>';
export const standardParagraphSpacing: ParagraphSpacing = {before: 0, after: 80};

export const wordLayoutFallbacks = {
  rowPagination: {
    en: "Word styles contain row pagination settings. Check rows without a direct page-break setting against the original.",
    zh: "原稿的表格样式包含跨页断行设置，请对照原稿核对未单独设置的表格行。",
  },
  noteNumbers: {
    en: "Custom or section-specific note numbering was simplified. Check note numbers and cross-references against the original.",
    zh: "部分自定义或分节注释编号已简化，请对照原件核对注号与交叉引用。",
  },
  running: {
    en: "Some header or footer text, fields or formatting could not be preserved. Check the page numbers and running text against the original.",
    zh: "部分页眉页脚文字、域或格式未完整保留，请对照原件核对页码和内容。",
  },
  sections: {
    en: "Some section settings are unsupported. Check the paper layout, writing direction and column widths against the original.",
    zh: "部分分节设置未能完整保留，请对照原件检查页面布局、文字方向和栏宽。",
  },
  paragraphs: {
    en: "Some paragraph properties or tab stops could not be fully preserved. Check indent, spacing and pagination against the original.",
    zh: "部分段落属性或制表位无法完整保留，请对照原件检查缩进、间距和分页。",
  },
  grid: {
    en: "The Word character grid or line alignment could not be fully preserved. Check line and page breaks.",
    zh: "文档字符网格或行对齐设置未能完整保留，请核对换行和分页。",
  },
  images: {
    en: "Some pictures or drawings could not be imported. Check the original for missing or cropped images.",
    zh: "部分图片或绘图未能导入，请核对原稿中的图片及裁剪区域。",
  },
  researchSources: {
    en: "Research table cells were protected on import. Verify their status and reconnect project evidence from the original notes.",
    zh: "已保护导入的研究表格。请根据注释核对各格的判断，并重新关联课题中的证据卡。",
  },
  croppedPictures: {
    en: "Only the visible part of cropped pictures was imported. Keep the original Word file to adjust the crop later.",
    zh: "裁剪图片仅保留可见部分。如需重新裁剪，请保留 Word 原稿。",
  },
  figureLayout: {
    en: "Pictures in text or floating on the page were placed in separate paragraphs. Check the layout against the original.",
    zh: "段内混排或浮动的图片已改为独立图段，请对照原稿核对版式。",
  },
  languages: {
    en: "Word default languages or separate high ANSI and complex-script fonts may differ. Check multilingual passages.",
    zh: "默认语言、西文字体或复杂文字字体可能有变化，请核对多语段落。",
  },
  noteFonts: {
    en: "Local fonts, languages or strikethrough in note text may differ. Check footnotes and endnotes.",
    zh: "请核对脚注和尾注中单独设置的字体、语言及删除线。",
  },
  reviewParagraphs: {
    en: "Titles or captions with review marks are separate styled paragraphs. Move these captions with their figures or tables.",
    zh: "带审阅标记的题名和题注保留为独立样式段落。移动图表时，请一并移动相应题注。",
  },
  paragraphRevisions: {
    en: "Some paragraph changes could not be reconstructed. This copy may have different paragraph breaks. Review the original in Word before editing.",
    zh: "部分分段修订无法还原。导入副本的分段可能与原件不同。请先在 Word 中核对原件。",
  },
  partialRevisions: {
    en: "Only some Word revisions were imported. Check the original for missing changes to formatting, text, tables or notes.",
    zh: "仅保留了部分 Word 修订。请对照原件核查格式、正文、表格和注释的修订记录。",
  },
  revisions: {
    en: "This copy uses revised text without Word revision history. Check paragraph breaks, tables and notes against the original before sharing.",
    zh: "导入副本按修订后的文字显示，不保留 Word 修订记录。分享前请对照原件检查分段、表格和注释。",
  },
  comments: {
    en: "Word review comments (word/comments.xml) were not imported.",
    zh: "Word 审阅批注未导入，请在原件中查看。",
  },
  partialComments: {
    en: "Some Word comment threads could not be imported. Check the original document before sharing.",
    zh: "部分 Word 批注及其回复未能导入，分享前请对照原件核查。",
  },
  symbols: {
    en: "Unrecognized Word symbols are marked with �. Compare them with the original before publishing.",
    zh: "未能识别的 Word 符号已标为 �，请对照原稿核实。",
  },
  lists: {
    en: "Complex Word lists were simplified. Check levels, numbering styles and starting numbers.",
    zh: "复杂列表已简化，请核对层级、编号格式和起始编号。",
  },
  headingNumbers: {
    en: "Numbered headings retain their outline levels. Automatic heading numbers are not retained. Check the headings and table of contents against the original.",
    zh: "已保留标题层级，未保留标题的自动编号。请对照原稿核对标题和目录。",
  },
  bookmarks: {
    en: "Some Word bookmarks could not be preserved. Check the original before following or editing references.",
    zh: "部分 Word 书签未能保留。请对照原稿核对引用位置。",
  },
  fields: {
    en: "Unsupported Word fields, including custom tables of contents or citation fields, were converted to static text. Check them against the original.",
    zh: "未支持的动态域（如自定义目录或引文域）已转成静态文字，请与原件核对。",
  },
  paper: {
    en: "This Word file does not specify a paper size. The manuscript uses A4. Check pagination against the original.",
    zh: "原 Word 文件未指定纸张大小。文稿采用 A4，请与原件核对分页。",
  },
  styles: {
    en: "This Word file has no styles part. The manuscript uses its default body typography and paragraph spacing.",
    zh: "原 Word 文件未提供样式表。文稿采用默认正文字体及段落间距。",
  },
} as const;

export function isParagraphSpacing(value: unknown): value is ParagraphSpacing {
  return typeof value === "object" && value !== null && "before" in value && "after" in value
    && measure(value.before, 0) && measure(value.after, 0);
}

/** The editor used to save CSS fallback lists. A Word font slot takes one face name. */
export function fontFace(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.split(",")[0]?.trim().replace(/^['"]|['"]$/gu, "");
  return name && name.length <= 64 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'()-]*$/u.test(name) ? name : undefined;
}
export const standardPaper = {A4: {width:11906, height:16838}, Letter: {width:12240, height:15840}} as const;
export const standardMargins: PageMargins = {top:1440, right:1800, bottom:1440, left:1800, header:851, footer:992, gutter:0};

const measure = (v:unknown, min:number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= 31680;

export function isPaperSize(value:unknown): value is PaperSize {
  return value === "A4" || value === "Letter" || (typeof value === "object" && value !== null &&
    "width" in value && "height" in value && measure(value.width, 1) && measure(value.height, 1));
}

export function dimensions(size:PaperSize) {
  return typeof size === "string" ? standardPaper[size] : size;
}

export function paperSize(width:number, height:number): PaperSize {
  for (const key of ["A4", "Letter"] as const) {
    if (width === standardPaper[key].width && height === standardPaper[key].height) return key;
  }
  return {width, height};
}

export function isPageMargins(value:unknown, size:PaperSize): value is PageMargins {
  if (!value || typeof value !== "object") return false;
  const m = value as PageMargins;
  const {width,height} = dimensions(size);
  return Object.keys(standardMargins).every(key => measure(m[key as keyof PageMargins], 0))
    && m.left + m.right + m.gutter < width && m.top + m.bottom < height && m.header < height && m.footer < height;
}

export type PageColumns = {
  count:number; space:number; separator:boolean;
  /** Word stores each width and following gap in twips. The last gap does not occupy page space. */
  custom?: readonly {width:number; space:number}[];
};
export const standardColumns: PageColumns = {count:1, space:720, separator:false};
export const sectionKinds = ["nextPage","continuous","evenPage","oddPage","nextColumn"] as const;
export function isLineGridPitch(value:unknown):value is number { return measure(value,0); }
export type SectionSettings = {
  /** Preserve a standalone Word section paragraph without adding editable body text. */
  separateMark?: true;
  lineGridPitch?: number;
  kind: typeof sectionKinds[number];
  pageSize?: PaperSize;
  margins?: PageMargins;
  columns?: PageColumns;
  runningElements?: RunningElements;
  runningContent?: RunningContent;
};

function onlyKeys(value:unknown, keys:string[]):boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}

export function isPageColumns(value:unknown): value is PageColumns {
  const c = value as PageColumns;
  return onlyKeys(value,["count","space","separator","custom"]) && measure(c.count,1) && c.count <= 45 &&
    measure(c.space,0) && typeof c.separator === "boolean" &&
    (c.custom === undefined || (Array.isArray(c.custom) && c.custom.length === c.count &&
      Array.from(c.custom).every(col => onlyKeys(col,["width","space"]) && measure(col.width,1) && measure(col.space,0))));
}

// A section may inherit its paper and margins independently. Check the
// combined geometry only after resolving it against the preceding section.
export function isSectionSettings(value:unknown): value is SectionSettings {
  const s = value as SectionSettings;
  return onlyKeys(value,["kind","separateMark","pageSize","margins","lineGridPitch","columns","runningElements","runningContent"]) &&
    (s.separateMark === undefined || s.separateMark === true) && sectionKinds.includes(s.kind) && (s.lineGridPitch === undefined || isLineGridPitch(s.lineGridPitch)) &&
    (s.pageSize === undefined || (isPaperSize(s.pageSize) &&
      (typeof s.pageSize === "string" || onlyKeys(s.pageSize,["width","height"])))) &&
    (s.margins === undefined || (onlyKeys(s.margins,Object.keys(standardMargins)) &&
      isPageMargins(s.margins, s.pageSize ?? {width:31680,height:31680}))) &&
    (s.columns === undefined || isPageColumns(s.columns)) &&
    (s.runningElements === undefined || (onlyKeys(s.runningElements,Object.keys(standardRunningElements)) && isRunningElements(s.runningElements))) &&
    (s.runningContent === undefined || isRunningContent(s.runningContent));
}

/** A linked line inherits as a whole. A separate part has its own formatting. */
export function sectionRunningContent(previous:RunningContent|undefined, overrides:RunningContent|undefined) {
  const {start:_start,...linked}=previous ?? {};
  return {...linked,...overrides};
}

export function resolveSectionSettings(previous:ManuscriptPageSettings, section:SectionSettings):ManuscriptPageSettings {
  if (!isSectionSettings(section)) throw new Error("Invalid section settings");
  const runningContent = sectionRunningContent(previous.runningContent,section.runningContent);
  const {runningContent: _previousContent, ...base} = previous;
  const result = {
    ...base,
    ...(section.pageSize && {pageSize:section.pageSize}),
    ...(section.margins && {margins:section.margins}),
    ...(section.lineGridPitch !== undefined && {lineGridPitch:section.lineGridPitch}),
    ...(section.columns && {columns:section.columns}),
    ...(section.runningElements && {runningElements:section.runningElements}),
    ...(Object.keys(runningContent).length && {runningContent}),
  };
  pageGeometry(result);
  return result;
}

export function pageGeometry(settings:{pageSize:PaperSize; margins?:PageMargins; columns?:PageColumns; lineGridPitch?:number}) {
  if (!isPaperSize(settings.pageSize)) throw new Error("Invalid paper dimensions");
  const margins = settings.margins ?? standardMargins;
  if (!isPageMargins(margins, settings.pageSize)) throw new Error("Invalid page margins");
  const sheet = dimensions(settings.pageSize);
  if (settings.lineGridPitch !== undefined && (!isLineGridPitch(settings.lineGridPitch) ||
    settings.lineGridPitch > sheet.height - margins.top - margins.bottom)) throw new Error("Invalid document line grid");
  const columns = settings.columns ?? standardColumns;
  if (!isPageColumns(columns)) throw new Error("Invalid column spacing");
  const required = columns.custom
    ? columns.custom.reduce((sum,col,i) => sum + col.width + (i < columns.count - 1 ? col.space : 0), 0)
    : columns.count + columns.space * (columns.count - 1);
  const available = sheet.width - margins.left - margins.right - margins.gutter;
  if (required > available) throw new Error("Invalid column spacing");
  return {sheet, margins, columnRemainder:columns.custom ? available - required : 0};
}
