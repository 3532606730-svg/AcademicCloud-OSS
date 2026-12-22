import { manuscriptCellText, type ManuscriptBlockNode } from "@academiccloud/compute-contracts/manuscript-types";
import { sharedCommentSpan, type SharedManuscriptBlock as Block } from "../contracts/shared-manuscript-edits.js";
import type { Json, WorkspaceContext } from "./contracts.js";

type Navigation = WorkspaceContext["navigation"];
type Word = NonNullable<Navigation["word"]>;
export type VerifiedDraft = readonly Block[];

export function validWordPosition(word:Word, blocks:readonly Block[], offset=0) {
  return resolveWordPosition(word,blocks,offset)!==false;
}

// true denotes a verified cursor or block without a selection.
function resolveWordPosition(word:Word, blocks:readonly Block[], offset=0):boolean|string {
  const {blockId, blockIndex, anchor}=word;
  if (!blockId && blockIndex===undefined) return true;
  const index=blockIndex===undefined ? blocks.findIndex(b=>b.id===blockId) : blockIndex-offset;
  const block=blocks[index] as unknown as ManuscriptBlockNode|undefined;
  if (!block || (blockId && block.id!==blockId)) return false;
  if (!anchor) return true;
  if (anchor.endBlockId) return sharedCommentSpan(blocks,block.id,anchor)?.quote ?? false;
  const {row,column,item,start,end,cellId}=anchor;
  let text:string;
  if (row!==undefined && column!==undefined) {
    if (block.type!=="table" || block.rows[row]?.[column]===undefined ||
        (cellId!==undefined && block.research?.cells[row]?.[column]?.id!==cellId)) return false;
    text=manuscriptCellText(block.rows[row]![column]!);
  } else if (item!==undefined) {
    if (block.type!=="list" || !block.items[item]) return false;
    text=manuscriptCellText(block.items[item]);
  } else {
    if (!("children" in block)) return false;
    text=manuscriptCellText(block.children);
  }
  if (start<0 || start>end || end>text.length || !text.slice(0,start).isWellFormed()) return false;
  if (start===end) return true;
  const quote=text.slice(start,end);
  return quote.isWellFormed() ? quote : false;
}

type ReadValue = Record<string,Json>;
const record=(v:Json|undefined):v is ReadValue=>!!v && typeof v==="object" && !Array.isArray(v);

// Only annotate the detached, authorized read window. A private window's rendered
// text includes note numbers and list prefixes, so slice the verified original.
export function wordSelectionForRead(navigation:Navigation, value:ReadValue, privateBlocks?:readonly Block[]) {
  const {word,manuscriptId}=navigation;
  if (!word?.anchor || !word.blockId || word.reviewId) return;
  const {anchor,blockId,revision}=word;
  let blocks:readonly Block[];
  if (word.editionId) {
    const e=value.edition;
    if (!record(e) || e.id!==word.editionId || e.revision!==revision || e.sharedId!==(word.sharedId??null) ||
        !record(e.document) || !Array.isArray(e.document.blocks)) return;
    blocks=e.document.blocks as Block[];
    // IDs are stable and unique within an edition. Verification already checked
    // the absolute position; here we have only the tool's page of blocks.
  } else {
    const ms=value.manuscript;
    if (!privateBlocks || !manuscriptId || !record(ms) || ms.manuscriptId!==manuscriptId || ms.revision!==revision ||
        !Array.isArray(value.blocks)) return;
    if (ms.projectId!==undefined && ms.projectId!==navigation.researchProjectId) return;
    const start=word.blockIndex ?? privateBlocks.findIndex(b=>b.id===blockId);
    // Excerpts have an absolute index but no block id. Only return characters
    // already present at the verified offsets in this note-free excerpt.
    if (value.openingQuote) {
      const excerpt=value.blocks[0];
      if (!record(excerpt) || excerpt.excerpt!==true || excerpt.index!==start+1 ||
          !record(value.openingQuote) || typeof value.openingQuote.text!=="string" ||
          anchor.endBlockId || anchor.row!==undefined || anchor.item!==undefined || anchor.end>value.openingQuote.text.length) return;
      const selected=resolveWordPosition(word,privateBlocks);
      if (typeof selected==="string" && selected.length<=4000 &&
          selected===value.openingQuote.text.slice(anchor.start,anchor.end)) return selected;
      return;
    }
    const pos=value.blocks.findIndex(b=>record(b) && b.id===blockId);
    const first=value.blocks[pos];
    if (start<0 || !record(first) || first.index!==start+1) return;
    if (Array.isArray(first.cells)) {
      if (anchor.endBlockId || anchor.row===undefined || anchor.column===undefined ||
          !first.cells.some(c=>record(c) && c.row===anchor.row!+1 && c.column===anchor.column!+1)) return;
    } else {
      const end=anchor.endBlockId ? privateBlocks.findIndex(b=>b.id===anchor.endBlockId) : start;
      if (end<start || (value.truncated && value.nextStartBlock===end+1)) return;
      for (let i=start;i<=end;i++) {
        const part=value.blocks[pos+i-start];
        if (!record(part) || part.id!==privateBlocks[i]?.id || part.index!==i+1 || typeof part.text!=="string") return;
      }
    }
    blocks=privateBlocks;
  }
  const {blockIndex:_,...relative}=word;
  const selected=resolveWordPosition(word.editionId ? relative : word,blocks);
  if (typeof selected==="string" && selected.length && selected.length<=4000) return selected;
}

