import { selectionLocation, selectionSlices } from "../manuscripts/selection-format.js";
import { providerDigest } from "./provider-model.js";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { canEditManuscriptNoteText, manuscriptBlockRuns, isResearchSourceNote, type ManuscriptFootnoteRun, mergeManuscriptPageSettings, type ManuscriptPageSettings, type ManuscriptBlockNode, type ManuscriptInlineNode } from "@academiccloud/compute-contracts/manuscript-types";
import type { SharedManuscriptDocument } from "../contracts/shared-manuscript-edits.js";
import { blockFootnotes, notePreviews } from "../manuscripts/bibliography.js";
import { applyResearchEdit } from "../manuscripts/research-edits.js";
import { numberManuscriptCaption, renameManuscriptCaption } from "@academiccloud/compute-contracts/manuscript-types";
import { captionPlaceholder, selectedCaptionRun, captionEditTarget, adjustFigure, editManuscript, figureMetadata, priorManuscriptEdits, v51SharedEdits, sharedEditRequests, sharedManuscriptEdits } from "../manuscripts/structured-edits.js";
import { ManuscriptError, normalizeManuscriptDocument } from "../manuscripts/validation.js";
import { SharedProjectError } from "../shared-projects/service.js";
import type { Json } from "./contracts.js";

// The non-review schema is shared with private manuscripts. Native comments
// and decisions still go through the separate, individually approved actions.
const { $schema, ...schema } = z.toJSONSchema(priorManuscriptEdits,{
  override({jsonSchema}) {
    const fields=jsonSchema.properties;
    if (fields?.evidenceIds) {
      delete fields.evidenceIds;
      fields.status={type:"string",enum:["label","unsearched"]};
    }
    if (fields?.cells && typeof fields.cells==="object")
      fields.cells.description="1-based shared cells. Only labels and unsearched cells without private evidence.";
  },
});
export const v49PatchSchema = schema as Json;
const {$schema:_prior,...previous}=z.toJSONSchema(v51SharedEdits);
export const v51PatchSchema=previous as Json;
const {$schema:_shared,...current}=z.toJSONSchema(sharedEditRequests);
export const patchSchema=current as Json;
function invalid():never {throw new SharedProjectError(400,"invalid_input");}
type PatchEdits=z.infer<typeof sharedManuscriptEdits>;
function tableCells(edit:PatchEdits[number]) {
  if (edit.op==="research") return edit.cells;
  if (edit.op==="insert" && edit.block.type==="research_table") return edit.block.cells;
}

function editsFor(value:unknown) {
  const result=sharedManuscriptEdits.safeParse(value);
  if (!result.success) return invalid();
  for (const edit of result.data) {
    if (edit.op==="page" && !Object.keys(edit.settings).length) invalid();
    for (const cell of tableCells(edit) ?? []) {
      const factual=cell.status!=="label" && cell.status!=="unsearched";
      if (factual!==!!cell.sourceNoteIds) invalid();
    }
  }
  return result.data;
}

// The generic argument parser does not enforce nested oneOf branches.
export function validateV49Patch(raw:unknown) {
  for (const edit of editsFor(raw)) if (tableCells(edit)?.some(cell=>cell.sourceNoteIds)) invalid();
}

// A device may request only original locations, never proposed text, in preflight.
export function patchLocations(raw:unknown) {
  return locations(editsFor(raw));
}

function locations(edits:PatchEdits) {
  const first=edits[0];
  const previewSelection=first && "target" in first && first.target==="selection" ? first.selection : undefined;
  const blocks=new Set<number>(), notes=new Set<string>(), texts=new Set<string>(), sources=new Set<string>();
  for (const edit of edits) {
    if (edit.op==="note") notes.add(edit.noteId);
    if (edit.op==="note_text") texts.add(edit.noteId);
    for (const cell of tableCells(edit) ?? []) for (const id of cell.sourceNoteIds ?? []) sources.add(id);
    if (edit.op==="insert" && edit.block.type==="figure") blocks.add(edit.block.sourceBlockIndex);
    if (edit.op==="reference_caption") {
      blocks.add(edit.sourceBlockIndex);
      if (edit.expectedBookmark===undefined) blocks.add(edit.blockIndex);
    }
    if ("blockIndex" in edit && ["number_caption","rename_caption","move","remove","section","toc","figure","research"].includes(edit.op))
      blocks.add(edit.blockIndex);
  }
  if (sources.size>64 || [...sources].some(id=>notes.has(id) || texts.has(id))) invalid();
  return {...(previewSelection && {previewSelection}),...(blocks.size && {previewBlocks:[...blocks]}),...(notes.size && {previewNotes:[...notes]}),
    ...(texts.size && {previewNoteTexts:[...texts]}),...(sources.size && {previewSources:[...sources]})};
}

