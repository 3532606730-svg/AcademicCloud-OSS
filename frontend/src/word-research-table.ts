import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Selection } from "@tiptap/pm/state";
import {
  RESEARCH_TABLE_LIMITS, bindReviewCells, remapWordReview, validWordReview, manuscriptCellText, researchTableEdit, MAX_MANUSCRIPT_BYTES, type ManuscriptDocumentV1, type ManuscriptTableCell,
  type ResearchCellStatus, type ResearchTable, type ResearchTableEdit, type ManuscriptFootnoteRun,
} from "@academiccloud/compute-contracts/manuscript-types";
import { blockFootnotes, validNoteOrder } from "./manuscript-editor-utils.ts";
import { manuscriptToTiptapJson } from "./tiptap-manuscript-bridge.ts";

const freshId = () => "cell_" + crypto.randomUUID();
export function humanEdit(table:ResearchTable, edit:ResearchTableEdit) {
  return researchTableEdit(table, edit, "human", freshId);
}

export function createResearchTable(rows:ResearchTable["rows"], caption:string):ResearchTable {
  return humanEdit({id:"blk_" + crypto.randomUUID(), type:"table", rows, caption, headerRow:true}, {op:"enable"});
}

export function currentTable(editor:Editor) {
  const {$from} = editor.state.selection;
  if (!$from.depth || $from.node(1).type.name !== "table") return;
  return {id:String($from.node(1).attrs.manuscriptBlockId), row:$from.index(1), column:$from.depth >= 2 ? $from.index(2) : 0};
}

/** Apply the whole operation as one native undo event, without erasing selected text. */
export function applyResearchTable(editor:Editor, doc:ManuscriptDocumentV1, next:ResearchTable, append = false, selectedId?:string) {
  const {state,view} = editor;
  const {doc:body, selection:{$to}} = state;
  if (next.rows.length > RESEARCH_TABLE_LIMITS.rows) throw Error("too_many_rows");
  const existing = doc.blocks.findIndex(b => b.id === next.id);
  const index = existing >= 0 ? existing : append ? body.childCount : $to.index(0) + ($to.depth ? 1 : 0);
  const blocks = [...doc.blocks];
  blocks.splice(index, existing < 0 ? 0 : 1, next);
  if (!validNoteOrder(blocks)) throw Error("note_order");
  const wordReview=doc.wordReview && remapWordReview(bindReviewCells(doc.wordReview,doc.blocks),blocks);
  if (wordReview && !validWordReview(wordReview,blocks)) throw Error("review_anchor_changed");
  if (new TextEncoder().encode(JSON.stringify({...doc,blocks,wordReview})).length > MAX_MANUSCRIPT_BYTES) throw Error("too_large");
  const node = editor.schema.nodeFromJSON(manuscriptToTiptapJson({...doc, blocks:[next]}).content![0]!);
  const pos = body.resolve(0).posAtIndex(index);
  const old = existing < 0 ? null : body.nodeAt(pos);
  if (existing >= 0 && old?.attrs.manuscriptBlockId !== next.id) throw Error("stale");
  const tr = closeHistory(state.tr).setMeta("researchTableEdit", true).setMeta("skipTrailingNode",true);
  tr.replaceWith(pos, pos + (old?.nodeSize ?? 0), node);
  if (wordReview) tr.setDocAttribute("wordReview",wordReview);
  let caret = pos + 1;
  if (selectedId) node.descendants((child,offset) => {
    if (child.attrs.researchCell?.id === selectedId) caret = pos + offset + 2;
  });
  tr.setSelection(Selection.near(tr.doc.resolve(caret)));
  view.dispatch(tr.scrollIntoView());
  if (state.doc === editor.state.doc && !body.eq(tr.doc)) throw Error("rejected");
}

export function externalTableNotes(table:ResearchTable, notes:ReadonlyMap<string,ManuscriptFootnoteRun>) {
  const runs = blockFootnotes(table);
  const local = new Set(runs.map(run => run.id));
  const result = new Map<string,ManuscriptFootnoteRun>();
  for (const {referenceTo} of runs) {
    if (!referenceTo || local.has(referenceTo)) continue;
    const target = notes.get(referenceTo);
    if (!target || target.referenceTo) throw Error("missing_note");
    result.set(referenceTo,target);
  }
  return [...result.values()];
}

export function columnName(table:ResearchTable, column:number) {
  return table.headerRow && manuscriptCellText(table.rows[0]?.[column] ?? "") || "#" + (column + 1);
}

// Only exact, unique nonblank keys are aligned. Missing witnesses stay blank.
export function compareTables(left:ResearchTable, a:number, right:ResearchTable, b:number) {
  const values = new Map<string, {row:ManuscriptTableCell[]; status:(ResearchCellStatus|undefined)[]}>();
  function collect(table:ResearchTable, col:number, side:1|2) {
    const seen = new Set<string>();
    if (table.columnSpans?.some(row => row.some(span => span !== 1))) throw Error("spans");
    for (let r = table.headerRow ? 1 : 0; r < table.rows.length; r++) {
      const row = table.rows[r]!;
      const key = manuscriptCellText(row[0] ?? "").trim();
      if (!key || seen.has(key) || row[col] === undefined) throw Error("keys");
      seen.add(key);
      const prior = values.get(key);
      const pair = prior ?? {row:[row[0]!, "", ""],status:["label",undefined,undefined]};
      // Both key columns can carry citations even when their labels match.
      if (prior && typeof row[0] !== "string" && col !== 0) {
        const notes = row[0]!.filter(run => run.type === "footnote");
        const first = pair.row[0]!;
        if (notes.length) pair.row[0] = [...(typeof first === "string" ? [{type:"text" as const,text:first}] : first), ...notes];
      }
      pair.row[side] = row[col]!;
      pair.status[side] = table.research?.cells[r]?.[col]?.status;
      values.set(key,pair);
    }
  }
  collect(left,a,1);
  collect(right,b,2);
  const items = [...values.values()];
  const rows = [[columnName(left,0),columnName(left,a),columnName(right,b)], ...items.map(item => item.row)];
  return {rows, create(caption:string) {
    const base = createResearchTable(linkedRows(rows),caption);
    const cells = items.flatMap((item,i) => item.status.flatMap((status,column) =>
      status ? [{op:"cell" as const,row:i+1,column,status}] : []));
    return cells.length ? humanEdit(base,{op:"fill",cells}) : base;
  }};
}

/** The comparison is inserted after both sources. Reuse the original note targets. */
function linkedRows(rows:ResearchTable["rows"]):ResearchTable["rows"] {
  return rows.map(row => row.map(cell => typeof cell === "string" ? cell : cell.map(run =>
    run.type === "text" ? run : {type:"footnote", id:"fn_" + crypto.randomUUID(), text:"",
      referenceTo:run.referenceTo ?? run.id, ...(run.placement && {placement:run.placement})})));
}