interface ReviewPage {
  edition:{id:string;sharedId:string|null;revision:number;document:{blocks:Block[];wordReview?:{
    comments:{sharedThreadId?:string}[];revisions:{sharedRevisionId?:string}[]}}};
  suggestions:{id:string;detached?:boolean;status:string}[];
  nextStartBlock:number|null; nextStartReview:number|null; nextStartWordReview:number|null;
  reviewDigest:string;
}

// Use the same live, account-scoped review view as the tool. Never copy its
// body, access binding, file authors or discussion text into the navigation.
export async function verifySharedWord(word:Word, read:(query:Record<string,unknown>)=>Promise<unknown>, afterWrite=false) {
  const {editionId,sharedId,reviewId}=word;
  let startBlock=word.blockIndex ?? 0, startReview=0, startWordReview=0;
  let digest:string|undefined;
  const blocks:Block[]=[];
  let located=false, reviewed=!reviewId;
  for (;;) {
    const page=await read({editionId,...(sharedId && {sharedId}),startBlock,startReview,startWordReview}) as ReviewPage;
    const {edition,reviewDigest}=page;
    if (!edition || edition.id!==editionId || edition.sharedId!==(sharedId ?? null) ||
        !reviewDigest || (digest && digest!==reviewDigest)) return false;
    if (afterWrite) return true; // Only access is checked. The original location is no longer projected.
    if (edition.revision!==word.revision) return false;
    digest=reviewDigest;
    if (!located) {
      blocks.push(...edition.document.blocks);
      located=validWordPosition(word,blocks,word.blockIndex ?? 0);
      if (!located) {
        // A bound block already in this page cannot move to another page.
        if (word.blockIndex!==undefined && (!word.anchor?.endBlockId || blocks[0]?.id!==word.blockId ||
            blocks.some(b=>b.id===word.anchor?.endBlockId))) return false;
        if (!page.nextStartBlock || page.nextStartBlock<=startBlock || page.nextStartBlock>=5000) return false;
        startBlock=page.nextStartBlock;
      }
    }
    if (reviewId && !reviewed) {
      const native=edition.document.wordReview;
      reviewed=!!(native?.comments.some(c=>c.sharedThreadId===reviewId) ||
        native?.revisions.some(r=>r.sharedRevisionId===reviewId) ||
        page.suggestions.some(s=>s.id===reviewId && s.status!=="withdrawn" && !s.detached));
      if (!reviewed) {
        const isWord=reviewId.startsWith("word_");
        const next=isWord ? page.nextStartWordReview : page.nextStartReview;
        if (!next || next<=(isWord ? startWordReview : startReview) || next>10000) return false;
        if (isWord) startWordReview=next;
        else startReview=next;
      }
    }
    if (located && reviewed) return true;
  }
}
