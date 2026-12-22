import { printCaption, refreshCaptionNumbers } from "./manuscript-caption.js";
import {printHeadingIds} from "./manuscript-ooxml-toc.js";
import {manuscriptSections} from "./manuscript-ooxml-export.js";
import {formatNoteNumber,isRunningContent,resolveRunningLine,type RunningContent,type RunningLineKey,type RunningElements,
  fontFace, isParagraphSpacing, pageGeometry, standardParagraphSpacing, standardRunningElements} from "./manuscript-page-layout.js";
import { footnoteLayoutText, validFootnoteLayout, validNoteFormat, noteLabelParts,
  type ManuscriptFootnoteBlock, type ManuscriptTableFormat, type ManuscriptNoteFormat } from "./manuscript-footnote-layout.js";
import {
  DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
  printCaptionLinks, validManuscriptFigure, manuscriptHeadingNumbers, manuscriptTocEntries, manuscriptNoteTargets, validManuscriptTableGrid, validParagraphFormat, paragraphFormatCss,
  showManuscriptTitle, academicStyleRoles, validAcademicStyles, resolveAcademicStyle, type AcademicStyleRole, type ManuscriptPageSettings,
  forEachTypographyRange, validTypography, typographyCss, type ManuscriptTypography,
  type DocxImportFidelityReport,
  type ManuscriptBlockNode,
  type ManuscriptDocumentV1,
  type ManuscriptExportMetrics,
  type ManuscriptInlineNode,
} from "./manuscript-types.js";

export * from "./manuscript-types.js";
export { wordLayoutFallbacks } from "./manuscript-page-layout.js";
export * from "./manuscript-zip.js";
export * from "./manuscript-ooxml-import.js";
export {OOXML_EXPORT_ENGINE_VERSION, type ExportDocxOptions, exportManuscriptToDocx, exportManuscriptForWriterPdf} from "./manuscript-ooxml-export.js";

export const HTML_PRINT_ENGINE_VERSION = "academiccloud-print-html-v2" as const;

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function countInlines(nodes: readonly ManuscriptInlineNode[], acc: { chars: number; footnotes: number }): void {
  for (const node of nodes) {
    if (node.type === "footnote") {
      if (!node.referenceTo) acc.footnotes += 1;
    } else {
      acc.chars += node.text.length;
    }
  }
}

export function summarizeManuscriptMetrics(document: ManuscriptDocumentV1): ManuscriptExportMetrics {
  const acc = { chars: 0, footnotes: 0 };
  let headingCount = 0;
  let tableCount = 0;
  for (const block of document.blocks) {
    if (block.type === "heading") {
      headingCount += 1;
      countInlines(block.children, acc);
    } else if (block.type === "paragraph" || block.type === "blockquote") {
      countInlines(block.children, acc);
    } else if (block.type === "list") {
      for (const item of block.items) countInlines(item, acc);
    } else if (block.type === "figure") {
      acc.chars+=block.caption.length;
    } else if (block.type === "table") {
      tableCount += 1;
      if (block.caption) acc.chars += block.caption.length;
      for (const row of block.rows) {
        for (const cell of row) {
          if (typeof cell === "string") acc.chars += cell.length;
          else countInlines(cell,acc);
        }
      }
    }
  }
  return {
    characterCount: acc.chars,
    blockCount: document.blocks.length,
    headingCount,
    tableCount,
    footnoteCount: acc.footnotes,
  };
}

