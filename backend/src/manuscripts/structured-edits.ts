import { formatSelection, selectionLocation, selectionSlices } from "./selection-format.js";
import { applyWordReviewEdit, reviewEdits, isReviewEdit, type ReviewStamp } from "./word-review-edits.js";
import { applyResearchEdit, researchInsert, researchEdit, sharedResearchInsert, sharedResearchEdit, type ResearchSource } from "./research-edits.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { assertNotesUnused, conflict, findQuotation, invalid, plainBlockText, replaceListEntries, replaceQuotedText, rewriteQuotation, withoutNoteMarks } from "./text-edits.js";
import { manuscriptBlockRuns, manuscriptCellText, canEditManuscriptNoteText, replaceManuscriptNoteText, renameManuscriptCaption, captionTargets, captionReferenceTarget, refreshCaptionNumbers, numberManuscriptCaption, BODY_TABLE_LIMITS, bindReviewCells, remapWordReview, MAX_MANUSCRIPT_BYTES, type ManuscriptFigure, resizeManuscriptFigure, manuscriptReplacement, validManuscriptTocSettings, patchParagraphFormat, validParagraphFormat, validParagraphFormatPatch, type ParagraphFormatPatch, academicStyleRoles, paragraphStyleRoles, setManuscriptNoteSize, setParagraphRole, validAcademicStyles, formatManuscriptBlock, mergeManuscriptPageSettings, validFontRules, validTypography,
  researchTableEdit, type ManuscriptFootnoteRun, type ManuscriptFormatChange, type ManuscriptPageSettings } from "@academiccloud/compute-contracts/manuscript-types";
import { fontFace, isRunningContent, mergeRunningContent, type RunningContent, noteNumberFormats, runningNumberFormats, isPageColumns, isSectionSettings, sectionKinds, type SectionSettings } from "@academiccloud/compute-contracts/manuscript-page-layout";
import type { ManuscriptBlockNode, ManuscriptDocumentV1, ManuscriptInlineNode } from "../contracts/manuscripts.js";
import { normalizeManuscriptDocument } from "./validation.js";

