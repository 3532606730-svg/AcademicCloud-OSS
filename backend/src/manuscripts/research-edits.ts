import { createHash } from "node:crypto";
import { z } from "zod";
import { RESEARCH_TABLE_LIMITS, researchNoteReference, researchCellStatuses, manuscriptCellText, researchTableEdit, THREE_LINE_RULES,
  type ManuscriptFootnoteRun, type ResearchTable, type ResearchTableEdit } from "@academiccloud/compute-contracts/manuscript-types";
import { ManuscriptError } from "./validation.js";

const row = z.int().min(1).max(RESEARCH_TABLE_LIMITS.rows);
const column = z.int().min(1).max(RESEARCH_TABLE_LIMITS.columns);
const label = z.string().trim().min(1).max(400);
const line = z.int().min(0).max(96).refine(n => n !== 1);
const rules = z.union([z.literal("three_line"),z.strictObject({
  top:line, header:line, bottom:line, insideH:line, insideV:line, sides:line,
})]).describe("Three-line academic table or widths in eighths of a point. 0 hides a line, otherwise use 2–96.");
const cells = z.array(z.strictObject({
  row, column,
  status:z.enum(researchCellStatuses),
  text:z.string().max(4000).optional(),
  evidenceIds:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u)).min(1).max(8).optional(),
})).min(1).max(256).describe("1-based cells including header. Supply project evidence IDs for every claim, even not_found (limited search). label is for non-factual dimensions only.");
const attributes = { caption:label.optional(), cells:cells.optional(), rules:rules.optional() };
export const researchInsert = z.strictObject({op:z.literal("insert"),after:z.int().min(0).max(5000),
  block:z.strictObject({type:z.literal("research_table"), columns:z.array(label).min(1).max(32),
    dataRows:z.int().min(1).max(199), ...attributes})});
export const researchEdit = z.strictObject({
  op:z.literal("research"), blockIndex:z.int().min(1).max(5000),
  appendRows:z.int().min(1).max(199).optional(), appendColumns:z.array(label).min(1).max(31).optional(),
  span:z.union([z.strictObject({op:z.literal("merge"),row,column,count:z.int().min(2).max(RESEARCH_TABLE_LIMITS.columns)}),
    z.strictObject({op:z.literal("split"),row,column})]).optional().describe("Before sorting, horizontally merge adjacent physical cells or split one. Split keeps the contents in the first cell."),
  sort:z.strictObject({column, descending:z.boolean().optional()}).optional(),
  ...attributes,
}).describe("Enable or update one research table. Append columns and rows first, then edit cells, then sort. Never overwrite manual corrections.");
// Shared editions can reference only their own previously published notes.
// Citation IDs and evidence-card IDs have separate input contracts.
const sharedCells=z.array(cells.element.omit({evidenceIds:true}).extend({
  sourceNoteIds:z.array(z.string().min(1).max(64)).min(1).max(8).optional(),
})).min(1).max(256).describe("1-based cells. For each factual status, copy sourceNoteIds from preceding native source notes in this edition. Never use private records. label is non-factual; unsearched is empty.");
export const sharedResearchInsert=researchInsert.extend({block:researchInsert.shape.block.extend({cells:sharedCells.optional()})});
export const sharedResearchEdit=researchEdit.extend({cells:sharedCells.optional()});
export type ResearchSource = Pick<ManuscriptFootnoteRun,"text"|"sourceLink"> & {editionDigest?:string};
type TableInput = z.infer<typeof researchInsert>["block"] | z.infer<typeof researchEdit>
  | z.infer<typeof sharedResearchInsert>["block"] | z.infer<typeof sharedResearchEdit>;

function invalid():never { throw new ManuscriptError("invalid_input"); }

