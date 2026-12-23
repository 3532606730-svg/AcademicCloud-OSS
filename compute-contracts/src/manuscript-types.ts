export * from "./manuscript-caption.js";
import { validManuscriptTableGrid, validNoteBookmark } from "./manuscript-footnote-layout.js";
export { validNoteBookmark };
export { validManuscriptTableGrid };
export * from "./manuscript-word-review.js";
export * from "./manuscript-word-move.js";
export * from "./manuscript-word-format.js";
export {decideWordParagraphBreak,wordParagraphPoint} from "./manuscript-word-paragraphs.js";
export * from "./manuscript-review-range.js";
export * from "./manuscript-format.js";
export * from "./manuscript-figure.js";
export * from "./manuscript-research-table.js";

export interface ManuscriptFootnoteSourceLink {
  readonly projectSourceId: string | null;
  readonly evidenceCardId: string | null;
  readonly libraryId: string | null;
  readonly fileId: string | null;
  readonly sourceId: string | null;
  readonly physicalPage: number | null;
  readonly locator: string | null;
  readonly citationLabel: string | null;
}

export interface ManuscriptTextRun {
  readonly textBookmark?: string;
  readonly captionSequence?: import("./manuscript-caption.js").ManuscriptCaptionNumber;
  readonly captionReference?: import("./manuscript-caption.js").ManuscriptCaptionReference;
  readonly typography?: import("./manuscript-format.js").ManuscriptTypography;
  readonly type: "text";
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly href?: string;
}

export interface ManuscriptFootnoteRun {
  /** Original Word bookmark enclosing only this native marker. */
  readonly noteBookmark?: string;
  /** A live Word NOTEREF points at an earlier native note. It owns no note text. */
  readonly referenceTo?: string;
  /** Presence means Word locked the field result. The bookmark still identifies the note. */
  readonly lockedReferenceText?: string;
  readonly layout?: readonly import("./manuscript-footnote-layout.js").ManuscriptFootnoteBlock[];
  readonly type: "footnote";
  readonly placement?: "footnote" | "endnote";
  readonly paragraphStyle?: "body";
  readonly noteFormat?: import("./manuscript-footnote-layout.js").ManuscriptNoteFormat;
  readonly markers?: import("./manuscript-footnote-layout.js").NoteMarkers;
  readonly id: string;
  readonly text: string;
  readonly sourceLink?: ManuscriptFootnoteSourceLink | null;
}

/** A note whose wording can be replaced as plain text. A linked citation keeps its link to the source.
 * Tables, linked labels inside a note and NOTEREF markers need the editor. */
export function canEditManuscriptNoteText(note: ManuscriptFootnoteRun): boolean {
  return !note.referenceTo && !note.layout?.some(block => block.type !== "paragraph" || block.links);
}

export function replaceManuscriptNoteText(note: ManuscriptFootnoteRun, text: string, layout?: ManuscriptFootnoteRun["layout"]) {
  if (note.referenceTo) return undefined;
  if (!note.layout || layout) return { ...note, text, ...(layout && { layout }) };
  if (!canEditManuscriptNoteText(note)) return undefined;
  // One line of the new wording is one Word paragraph, as in the text the model and the researcher read.
  return { ...note, text, layout: text.split("\n").map(line => ({ type: "paragraph" as const, text: line })) };
}

export type ManuscriptInlineNode = ManuscriptTextRun | ManuscriptFootnoteRun;

export type ManuscriptTableCell = string | readonly ManuscriptInlineNode[];

export function manuscriptCellText(cell: ManuscriptTableCell): string {
  return typeof cell === "string" ? cell : cell.map(run => run.type === "text" ? run.text : "").join("");
}

