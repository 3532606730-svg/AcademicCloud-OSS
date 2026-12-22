import { validTypography, type ManuscriptTypography } from "./manuscript-format.js";
import { MAX_MANUSCRIPT_RUNS, validWordReview, type ManuscriptBlockNode, type ManuscriptInlineNode,
  type ManuscriptTableCell, type ManuscriptTextRun, type WordReview, type WordReviewRevision } from "./manuscript-types.js";

/** Only properties that changed are recorded. A missing side inherits the
 * property. A false bold override is significant for headings. */
export type WordRunFormat=Pick<ManuscriptTextRun,"bold"|"italic"|"underline"|"typography">;
export interface WordFormatChange {
  readonly before:WordRunFormat;
  readonly after:WordRunFormat;
}

const toggles=["bold","italic","underline"] as const;
function object(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value);
}
function validFormat(value:unknown):value is WordRunFormat {
  return object(value) && Object.entries(value).every(([key,v])=>
    key==="typography" ? validTypography(v) : key==="bold" ? typeof v==="boolean" :
      (key==="underline" || key==="italic") && v===true);
}

function properties(a:WordRunFormat,b:WordRunFormat) {
  return new Set([...Object.keys(a.typography ?? {}),...Object.keys(b.typography ?? {})] as (keyof ManuscriptTypography)[]);
}

export function validWordFormatChange(value:unknown):value is WordFormatChange {
  if (!object(value) || Object.keys(value).length!==2 || !validFormat(value.before) || !validFormat(value.after)) return false;
  const {before,after}=value;
  let changed=false;
  for (const key of toggles) {
    if (before[key]===undefined && after[key]===undefined) continue;
    if (before[key]===after[key]) return false;
    changed=true;
  }
  for (const key of properties(before,after)) {
    if (before.typography?.[key]===after.typography?.[key]) return false;
    changed=true;
  }
  return changed;
}

function difference(a:WordRunFormat,b:WordRunFormat):WordRunFormat {
  const result:Record<string,unknown>={};
  for (const key of toggles) {
    if (a[key]!==b[key] && (key==="bold" ? a[key]!==undefined : a[key])) result[key]=a[key];
  }
  const typography=Object.fromEntries(Object.entries(a.typography ?? {}).filter(([key,value])=>
    b.typography?.[key as keyof ManuscriptTypography]!==value));
  if (Object.keys(typography).length) result.typography=typography;
  return result;
}

export function wordFormatDifference(before:WordRunFormat,after:WordRunFormat):WordFormatChange|undefined {
  const change={before:difference(before,after),after:difference(after,before)};
  return validWordFormatChange(change) ? change : undefined;
}

/** Reconstruct the prior run without reverting later, unrelated edits. */
export function restoreWordFormat(run:WordRunFormat,{before,after}:WordFormatChange):WordRunFormat {
  const result:Record<string,unknown>={};
  for (const key of toggles) {
    const value=Object.hasOwn(after,key) || Object.hasOwn(before,key) ? before[key] : run[key];
    if (value!==undefined) result[key]=value;
  }
  const typography={...run.typography,...before.typography};
  for (const key of Object.keys(after.typography ?? {}) as (keyof ManuscriptTypography)[]) {
    if (!Object.hasOwn(before.typography ?? {},key)) delete typography[key];
  }
  if (Object.keys(typography).length) result.typography=typography;
  return result;
}

function runs(cell:ManuscriptTableCell):readonly ManuscriptInlineNode[] {
  return typeof cell==="string" ? [{type:"text",text:cell}] : cell;
}

function target(block:ManuscriptBlockNode,change:WordReviewRevision) {
  const {row,column}=change.anchor;
  return "children" in block ? block.children :
    block.type==="table" && row!==undefined && column!==undefined ? block.rows[row]?.[column] : undefined;
}

// Validate against the actual reading. A stale review must never overwrite
// a later local change to the same property or cross a note reference.
export function matchesWordFormat(block:ManuscriptBlockNode,change:WordReviewRevision) {
  const cell=target(block,change);
  if (cell===undefined || !validWordFormatChange(change.formatChange)) return false;
  const {before,after}=change.formatChange;
  const keys=properties(before,after);
  const {start,end}=change.anchor;
  let offset=0;
  for (const run of runs(cell)) {
    if (run.type==="footnote") {
      if (offset>start && offset<end) return false;
      continue;
    }
    offset+=run.text.length;
    if (offset<=start || !run.text) continue;
    for (const key of toggles) {
      if (before[key]===undefined && after[key]===undefined) continue;
      if ((key==="bold" ? run[key] : run[key] || undefined)!==after[key]) return false;
    }
    for (const key of keys) if (run.typography?.[key]!==after.typography?.[key]) return false;
    if (offset>=end) return true;
  }
  return false;
}

export function decideWordFormatting(blocks:readonly ManuscriptBlockNode[],review:WordReview,id:string,accept:boolean) {
  const change=review.revisions.find(r=>r.id===id);
  if (change?.kind!=="format" || !change.formatChange || !validWordReview(review,blocks)) return;
  const wordReview={...review,revisions:review.revisions.filter(r=>r!==change)};
  const result=[...blocks];
  if (accept) return {blocks:result,wordReview};
  const {blockId,start,end,row,column}=change.anchor;
  const index=blocks.findIndex(b=>b.id===blockId);
  const block=blocks[index]!;
  const children:ManuscriptInlineNode[]=[];
  let offset=0;
  for (const run of runs(target(block,change)!)) {
    if (run.type==="footnote") { children.push(run); continue; }
    const a=Math.max(0,start-offset),b=Math.min(run.text.length,end-offset);
    offset+=run.text.length;
    if (a>=b) { children.push(run); continue; }
    if (a) children.push({...run,text:run.text.slice(0,a)});
    children.push({type:"text",text:run.text.slice(a,b),...restoreWordFormat(run,change.formatChange)});
    if (b<run.text.length) children.push({...run,text:run.text.slice(b)});
  }
  if (children.length>MAX_MANUSCRIPT_RUNS) return;
  if ("children" in block) result[index]={...block,children};
  else if (block.type==="table" && row!==undefined && column!==undefined) {
    const rows=[...block.rows], cells=[...rows[row]!];
    cells[column]=children;
    rows[row]=cells;
    result[index]={...block,rows};
  } else return;
  return {blocks:result,wordReview};
}