type PrintFootnote = { paragraphStyle?: "body"; num:number; text:string; noteFormat?:ManuscriptNoteFormat; layout?: readonly ManuscriptFootnoteBlock[] };
function cellStyle(format:ManuscriptTableFormat|undefined, row:number, col:number, table?:Extract<ManuscriptBlockNode,{type:"table"}>) {
  if (!format) return "";
  const {margins,spacing,fontSizePt,borderless,rules} = format;
  const line=(width:number)=>width ? width/8+"pt solid currentColor" : "none";
  const borders=rules && table && [
    "background:transparent",
    "border-top:"+line(row===0 ? rules.top : 0),
    "border-bottom:"+line(row===table.rows.length-1 ? rules.bottom : row===0 ? rules.header : rules.insideH),
    "border-left:"+line(col===0 ? rules.sides : 0),
    "border-right:"+line(col===table.rows[row]!.length-1 ? rules.sides : rules.insideV),
  ].join(";");
  const align = format.alignments?.[row]?.[col];
  const css = [
    align && "text-align:"+(align==="both" ? "justify" : align),
    fontSizePt && "font-size:"+fontSizePt+"pt",
    spacing?.line && "line-height:"+spacing.line/240,
    borders, borderless && "border:none",
    margins && "padding:"+[margins.top,margins.right,margins.bottom,margins.left].map(n=>n/20+"pt").join(" "),
  ].filter(Boolean);
  return css.length ? ` style="${css.join(";")}"` : "";
}
function noteStyle(format?:ManuscriptNoteFormat) {
  if (!format) return "";
  if (!validNoteFormat(format)) throw new Error("invalid_note_format");
  const {fontSizePt,spacing} = format;
  const css = [fontSizePt && "font-size:"+fontSizePt+"pt",spacing && `margin:${spacing.before/20}pt 0 ${spacing.after/20}pt`].filter(Boolean);
  return css.length ? ` style="${css.join(";")}"` : "";
}
type PrintNotes = {captionLinks:ReadonlyMap<string,string>; settings:ManuscriptDocumentV1["pageSettings"]; footnote: PrintFootnote[]; endnote: PrintFootnote[]; numbers:Map<string, number>};
function renderGrid(widths?: readonly number[]) {
  const total = widths?.reduce((sum, width) => sum + width, 0) ?? 0;
  return widths ? "<colgroup>" + widths.map(width => `<col style="width:${100 * width / total}%">`).join("") + "</colgroup>" : "";
}
function renderNote(note: PrintFootnote, prefix: string) {
  const lines = (text: string) => escapeHtml(text).replace(/\r\n?|\n/gu, "<br/>");
  if (!note.layout) return lines(note.text);
  if (!validFootnoteLayout(note.layout) || footnoteLayoutText(note.layout) !== note.text) throw new Error("invalid_note_layout");
  return note.layout.map(block => {
    let index = 0;
    const paragraph = (text:string) => "<p>" + noteLabelParts(text,block,index++).map(({text,link}) =>
      link ? `<sup><a id="${prefix}-${link.id}" href="#${prefix}-${link.target}">${lines(text)}</a></sup>` : lines(text)).join("") + "</p>";
    if (block.type === "paragraph") return paragraph(block.text);
    const grid = renderGrid(block.columnWidthsTwips);
    const rows = block.rows.map((row, r) => "<tr>" + row.map((cell, c) => {
      const span = block.columnSpans?.[r]?.[c] ?? 1;
      const start = `<td${span>1 ? ` colspan="${span}"` : ""}${cellStyle(block.tableFormat,r,c)}>`;
      return start + cell.map(paragraph).join("") + "</td>";
    }).join("") + "</tr>");
    return `<table${block.tableFormat?.borderless ? ' style="border:none"' : ""}>${grid}<tbody>${rows.join("")}</tbody></table>`;
  }).join("");
}
function styledText(text:string, t:ManuscriptTypography) {
  if (!validTypography(t)) throw new Error("invalid_typography");
  // HTML has one language and font stack per span. Do not split combining sequences.
  const parts:string[] = [];
  forEachTypographyRange(text,t,(start,end,current) => {
    const lang = (current==="eastAsia" ? t.langEastAsia : current==="cs" ? t.langBidi : undefined) ?? t.lang;
    const face = t[current] ?? (current==="ascii" ? t.hAnsi : current==="hAnsi" ? t.ascii : undefined);
    const {fontSizeCsPt,...normal} = t;
    const css = typographyCss({...normal,...(face && {ascii:face}),
      ...(current==="cs" && fontSizeCsPt && {fontSizePt:fontSizeCsPt})});
    const attrs = (lang ? ' lang="'+escapeHtml(lang)+'"' : "") + (css ? ' style="'+escapeHtml(css)+'"' : "");
    parts.push("<span"+attrs+">"+escapeHtml(text.slice(start,end)).replace(/\n/gu,"<br/>")+"</span>");
  });
  return parts.join("");
}
function renderInlines(nodes: readonly ManuscriptInlineNode[], notes: PrintNotes): string {
  return nodes
    .map((n,index) => {
      if (n.type === "footnote") {
        const kind = n.placement ?? "footnote";
        const prefix = kind === "endnote" ? "en" : "fn";
        if (n.referenceTo) {
          const target = notes.numbers.get(n.referenceTo);
          if (!target) throw new Error("invalid_note_reference");
          const label = n.lockedReferenceText ?? formatNoteNumber(target, kind, notes.settings);
          return `<sup class="fn-ref"><a href="#${prefix}-${target}">[${escapeHtml(label)}]</a></sup>`;
        }
        const num = notes[kind].length + 1;
        notes.numbers.set(n.id,num);
        notes[kind].push({ num, ...n });
        const position = n.markers?.reference ?? "superscript";
        const label = formatNoteNumber(num, kind, notes.settings);
        const tag = position === "superscript" ? "sup" : position === "subscript" ? "sub" : "span";
        return `<${tag} class="fn-ref"><a href="#${prefix}-${num}" id="${prefix}ref-${num}">${n.markers ? label : `[${label}]`}</a></${tag}>`;
      }
      let inner = n.typography ? styledText(n.text,n.typography) : escapeHtml(n.text).replace(/\n/gu, "<br/>");
      if (n.bold === false) inner = '<span style="font-weight:400">'+inner+'</span>';
      if (n.bold) inner = `<strong>${inner}</strong>`;
      if (n.italic) inner = `<em>${inner}</em>`;
      if (n.underline) inner = `<u>${inner}</u>`;
      if (n.captionReference?.hyperlink) {
        const target=notes.captionLinks.get(n.captionReference.bookmark.toLowerCase());
        if (!target) throw new Error("invalid_caption_reference");
        inner='<a style="color:inherit" href="#'+target+'">'+inner+'</a>';
      } else if (n.href && /^https?:\/\//iu.test(n.href)) {
        inner = `<a href="${escapeHtml(n.href)}" rel="noopener noreferrer">${inner}</a>`;
      }
      const name=n.textBookmark ?? n.captionSequence?.captionBookmark;
      const id=name && notes.captionLinks.get(name.toLowerCase());
      const prior=nodes[index-1];
      if (id && !(prior?.type==="text" && prior.textBookmark===name)) inner='<span id="'+id+'">'+inner+'</span>';
      return inner;
    })
    .join("");
}