const index = z.int().min(1).max(5000);
const position = z.int().min(0).max(5000).describe("Original block to insert after. 0 means the beginning.");
const measure = z.int().min(0).max(31680);
const font = z.string().min(1).max(64).refine(name => fontFace(name) === name);
/** One edit may carry a long passage, and one request a revision of a whole chapter. The document has its own bounds. */
const MAX_EDIT_TEXT = 40_000, MAX_EDITS = 256;
const text = z.string().max(MAX_EDIT_TEXT).regex(/^[^\r]*$/u);
const level = z.union([z.literal(1), z.literal(2), z.literal(3)]);
const paragraphSpacing = z.strictObject({ before: measure, after: measure });
const academicStyles = z.partialRecord(z.enum(academicStyleRoles), z.strictObject({
  color:z.string().regex(/^#[0-9a-fA-F]{6}$/u).describe("Text color #RRGGBB"), bold:z.boolean(), fontFamily: font, latinFontFamily: font, fontSizePt: z.number().min(4).max(72).multipleOf(0.5),
  lineSpacing: z.number().min(1).max(3), paragraphSpacing,
}).partial()).refine(validAcademicStyles).describe(
  "Override defaults by role. Set only requested fields. An empty role resets it, an empty academicStyles resets all roles.");
const runningColor=z.string().regex(/^#[0-9a-fA-F]{6}$/u);
const runningLine = z.strictObject({
  format:z.strictObject({
    fontSizePt:z.number().min(4).max(72).multipleOf(0.5), color:runningColor,
    bottomBorder:z.strictObject({widthEighths:z.int().min(2).max(96),spacePt:z.int().min(0).max(31),color:runningColor}),
  }).partial().optional().describe("Omit to preserve line formatting. Supply all desired overrides or {} to clear them."),
  align: z.enum(["left","center","right"]),
  parts: z.array(z.union([z.string().max(512), z.strictObject({field:z.enum(["page","pages"])})])).max(32),
});
const runningContent = z.strictObject({
  header: runningLine, footer: runningLine, firstHeader: runningLine, firstFooter: runningLine,
  evenHeader: runningLine, evenFooter: runningLine, start:z.int().min(0).max(32767),
  numberFormat:z.enum(runningNumberFormats),
}).partial().refine(isRunningContent).describe(
  "Replace only requested lines or numbering. Each line has up to 512 literal characters total, no controls. page is the current page, pages the total. Empty parts give a blank line. {} resets ALL content and numbering to automatic. Visibility switches are separate.");
const lineGridPitch = measure.describe("Word line grid pitch in twentieths of a point. Zero disables the grid. Keep unchanged unless requested.");
const columns = z.strictObject({
  count:z.int().min(1).max(45), space:measure, separator:z.boolean(),
  custom:z.array(z.strictObject({width:measure.min(1),space:measure})).min(1).max(45).optional(),
}).refine(isPageColumns)
  .describe("Replace the full column layout in twentieths of a point. Omit custom for equal widths with a uniform space. For unequal widths supply count entries with width and right gap (space). Widths plus gaps except the last gap must fit between margins. Preserve existing entries unless changing them.");
const margins = z.strictObject({ top: measure, right: measure, bottom: measure, left: measure, header: measure, footer: measure, gutter: measure });
const runningElements = z.strictObject({ header: z.boolean(), footer: z.boolean().describe("Page numbers"), differentFirstPage: z.boolean() });
const sectionKind = z.enum(sectionKinds);
const paper = z.union([z.enum(["A4","Letter"]), z.strictObject({width:measure.min(1),height:measure.min(1)})]).describe("Named size or width and height in twentieths of a point.");
// Reuse the page schema's validation without expanding nested field schemas past the registry depth limit.
const section = z.strictObject({
  kind: sectionKind, pageSize: paper.optional(), margins:margins.optional(), columns:columns.optional(), lineGridPitch:lineGridPitch.optional(),
  runningElements:runningElements.optional(), runningContent:z.looseObject({}).optional()
    .describe("Same line and numbering fields as page.runningContent. Omit to link to the preceding section."),
}).refine(isSectionSettings);
const sectionContentPatch = z.looseObject({}).refine(value => Object.keys(value).length > 0 &&
  Object.entries(value).every(([key,item]) => item === null ? Object.hasOwn(runningContent.shape,key) : isRunningContent({[key]:item})))
  .describe("Same fields as page.runningContent. A null line links it to the preceding section. start:null continues page numbering.");
const sectionPatch = z.strictObject({
  kind:sectionKind, pageSize:paper.nullable(), margins:margins.nullable(), columns:columns.nullable(), lineGridPitch:lineGridPitch.nullable(),
  runningElements:runningElements.nullable(), runningContent:sectionContentPatch.nullable(),
}).partial().refine(value => Object.keys(value).length > 0);
const sectionEdit = z.strictObject({op:z.literal("section"),blockIndex:index,settings:sectionPatch.nullable()})
  .describe("Update a page break. Supply kind to start a section there. Omitted settings stay unchanged, null fields inherit. settings:null converts to an ordinary page break.");
const page = z.strictObject({
  columns, lineGridPitch,
  runningContent,
  academicStyles,
  pageSize: paper, fontFamily: font, latinFontFamily: font,
  fontSizePt: z.number().min(8).max(24).multipleOf(0.5), lineSpacing: z.number().min(1).max(3),
  footnoteNumberFormat: z.enum(noteNumberFormats), endnoteNumberFormat: z.enum(noteNumberFormats),
  noteLineSpacing: z.union([z.number().min(1).max(3), z.literal("inherit")]).describe("Multiplier for all footnotes and endnotes. Inherit restores their original styles."),
  firstLineIndentChars: z.number().min(0).max(8).multipleOf(0.01), widowControl: z.boolean(), includeTitleParagraph: z.boolean(),
  paragraphSpacing,
  margins, runningElements,
}).partial().describe("Document defaults. Margins and spacing in twentieths of a point.");
const language = z.string().min(1).max(64).describe("BCP 47 language tag");
const size = z.number().min(1).max(1638).multipleOf(0.5);
const typography = z.strictObject({
  ascii: font, hAnsi: font, eastAsia: font, cs: font, lang: language, langEastAsia: language, langBidi: language,
  fontSizePt: size, fontSizeCsPt: size, spacingTwips: z.int().min(-31680).max(31680),
  verticalAlign: z.enum(["superscript", "subscript", "baseline"]), strike: z.boolean(),
}).partial().refine(validTypography).describe("Text run properties. Spacing in twentieths of a point. Unset fields retain existing values.");
const fontRules = z.array(z.strictObject({
  script: z.enum(["Han", "Latin", "Cyrillic", "Digit", "Kana", "Mongolian", "Tibetan", "Arabic"]),
  fontFamily: font, language: language.optional().describe("Filter on an existing language tag only."),
})).min(1).max(64).refine(validFontRules);
const alignment = z.enum(["left", "center", "right", "justify"]);
const indent = z.int().min(-31680).max(31680);
const paragraphFields = {
  left:indent, right:indent, firstLine:indent, firstLineChars:z.int().min(-10000).max(10000),
  before:measure, after:measure, line:measure.min(1), lineRule:z.enum(["auto","exact","atLeast"]),
  keepNext:z.boolean(), keepLines:z.boolean(), pageBreakBefore:z.boolean(), widowControl:z.boolean(),
  tabs:z.array(z.strictObject({
    pos:measure, align:z.enum(["left","center","right","decimal","clear"]),
    leader:z.enum(["none","dot","hyphen","underscore"]).optional(),
  })).max(64),
};
const paragraphUnits = "Twentieths of a point. firstLine is relative to left (negative for hanging), or use firstLineChars in hundredths of a character. Set line and lineRule together. auto uses 240 units per multiple, maximum 2400. Tabs sorted by increasing pos.";
const paragraphFormat = z.strictObject(paragraphFields).partial().refine(validParagraphFormat).describe(paragraphUnits);
const paragraphPatch = z.strictObject(Object.fromEntries(Object.entries(paragraphFields)
  .map(([key,schema]) => [key,schema.nullable()]))).partial().refine(validParagraphFormatPatch)
  .describe(paragraphUnits + " Omit to retain. null restores an individual setting, {} restores all paragraph format defaults.");
const insertFormat = { align:alignment.optional(), paragraphFormat:paragraphFormat.optional() };
const target = z.union([index, z.enum(["paragraphs", "headings", "blockquotes", "all"])]);
const characterFields={
  typography: typography.optional(), fontRules: fontRules.optional(),
  bold:z.boolean().optional(),italic:z.boolean().optional(),underline:z.boolean().optional(),
};
const selectionEdit=z.strictObject({
  op:z.literal("format"),target:z.literal("selection"),expectedText:text.min(1)
    .describe("Copy selectedText from the current saved Word read exactly. Use a single edit for just that selection. No coordinates."),
  ...characterFields,
}).refine(edit=>Object.keys(characterFields).some(key=>Object.hasOwn(edit,key)));
const boundSelectionEdit=selectionEdit.safeExtend({selection:selectionLocation});
const listEntries = z.array(text.min(1)).min(1).max(2000);
const standardEdit = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("page"), settings: page }),
  z.strictObject({ op: z.literal("format"), target,
    align: alignment.optional(), firstLineIndent: z.boolean().optional(), paragraphFormat:paragraphPatch.optional(),
    styleRole: z.enum(paragraphStyleRoles).optional().describe("Assign a paragraph to an existing style. Only for paragraph blocks."),
    ...characterFields }),
  z.strictObject({ op: z.literal("heading"), blockIndex: index, level: z.union([level, z.literal(0)]).describe("0 converts to paragraph") }),
  z.strictObject({ op: z.literal("replace"), blockIndex: index, expectedText: text.min(1), replacementText: text })
    .describe("Reword a passage of a paragraph, heading, quotation or one list entry. Quote it exactly as read, with its note marks such as [fn1], and keep every mark at its place in the new wording. A whole paragraph may be quoted. Formatting stays with the words that stay."),
  z.strictObject({ op: z.literal("move"), blockIndex: index, after: position }),
  z.strictObject({ op: z.literal("remove"), blockIndex: index, expectedText: text.describe("Exact full block text, for a long table its caption or first rows. Empty for page breaks. Notes in the block are removed with it.") }),
  z.strictObject({ op: z.literal("insert"), after: position, block: z.union([
    z.strictObject({ type: z.enum(["paragraph", "blockquote"]), text, ...insertFormat }),
    z.strictObject({ type: z.literal("heading"), level, text, ...insertFormat }),
    z.strictObject({ type: z.literal("page_break"), section:section.optional() }),
    z.strictObject({ type: z.literal("list"), ordered: z.boolean(), items: listEntries }),
    z.strictObject({ type: z.literal("table"), headerRow: z.boolean(), rows: z.array(z.array(text).min(1).max(BODY_TABLE_LIMITS.columns)).min(1).max(BODY_TABLE_LIMITS.rows) }),
  ]) }),
  z.strictObject({ op: z.literal("cell"), blockIndex: index, row: index, column: index, expectedText: text, replacementText: text }),
  z.strictObject({ op: z.literal("note"), noteId: z.string().min(1).max(64), placement: z.enum(["footnote", "endnote"]) }),
]);
const noteBody = z.string().max(20_000).regex(/^[^\u0000-\u0008\u000b-\u001f\u007f]*$/u).refine(value=>value.isWellFormed());
const noteTextEdit = z.strictObject({
  op: z.literal("note_text"), noteId: z.string().min(1).max(64),
  expectedText: noteBody, text: noteBody.min(1),
}).refine(e=>!!e.text.trim() && e.text!==e.expectedText)
  .describe("Replace one editable original footnote or endnote. Match the complete current text exactly. Preserve placement and links.");
