import {manuscriptCellText, type ManuscriptBlockNode, type ManuscriptInlineNode, type ManuscriptFootnoteRun,
  type ManuscriptTableCell} from "./manuscript-types.js";
import {validManuscriptTableGrid, defaultNoteTableWidthTwips} from "./manuscript-footnote-layout.js";

export const RESEARCH_TABLE_LIMITS = { rows: 2000, columns: 100 } as const;
export const BODY_TABLE_LIMITS = { rows: 200, columns: 32 } as const;

export type ResearchTable = Extract<ManuscriptBlockNode,{type:"table"}>;
export const researchCellStatuses = ["label","unsearched","attested","negated","not_found","inferred","disputed"] as const;
export type ResearchCellStatus = typeof researchCellStatuses[number];
export type ResearchCell = {readonly id:string; readonly status:ResearchCellStatus; readonly manual:boolean};
export type ResearchMetadata = {readonly cells:readonly (readonly ResearchCell[])[]};
/** Word measures border widths in eighths of a point. Zero explicitly turns a rule off. */
export type ResearchTableRules = Readonly<Record<"top"|"header"|"bottom"|"insideH"|"insideV"|"sides",number>>;
export const THREE_LINE_RULES:ResearchTableRules=Object.freeze({top:12,header:6,bottom:12,insideH:0,insideV:0,sides:0});

export function validResearchRules(value:unknown):value is ResearchTableRules {
  return !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).length===6 &&
    Object.keys(THREE_LINE_RULES).every(key=>{
      const n=(value as Record<string,number>)[key];
      return n===0 || (typeof n==="number" && Number.isInteger(n) && n>=2 && n<=96);
    });
}

export function validResearchMetadata(value:unknown,rows:readonly (readonly unknown[])[]):value is ResearchMetadata {
  if (!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).length!==1) return false;
  const {cells}=value as ResearchMetadata;
  const ids=new Set<string>();
  return Array.isArray(cells) && cells.length===rows.length && cells.every((row,r)=>
    Array.isArray(row) && row.length===rows[r]!.length && row.every((cell:ResearchCell)=>{
      if (!cell || typeof cell!=="object" || Array.isArray(cell) || Object.keys(cell).length!==3 ||
        typeof cell.manual!=="boolean" || !researchCellStatuses.includes(cell.status) ||
        typeof cell.id!=="string" || !/^[\w.:-]{1,128}$/u.test(cell.id) || ids.has(cell.id)) return false;
      ids.add(cell.id);
      return true;
    }));
}

/** An already cited location in the manuscript. This does not grant access to the original. */
export function isResearchSourceNote(note:ManuscriptFootnoteRun):boolean {
  const link=note.sourceLink;
  return !note.referenceTo && !!note.text.trim() && !!link?.citationLabel?.trim() &&
    (!!link.locator?.trim() || (Number.isSafeInteger(link.physicalPage) && Number(link.physicalPage)>0));
}

export function researchNoteReference(note:ManuscriptFootnoteRun,id:string):ManuscriptFootnoteRun {
  requireTable(isResearchSourceNote(note) && note.id && id && note.id!==id,"missing_research_evidence");
  return {type:"footnote",id,text:"",referenceTo:note.id,...(note.placement==="endnote" && {placement:"endnote"})};
}

type CellEdit = {op:"cell"; row:number; column:number; text?:string; status?:ResearchCellStatus;
      notes?:readonly ManuscriptFootnoteRun[]; manual?:boolean};
export type ResearchTableEdit =
  | {op:"enable"|"appendRow"|"appendColumn"}
  | {op:"combineNotes"; targets?:ReadonlySet<string>; additions?:ReadonlySet<string>}
  | CellEdit
  | {op:"batch"; cells:readonly {row:number;column:number}[]; manual?:boolean; status?:ResearchCellStatus}
  | {op:"fill"; cells:readonly CellEdit[]}
  | {op:"rules"; rules:ResearchTableRules}
  | {op:"sort"; column:number; descending?:boolean}
  | {op:"merge"; row:number; column:number; count:number}
  | {op:"split"; row:number; column:number};