function paragraphAttr(block:Extract<ManuscriptBlockNode,{type:"heading"|"paragraph"|"blockquote"}>):string {
  const {align,paragraphFormat:f} = block;
  if (f!==undefined && !validParagraphFormat(f)) throw new Error("invalid_paragraph_format");
  const css:Record<string,string> = f ? paragraphFormatCss(f) : {};
  if (align==="center" || align==="right" || align==="justify" || (align==="left" && (f || block.type==="blockquote" || (block.type==="paragraph" && block.styleRole)))) {
    css.textAlign = align;
  }
  if (block.children.some(run=>run.type==="text" && run.text.includes("\t"))) {
    css.whiteSpace = "pre-wrap";
    // CSS supports repeated tab widths, not independent Word stops or leaders.
    const first = f?.tabs?.find(tab=>tab.align==="left" && tab.pos>0);
    css.tabSize ??= (first ? first.pos/20 : 21)+"pt";
  }
  const style = Object.entries(css).map(([key,value])=>key.replace(/[A-Z]/gu,c=>"-"+c.toLowerCase())+":"+value).join(";");
  return style ? ' style="'+escapeHtml(style)+'"' : "";
}

function academicCss(settings:ManuscriptPageSettings) {
  const styles = settings.academicStyles;
  if (styles === undefined) return "";
  if (!validAcademicStyles(styles)) throw new Error("invalid_academic_styles");
  const selectors:Record<AcademicStyleRole,string> = {
    title:'h1.doc-title, body > p[data-role="title"]',
    body:"body > p.indent:not([data-role]), body > p.no-indent:not([data-role]), .footnotes li.body-style",
    heading1:"body > h2, .bibliography h2",heading2:"body > h3",heading3:"body > h4",
    quote:"body > blockquote",table:"body > table :is(td,th)",caption:'body > table caption,figure figcaption,body > p[data-role="caption"]',
    abstract:'p[data-role="abstract"]',bibliography:'p[data-role="bibliography"], .bibliography li',
    footnote:'.footnotes li[id^="fn-"]:not(.body-style)',endnote:'.footnotes li[id^="en-"]:not(.body-style)',
  };
  return academicStyleRoles.map(role => {
    if (!styles[role]) return "";
    const {fontFamily,latinFontFamily,fontSizePt,lineSpacing,paragraphSpacing} = resolveAcademicStyle(settings,role);
    const font = 'font-family:"'+latinFontFamily+'","'+fontFamily+'",serif;font-size:'+fontSizePt+'pt;line-height:'+lineSpacing+';';
    const space = 'margin-block:'+paragraphSpacing.before/20+'pt '+paragraphSpacing.after/20+'pt;';
    const weight = styles[role]?.bold === undefined ? "" : styles[role]?.bold ? "font-weight:700;" : "font-weight:400;";
    const color = styles[role]?.color ? "color:"+styles[role].color+";" : "";
    return selectors[role]+'{'+font+weight+color+(role==="table" ? "" : space)+'}';
  }).join("\n");
}