/** Shared editorial counts for live text, saved manuscripts and version history. */
export function countDocumentStats(doc: ManuscriptDocumentV1): { wordCount: number; footnoteCount: number } {
  let wordCount = 0;
  let footnoteCount = 0;

  const countText = (text: string) => {
    const cjk = text.match(/\p{Script=Han}/gu)?.length ?? 0;
    const nonCjkWords = text
      .replace(/\p{Script=Han}/gu, " ")
      .trim()
      .split(/\s+/u)
      .filter((w) => w.length > 0).length;
    wordCount += cjk + nonCjkWords;
  };

  // Formatting can split one word into several runs. Only cells, items and blocks separate text.
  function countGroup(nodes: readonly ManuscriptInlineNode[]) {
    countText(manuscriptCellText(nodes));
    for (const node of nodes) if (node.type === "footnote" && !node.referenceTo) footnoteCount++;
  }
  for (const block of doc.blocks) {
    if ("children" in block) countGroup(block.children);
    if (block.type === "list") block.items.forEach(countGroup);
    if (block.type === "figure") countText(block.caption);
    if (block.type === "table") for (const row of block.rows) {
      for (const cell of row) typeof cell === "string" ? countText(cell) : countGroup(cell);
    }
  }

  return { wordCount, footnoteCount };
}

/** Reading order, including native note anchors inside tables. */
export function manuscriptBlockRuns(block: ManuscriptBlockNode): readonly ManuscriptInlineNode[] {
  if ("children" in block) return block.children;
  if (block.type === "list") return block.items.flat();
  if (block.type === "table") return block.rows.flatMap(row => row.flatMap<ManuscriptInlineNode>(
    cell => typeof cell === "string" ? [{type:"text", text:cell}] : cell));
  return [];
}

/** Both PDF renderers use the same private destinations, including for forward references. */
export function printCaptionLinks(blocks: readonly ManuscriptBlockNode[]): ReadonlyMap<string,string> {
  const links=new Map<string,string>();
  for (const block of blocks) for (const node of manuscriptBlockRuns(block)) {
    if (node.type!=="text" || !node.captionReference?.hyperlink) continue;
    const key=node.captionReference.bookmark.toLowerCase();
    if (!links.has(key)) links.set(key,"AcCaption"+links.size);
  }
  return links;
}

/** Only a preceding native note in the same numbering series can be a target. */
export function manuscriptNoteTargets(blocks: readonly ManuscriptBlockNode[]): ReadonlySet<string> {
  const names = new Set<string>();
  const ids = new Set<string>();
  const native = new Map<string, "footnote" | "endnote">();
  const targets = new Set<string>();
  for (const block of blocks) for (const run of manuscriptBlockRuns(block)) {
    if (run.type !== "footnote") continue;
    const kind = run.placement ?? "footnote";
    if (!run.id || ids.has(run.id)) throw new Error("invalid_note_reference");
    ids.add(run.id);
    if (run.noteBookmark!==undefined) {
      if (run.referenceTo!==undefined || !validNoteBookmark(run.noteBookmark) || names.has(run.noteBookmark.toLowerCase()))
        throw new Error("invalid_note_reference");
      names.add(run.noteBookmark.toLowerCase());
    }
    const locked = run.lockedReferenceText;
    if (locked !== undefined && (!run.referenceTo || typeof locked !== "string" || locked.length > 256 ||
        /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(locked))) throw new Error("invalid_note_reference");
    if (run.referenceTo === undefined) native.set(run.id,kind);
    else {
      if (native.get(run.referenceTo) !== kind || run.text !== "" || run.sourceLink ||
           run.layout || run.paragraphStyle || run.markers || run.noteFormat) throw new Error("invalid_note_reference");
      targets.add(run.referenceTo);
    }
  }
  return targets;
}

export type ManuscriptTextAlign = "left" | "center" | "right" | "justify";

export type ManuscriptTocSettings = {
  readonly minLevel: 1 | 2 | 3;
  readonly maxLevel: 1 | 2 | 3;
  readonly pageNumbers: boolean;
  readonly hyperlinks: boolean;
}