function requireTable(test:unknown,reason="invalid_research_table"):asserts test {
  if (!test) throw new Error(reason);
}
const hasContent=(cell:ManuscriptTableCell)=>typeof cell==="string" ? !!cell : cell.some(n=>n.type==="footnote" || !!n.text);
const validIndex=(n:number,length:number)=>Number.isInteger(n) && n>=0 && n<length;

function editCell(cell:ManuscriptTableCell,meta:ResearchCell,edit:Extract<ResearchTableEdit,{op:"cell"}>,human:boolean,sourceNotes?:ReadonlyMap<string,ManuscriptFootnoteRun>) {
  requireTable(human || (!meta.manual && edit.manual===undefined),"manual_research_cell");
  const status=edit.status ?? meta.status;
  let value=cell;
  if (edit.text!==undefined && edit.text!==manuscriptCellText(cell)) {
    if (typeof cell==="string") value=edit.text;
    else {
      // A text edit must not silently coalesce mixed typography or move an embedded note.
      const text=cell.filter(n=>n.type==="text");
      requireTable(text.length<=1 && !text[0]?.href,"complex_research_cell");
      value=text.length ? cell.map(n=>n.type==="text" ? {...n,text:edit.text!} : n) :
        [{type:"text",text:edit.text},...cell];
    }
  }
  if (edit.notes?.length) {
    // Rechecking a reading against an existing reference keeps the original
    // anchor and typography. Only new sources need an additional marker.
    const existing = new Set(typeof cell==="string" ? [] : cell.flatMap(n=>n.type==="footnote" ? [n.referenceTo ?? n.id] : []));
    const additions=edit.notes.filter(n=>!n.referenceTo || !existing.has(n.referenceTo));
    if (additions.length) value=[...(typeof value==="string" ? [{type:"text" as const,text:value}] : value),...additions];
  }
  if (!human) {
    if (status==="unsearched") requireTable(!hasContent(value),"unsearched_research_cell");
    else if (status!=="label") {
      const changed=status!==meta.status || manuscriptCellText(value)!==manuscriptCellText(cell);
      const evidence=changed ? edit.notes : typeof value==="string" ? [] : value;
      requireTable(evidence?.some(n=>{
        if (n.type!=="footnote") return false;
        if (!n.referenceTo) return n.text.trim() && n.sourceLink?.evidenceCardId;
        const target=sourceNotes?.get(n.referenceTo);
        return target && isResearchSourceNote(target) && (target.placement ?? "footnote")===(n.placement ?? "footnote");
      }),"missing_research_evidence");
    } else requireTable(meta.status==="label" || !hasContent(cell),"research_status_conflict");
  }
  return {value,meta:{id:meta.id,status,manual:edit.manual ?? human}};
}

/** Only identical, simple evidence notes can share a Word footnote. A note
 * already targeted by another block must keep its identity. */
function combineNotes(rows:ManuscriptTableCell[][],targets?:ReadonlySet<string>,additions?:ReadonlySet<string>) {
  const originals=new Map<string,string>();
  const keys=new Map<string,string>();
  const protectedIds=new Set(targets);
  for (const row of rows) for (const cell of row) if (typeof cell!=="string")
    for (const item of cell) if (item.type==="footnote" && item.referenceTo) protectedIds.add(item.referenceTo);
  for (const row of rows) for (const [i,cell] of row.entries()) {
    if (typeof cell==="string") continue;
    const cited=new Set<string>();
    row[i]=cell.flatMap<ManuscriptInlineNode>(item=>{
      if (item.type!=="footnote") {
        // Merged cells retain distinct passages and their individual markers.
        if (item.text) cited.clear();
        return item;
      }
      if (item.referenceTo) {
        const key=keys.get(item.referenceTo);
        if (key) cited.add(key);
        return item;
      }
      if (!item.sourceLink?.evidenceCardId || item.noteFormat ||
          item.markers || item.layout || item.paragraphStyle) return item;
      // Saved links and freshly resolved cards can have a different property order.
      const key=JSON.stringify([Object.entries(item.sourceLink).sort(([a],[b])=>a<b?-1:a>b?1:0),item.placement ?? "footnote",item.text]);
      const added=additions?.has(item.id);
      if (added && cited.has(key) && !protectedIds.has(item.id)) return [];
      cited.add(key);
      const prior=originals.get(key);
      if (!prior || protectedIds.has(item.id) || (additions && !added)) {
        originals.set(key,item.id);
        keys.set(item.id,key);
        return item;
      }
      return {type:"footnote",id:item.id,text:"",referenceTo:prior,...(item.placement && {placement:item.placement})};
    });
  }
}