function unambiguousNotes(edits: readonly {op:string; noteId?:string}[]) {
  const changed=new Set<string>();
  for (const edit of edits) if ((edit.op==="note_text" || edit.op==="remove_note") && edit.noteId) {
    if (changed.has(edit.noteId)) return false;
    changed.add(edit.noteId);
  }
  return !edits.some(edit=>edit.op==="note" && edit.noteId && changed.has(edit.noteId));
}
/** Changes a researcher makes with one key in the editor. Added for private drafts together with their review card. */
const listEdit = z.strictObject({ op: z.literal("list"), blockIndex: index, expectedText: text.min(1), items: listEntries, ordered: z.boolean().optional() })
  .describe("Give a list new entries: add, remove, reorder, split or reword them. Copy the whole current list to expectedText and supply every entry of the new list without its dash. Keep the note marks of entries that stay.");
const removeNoteEdit = z.strictObject({ op: z.literal("remove_note"), noteId: z.string().min(1).max(64), expectedText: noteBody })
  .describe("Delete one footnote or endnote with its mark. Copy its complete current text to expectedText.");
const quotationEdit = z.strictObject({ op: z.literal("block_quotation"), blockIndex: index, enabled: z.boolean() })
  .describe("Set a paragraph as an indented quotation, or a quotation as an ordinary paragraph again.");
const draftEdits = [listEdit, removeNoteEdit, quotationEdit] as const;
const noteSizeEdit = z.strictObject({
  op: z.literal("format"), target: z.enum(["footnotes", "endnotes"]),
  typography: z.strictObject({ fontSizePt: z.number().min(4).max(72).multipleOf(0.5) }),
}).describe("Set direct text size on existing notes in one series. Keep note markers, references and separate table sizes.");
const tocFields = { minLevel: level, maxLevel: level, pageNumbers: z.boolean(), hyperlinks: z.boolean() };
const tocInsert = z.strictObject({ op: z.literal("insert"), after: position,
  block: z.strictObject({ type: z.literal("toc"), ...tocFields })
    .refine(({type: _type, ...settings}) => validManuscriptTocSettings(settings)) });
const tocEdit = z.strictObject({ op: z.literal("toc"), blockIndex: index,
  settings: z.strictObject(tocFields).refine(validManuscriptTocSettings) });
const figureFields = {
  caption: text.max(1000).optional(), alt: text.max(500).optional(),
  align: z.enum(["left","center","right"]).optional(),
  widthTwips: measure.min(1).optional().describe("Width in twentieths of a point. Height scales proportionally."),
};
const figureSettings = z.strictObject(figureFields);
const figureEdit = z.strictObject({ op: z.literal("figure"), blockIndex:index,
  settings:figureSettings.refine(value => Object.keys(value).length > 0) });
const figureInsert = z.strictObject({ op: z.literal("insert"), after:position,
  block:z.strictObject({ type:z.literal("figure"), sourceBlockIndex:index, ...figureFields }) })
  .describe("Copy a figure from the original revision. Override only requested settings.");