export function patchContext(document:SharedManuscriptDocument,fields:Record<string,Json>,local:boolean) {
  if (document.schemaVersion!==1 || !document.pageSettings) return invalid();
  const {previewBlocks,previewNotes,previewNoteTexts,previewSources,previewSelection}=local ? patchLocations(fields.edits) : fields;
  const blocks=document.blocks as unknown as ManuscriptBlockNode[];
  const originals:Record<number,unknown>={};
  // Project only the text boundaries needed by captionPlaceholder. Never return note bodies or link URLs.
  const runs=(nodes:readonly ManuscriptInlineNode[])=>nodes.map(node=>node.type==="text"
    ? {type:node.type,text:node.text,...(node.href && {href:true}),...(node.captionReference && {captionReference:true})}
    : {type:node.type});
  for (const index of previewBlocks as number[] ?? []) {
    const block=blocks[index-1] ?? invalid();
    if (block.type==="figure") originals[index]={type:block.type,...figureMetadata(block)};
    else if (block.type==="toc" || block.type==="table" || block.type==="page_break") originals[index]=block;
    else if ("children" in block) originals[index]={type:block.type,children:runs(block.children)};
    else if (block.type==="list") originals[index]={type:block.type,items:block.items.map(runs)};
  }
  const notes=[], noteDigests=[];
  const placements=Array.isArray(previewNotes) ? previewNotes : [];
  const texts=Array.isArray(previewNoteTexts) ? previewNoteTexts : [];
  for (const {note,preview} of notePreviews(blocks,new Set(placements),new Set(texts))) {
    if (preview.placement) {
      if (!canEditManuscriptNoteText(note)) invalid();
      noteDigests.push({id:note.id,digest:providerDigest(note.text)});
    }
    notes.push(preview);
  }
  if (notes.length!==placements.length+texts.length) invalid();
  const retained=new Set<string>();
  if (Array.isArray(previewSources) && Array.isArray(previewBlocks)) for (const index of previewBlocks as number[]) {
    const block=blocks[index-1];
    if (block?.type==="table") for (const run of manuscriptBlockRuns(block))
      if (run.type==="footnote") retained.add(run.referenceTo ?? run.id);
  }
  const {citations,numbers}=citedNotes(blocks,Array.isArray(previewSources) ? previewSources : [],retained);
  notes.push(...citations);
  let selectionDigest:string|undefined, selectedReferenceDigest:string|undefined;
  if (previewSelection!==undefined) {
    const parsed=selectionLocation.safeParse(previewSelection);
    if (!parsed.success) return invalid();
    try {
      selectionDigest=providerDigest(selectionSlices(blocks,parsed.data).quote);
      if (Array.isArray(previewBlocks) && previewBlocks.length) {
        const {blockIndex,bookmark}=selectedCaptionRun(blocks,parsed.data);
        selectedReferenceDigest=providerDigest({blockIndex,bookmark});
      }
    }
    catch (e) { if (e instanceof ManuscriptError) throw new SharedProjectError(409,"revision_conflict"); throw e; }
  }
  const context={originals,notes,...(noteDigests.length && {noteDigests}),...(selectedReferenceDigest && {selectedReferenceDigest}),...(selectionDigest && {selectionDigest}),...(numbers.length && {numbers}),blockCount:blocks.length,pageSettings:document.pageSettings};
  if (Buffer.byteLength(JSON.stringify(context))>112000) invalid();
  return context;
}

// Keep only the public citation and a short excerpt in the approval record.
function citedNotes(blocks:readonly ManuscriptBlockNode[],ids:readonly Json[],retained=new Set<string>()) {
  const wanted=new Set(ids);
  const counts={footnote:0,endnote:0};
  const citations=[], numbers=[];
  if (!wanted.size) return {citations:[],numbers:[]};
  for (const [index,block] of blocks.entries()) for (const note of blockFootnotes(block)) {
    const placement=note.placement ?? "footnote";
    const number=++counts[placement];
    if (retained.has(note.id)) numbers.push({id:note.id,placement,number});
    if (!wanted.delete(note.id)) continue;
    if (!isResearchSourceNote(note)) invalid();
    const {citationLabel,locator,physicalPage}=note.sourceLink!;
    citations.push({id:note.id,number,placement,blockIndex:index+1,excerpt:note.text.trim().slice(0,120).toWellFormed(),
      citationLabel,locator:locator ?? null,physicalPage:physicalPage ?? null});
  }
  if (wanted.size) invalid();
  return {citations,numbers};
}