export const DEFAULT_MANUSCRIPT_TOC: ManuscriptTocSettings = {
  minLevel:1, maxLevel:3, pageNumbers:true, hyperlinks:true,
};

export function validManuscriptTocSettings(value:unknown): value is ManuscriptTocSettings {
  if (!value || typeof value!=="object" || Array.isArray(value)) return false;
  const settings = value as ManuscriptTocSettings;
  return Object.keys(settings).length===4 && Object.keys(settings).every(k=>Object.hasOwn(DEFAULT_MANUSCRIPT_TOC,k)) &&
    [1,2,3].includes(settings.minLevel) && [1,2,3].includes(settings.maxLevel) && settings.minLevel<=settings.maxLevel &&
    typeof settings.pageNumbers==="boolean" && typeof settings.hyperlinks==="boolean";
}

/** Derive entries from live headings. Cached page labels belong to a paginator, never the manuscript. */
export function manuscriptHeadingNumbers(blocks:readonly (ManuscriptBlockNode |
  Pick<Extract<ManuscriptBlockNode,{type:"heading"}>,"id"|"level"|"paragraphFormat">)[]) {
  const labels=new Map<string,string>();
  const counters:number[]=[];
  for (const block of blocks) {
    if (("type" in block && block.type!=="heading") || block.paragraphFormat?.headingNumbering!=="decimal") continue;
    const level=block.level;
    while (counters.length<level-1) counters.push(1);
    counters[level-1]=(counters[level-1] ?? 0)+1;
    counters.length=level;
    labels.set(block.id,counters.join("."));
  }
  return labels;
}

export function manuscriptTocEntries(blocks:readonly ManuscriptBlockNode[],settings:ManuscriptTocSettings) {
  const {minLevel,maxLevel,pageNumbers,hyperlinks} = settings;
  if (!validManuscriptTocSettings({minLevel,maxLevel,pageNumbers,hyperlinks})) throw new RangeError("invalid_manuscript_toc");
  const labels=manuscriptHeadingNumbers(blocks);
  return blocks.flatMap(block=>{
    if (block.type!=="heading" || block.level<minLevel || block.level>maxLevel) return [];
    const text = block.children.map(n=>n.type==="text" ? n.text : "").join("").replace(/[\r\n\t]+/gu," ").trim();
    const label=labels.get(block.id);
    return text ? [{id:block.id,level:block.level,text:label ? label+" "+text : text}] : [];
  });
}

export type ManuscriptBlockNode =
  | import("./manuscript-figure.js").ManuscriptFigure
  | ({readonly id:string; readonly type:"toc"} & ManuscriptTocSettings)
  | {
      readonly id: string;
      readonly type: "heading";
      readonly level: 1 | 2 | 3;
      readonly align?: ManuscriptTextAlign;
      readonly paragraphFormat?: import("./manuscript-format.js").ParagraphFormat;
      readonly children: readonly ManuscriptInlineNode[];
    }
  | {
      readonly id: string;
      readonly type: "paragraph";
      readonly styleRole?: Exclude<import("./manuscript-format.js").ParagraphStyleRole,"body">;
      readonly align?: ManuscriptTextAlign;
      readonly paragraphFormat?: import("./manuscript-format.js").ParagraphFormat;
      readonly firstLineIndent?: boolean;
      readonly children: readonly ManuscriptInlineNode[];
    }
  | {
      readonly id: string;
      readonly type: "blockquote";
      readonly align?: ManuscriptTextAlign;
      readonly paragraphFormat?: import("./manuscript-format.js").ParagraphFormat;
      readonly children: readonly ManuscriptInlineNode[];
    }
  | {
      readonly id: string;
      readonly type: "list";
      readonly ordered: boolean;
      readonly items: readonly (readonly ManuscriptInlineNode[])[];
    }
  | {
      readonly id: string;
      readonly type: "table";
      readonly captionNumber?: import("./manuscript-caption.js").ManuscriptCaptionNumber;
      readonly caption?: string | null;
      readonly headerRow: boolean;
      readonly research?: import("./manuscript-research-table.js").ResearchMetadata;
      readonly rows: readonly (readonly ManuscriptTableCell[])[];
      readonly columnWidthsTwips?: readonly number[];
      readonly tableFormat?: import("./manuscript-footnote-layout.js").ManuscriptTableFormat;
      readonly columnSpans?: readonly (readonly number[])[];
    }
  | {
      readonly id: string;
      readonly type: "page_break";
      /** Starts the following section. Explicit null clears an existing section break. */
      readonly section?: import("./manuscript-page-layout.js").SectionSettings | null;
    };