export function adjustFigure(block: ManuscriptFigure, changes: z.infer<typeof figureSettings>): ManuscriptFigure {
  const {widthTwips, align = block.align, alt = block.alt, caption = block.caption} = changes;
  try {
    return { ...(widthTwips === undefined ? block : resizeManuscriptFigure(block,widthTwips)), align, alt, caption };
  } catch {
    return invalid();
  }
}

export function figureMetadata({caption, captionNumber, alt, align, widthTwips, heightTwips}: ManuscriptFigure) {
  return {caption, ...(captionNumber && {captionNumber}), alt, align, widthTwips, heightTwips};
}

const captionEdits = [
  z.strictObject({op:z.literal("number_caption"), blockIndex:index, sequence:text.min(1).max(40), expectedText:text.max(1000),
    restartLevel:z.literal([0,1,2,3]).optional()
      .describe("Omit to keep the current setting. Use 0 for continuous numbering or 1–3 to restart after a heading of that level or higher."),
  })
    .describe("Number an existing table or figure. Copy its exact caption (empty if absent). Use Table, Figure, 表, 图 or its existing sequence."),
  z.strictObject({op:z.literal("reference_caption"), blockIndex:index, sourceBlockIndex:index, expectedText:text.min(1),
    part:z.enum(["number","label","caption","title"]).optional()
      .describe("Display the number (default), label with number, whole caption, or title alone (requires text after the number)."),
    expectedBookmark:text.min(1).max(40).optional().describe("For an existing REF only, copy the run's captionReference.bookmark and its entire displayed text as expectedText. Specify the new part and keep the same sourceBlockIndex."),
    target:z.literal("selection").optional().describe("Use selection for the one complete REF selected in Word, even when repeated. Supply expectedBookmark and part. Never supply offsets. Submit this edit alone."),
  }),
  z.strictObject({op:z.literal("rename_caption"),blockIndex:index,expectedText:text.max(1000),replacementText:text.min(1).max(1000)})
    .describe("Edit only a table or figure caption. Copy the exact current caption (empty if absent). Keep the generated label and number unchanged in the full replacement. Whole-caption references follow automatically."),
] as const;
const boundCaptionEdits=[captionEdits[0],captionEdits[1].extend({selection:selectionLocation.optional()})
  .refine(e=>e.target==="selection" ? !!e.selection && !!e.expectedBookmark && !!e.part : !e.selection),captionEdits[2]] as const;
// The two format variants have disjoint targets. Advertise only fontSizePt for note text.
const layoutEdits=[...standardEdit.options, noteSizeEdit, sectionEdit, tocInsert, tocEdit, figureEdit, figureInsert] as const;
const priorEdits=[...layoutEdits, researchInsert, researchEdit] as const;
const sharedEdits=[...layoutEdits,sharedResearchInsert,sharedResearchEdit] as const;
export const v51SharedEdits=z.array(z.xor(sharedEdits)).min(1).max(64);
export const sharedEditRequests=z.array(z.xor([...sharedEdits,selectionEdit])).min(1).max(MAX_EDITS);
export const sharedManuscriptEdits=z.array(z.xor([...sharedEdits,...boundCaptionEdits,boundSelectionEdit,noteTextEdit])).min(1).max(MAX_EDITS)
  .refine(unambiguousNotes)
  .refine(edits=>edits.length===1 || !edits.some(e=>"target" in e && e.target==="selection"));
export const priorManuscriptEdits = z.array(z.xor(priorEdits)).min(1).max(64);
const privateEdits=[...priorEdits,...reviewEdits] as const;
export const notePrivateRequests=z.array(z.xor([...privateEdits,...captionEdits,selectionEdit,noteTextEdit,...draftEdits])).min(1).max(MAX_EDITS);
export const noteSharedRequests=z.array(z.xor([...sharedEdits,...captionEdits,selectionEdit,noteTextEdit])).min(1).max(MAX_EDITS);
export const manuscriptEdits = z.array(z.xor([...privateEdits,...boundCaptionEdits,boundSelectionEdit,noteTextEdit,...draftEdits])).min(1).max(MAX_EDITS)
  .refine(unambiguousNotes)
  .refine(edits=>edits.length===1 || !edits.some(e=>isReviewEdit(e) || ("target" in e && e.target==="selection")));
export type ManuscriptEdit = z.infer<typeof manuscriptEdits>[number];
export function isNoteSizeEdit(edit: ManuscriptEdit): edit is z.infer<typeof noteSizeEdit> {
  return edit.op === "format" && (edit.target === "footnotes" || edit.target === "endnotes");
}
type Replacement = { blockIndex: number; expectedText: string; replacementText: string };

// Match a whole live field in the saved selection, never a substring or a plain-text twin.
export function selectedCaptionRun(blocks:readonly ManuscriptBlockNode[],selection:z.infer<typeof selectionLocation>) {
  const {slices}=selectionSlices(blocks,selection);
  const slice=slices[0];
  if (!slice || slices.length!==1 || selection.anchor.endBlockId!==undefined) conflict();
  const body=blocks[slice.index]!;
  const runs="children" in body ? body.children : body.type==="list" && slice.item!==undefined ? body.items[slice.item] : undefined;
  let offset=0;
  for (const run of runs ?? []) {
    if (run.type!=="text") continue;
    if (offset===slice.start && offset+run.text.length===slice.end && run.captionReference && !run.href)
      return {run,blockIndex:slice.index+1,bookmark:run.captionReference.bookmark.toLowerCase()};
    offset+=run.text.length;
  }
  return conflict();
}