const citation=z.strictObject({
  id:z.string().min(1).max(64), number:z.int().positive(), placement:z.enum(["footnote","endnote"]),
  blockIndex:z.int().positive(), excerpt:z.string().min(1).max(120), citationLabel:z.string().min(1).max(400),
  locator:z.string().max(200).nullable(), physicalPage:z.int().positive().max(1_000_000).nullable(),
});

// The workstation receives only a projection. Resolve it from the approved
// edition again on dispatch. Never dereference a private card or library ID.
function sourceNotes(edits:PatchEdits,notes:unknown,blocks:Readonly<Record<number,ManuscriptBlockNode>>) {
  const sources=new Map<string,ManuscriptFootnoteRun>();
  const records=new Map<string,z.infer<typeof citation>>();
  if (Array.isArray(notes)) for (const note of notes) {
    const parsed=citation.safeParse(note);
    if (parsed.success) records.set(parsed.data.id,parsed.data);
  }
  const moving=new Set(edits.flatMap(edit=>edit.op==="move" ? [edit.blockIndex] : []));
  for (const edit of edits) for (const cell of tableCells(edit) ?? []) for (const id of cell.sourceNoteIds ?? []) {
    const record=records.get(id) ?? invalid();
    const through=edit.op==="insert" ? edit.after : edit.op==="research" ? edit.blockIndex : 0;
    if (edit.op==="research" && record.blockIndex===through) {
      // Reuse the native note already anchored in this cell. Other cells still need a preceding source.
      const table=blocks[through];
      const prior=table?.type==="table" ? table.rows[cell.row-1]?.[cell.column-1] : undefined;
      if (!prior || typeof prior==="string" || !prior.some(run=>run.type==="footnote" && !run.referenceTo && run.id===id)) invalid();
    }
    // Keep approval coordinates unambiguous when editing the same note or moving either anchor.
    if (record.blockIndex>through || moving.has(record.blockIndex) ||
        moving.has(edit.op==="research" ? edit.blockIndex : through)) invalid();
    if (sources.has(id)) continue;
    const {citationLabel,locator,physicalPage}=record;
    const source:ManuscriptFootnoteRun={type:"footnote",id,placement:record.placement,text:record.excerpt,
      sourceLink:{citationLabel,locator,physicalPage,projectSourceId:null,evidenceCardId:null,libraryId:null,fileId:null,sourceId:null}};
    if (!isResearchSourceNote(source)) invalid();
    sources.set(id,source);
  }
  return sources;
}

