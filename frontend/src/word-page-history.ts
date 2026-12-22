import { Extension, type Editor } from "@tiptap/core";
import { standardColumns, standardMargins, standardParagraphSpacing, standardRunningElements } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { closeHistory } from "@tiptap/pm/history";
import { scholarlyFootnoteAttrs } from "./tiptap-manuscript-bridge.ts";
import { mergeManuscriptPageSettings, type ManuscriptFootnoteRun, type ManuscriptPageSettings } from "@academiccloud/compute-contracts/manuscript-types";

// Keep page defaults in the same immutable document and undo timeline as the body.
// Never serialize them into HTML or accept them from clipboard content.
export const WordPageHistory = Extension.create({
  name: "wordPageHistory",
  addGlobalAttributes: () => [{
    types: ["doc"],
    attributes: {
      pageSettings: { default: null, rendered: false, parseHTML: () => null },
      wordReview: { default: null, rendered: false, parseHTML: () => null },
    },
  }],
});

// Core preserves omitted fields for older clients. When undo reverts the first
// override, make that transition explicit so autosave cannot put it back.
export function restoredPageSettings(next: ManuscriptPageSettings, previous: ManuscriptPageSettings): ManuscriptPageSettings {
  if (next === previous) return next;
  const reset: Partial<ManuscriptPageSettings> = {
    ...(previous.academicStyles && !next.academicStyles && { academicStyles: {} }),
    ...(previous.lineGridPitch && next.lineGridPitch === undefined && { lineGridPitch: 0 }),
    ...(previous.columns && !next.columns && { columns: standardColumns }),
    ...(previous.margins && !next.margins && { margins: standardMargins }),
    ...(previous.paragraphSpacing && !next.paragraphSpacing && { paragraphSpacing: standardParagraphSpacing }),
    ...(previous.runningContent && !next.runningContent && { runningContent: {} }),
    ...(previous.runningElements && !next.runningElements && { runningElements: standardRunningElements }),
    ...(previous.latinFontFamily && !next.latinFontFamily && { latinFontFamily: "Times New Roman" }),
    ...(previous.footnoteNumberFormat && !next.footnoteNumberFormat && { footnoteNumberFormat: "decimal" }),
    ...(previous.endnoteNumberFormat && !next.endnoteNumberFormat && { endnoteNumberFormat: "decimal" }),
    ...(previous.noteLineSpacing !== undefined && next.noteLineSpacing === undefined && { noteLineSpacing: "inherit" }),
    ...(previous.widowControl === false && next.widowControl === undefined && { widowControl: true }),
  };
  return Object.keys(reset).length ? { ...next, ...reset } : next;
}

export function updateWordPage(editor: Editor, patch: Partial<ManuscriptPageSettings>, replaceStyles = false,
  noteUpdates?: ReadonlyMap<string, ManuscriptFootnoteRun>) {
  const { state } = editor;
  const current: ManuscriptPageSettings = state.doc.attrs.pageSettings;
  // The panel submits a complete set of lines, including removals. Agent
  // patches use the same merge but only specify the fields they change.
  const base = { ...current, ...(replaceStyles && { academicStyles: {} }),
    ...(patch.runningContent !== undefined && { runningContent: {} }) };
  const next = mergeManuscriptPageSettings(base, patch);
  const tr = closeHistory(state.tr);
  if (JSON.stringify(current) !== JSON.stringify(next)) tr.setDocAttribute("pageSettings", next);
  if (noteUpdates?.size) state.doc.descendants((node, pos) => {
    if (node.type.name !== "scholarlyFootnote") return;
    const note = noteUpdates.get(node.attrs.footnoteId);
    if (note) tr.setNodeMarkup(pos, undefined, scholarlyFootnoteAttrs(note, node.attrs.footnoteNum));
  });
  if (!tr.docChanged) return;
  if (state.storedMarks) tr.setStoredMarks(state.storedMarks);
  editor.view.dispatch(tr.setMeta("skipTrailingNode", true));
}