function captionAnchor(id:string,content:string) {
  return '<span id="'+id+'">'+content+'</span>';
}

function renderBlock(block: ManuscriptBlockNode, notes: PrintNotes, settings:ManuscriptPageSettings, blocks:readonly ManuscriptBlockNode[],targets:Map<string,string>,headingNumber?:string): string {
  switch (block.type) {
    case "figure": {
      if (!validManuscriptFigure(block)) throw new RangeError("invalid_manuscript_figure");
      const style="width:"+block.widthTwips/20+"pt;max-width:100%;height:auto;aspect-ratio:"+block.widthTwips+"/"+block.heightTwips;
      return '<figure style="margin:0;text-align:'+block.align+';break-inside:avoid"><img style="'+style+'" alt="'+escapeHtml(block.alt)+'" src="'+block.src+'">'+
        (block.caption ? "<figcaption>"+printCaption(block.caption,block.captionNumber,notes.captionLinks,escapeHtml,captionAnchor)+"</figcaption>" : "")+"</figure>";
    }
    case "toc":
      // The HTML fallback has no pagination service. Never insert guessed page numbers.
      return '<nav role="doc-toc">'+manuscriptTocEntries(blocks,block).map(item=>{
        const label=escapeHtml(item.text);
        const text = block.hyperlinks ? '<a href="#'+targets.get(item.id)+'">'+label+'</a>' : label;
        return '<div style="margin-left:'+(item.level-block.minLevel)*1.5+'em">'+text+'</div>';
      }).join("")+'</nav>';
    case "heading":
      return `<h${block.level + 1}${targets.has(block.id) ? ' id="'+targets.get(block.id)+'"' : ""}${paragraphAttr(block)}>${headingNumber ? escapeHtml(headingNumber)+" " : ""}${renderInlines(block.children, notes)}</h${block.level + 1}>`;
    case "paragraph": {
      const cls = block.firstLineIndent === false ? "no-indent" : "indent";
      const role = block.styleRole ? ' data-role="'+escapeHtml(block.styleRole)+'"' : "";
      return `<p class="${cls}"${role}${paragraphAttr(block)}>${renderInlines(block.children, notes)}</p>`;
    }
    case "blockquote":
      return `<blockquote${paragraphAttr(block)}>${renderInlines(block.children, notes)}</blockquote>`;
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      const items = block.items.map((item) => `<li>${renderInlines(item, notes)}</li>`).join("");
      return `<${tag}>${items}</${tag}>`;
    }
    case "table": {
      const caption = block.caption ? `<caption>${printCaption(block.caption,block.captionNumber,notes.captionLinks,escapeHtml,captionAnchor)}</caption>` : "";
      if (!validManuscriptTableGrid(block)) throw new Error("invalid_table_grid");
      const rows = block.rows.map((row, r) => {
        const tag = block.headerRow && r === 0 ? "th" : "td";
        const keep = block.tableFormat?.cantSplitRows?.[r];
        const tr = keep===null || keep===false ? '<tr style="break-inside:auto;page-break-inside:auto">' : "<tr>";
        return tr + row.map((cell,c) => {
          const span = block.columnSpans?.[r]?.[c] ?? 1;
          const attr = span > 1 ? ` colspan="${span}"` : "";
          const text = typeof cell === "string" ? escapeHtml(cell).replace(/\n/gu,"<br/>") : renderInlines(cell,notes);
          const spacing = settings.academicStyles?.table && (block.tableFormat?.spacing ?? resolveAcademicStyle(settings,"table").paragraphSpacing);
          const content = spacing ? `<div style="margin-block:${spacing.before/20}pt ${spacing.after/20}pt">${text}</div>` : text;
          return `<${tag}${attr}${cellStyle(block.tableFormat,r,c,block)}>${content}</${tag}>`;
        }).join("") + "</tr>";
      });
      const head = block.headerRow && rows.length ? `<thead>${rows.shift()}</thead>` : "";
      return `<table${block.tableFormat?.borderless || block.tableFormat?.rules ? ' style="border:none"' : ""}>${caption}${renderGrid(block.columnWidthsTwips)}${head}<tbody>${rows.join("")}</tbody></table>`;
    }
    case "page_break":
      return `<div class="page-break"></div>`;
  }
}

