import { useState } from "react";
import { formatNoteNumber } from "@academiccloud/compute-contracts/manuscript-page-layout";
import type { ManuscriptBibliographyResponse, ManuscriptDocumentV1, ManuscriptFootnoteRun } from "../../backend/src/contracts/manuscripts.ts";
import { useModalDialog } from "./use-modal-dialog.ts";

export interface CitationChange {
  id: string;
  number: string;
  original: string;
  replacement: string;
  endnote: boolean;
}

/** Notes tied to a record, as the chosen citation style would write them. Anything unclear is left alone and counted. */
export function linkedNoteChanges(notes: Iterable<ManuscriptFootnoteRun & { readonly number: number }>, bibliography: ManuscriptBibliographyResponse, settings: ManuscriptDocumentV1["pageSettings"]) {
  const byId = new Map(bibliography.footnotes.map(item => [item.id, item]));
  const changes: CitationChange[] = [];
  let skipped = 0;
  for (const note of notes) {
    if (!note.sourceLink?.fileId && !note.sourceLink?.projectSourceId) continue;
    const item = byId.get(note.id);
    const replacement = item?.renderedCitation?.trim();
    if (!item || !replacement || note.layout || item.text !== note.text ||
        (item.sourceStatus !== "current" && item.sourceStatus !== "fileless")) {
      skipped++;
      continue;
    }
    if (replacement !== note.text) changes.push({ id: note.id, number: formatNoteNumber(note.number, note.placement, settings), original: note.text,
      replacement, endnote: note.placement === "endnote" });
  }
  return { changes, skipped };
}

/** Do not apply an old preview after a change of edition, authorization, or note text. */
export function confirmedNoteTexts(selection: readonly CitationChange[], current: readonly CitationChange[]): Map<string, string> {
  const fresh = new Map(current.map(item => [item.id, item]));
  return new Map(selection.map(chosen => {
    const item = fresh.get(chosen.id);
    if (!item || item.original !== chosen.original || item.replacement !== chosen.replacement) throw new Error("source_changed");
    return [item.id, item.replacement];
  }));
}

export function CitationReview({changes, zh, busy, onClose, onApply}: {
  changes: CitationChange[]; zh: boolean; busy: boolean;
  onClose: () => void; onApply: (selection: CitationChange[]) => void;
}) {
  const ref = useModalDialog(onClose, busy);
  const [selected, setSelected] = useState(new Set<string>());
  const title = zh ? "核对关联注释" : "Review linked notes";
  return <dialog ref={ref} className="ms-picker-dialog no-print" aria-label={title} onKeyDown={event => event.stopPropagation()}>
    <div className="ms-dialog-topbar">
      <strong>{title}</strong>
      <button type="button" className="button button--quiet" disabled={busy} onClick={onClose}>{zh ? "取消" : "Cancel"}</button>
    </div>
    <div className="ms-picker-body">
      <span>{zh ? "勾选后将替换整条注释，包括补充说明和引文。未勾选的注释保持原样。"
        : "Each selection replaces the entire note, including commentary and quotations. Unchecked notes stay unchanged."}</span>
      {changes.length > 1 && <label><input type="checkbox" disabled={busy} checked={selected.size === changes.length}
        onChange={event => setSelected(new Set(event.target.checked ? changes.map(item => item.id) : []))} />
        {zh ? "全选" : "Select all"}</label>}
      {changes.map(item => <label key={item.id} className="ms-picker-source ms-citation-change">
        <strong><input type="checkbox" disabled={busy} checked={selected.has(item.id)} onChange={event => {
          const next = new Set(selected);
          if (event.target.checked) next.add(item.id); else next.delete(item.id);
          setSelected(next);
        }} />{item.endnote ? (zh ? "尾注" : "Endnote") : (zh ? "脚注" : "Footnote")} {item.number}</strong>
        <span dir="auto">{item.original}</span>
        <small>{zh ? "替换为" : "Replace with"}</small>
        <span dir="auto">{item.replacement}</span>
      </label>)}
    </div>
    <div className="ms-picker-actions ms-citation-actions">
      <button type="button" className="button" disabled={busy || selected.size === 0}
        onClick={() => onApply(changes.filter(item => selected.has(item.id)))}>
        {zh ? `替换选中的 ${selected.size} 条注释` : `Replace selected notes (${selected.size})`}
      </button>
    </div>
  </dialog>;
}