export interface ManuscriptPageSettings {
  /** Word line grid in twips. Zero switches off an inherited grid. */
  readonly lineGridPitch?: number;
  /** Word document compatibility setting for line height inside tables. */
  readonly adjustLineHeightInTable?: boolean;
  /** Word compatibility setting for half-width spaces in East Asian text. */
  readonly balanceSingleByteDoubleByteWidth?: boolean;
  readonly columns?: import("./manuscript-page-layout.js").PageColumns;
  readonly academicStyles?: import("./manuscript-format.js").AcademicStyles;
  readonly pageSize: import("./manuscript-page-layout.js").PaperSize;
  readonly margins?: import("./manuscript-page-layout.js").PageMargins;
  readonly fontFamily: string;
  /** Word document defaults only. Never infer individual run languages from these. */
  readonly defaultLanguages?: import("./manuscript-format.js").ManuscriptLanguages;
  /** Word's exported tracking switch. Local tracking requires a verified reviewer. */
  readonly wordTrackRevisions?: boolean;
  readonly includeTitleParagraph?: boolean;
  readonly widowControl?: boolean;
  readonly runningContent?: import("./manuscript-page-layout.js").RunningContent;
  readonly runningElements?: import("./manuscript-page-layout.js").RunningElements;
  readonly latinFontFamily?: string;
  readonly paragraphSpacing?: import("./manuscript-page-layout.js").ParagraphSpacing;
  readonly fontSizePt: number;
  readonly lineSpacing: number;
  readonly footnoteNumberFormat?: import("./manuscript-page-layout.js").NoteNumberFormat;
  readonly endnoteNumberFormat?: import("./manuscript-page-layout.js").NoteNumberFormat;
  readonly noteLineSpacing?: number | "inherit";
  readonly firstLineIndentChars: number;
}

export const MAX_MANUSCRIPT_BLOCKS=5_000;
export const MAX_MANUSCRIPT_RUNS=2_000;

export interface ManuscriptDocumentV1 {
  readonly wordReview?: import("./manuscript-word-review.js").WordReview;
  readonly schemaVersion: 1;
  readonly pageSettings: ManuscriptPageSettings;
  readonly blocks: readonly ManuscriptBlockNode[];
}

export const DEFAULT_MANUSCRIPT_PAGE_SETTINGS: ManuscriptPageSettings = {
  pageSize: "A4",
  fontFamily: "SimSun",
  fontSizePt: 10.5,
  lineSpacing: 1.5,
  firstLineIndentChars: 2,
};

export interface DocxImportFidelityReport {
  readonly preserved: {
    readonly figures?: number;
    readonly comments?: number;
    readonly revisions?: number;
    readonly tablesOfContents?: number;
    readonly headings: number;
    readonly paragraphs: number;
    readonly blockquotes: number;
    readonly lists: number;
    readonly tables: number;
    readonly footnotes: number;
    readonly endnotes?: number;
  };
  readonly warnings: readonly string[];
}

export interface ManuscriptExportMetrics {
  readonly characterCount: number;
  readonly blockCount: number;
  readonly headingCount: number;
  readonly tableCount: number;
  readonly footnoteCount: number;
}