export function applyResearchEdit(id:string, input:TableInput, previous:ResearchTable | undefined,
  sources:ReadonlyMap<string,ResearchSource>, revision:number, sequence:number,
  sourceNotes?:ReadonlyMap<string,ManuscriptFootnoteRun>) {
  let serial = 0;
  const newId = () => createHash("sha256").update(JSON.stringify([id,revision,sequence,++serial])).digest("hex").slice(0,32);
  let table: ResearchTable = previous ?? ("columns" in input ? {
    type:"table",id,headerRow:true,rows:Array.from({length:1 + input.dataRows},()=>input.columns.map(()=>"")),
  } : invalid());
  function apply(edit:ResearchTableEdit) {
    try { table = researchTableEdit(table,edit,"ai",newId,sourceNotes); }
    catch { invalid(); }
  }
  if (!table.research) apply({op:"enable"});
  const initial=table;
  if (input.caption) table = {...table,caption:input.caption};
  const columns = "columns" in input ? input.columns : input.appendColumns ?? [];
  if (columns.length && !table.headerRow) invalid();
  for (const [i,text] of columns.entries()) {
    if (previous) apply({op:"appendColumn"});
    apply({op:"cell",row:0,column:previous ? table.rows[0]!.length-1 : i,text,status:"label"});
  }
  if ("op" in input) {
    for (let n = 0; n < (input.appendRows ?? 0); n++) apply({op:"appendRow"});
  }
  const seen = new Set<string>();
  const updates: Extract<ResearchTableEdit,{op:"cell"}>[] = [];
  const changes = [];
  for (const cell of input.cells ?? []) {
    const r = cell.row-1, c = cell.column-1;
    const meta = table.research?.cells[r]?.[c] ?? invalid();
    if (seen.has(meta.id) || meta.manual || (table.headerRow && !r && cell.status !== "label")) invalid();
    seen.add(meta.id);
    const old = table.rows[r]![c]!;
    const prior = typeof old === "string" ? old : manuscriptCellText(old);
    const refs="sourceNoteIds" in cell ? cell.sourceNoteIds : undefined;
    const evidence="evidenceIds" in cell ? cell.evidenceIds : undefined;
    if (refs && (evidence || !sourceNotes)) invalid();
    const ids = refs ?? evidence ?? [];
    if (cell.status === "label" || cell.status === "unsearched") {
      if (ids.length || (meta.status !== "label" && meta.status !== "unsearched")) invalid();
    } else if (!ids.length || new Set(ids).size !== ids.length) invalid();
    const retained=typeof old!=="string" ? old.flatMap(run=>run.type==="footnote" ? [run.referenceTo ?? run.id] : []) : [];
    if (refs && refs.every(key=>retained.includes(key)) && (cell.text ?? prior)===prior && cell.status===meta.status) invalid();
    const notes = ids.map(key => {
      if (refs) {
        const note=sourceNotes?.get(key) ?? invalid();
        return researchNoteReference(note,newId());
      }
      const {text,sourceLink} = sources.get(key) ?? invalid();
      return {type:"footnote" as const,id:newId(),text,...(sourceLink && {sourceLink})};
    });
    updates.push({op:"cell",row:r,column:c,status:cell.status,...(cell.text !== undefined && {text:cell.text}),
      ...(notes.length && {notes})});
    changes.push({row:cell.row,column:cell.column,previousText:prior,previousStatus:meta.status,
      ...(retained.length && sourceNotes && {retained}),
      ...(retained.length && !sourceNotes && {retainedCount:retained.length})});
  }
  if (updates.length) apply({op:"fill",cells:updates});
  if (input.rules) {
    // The approval store sorts object keys. Both runs must hash the same Word structure.
    const {top,header,bottom,insideH,insideV,sides} = input.rules === "three_line" ? THREE_LINE_RULES : input.rules;
    apply({op:"rules",rules:{top,header,bottom,insideH,insideV,sides}});
  }
  if ("op" in input && input.span) {
    const span=input.span;
    apply({...span,row:span.row-1,column:span.column-1});
  }
  if ("op" in input && input.sort) apply({op:"sort",column:input.sort.column-1,descending:!!input.sort.descending});
  const additions = updates.flatMap(update => update.notes?.filter(n=>!n.referenceTo).map(n=>n.id) ?? []);
  return {table,initial,additions,review:{caption:table.caption ?? "",rows:table.rows.length,columns:table.columnWidthsTwips?.length ?? table.rows[0]!.length,
    previousCaption:previous?.caption ?? "", enabled:!previous?.research,changes}};
}