const counterStyle = {
  decimal:"decimal",lowerRoman:"lower-roman",upperRoman:"upper-roman",lowerLetter:"lower-alpha",upperLetter:"upper-alpha",
};

function cssString(text:string) {
  // CSS strings inside a raw HTML style element must also escape the end tag.
  return '"' + text.replace(/[\\"<>\x00-\x1f]/gu,c => "\\"+c.charCodeAt(0).toString(16)+" ") + '"';
}

function runningCss(content:RunningContent, enabled:RunningElements, title:string, family:string, pageName="") {
  if (!isRunningContent(content)) throw new Error("invalid_running_content");
  const format = content.numberFormat ? ", "+counterStyle[content.numberFormat] : "";
  function boxes(type:"default"|"first"|"even") {
    const result:string[] = [];
    for (const kind of ["header","footer"] as const) {
      if (!enabled[kind]) continue;
      const header = kind==="header";
      const label = header ? "Header" : "Footer";
      const key:RunningLineKey = type==="default" ? kind : `${type}${label}`;
      const line = resolveRunningLine(content,key,title.trim());
      const value = line.parts.map(part => typeof part==="string" ? cssString(part) :
        part.field==="page" ? "counter(page"+format+")" : "counter(pages)").join(" ");
      const border=line.format?.bottomBorder;
      const style = "font-size: "+(line.format?.fontSizePt ?? (header?8.5:9))+"pt; color: "+(line.format?.color ?? (header?"#555":"#444"))+";"+
        (border ? " border-bottom: "+border.widthEighths/8+"pt solid "+border.color+"; padding-bottom: "+border.spacePt+"pt;" : "")+
        ' white-space: pre-wrap; font-family: "'+family+'", "SimSun", "Times New Roman", serif;';
      // Clear the inherited box when the first or even page moves the line to another edge.
      for (const align of ["left","center","right"]) {
        const active = align===line.align && (value || (border ? '""' : ""));
        if (type==="default" && !active) continue;
        result.push("@"+(header ? "top" : "bottom")+"-"+align+" { content: "+
          (active ? active+"; "+style : "none;")+" }");
      }
    }
    return result.join(" ");
  }
  const even = (enabled.header && content.evenHeader) || (enabled.footer && content.evenFooter);
  const alternate = even ? "@page "+pageName+":left { "+boxes("even")+" }" : "";
  const reset = content.start!==undefined ? "counter-reset: page "+content.start+"; counter-increment: page 0; " : "";
  const first = reset + (enabled.differentFirstPage ? boxes("first") : "");
  return {base:boxes("default"),special:alternate+(first ? "@page "+pageName+":first { "+first+" }" : "")};
}

function printSections(document:ManuscriptDocumentV1,notes:PrintNotes,title:string,family:string) {
  const sections = manuscriptSections(document.pageSettings ?? DEFAULT_MANUSCRIPT_PAGE_SETTINGS,document.blocks);
  const rules:string[] = [];
  let name = "";
  const targets = new Map<string,string>();
  const headingNumbers=manuscriptHeadingNumbers(document.blocks);
  if (document.blocks.some(b=>b.type==="toc" && b.hyperlinks)) {
    for (const block of document.blocks) if (block.type==="heading") targets.set(block.id,"heading-"+targets.size);
  }
  const html = sections.map(({settings,start,end,section},i)=>{
    const blocks = document.blocks.slice(start,end).map(b=>renderBlock(b,notes,settings,document.blocks,targets,headingNumbers.get(b.id))).join("\n");
    if (sections.length===1 && !settings.columns) return blocks;
    const {sheet,margins:m} = pageGeometry(settings);
    const columns = settings.columns;
    const styles:string[] = [];
    if (columns) {
      styles.push("column-count:"+columns.count,"column-gap:"+columns.space/20+"pt");
      if (columns.separator) styles.push("column-rule:0.5pt solid currentColor");
    }
    if (section) {
      const kind = section.kind;
      const boundary = {nextPage:"page",evenPage:"left",oddPage:"right",nextColumn:"column",continuous:"auto"}[kind];
      if (boundary!=="auto") styles.push("break-before:"+boundary);
      // A named-page change itself forces a page break. Keep continuous
      // column changes on their current sheet when the page layout is unchanged.
      if (!["continuous","nextColumn"].includes(kind) || section.pageSize || section.margins || section.runningElements || section.runningContent) {
        name = "ms"+(i+1);
        const content = settings.runningContent ?? {};
        const pages = runningCss(content,settings.runningElements ?? standardRunningElements,title,family,name);
        const margins = [m.top,m.right,m.bottom,m.left+m.gutter].map(v=>v/20+"pt").join(" ");
        const clear = ["top","bottom"].flatMap(edge=>["left","center","right"].map(side=>
          "@"+edge+"-"+side+" { content: none; }")).join(" ");
        rules.push("@page "+name+" { size: "+sheet.width/20+"pt "+sheet.height/20+"pt; margin: "+margins+"; "+clear+" "+pages.base+" }"+pages.special);
      }
    }
    if (name) styles.push("page:"+name);
    return '<div class="ms-section" style="'+styles.join(";")+'">'+blocks+'</div>';
  }).join("\n");
  if (name) rules.push(".footnotes,.bibliography { page:"+name+"; }");
  return {html,rules:rules.join("\n"),wrapped:sections.length>1 || !!document.pageSettings?.columns};
}

export function exportManuscriptToPrintHtml(options: {
  title: string;
  author?: string | null;
  document: ManuscriptDocumentV1;
  bibliographyHeading?: string;
  bibliographyEntries?: readonly string[];
}): string {
  manuscriptNoteTargets(options.document.blocks);
  const notes: PrintNotes = {captionLinks:printCaptionLinks(options.document.blocks),settings:options.document.pageSettings ?? DEFAULT_MANUSCRIPT_PAGE_SETTINGS,footnote: [], endnote: [], numbers:new Map()};
  const ps = options.document.pageSettings ?? DEFAULT_MANUSCRIPT_PAGE_SETTINGS;
  const academic = academicCss(ps);
  const {html:bodyHtml,rules,wrapped} = printSections({...options.document,blocks:printHeadingIds(refreshCaptionNumbers(options.document.blocks))},notes,options.title,escapeHtml(fontFace(ps.fontFamily) ?? "SimSun"));

  const css = wrapped ? academic.replaceAll("body > ",":is(body,.ms-section) > ") : academic;
  const {sheet, margins: m} = pageGeometry(ps);
  const paperCss = typeof ps.pageSize === "string" ? ps.pageSize : `${sheet.width / 20}pt ${sheet.height / 20}pt`;
  const marginCss = [m.top, m.right, m.bottom, m.left + m.gutter].map(v => `${v / 20}pt`).join(" ");
  const notesHtml = (["footnote", "endnote"] as const).map(kind => {
    if (!notes[kind].length) return "";
    const prefix = kind === "endnote" ? "en" : "fn";
    const heading = kind === "endnote" ? "尾注 / Endnotes" : "脚注 / Footnotes";
    const items = notes[kind].map(f =>
      `<li id="${prefix}-${f.num}"${noteStyle(f.noteFormat)}${f.paragraphStyle === "body" ? ' class="body-style"' : ""}><span class="fn-num">[${formatNoteNumber(f.num,kind,ps)}]</span><div class="fn-body">${renderNote(f,prefix+"-"+f.num)} <a class="fn-back" href="#${prefix}ref-${f.num}" aria-label="Back to ${kind} ${formatNoteNumber(f.num,kind,ps)}">↩</a></div></li>`,
    ).join("");
    return `<section class="footnotes"><hr/><h3>${heading}</h3><ol>${items}</ol></section>`;
  }).join("");

  const bibHtml =
    options.bibliographyEntries && options.bibliographyEntries.length > 0
      ? `<section class="bibliography"><h2>${escapeHtml(options.bibliographyHeading ?? "参考文献")}</h2><ul>${options.bibliographyEntries
          .map((e) => `<li>${escapeHtml(e)}</li>`)
          .join("")}</ul></section>`
      : "";

  const authorHtml =
    ps.includeTitleParagraph !== false && options.author && options.author.trim().length > 0
      ? `<p class="doc-author">${escapeHtml(options.author.trim())}</p>`
      : "";

  const running = ps.runningElements ?? standardRunningElements;
  const safeHeaderTitle = escapeHtml(options.title.trim()).replace(/["\\]/gu, "");
  const safeFontFamily = escapeHtml(fontFace(ps.fontFamily) ?? "SimSun");
  const latin = fontFace(ps.latinFontFamily);
  const primaryFont = latin ? `"${escapeHtml(latin)}", ` : "";
  const spacing = isParagraphSpacing(ps.paragraphSpacing) ? ps.paragraphSpacing : standardParagraphSpacing;
  const fontSizePt = Number.isFinite(ps.fontSizePt) && ps.fontSizePt >= 8 && ps.fontSizePt <= 24 ? ps.fontSizePt : 10.5;
  const lineSpacing = Number.isFinite(ps.lineSpacing) && ps.lineSpacing >= 1 && ps.lineSpacing <= 3 ? ps.lineSpacing : 1.5;
  const noteSpacing = typeof ps.noteLineSpacing === "number" && ps.noteLineSpacing >= 1 && ps.noteLineSpacing <= 3 ? ps.noteLineSpacing : undefined;
  const pages = ps.runningContent === undefined ? undefined : runningCss(ps.runningContent,running,options.title,safeFontFamily);
  const indentChars = Number.isFinite(ps.firstLineIndentChars) && ps.firstLineIndentChars >= 0 && ps.firstLineIndentChars <= 6 ? ps.firstLineIndentChars : 2;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(options.title)}</title>
<style>
  @page { size: ${paperCss}; margin: ${marginCss};
    ${pages?.base ?? `@top-right { content: ${running.header ? `"${safeHeaderTitle}"` : "none"}; font-size: 8.5pt; color: #555; font-family: "${safeFontFamily}", "SimSun", "Songti SC", "STSong", serif; }
    @bottom-center { content: ${running.footer ? 'counter(page) " / " counter(pages)' : "none"}; font-size: 9pt; color: #444; font-family: "${safeFontFamily}", "SimSun", "Times New Roman", serif; }`}
  }
  ${pages?.special ?? (running.differentFirstPage ? "@page :first { @top-right { content: none; } @bottom-center { content: none; } }" : "")}
  body { font-family: ${primaryFont}"${safeFontFamily}", "SimSun", "NSimSun", "Songti SC", "STSong", "Noto Serif CJK SC", "Noto Serif SC", "Times New Roman", Georgia, serif; font-size: ${fontSizePt}pt; line-height: ${lineSpacing}; color: #111; margin: 0 auto; max-width: ${sheet.width / 20}pt; padding: 20mm 25mm; background: #fff; text-rendering: optimizeLegibility; }
  @media print { body { padding: 0; max-width: none; } a.fn-back { display: none; } }
  p[data-role="title"], p[data-role="caption"] { text-align:center; font-weight:700; break-after:avoid; }
  p[data-role="title"] { font-size:18pt; margin-block:12pt; }
  p[data-role="caption"] { margin-block:6pt 3pt; }
  h1.doc-title { text-align: center; font-size: 18pt; font-weight: 700; line-height: 1.35; margin: 0 0 10pt; break-after: avoid; page-break-after: avoid; }
  p.doc-author { text-align: center; text-indent: 0; font-size: 11pt; color: #333; margin: 0 0 18pt; break-after: avoid; page-break-after: avoid; }
  h2 { font-size: 14pt; font-weight: 700; margin: 16pt 0 8pt; break-after: avoid; page-break-after: avoid; }
  h3 { font-size: 12pt; font-weight: 700; margin: 12pt 0 6pt; break-after: avoid; page-break-after: avoid; }
  h4 { font-size: 11pt; font-weight: 700; margin: 10pt 0 4pt; break-after: avoid; page-break-after: avoid; }
  p { margin: ${spacing.before / 20}pt 0 ${spacing.after / 20}pt; text-align: justify; orphans: ${ps.widowControl === false ? 1 : 3}; widows: ${ps.widowControl === false ? 1 : 3}; overflow-wrap: anywhere; }
  p.indent { text-indent: ${indentChars}em; }
  p.no-indent { text-indent: 0; }
  blockquote { margin: 9pt 18pt; padding: 2pt 0 2pt 10pt; border-left: 2pt solid #555; color: #2a2a2a; font-family: "KaiTi", "STKaiti", "${safeFontFamily}", serif; break-inside: avoid; page-break-inside: avoid; }
  ul, ol { margin: 6pt 0 10pt; padding-left: 22pt; }
  li { margin-bottom: 4pt; orphans: 2; widows: 2; }
  table { width: 100%; border-collapse: collapse; margin: 12pt 0; font-size: 9.5pt; line-height: 1.4; border-top: 1.5pt solid #111; border-bottom: 1.5pt solid #111; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  table caption { font-weight: 700; margin-bottom: 5pt; text-align: center; caption-side: top; }
  th, td { border-bottom: 0.5pt solid #bbb; padding: 4.5pt 6pt; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
  th { background: #f4f5f7; border-bottom: 1pt solid #333; font-weight: 700; }
  a { color: #0563c1; text-decoration: none; }
  sup.fn-ref { line-height: 0; font-size: 0.72em; vertical-align: super; }
  .fn-ref a { color: #111; text-decoration: none; }
  a.fn-back { color: #666; text-decoration: none; font-size: 0.8em; }
  .page-break { break-after: page; page-break-after: always; }
  .footnotes { margin-top: 24pt; font-size: 9pt; line-height: ${noteSpacing ?? 1.45}; }
  .footnotes hr { width: 35%; margin: 0 0 8pt; border: none; border-top: 0.75pt solid #333; }
  .footnotes h3 { font-size: 10.5pt; margin: 0 0 8pt; }
  .footnotes ol { list-style: none; padding: 0; margin: 0; }
  .footnotes li { display: flex; gap: 6pt; margin-bottom: 4.5pt; text-align: justify; break-inside: avoid; page-break-inside: avoid; }
  .footnotes .body-style { font-size: ${fontSizePt}pt; line-height: ${noteSpacing ?? lineSpacing}; margin: ${spacing.before / 20}pt 0 ${spacing.after / 20}pt; }
  ${noteSpacing ? ".footnotes table { line-height: inherit; }" : ""}
  .footnotes .fn-num { flex: 0 0 auto; font-weight: 600; color: #222; }
  .footnotes .fn-body { flex: 1 1 auto; overflow-wrap: anywhere; white-space: pre-wrap; }
  .bibliography { margin-top: 24pt; }
  .bibliography h2 { break-after: avoid; page-break-after: avoid; }
  .bibliography ul { list-style: none; padding: 0; margin: 0; }
  .bibliography li { padding-left: 2em; text-indent: -2em; margin-bottom: 6pt; text-align: justify; break-inside: avoid; page-break-inside: avoid; overflow-wrap: anywhere; }
${css}${rules}</style>
</head>
<body>
${!showManuscriptTitle(options.document) ? "" : `<h1 class="doc-title">${escapeHtml(options.title)}</h1>`}
${authorHtml}
${bodyHtml}
${notesHtml}
${bibHtml}
</body>
</html>`;
}

export type { DocxImportFidelityReport };