// Build the same display on the workstation and server. Discard source blocks
// before the approval record is persisted. Only requested deltas are displayed.
export function patchPreview(before:Record<string,Json>,fields:Record<string,Json>) {
  const {originals,numbers,noteDigests,selectionDigest,selectedReferenceDigest,...preview}=before;
  const retainedNumbers=new Map<string,{placement:string;number:number}>();
  if (Array.isArray(numbers)) for (const item of numbers) {
    if (!item || typeof item!=="object" || Array.isArray(item) || typeof item.id!=="string" ||
        typeof item.number!=="number" || (item.placement!=="footnote" && item.placement!=="endnote")) invalid();
    retainedNumbers.set(item.id,{number:item.number,placement:item.placement});
  }
  const blocks=originals as unknown as Record<number,ManuscriptBlockNode>;
  const current={...blocks};
  const tablesOfContents:Record<number,unknown>={}, sectionBreaks:Record<number,string>={};
  const referenceChanges:Record<number,string>={};
  const researchChanges:Record<number,unknown>={}, figureChanges:Record<number,unknown>={};
  try {
    const edits=editsFor(fields.edits);
    const sources=sourceNotes(edits,before.notes,blocks);
    let page=before.pageSettings as unknown as ManuscriptPageSettings;
    for (const [i,edit] of edits.entries()) {
      if (edit.op==="note_text") {
        const prior=Array.isArray(noteDigests) && noteDigests.find(item=>item && typeof item==="object" && !Array.isArray(item) && item.id===edit.noteId);
        if (!prior || typeof prior!=="object" || Array.isArray(prior) || prior.digest!==providerDigest(edit.expectedText))
          throw new SharedProjectError(409,"revision_conflict");
      }
      if ("target" in edit && edit.target==="selection" && selectionDigest!==providerDigest(edit.expectedText))
        throw new SharedProjectError(409,"revision_conflict");
      if (edit.op==="page") {
        const next=mergeManuscriptPageSettings(page,edit.settings as Partial<ManuscriptPageSettings>);
        if (isDeepStrictEqual(page,next)) invalid();
        page=next;
      }
      if (("blockIndex" in edit && edit.blockIndex>Number(before.blockCount)) ||
        ("after" in edit && edit.after>Number(before.blockCount)) ||
        (edit.op==="format" && typeof edit.target==="number" && edit.target>Number(before.blockCount))) invalid();
      const index="blockIndex" in edit ? edit.blockIndex : 0;
      const block=current[index];
      if (edit.op==="number_caption" || edit.op==="rename_caption") {
        if (block?.type!=="table" && block?.type!=="figure") invalid();
        if ((block.caption ?? "")!==edit.expectedText) throw new SharedProjectError(409,"revision_conflict");
        if (edit.op==="rename_caption") {
          if (edit.expectedText===edit.replacementText) invalid();
          try { current[index]=renameManuscriptCaption(block,edit.replacementText); }
          catch { invalid(); }
        } else {
          current[index]=numberManuscriptCaption(block,block.captionNumber?.bookmark ?? "Preview",edit.sequence,edit.restartLevel);
        }
      }
      if (edit.op==="reference_caption") {
        if (edit.selection && selectedReferenceDigest!==providerDigest({blockIndex:edit.blockIndex,bookmark:edit.expectedBookmark?.toLowerCase()}))
          throw new SharedProjectError(409,"revision_conflict");
        const source=current[edit.sourceBlockIndex];
        if (source?.type!=="table" && source?.type!=="figure") invalid();
        if (edit.expectedBookmark!==undefined) {
          const target=captionEditTarget(source,edit);
          current[edit.sourceBlockIndex]=target.block;
          if (edits.every(e=>e.op==="reference_caption")) referenceChanges[i]=target.text;
        } else if (block) {
          captionPlaceholder(block,edit);
          if (edit.part==="title") current[edit.sourceBlockIndex]=captionEditTarget(source,edit).block;
        }
      }
      if (block?.type==="toc") {
        const {minLevel,maxLevel,pageNumbers,hyperlinks}=block;
        tablesOfContents[index]={minLevel,maxLevel,pageNumbers,hyperlinks};
      }
      if (block?.type==="page_break" && block.section) sectionBreaks[index]=block.section.kind;
      if (edit.op==="section" && block?.type!=="page_break" || edit.op==="toc" && block?.type!=="toc") invalid();
      if (edit.op==="insert" && edit.block.type==="research_table") {
        researchChanges[i]=applyResearchEdit("preview",edit.block,undefined,new Map(),Number(before.revision),i,sources).review;
      } else if (edit.op==="research") {
        if (block?.type!=="table") return invalid();
        const result=applyResearchEdit(block.id,edit,block,new Map(),Number(before.revision),i,sources);
        current[index]=result.table;
        researchChanges[i]={...result.review,changes:result.review.changes.map(({retained,...change})=>({
          ...change,...(retained && {retained:retained.map(id=>({id,...retainedNumbers.get(id)}))}),
        }))};
      } else if (edit.op==="insert" && edit.block.type==="figure") {
        const original=blocks[edit.block.sourceBlockIndex];
        if (original?.type!=="figure") return invalid();
        figureChanges[i]={before:figureMetadata(original),after:figureMetadata(adjustFigure(original,edit.block))};
      } else if (edit.op==="figure" || (block?.type==="figure" && (edit.op==="move" || edit.op==="remove"))) {
        if (block?.type!=="figure") return invalid();
        const after=edit.op==="figure" ? adjustFigure(block,edit.settings) : undefined;
        if (after) current[index]=after;
        figureChanges[i]={before:figureMetadata(block),...(after && {after:figureMetadata(after)})};
      }
    }
    if (edits.every(edit=>edit.op==="page") && isDeepStrictEqual(before.pageSettings,page)) invalid();
  } catch (error) {
    if (error instanceof ManuscriptError || error instanceof Error && error.message==="invalid_caption_number") return invalid();
    throw error;
  }
  return {...preview,sectionBreaks,tablesOfContents,researchChanges,figureChanges,
    ...(Object.keys(referenceChanges).length && {referenceChanges})};
}

export function applyEditionPatch(document:SharedManuscriptDocument,raw:unknown,revision:number):SharedManuscriptDocument {
  if (document.schemaVersion!==1) return invalid();
  try {
    const edits=editsFor(raw);
    const doc=normalizeManuscriptDocument(document);
    const notes=citedNotes(doc.blocks,locations(edits).previewSources ?? []).citations;
    const {content}=editManuscript(doc,edits,revision,new Map(),undefined,sourceNotes(edits,notes,
      Object.fromEntries(doc.blocks.map((block,index)=>[index+1,block]))));
    return {...content};
  } catch (error) {
    if (error instanceof ManuscriptError) {
      if (error.code==="conflict") throw new SharedProjectError(409,"revision_conflict");
      return invalid();
    }
    throw error;
  }
}