// A new first occurrence after sorting owns the original note. Swap the two
// anchors, keeping the native note ID and all internal/external targets intact.
function orderNotes(rows:ManuscriptTableCell[][]) {
  const first=new Map<string,ManuscriptFootnoteRun>();
  const swap=new Map<string,ManuscriptFootnoteRun>();
  for (const row of rows) for (const cell of row) if (typeof cell!=="string") for (const item of cell) {
    if (item.type!=="footnote") continue;
    const key=item.referenceTo ?? item.id;
    const earlier=first.get(key);
    if (!earlier) first.set(key,item);
    else if (item.sourceLink?.evidenceCardId && !item.referenceTo && earlier.referenceTo===item.id) {
      swap.set(earlier.id,item);
      swap.set(item.id,earlier);
    }
  }
  if (swap.size) for (const row of rows) for (const [i,cell] of row.entries()) if (typeof cell!=="string")
    row[i]=cell.map(n=>n.type==="footnote" ? swap.get(n.id) ?? n : n);
}

/** Edit the existing Word grid. Source notes travel with inline runs. Project authorization,
 * quote verification and checking references outside this table belong to the document owner. */
export function researchTableEdit(table:ResearchTable,edit:ResearchTableEdit,actor:"human"|"ai",newId:()=>string,
  sourceNotes?:ReadonlyMap<string,ManuscriptFootnoteRun>):ResearchTable {
  requireTable(table.rows.length && table.rows.every(row=>row.length) && validManuscriptTableGrid(table));
  const fresh=(r:number,manual=false):ResearchCell=>({id:newId(),manual,status:!r && table.headerRow ? "label" : "unsearched"});
  const check=(result:ResearchTable)=>{
    requireTable(validManuscriptTableGrid(result));
    return result;
  };
  if (edit.op==="enable") return table.research ? table : check({...table,
    research:{cells:table.rows.map((row,r)=>row.map(cell=>fresh(r,hasContent(cell))))}});
  if (edit.op==="rules") {
    const {borderless:_,...format}=table.tableFormat ?? {};
    return check({...table,tableFormat:{...format,rules:edit.rules}});
  }
  requireTable(table.research,"not_research_table");
  const human=actor==="human";
  const rows=table.rows.map(row=>[...row]);
  const cells=table.research.cells.map(row=>[...row]);
  const align=table.tableFormat?.alignments?.map(row=>[...row]);
  const cantSplitRows=table.tableFormat?.cantSplitRows?.slice();
  let widths=table.columnWidthsTwips && [...table.columnWidthsTwips];
  let spans=table.columnSpans?.map(row=>[...row]);
  const columns=widths?.length ?? Math.max(...rows.map(row=>row.length));
  const rectangular=spans || rows.every(row=>row.length===columns);
  if (edit.op==="combineNotes") combineNotes(rows,edit.targets,edit.additions);
  else if (edit.op==="batch" || edit.op==="fill" || edit.op==="cell") {
    const updates:readonly CellEdit[]=edit.op==="cell" ? [edit] : edit.op==="fill" ? edit.cells :
      edit.cells.map(({row,column})=>({op:"cell",row,column,...(edit.status && {status:edit.status}),
        ...(edit.manual!==undefined && {manual:edit.manual})}));
    requireTable(updates.length && (edit.op!=="batch" || human));
    for (const update of updates) {
      const {row:r,column:c}=update;
      requireTable(validIndex(r,rows.length) && validIndex(c,rows[r]!.length),"invalid_research_cell");
      const result=editCell(rows[r]![c]!,cells[r]![c]!,update,human,sourceNotes);
      rows[r]![c]=result.value;
      cells[r]![c]=result.meta;
    }
  } else if ("row" in edit) {
    const {row:r,column:c}=edit;
    requireTable(validIndex(r,rows.length) && validIndex(c,rows[r]!.length),"invalid_research_cell");
    const row=rows[r]!, meta=cells[r]!;
    if (edit.op==="merge") {
      const count=edit.count;
      requireTable(rectangular && Number.isInteger(count) && count>=2 && c+count<=row.length);
      const items=row.slice(c,c+count);
      const selected=meta.slice(c,c+count);
      requireTable(human || !selected.some(m=>m.manual),"manual_research_cell");
      const occupied=selected.filter((_,i)=>hasContent(items[i]!));
      requireTable(occupied.every(m=>m.status===occupied[0]!.status),"research_status_conflict");
      const joined:ManuscriptInlineNode[]=[];
      for (const item of items.filter(hasContent)) {
        if (joined.length) joined.push({type:"text",text:"\n"});
        joined.push(...(typeof item==="string" ? [{type:"text" as const,text:item}] : item));
      }
      spans ??= rows.map(cells=>cells.map(()=>1));
      widths ??= Array(columns).fill(Math.floor(defaultNoteTableWidthTwips/columns));
      const width=spans[r]!.slice(c,c+count).reduce((sum,n)=>sum+n,0);
      spans[r]!.splice(c,count,width);
      align?.[r]!.splice(c+1,count-1);
      row.splice(c,count,joined.length ? joined : "");
      meta.splice(c,count,{...(occupied[0] ?? selected[0]!),manual:human});
    } else {
      const count=spans?.[r]?.[c];
      requireTable(count && count>1 && spans,"not_merged_research_cell");
      requireTable(human || !meta[c]!.manual,"manual_research_cell");
      spans[r]!.splice(c,1,...Array(count).fill(1));
      row.splice(c+1,0,...Array(count-1).fill(""));
      meta.splice(c+1,0,...Array.from({length:count-1},()=>fresh(r)));
      align?.[r]!.splice(c+1,0,...Array(count-1).fill(null));
    }
  } else if (edit.op==="appendColumn") {
    requireTable(rectangular && columns<RESEARCH_TABLE_LIMITS.columns);
    if (widths) {
      const total=widths.reduce((sum,n)=>sum+n,0);
      const scaled=widths.map(n=>Math.max(1,Math.floor(n*columns/(columns+1))));
      scaled.push(Math.max(1,total-scaled.reduce((sum,n)=>sum+n,0)));
      widths=scaled;
    }
    rows.forEach((row,r)=>{row.push(""); cells[r]!.push(fresh(r)); spans?.[r]!.push(1); align?.[r]!.push(null);});
  } else if (edit.op==="appendRow") {
    requireTable(rectangular && rows.length<RESEARCH_TABLE_LIMITS.rows);
    cells.push(Array.from({length:columns},()=>fresh(rows.length)));
    rows.push(Array(columns).fill(""));
    spans?.push(Array(columns).fill(1));
    align?.push(Array(columns).fill(null));
    cantSplitRows?.push(true);
  } else if (edit.op==="sort") {
    requireTable(rectangular && validIndex(edit.column,columns));
    const by=new Intl.Collator("zh",{numeric:true});
    const order=rows.map((row,r)=>{
      let index=edit.column;
      if (spans) {
        let end=0;
        index=spans[r]!.findIndex(span=>(end+=span)>edit.column);
      }
      return {r,key:manuscriptCellText(row[index]!)};
    });
    const header=table.headerRow && order.shift();
    order.sort((a,b)=>by.compare(a.key,b.key)*(edit.descending ? -1 : 1));
    if (header) order.unshift(header);
    function reorder<T>(array:T[]) {
      const sorted=order.map(({r})=>array[r]!);
      array.splice(0,array.length,...sorted);
    }
    reorder(rows); reorder(cells);
    orderNotes(rows);
    if (spans) reorder(spans);
    if (align) reorder(align);
    if (cantSplitRows) reorder(cantSplitRows);
  } else throw new Error("invalid_research_edit");
  return check({...table,rows,research:{cells},...((align || cantSplitRows) && {tableFormat:{
    ...table.tableFormat,...(align && {alignments:align}),...(cantSplitRows && {cantSplitRows})}}),
    ...(widths && {columnWidthsTwips:widths}),...(spans && {columnSpans:spans})});
}