// Use the reviewed source, not the visible number: a table and a figure can both be 1.
export function captionEditTarget(source: ManuscriptBlockNode, edit: Extract<ManuscriptEdit,{op:"reference_caption"}>) {
  if ((source.type!=="table" && source.type!=="figure") || !source.caption || !source.captionNumber) invalid();
  if (edit.expectedBookmark!==undefined) {
    const key=edit.expectedBookmark.toLowerCase();
    const original=captionTargets(source.caption,source.captionNumber).find(([name])=>name.toLowerCase()===key);
    if (!original || !edit.part || original[2]===edit.part) invalid();
    if (original[1]!==edit.expectedText) conflict();
  }
  const part=edit.part ?? "number";
  const fallback="AC_"+createHash("sha256").update(JSON.stringify([source.id,part])).digest("hex").slice(0,32);
  return captionReferenceTarget(source,part,fallback);
}

function mapRuns(block: ManuscriptBlockNode, fn: (run: ManuscriptInlineNode) => ManuscriptInlineNode): ManuscriptBlockNode {
  if ("children" in block) return { ...block, children: block.children.map(fn) };
  if (block.type === "list") return { ...block, items: block.items.map(item => item.map(fn)) };
  if (block.type === "table") return { ...block,
    rows: block.rows.map(row => row.map(cell => typeof cell === "string" ? cell : cell.map(fn))) };
  return block;
}

/** A cross-reference replaces a placeholder in one plain run. */
export function captionPlaceholder(block: ManuscriptBlockNode, edit: Pick<Replacement,"expectedText">) {
  const groups = "children" in block ? [block.children] : block.type === "list" ? block.items : invalid("block_type");
  const {group,nodes,spans} = findQuotation(groups,edit.expectedText);
  const {node,index,from,to} = spans[0]!;
  if (spans.length!==1 || node.type!=="text" || node.href || node.captionReference || node.captionSequence) return invalid("text_has_field");
  return {group,nodes,node,index,from,to};
}

function replaceText(original: ManuscriptBlockNode, edit: Replacement, bookmark?:string): ManuscriptBlockNode {
  if (!bookmark) return replaceQuotedText(original,edit.expectedText,edit.replacementText);
  const {group,nodes,node,index,from,to}=captionPlaceholder(original,edit);
  const updated=[...nodes];
  updated.splice(index,1,
    ...(from ? [{...node,text:node.text.slice(0,from)}] : []),
    {...node,text:edit.replacementText,captionReference:{bookmark,hyperlink:true}},
    ...(to<node.text.length ? [{...node,text:node.text.slice(to)}] : []));
  if ("children" in original) return {...original,children:updated};
  return original.type==="list" ? {...original,items:original.items.map((item,i)=>i===group ? updated : item)} : original;
}

