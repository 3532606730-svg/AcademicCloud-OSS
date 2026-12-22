import {isDeepStrictEqual} from "node:util";
import {z} from "zod";
import {formatManuscriptRun, manuscriptCellText, type ManuscriptBlockNode, type ManuscriptFormatChange,
  type ManuscriptInlineNode, type ManuscriptTableCell} from "@academiccloud/compute-contracts/manuscript-types";
import {sharedCommentSpan, type ReviewRange, type SharedManuscriptBlock} from "../contracts/shared-manuscript-edits.js";
import {ManuscriptError} from "./validation.js";

const id=z.string().min(1).max(128);
const offset=z.int().nonnegative();
export const selectionLocation=z.strictObject({
  blockId:id,anchor:z.strictObject({
    start:offset,end:offset,item:offset.optional(),row:offset.optional(),column:offset.optional(),cellId:id.optional(),
    endBlockId:id.optional(),endRow:offset.optional(),endColumn:offset.optional(),endCellId:id.optional(),
  }),
});
type Location=z.infer<typeof selectionLocation>;
const graphemes=new Intl.Segmenter("und",{granularity:"grapheme"});
function changed():never {throw new ManuscriptError("conflict");}

// Offsets use visible UTF-16 text, excluding notes, exactly as in the editor.
// The preview and the eventual save resolve the same stored selection.
export function selectionSlices(blocks:readonly ManuscriptBlockNode[],{blockId,anchor}:Location) {
  const first=blocks.findIndex(b=>b.id===blockId);
  const block=blocks[first] ?? changed();
  const {start,end,item,row,column,cellId,endBlockId,endRow,endColumn,endCellId}=anchor;
  const slices:{index:number;start:number;end:number;row?:number;column?:number;item?:number}[]=[];
  let quote="";
  function add(cell:ManuscriptTableCell, index:number, head:boolean, tail:boolean, where:{row?:number;column?:number;item?:number}={}) {
    const text=manuscriptCellText(cell);
    const from=head ? start : 0, to=tail ? end : text.length;
    if (from>to || to>text.length || (head || tail) && from===to) changed();
    const segments=graphemes.segment(text);
    if ((from && segments.containing(from)?.index!==from) || (to<text.length && segments.containing(to)?.index!==to)) changed();
    if (!endBlockId) quote=text.slice(from,to);
    if (from<to) slices.push({index,start:from,end:to,...where});
  }
  if (endBlockId) {
    const span=sharedCommentSpan(blocks as readonly SharedManuscriptBlock[],blockId,anchor as ReviewRange) ?? changed();
    quote=span.quote;
    if (span.coordinates) {
      if (block.type!=="table") changed();
      const {row,column,endRow,endColumn}=span.coordinates;
      for(let r=row;r<=endRow;r++) {
        const cells=block.rows[r] ?? changed();
        for(let c=r===row?column:0;c<=(r===endRow?endColumn:cells.length-1);c++)
          add(cells[c]!,first,r===row && c===column,r===endRow && c===endColumn,{row:r,column:c});
      }
    } else for(let index=first; index<=span.lastIndex; index++) {
      const b=blocks[index]!;
      if (!("children" in b)) changed();
      add(b.children,index,index===first,index===span.lastIndex);
    }
  } else {
    if (endRow!==undefined || endColumn!==undefined || endCellId!==undefined) changed();
    if (row!==undefined || column!==undefined || cellId!==undefined) {
      if (block.type!=="table" || item!==undefined || row===undefined || column===undefined ||
          (cellId!==undefined && block.research?.cells[row]?.[column]?.id!==cellId)) changed();
      add(block.rows[row]?.[column] ?? changed(),first,true,true,{row,column});
    } else if (item!==undefined) {
      if (block.type!=="list") changed();
      add(block.items[item] ?? changed(),first,true,true,{item});
    } else {
      if (!("children" in block)) changed();
      add(block.children,first,true,true);
    }
  }
  if (!quote || quote.length>40_000 || !quote.isWellFormed()) changed();
  return {quote,slices};
}

export function formatSelection(blocks:ManuscriptBlockNode[],selection:Location,expectedText:string,marks:ManuscriptFormatChange) {
  const {quote,slices}=selectionSlices(blocks,selection);
  if (quote!==expectedText) changed();
  function format(cell:ManuscriptTableCell,{start,end}:typeof slices[number]) {
    const nodes:readonly ManuscriptInlineNode[]=typeof cell==="string" ? [{type:"text",text:cell}] : cell;
    let offset=0;
    return nodes.flatMap<ManuscriptInlineNode>(run=>{
      if(run.type!=="text") return [run];
      const left=Math.max(0,start-offset),right=Math.min(run.text.length,end-offset);
      offset+=run.text.length;
      if (left>=right) return [run];
      if (run.captionReference && (left>0 || right<run.text.length)) changed();
      const selected={...run,text:run.text.slice(left,right)};
      const formatted=formatManuscriptRun(selected,marks);
      if (formatted.length===1 && isDeepStrictEqual(formatted[0],selected)) return [run];
      return [...(left ? [{...run,text:run.text.slice(0,left)}] : []),
        ...formatted,
        ...(right<run.text.length ? [{...run,text:run.text.slice(right)}] : [])];
    });
  }
  const block=blocks[slices[0]!.index]!;
  if (block.type==="table") {
    const rows=block.rows.map(row=>row.slice());
    for (const slice of slices) {
      const cells=rows[slice.row!]!;
      const cell=cells[slice.column!]!;
      const runs=format(cell,slice);
      if (typeof cell==="string" && runs.length===1 && isDeepStrictEqual(runs[0],{type:"text",text:cell})) continue;
      cells[slice.column!]=runs;
    }
    blocks[slices[0]!.index]={...block,rows};
  } else for(const slice of slices) {
    const b=blocks[slice.index]!;
    if ("children" in b) blocks[slice.index]={...b,children:format(b.children,slice)};
    else if (b.type==="list") blocks[slice.index]={...b,items:b.items.map((nodes,i)=>i===slice.item?format(nodes,slice):nodes)};
    else changed();
  }
}