function applySectionPatch(previous: SectionSettings | null | undefined, patch: z.infer<typeof sectionPatch>): SectionSettings {
  const result: Record<string,unknown> = {...previous};
  for (const [key,value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (key === "runningContent") {
      const delta=Object.fromEntries(Object.entries(patch.runningContent ?? {}).filter(([,field])=>field!==null));
      const content=mergeRunningContent(previous?.runningContent,delta as RunningContent);
      for (const [name,field] of Object.entries(patch.runningContent ?? {}))
        if (field===null) delete content[name as keyof RunningContent];
      if (Object.keys(content).length) result.runningContent = content;
      else delete result.runningContent;
    } else result[key] = value;
  }
  return isSectionSettings(result) ? result : invalid();
}

// Indices always refer to the reviewed revision, even after earlier moves or inserts.
export function editManuscript(doc: ManuscriptDocumentV1, edits: readonly ManuscriptEdit[], revision: number,
  sources:ReadonlyMap<string,ResearchSource> = new Map(), signature?:ReviewStamp & {login:string},
  sourceNotes?:ReadonlyMap<string,ManuscriptFootnoteRun>) {
  let reviewResult:ReturnType<typeof applyWordReviewEdit>|undefined;
  const researchChanges:Record<number,ReturnType<typeof applyResearchEdit>["review"]> = {};
  const newCitations = new Map<string,Set<string>>();
  function recordTable(sequence:number,result:ReturnType<typeof applyResearchEdit>) {
    researchChanges[sequence] = result.review;
    if (result.additions.length) {
      const additions=newCitations.get(result.table.id) ?? new Set<string>();
      for (const id of result.additions) additions.add(id);
      newCitations.set(result.table.id,additions);
    }
    return result.table;
  }
  let pageSettings = doc.pageSettings;
  let wordReview = doc.wordReview;
  let blocks = [...doc.blocks];
  const referenceChanges:Record<number,string>={};
  const noteSizeChanges: Record<number, number> = {};
  /** What disappears beyond the quoted words, so that the review card can name it. */
  const removals: Record<number, { notes: string[]; rows?: number; columns?: number }> = {};
  const removeNotes = (sequence: number, runs: readonly ManuscriptInlineNode[]) => {
    assertNotesUnused(blocks, runs);
    const notes = runs.flatMap(run => run.type === "footnote" && !run.referenceTo ? [run.text.slice(0, 400).toWellFormed()] : []);
    if (notes.length) removals[sequence] = { ...removals[sequence], notes };
  };
  const figureChanges: Record<number, {before:ReturnType<typeof figureMetadata>; after?:ReturnType<typeof figureMetadata>}> = {};
  const ids = new Set(blocks.map(block => block.id));
  if (ids.size !== blocks.length) invalid();
  const insertedAfter = new Map<number, ManuscriptBlockNode>();
  const locate = (index: number) => {
    const id = doc.blocks[index - 1]?.id ?? invalid("block_not_found");
    const position = blocks.findIndex(block => block.id === id);
    return position >= 0 ? position : conflict("block_not_found");
  };
  for (const [sequence, edit] of edits.entries()) {
    switch (edit.op) {
      case "review":
      case "comment":
      case "reply":
        if (edits.length!==1) invalid("send_alone");
        reviewResult=applyWordReviewEdit(blocks,wordReview ?? {comments:[],revisions:[]},edit,signature);
        blocks=reviewResult.blocks;
        wordReview=reviewResult.next;
        break;
      case "page":
        if (!Object.keys(edit.settings).length) invalid();
        pageSettings = mergeManuscriptPageSettings(pageSettings, edit.settings as Partial<ManuscriptPageSettings>);
        break;
      case "research": {
        const i = locate(edit.blockIndex);
        const block = blocks[i]!;
        if (block.type !== "table") invalid("block_type");
        const result = applyResearchEdit(block.id,edit,block,sources,revision,sequence,sourceNotes);
        if (wordReview) wordReview=bindReviewCells(wordReview,[result.initial]);
        blocks[i] = recordTable(sequence,result);
        break;
      }
      case "rename_caption": {
        const i=locate(edit.blockIndex);
        const source=blocks[i]!;
        if (source.type!=="table" && source.type!=="figure") invalid("block_type");
        if ((source.caption ?? "")!==edit.expectedText) conflict("text_not_matched");
        if (edit.expectedText===edit.replacementText) invalid("nothing_to_change");
        try { blocks[i]=renameManuscriptCaption(source,edit.replacementText); }
        catch { invalid(); }
        break;
      }
      case "number_caption":
      case "reference_caption": {
        const i=locate(edit.op==="number_caption" ? edit.blockIndex : edit.sourceBlockIndex);
        const source=blocks[i]!;
        if (source.type!=="table" && source.type!=="figure") invalid("block_type");
        if (edit.op==="number_caption" && (source.caption ?? "")!==edit.expectedText) conflict("text_not_matched");
        const series=edit.op==="number_caption" ? edit.sequence : source.captionNumber?.sequence;
        if (!series) invalid();
        const bookmark=source.captionNumber?.bookmark ?? "AC_"+createHash("sha256").update(source.id).digest("hex").slice(0,32);
        try {
          const numbered=numberManuscriptCaption(source,bookmark,series,edit.op==="number_caption" ? edit.restartLevel : undefined);
          if (edit.op==="number_caption") blocks[i]=numbered;
          else {
            const j=locate(edit.blockIndex);
            const target=captionEditTarget(edit.expectedBookmark===undefined ? numbered : source,edit);
            blocks[i]=target.block;
            if (edit.expectedBookmark===undefined) {
              blocks[j]=replaceText(blocks[j]!,{...edit,replacementText:target.text},target.bookmark);
            } else {
              const key=edit.expectedBookmark.toLowerCase();
              if (edits.every(e=>e.op==="reference_caption")) referenceChanges[sequence]=target.text;
              const body=blocks[j]!;
              if (!("children" in body) && body.type!=="list") invalid("block_type");
              const selected=edit.selection && selectedCaptionRun(blocks,edit.selection);
              if (selected && (edits.length!==1 || selected.blockIndex!==edit.blockIndex)) conflict();
              let matched=false;
              blocks[j]=mapRuns(body,run=>{
                if (selected && run!==selected.run) return run;
                if (run.type!=="text" || run.captionReference?.bookmark.toLowerCase()!==key) return run;
                if (matched || run.text!==edit.expectedText || run.href) conflict();
                matched=true;
                return {...run,text:target.text,captionReference:{...run.captionReference,bookmark:target.bookmark}};
              });
              if (!matched) conflict();
            }
          }
        } catch (e) {
          if (e instanceof Error && e.message==="invalid_caption_number") invalid();
          throw e;
        }
        break;
      }
      case "figure": {
        const i = locate(edit.blockIndex);
        const block = blocks[i]!;
        if (block.type !== "figure") invalid("block_type");
        const updated = adjustFigure(block,edit.settings);
        figureChanges[sequence] = { before:figureMetadata(block), after:figureMetadata(updated) };
        blocks[i] = updated;
        break;
      }
      case "toc": {
        const i = locate(edit.blockIndex);
        const block = blocks[i]!;
        if (block.type !== "toc") invalid("block_type");
        if (!validManuscriptTocSettings(edit.settings)) invalid();
        blocks[i] = { ...block, ...edit.settings };
        break;
      }
      case "section": {
        const i = locate(edit.blockIndex);
        const block = blocks[i]!;
        if (block.type !== "page_break") invalid("block_type");
        if (!block.section && edit.settings === null) invalid("nothing_to_change");
        blocks[i] = {...block,section:edit.settings === null ? null : applySectionPatch(block.section,edit.settings)};
        break;
      }
      case "move":
      case "insert": {
        let block: ManuscriptBlockNode;
        if (edit.op === "move") {
          block = blocks.splice(locate(edit.blockIndex), 1)[0]!;
          if (block.type === "figure") figureChanges[sequence] = { before:figureMetadata(block) };
        } else {
          const id = createHash("sha256").update(JSON.stringify([doc.blocks[0]?.id, revision, sequence])).digest("hex");
          if (ids.has(id)) invalid();
          ids.add(id);
          const data = edit.block;
          if ("text" in data) {
            const { text, align, paragraphFormat, ...style } = data;
            if (paragraphFormat && !validParagraphFormat(paragraphFormat)) invalid();
            block = { id, ...style, ...(align && {align}), ...(paragraphFormat && {paragraphFormat}), children: [{ type: "text", text }] };
          } else if (data.type === "research_table") {
            const result = applyResearchEdit(id,data,undefined,sources,revision,sequence,sourceNotes);
            block = recordTable(sequence,result);
          } else if (data.type === "figure") {
            const {type, sourceBlockIndex, ...changes} = data;
            const original = doc.blocks[sourceBlockIndex - 1];
            if (original?.type !== type) invalid(original ? "block_type" : "block_not_found");
            const copy=adjustFigure(original,changes);
            if (copy.captionNumber) {
              const {bookmark:_,labelBookmark:_label,captionBookmark:_caption,titleBookmark:_title,...captionNumber}=copy.captionNumber;
              block={...copy,id,captionNumber};
            } else block={...copy,id};
            figureChanges[sequence] = { before:figureMetadata(original), after:figureMetadata(block) };
          } else if (data.type === "page_break") {
            if (data.section && !isSectionSettings(data.section)) invalid();
            block = { id, type:"page_break", ...(data.section && {section:data.section}) };
          } else if (data.type === "list") {
            block = { id, type:"list", ordered:data.ordered, items:data.items.map(item => [{ type:"text", text:item }]) };
          } else block = { id, ...data };
        }
        const anchor = edit.after === 0 ? -1 : locate(edit.after);
        const previous = insertedAfter.get(edit.after);
        const cursor = previous ? blocks.findIndex(b => b.id === previous.id) : -1;
        blocks.splice(Math.max(anchor, cursor) + 1, 0, block);
        if (edit.op === "insert") insertedAfter.set(edit.after, block);
        else insertedAfter.delete(edit.blockIndex);
        break;
      }
      case "format": {
        if (edit.target==="selection") {
          if (edits.length!==1) invalid("send_alone");
          const {op,target,expectedText,selection,...marks}=edit;
          formatSelection(blocks,selection,expectedText,marks as ManuscriptFormatChange);
          break;
        }
        if (isNoteSizeEdit(edit)) {
          const placement = edit.target === "footnotes" ? "footnote" : "endnote";
          const { fontSizePt } = edit.typography;
          let changed = 0;
          for (const [i, block] of blocks.entries()) {
            blocks[i] = mapRuns(block, run => {
              if (run.type !== "footnote") return run;
              const updated = setManuscriptNoteSize(run, placement, fontSizePt);
              if (run !== updated) changed++;
              return updated;
            });
          }
          noteSizeChanges[sequence] = changed;
          break;
        }
        const { op, target, align, firstLineIndent, styleRole, paragraphFormat, ...marks } = edit;
        if (target === "all" && (styleRole || align || paragraphFormat || firstLineIndent !== undefined)) invalid();
        if (firstLineIndent !== undefined && paragraphFormat &&
          (paragraphFormat.firstLine != null || paragraphFormat.firstLineChars != null)) invalid();
        const characterChange = Object.keys(marks).length > 0;
        if (align === undefined && firstLineIndent === undefined && !styleRole && !characterChange && !paragraphFormat) invalid();
        const matches = typeof target === "number" ? [locate(target)] :
          blocks.flatMap((b, i) => (target === "all" ? b.type !== "page_break" && b.type !== "toc" && b.type !== "figure" :
            b.type === (target === "paragraphs" ? "paragraph" : target === "blockquotes" ? "blockquote" : "heading")) ? [i] : []);
        if (!matches.length) invalid("block_type");
        for (const i of matches) {
          const b = blocks[i]!;
          if (b.type === "figure" || b.type === "toc" || b.type === "page_break" || ((firstLineIndent !== undefined || styleRole) && b.type !== "paragraph")
            || ((align || paragraphFormat) && !("children" in b))) invalid("block_type");
          const assigned = styleRole ? setParagraphRole(b, styleRole) : b;
          const styled = characterChange ? formatManuscriptBlock(assigned, marks as ManuscriptFormatChange) : assigned;
          if (!("children" in styled)) {
            blocks[i] = styled;
            continue;
          }
          let local = styled.paragraphFormat;
          if (paragraphFormat) local = patchParagraphFormat(local,paragraphFormat as ParagraphFormatPatch);
          if (firstLineIndent !== undefined && local) local = patchParagraphFormat(local,{firstLine:null});
          blocks[i] = { ...styled, ...(align && { align }), ...(local && {paragraphFormat:local}),
            ...(firstLineIndent !== undefined && { firstLineIndent }) };
        }
        break;
      }
      case "note_text":
      case "note": {
        let count = 0;
        for (const [i, b] of blocks.entries()) {
          blocks[i] = mapRuns(b, n => {
            if (n.type !== "footnote") return n;
            if (edit.op === "note_text") {
              if (n.id !== edit.noteId) return n;
              if (!canEditManuscriptNoteText(n)) invalid(n.referenceTo ? "note_is_reference" : "note_in_editor");
              if (n.text !== edit.expectedText) conflict("text_not_matched");
              count++;
              return replaceManuscriptNoteText(n, edit.text) ?? invalid("note_in_editor");
            }
            if (n.referenceTo === edit.noteId) return { ...n, placement: edit.placement };
            if (n.referenceTo || n.id !== edit.noteId) return n;
            count++;
            return { ...n, placement: edit.placement };
          });
        }
        if (count !== 1) invalid("note_not_found");
        break;
      }
      case "remove_note": {
        const removed: ManuscriptFootnoteRun[] = [];
        const without = (runs: readonly ManuscriptInlineNode[]) => runs.filter(run => {
          if (run.type !== "footnote" || run.id !== edit.noteId) return true;
          if (run.text !== edit.expectedText) conflict("text_not_matched");
          removed.push(run);
          return false;
        });
        blocks = blocks.map(b => "children" in b ? { ...b, children: without(b.children) }
          : b.type === "list" ? { ...b, items: b.items.map(without) }
          : b.type === "table" ? { ...b, rows: b.rows.map(row => row.map(cell => typeof cell === "string" ? cell : without(cell))) } : b);
        if (removed.length !== 1) invalid("note_not_found");
        assertNotesUnused(blocks, removed);
        break;
      }
      default: {
        const i = locate(edit.blockIndex);
        const block = blocks[i]!;
        if (edit.op === "replace") blocks[i] = replaceText(block, edit);
        if (edit.op === "list") {
          if (block.type !== "list") invalid("block_type");
          if (plainBlockText(block) !== withoutNoteMarks(edit.expectedText).trimEnd()) conflict("text_not_matched");
          const items = replaceListEntries(block, edit.items);
          const kept = new Set(items.flat());
          blocks[i] = { ...block, items, ...(edit.ordered !== undefined && { ordered: edit.ordered }) };
          removeNotes(sequence, block.items.flat().filter(run => !kept.has(run)));
        }
        if (edit.op === "block_quotation") {
          if (block.type !== "paragraph" && block.type !== "blockquote") invalid("block_type");
          if ((block.type === "blockquote") === edit.enabled) invalid("nothing_to_change");
          if (block.type === "paragraph") {
            const { firstLineIndent: _indent, ...body } = setParagraphRole(block, "body");
            blocks[i] = { ...body, type: "blockquote" };
          } else blocks[i] = { ...block, type: "paragraph" };
        }
        if (edit.op === "heading") {
          if (block.type !== "heading" && block.type !== "paragraph") invalid("block_type");
          const body = block.type === "paragraph" ? setParagraphRole(block, "body") : block;
          if (edit.level === 0 && body.paragraphFormat?.headingNumbering) {
            // A later edit in this same proposal can promote the paragraph again.
            blocks[i] = { ...body, type: "paragraph", paragraphFormat: patchParagraphFormat(body.paragraphFormat,{headingNumbering:null}) };
          } else blocks[i] = edit.level === 0 ? { ...body, type: "paragraph" } : { ...body, type: "heading", level: edit.level };
        }
        if (edit.op === "remove") {
          if (block.type === "figure") figureChanges[sequence] = { before:figureMetadata(block) };
          const original = plainBlockText(block), expected = withoutNoteMarks(edit.expectedText);
          if (original !== expected && !(block.type === "page_break" && expected === "---") &&
            !(block.type === "table" && expected.trim() && (block.caption === expected || original.startsWith(expected)))) conflict("text_not_matched");
          blocks.splice(i, 1);
          if (block.type === "table") removals[sequence] = { notes: [], rows: block.rows.length, columns: block.rows[0]?.length ?? 0 };
          removeNotes(sequence, manuscriptBlockRuns(block));
        }
        if (edit.op === "cell") {
          if (block.type !== "table" || block.research) invalid("block_type");
          const cell = block.rows[edit.row - 1]?.[edit.column - 1];
          if (cell === undefined) conflict("block_not_found");
          const rows = block.rows.map(row => [...row]);
          const plain = typeof cell === "string" ? cell : cell.length === 1 && cell[0]!.type === "text" && !cell[0]!.href && !cell[0]!.captionReference ? cell[0] : undefined;
          if (plain !== undefined) {
            if ((typeof plain === "string" ? plain : plain.text) !== edit.expectedText) conflict("text_not_matched");
            rows[edit.row - 1]![edit.column - 1] = typeof plain === "string" ? edit.replacementText : [{ ...plain, text: edit.replacementText }];
          } else if (typeof cell !== "string") {
            // Notes, links and fields in the cell stay, as in a paragraph.
            if (manuscriptCellText(cell) !== withoutNoteMarks(edit.expectedText)) conflict("text_not_matched");
            rows[edit.row - 1]![edit.column - 1] = rewriteQuotation(findQuotation([cell], edit.expectedText), edit.expectedText, edit.replacementText);
          }
          blocks[i] = { ...block, rows };
        }
      }
    }
  }
  if (!blocks.length) invalid();
  // Later operations may sort the same table. Resolve new citations once in
  // final reading order without promoting them over an existing source anchor.
  if (newCitations.size) for (const [i,block] of blocks.entries()) {
    const additions=newCitations.get(block.id);
    if (block.type==="table" && additions) {
      try { blocks[i]=researchTableEdit(block,{op:"combineNotes",additions},"ai",invalid); }
      catch { invalid(); }
    }
  }
  // Keep explicit defaults (e.g. endnote -> footnote) for the service merge.
  const content = { ...doc, pageSettings, blocks, ...(wordReview && {wordReview:remapWordReview(wordReview,blocks)}) };
  // Bound repeated copies before decoding and serializing the assembled document.
  if (blocks.reduce((bytes,b) => bytes + (b.type === "figure" ? b.src.length : 0),0) > MAX_MANUSCRIPT_BYTES) invalid("draft_too_large");
  const result = normalizeManuscriptDocument(content, doc);
  const encoded = JSON.stringify(result);
  if (encoded === JSON.stringify(doc)) invalid("nothing_to_change");
  if (Buffer.byteLength(encoded) > MAX_MANUSCRIPT_BYTES) invalid("draft_too_large");
  return { content:{...content,blocks:[...refreshCaptionNumbers(blocks)],...(result.wordReview && {wordReview:result.wordReview})}, ...(reviewResult && {wordReviewChange:reviewResult.wordReviewChange,reviewSummary:reviewResult.summary}), ...(Object.keys(researchChanges).length && {researchChanges}),
    ...(Object.keys(referenceChanges).length && {referenceChanges}),
    ...(Object.keys(figureChanges).length && {figureChanges}), ...(Object.keys(noteSizeChanges).length && {noteSizeChanges}),
    ...(Object.keys(removals).length && {removals}), digest: createHash("sha256").update(encoded).digest("hex") };
}
