export { academicEditorCss, ManuscriptTextStyle, applyManuscriptFormat, readManuscriptFormat, manuscriptFormatRange } from './tiptap-manuscript-format.ts';
import { isParagraphStyleRole, type ResearchCell, type ManuscriptFigure, validManuscriptFigure, DEFAULT_MANUSCRIPT_TOC, manuscriptTocEntries, validManuscriptTocSettings, manuscriptCellText, paragraphFormatCss, validParagraphFormat, validTypography, validManuscriptTableGrid } from "@academiccloud/compute-contracts/manuscript-types";
import { formatNoteNumber, isSectionSettings, pageGeometry, resolveSectionSettings } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { defaultNoteTableWidthTwips, validTableFormat, type CellAlignment, type ManuscriptTableFormat } from "@academiccloud/compute-contracts/manuscript-footnote-layout";
import { isHistoryTransaction } from "@tiptap/pm/history";
import { Plugin } from "@tiptap/pm/state";
import { allDocumentFootnotes, blockFootnotes, validNoteOrder } from "./manuscript-editor-utils.ts";
import { Extension, Mark, Node as TiptapNode, mergeAttributes, type JSONContent } from "@tiptap/core";
import type {
  ManuscriptBlockNode,
  ManuscriptDocumentV1,
  ManuscriptFootnoteRun,
  ManuscriptInlineNode,
  ManuscriptTextAlign,
} from "../../backend/src/contracts/manuscripts.ts";

// Only table-wide properties belong here. TextAlign moves with each cell's paragraph.
function tableStyles(format: unknown) {
  if (!validTableFormat(format, [])) return {};
  const { fontSizePt, spacing, margins, borderless } = format;
  const styles = ["--manuscript-indent: 0"];
  if (fontSizePt) styles.push(`font-size: ${fontSizePt}pt`);
  if (spacing) {
    styles.push(`--manuscript-space-before: ${spacing.before / 20}pt`, `--manuscript-space-after: ${spacing.after / 20}pt`);
    if (spacing.line) styles.push(`line-height: ${spacing.line / 240}`);
  }
  if (margins) styles.push(`--cell-padding: ${margins.top / 20}pt ${margins.right / 20}pt ${margins.bottom / 20}pt ${margins.left / 20}pt`);
  if (borderless) styles.push("--cell-border: none");
  if (format.rules) {
    for (const [key,value] of Object.entries(format.rules)) styles.push("--research-" + key + ":" + value / 8 + "pt");
  }
  return { style: styles.join("; "), ...(format.rules && {"data-research-rules":"true"}) };
}

function paragraphRole(value: unknown) {
  return isParagraphStyleRole(value) && value !== "body" ? value : undefined;
}

function formatAttrs(block: Extract<ManuscriptBlockNode, { type: "paragraph" | "heading" | "blockquote" }>) {
  return {
    ...(block.align && { textAlign: block.align }),
    ...(block.paragraphFormat && Object.keys(block.paragraphFormat).length && { paragraphFormat: block.paragraphFormat }),
  };
}

/** Keep source block identities attached to nodes when users insert/reorder paragraphs. */
export const ManuscriptBlockAttributes = Extension.create({
  name: "manuscriptBlockAttributes",
  addOptions: () => ({ captionLinkHint: "" }),
  addExtensions() {
    return [Mark.create({
      name: "textBookmark", inclusive: false, keepOnSplit: false,
      addAttributes: () => ({ bookmark: { default: null, rendered: false } }),
      renderHTML: ({mark}) => ["span", {"data-text-bookmark":mark.attrs.bookmark}, 0],
    }), Mark.create({
      name: "captionSequence", inclusive: false, keepOnSplit: false,
      addAttributes: () => ({ number: { default: null, rendered: false } }),
      renderHTML: ({mark}) => ["span", {"data-caption-sequence":mark.attrs.number.sequence}, 0],
    }), Mark.create({
      name: "captionReference", inclusive: false, keepOnSplit: false,
      addAttributes: () => ({ reference: { default: null, rendered: false }, value: { default: null, rendered: false },
        instance: { default: null, rendered: false } }),
      renderHTML: ({mark}) => ["span", {
        "data-caption-reference": mark.attrs.reference.bookmark,
        ...(mark.attrs.reference.hyperlink && {role:"link", tabindex:0, title:this.options.captionLinkHint}),
      }, 0],
    })];
  },
  addGlobalAttributes() {
    return [{
      types: ["heading", "paragraph", "blockquote", "bulletList", "orderedList", "table", "scholarlyPageBreak", "scholarlyToc", "image"],
      attributes: {
        manuscriptBlockId: { default: null, parseHTML: (el) => el.getAttribute("data-manuscript-block-id"), renderHTML: (a) => a.manuscriptBlockId ? { "data-manuscript-block-id": a.manuscriptBlockId } : {} },
        manuscriptIndent: { default: null, parseHTML: (el) => el.getAttribute("data-manuscript-indent"), renderHTML: (a) => a.manuscriptIndent !== null ? { "data-manuscript-indent": String(a.manuscriptIndent) } : {} },
        captionNumber: { default: null, rendered: false, parseHTML: () => null },
        manuscriptCaption: { default: null, parseHTML: (el) => el.getAttribute("data-manuscript-caption"), renderHTML: (a) => a.manuscriptCaption ? { "data-manuscript-caption": a.manuscriptCaption } : {} },
      },
    }, {
      types: ["paragraph", "heading"],
      attributes: {
        paragraphFormat: {
          default: null,
          parseHTML: element => {
            const source = element.getAttribute("data-ms-paragraph-format");
            if (!source || source.length > 8192) return null;
            try {
              const value: unknown = JSON.parse(source);
              return validParagraphFormat(value) ? value : null;
            } catch { return null; }
          },
          renderHTML: ({ paragraphFormat: format }) => validParagraphFormat(format) ? {
            "data-ms-paragraph-format": JSON.stringify(format),
            style: Object.entries(paragraphFormatCss(format)).map(([name, value]) =>
              name.replace(/[A-Z]/g, c => "-" + c.toLowerCase()) + ":" + value).join(";"),
          } : {},
        },
      },
    }, {
      types: ["paragraph"],
      attributes: {
        styleRole: { default: null, parseHTML: el => paragraphRole(el.getAttribute("data-ms-role")) ?? null,
          renderHTML: a => paragraphRole(a.styleRole) ? { "data-ms-role": a.styleRole } : {} },
      },
    }, {
      types: ["table"],
      attributes: {
        manuscriptResearch: { default:false, rendered:false, parseHTML:() => false },
        manuscriptTableFormat: { default: null, parseHTML: () => null, renderHTML: a => tableStyles(a.manuscriptTableFormat) },
        manuscriptHasAlignments: { default: false, parseHTML: () => false, rendered: false },
        manuscriptHasSplitRules: { default: false, parseHTML: () => false, rendered: false },
      },
    }, {
      types: ["tableRow"],
      attributes: {
        // Tiptap discards null from HTML parsers. Keep Word's omitted flag distinct from a new row.
        manuscriptRowSplit: {
          default: "prevent",
          parseHTML: el => {
            const split = el.getAttribute("data-ms-row-split");
            return split === "allow" || split === "default" ? split : "prevent";
          },
          renderHTML: ({ manuscriptRowSplit: split }) => split === "allow" || split === "default"
            ? { "data-ms-row-split": split } : {},
        },
      },
    }, {
      types:["tableCell","tableHeader"],
      attributes:{researchCell:{default:null, rendered:false, parseHTML:() => null}},
    }];
  },
});

// ProseMirror keeps immutable attributes on the node and its inverse steps.
// Only accept snapshots created here, never a lookalike from pasted JSON.
class FootnoteSnapshot {
  readonly note: ManuscriptFootnoteRun;
  constructor(note: ManuscriptFootnoteRun) { this.note = note; }
  toJSON() { return null; }
}

export function scholarlyFootnoteAttrs(note: ManuscriptFootnoteRun, number: number | string) {
  return {
    placement: note.placement ?? "footnote",
    referencePosition: note.markers?.reference ?? "superscript",
    footnoteId: note.id,
    footnoteNum: note.lockedReferenceText ?? String(number),
    footnoteText: note.text,
    footnoteSnapshot: new FootnoteSnapshot(note),
  };
}

/** Custom Tiptap inline atom node for native Word-grade scholarly footnotes preserving Core sourceLink metadata. */
export const ScholarlyFootnoteNode = TiptapNode.create({
  name: "scholarlyFootnote",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      placement: { default: "footnote", parseHTML: el => el.getAttribute("data-note-placement") === "endnote" ? "endnote" : "footnote" },
      referencePosition: { default: "superscript", parseHTML: el => el.tagName === "SUB" ? "subscript" : el.tagName === "SPAN" ? "inherit" : "superscript" },
      // Clipboard HTML may reuse a real note ID. Never bind it to a local source.
      footnoteId: { default: "", parseHTML: () => `fn_${crypto.randomUUID()}` },
      footnoteSnapshot: { default: null, rendered: false, parseHTML: () => null },
      footnoteNum: { default: "?", parseHTML: (el) => el.getAttribute("data-footnote-number") },
      footnoteText: { default: "", parseHTML: (el) => el.getAttribute("title") },
    };
  },
  parseHTML() {
    return [{ tag: "sup[data-footnote-id]" }, { tag: "sub[data-footnote-id]" }, { tag: "span[data-footnote-id]" }];
  },
  renderHTML({ HTMLAttributes }) {
    const id = String(HTMLAttributes.footnoteId ?? "");
    const num = String(HTMLAttributes.footnoteNum ?? "?");
    const title = String(HTMLAttributes.footnoteText ?? "");
    return [
      HTMLAttributes.referencePosition === "superscript" ? "sup" : HTMLAttributes.referencePosition === "subscript" ? "sub" : "span",
      mergeAttributes({ class: "tt-fn-ref", "data-footnote-id": id, "data-note-placement": HTMLAttributes.placement, "data-footnote-number": num, title }),
      `[${num}]`,
    ];
  },
});

/** Custom Tiptap block atom node for Word-level explicit A4 page breaks. */
export const ScholarlyPageBreakNode = TiptapNode.create({
  name: "scholarlyPageBreak",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    // Header/footer text is private to this manuscript. Clipboard HTML carries
    // only a visual break marker, never the section data or a lookup key.
    return { section: { default: null, rendered: false, parseHTML: () => null } };
  },
  parseHTML() {
    return [{ tag: "hr[data-page-break]" }];
  },
  renderHTML({ node }) {
    const section = node.attrs.section;
    return ["hr", { class: "tt-page-break", "data-page-break": "1",
      ...(isSectionSettings(section) && { "data-section-kind": section.kind }) }];
  },
});

export function collectFootnotesMap(doc: ManuscriptDocumentV1): Map<string, ManuscriptFootnoteRun> {
  const map = new Map<string, ManuscriptFootnoteRun>();
  for (const block of doc.blocks) {
    for (const note of blockFootnotes(block)) map.set(note.id, note);
  }
  return map;
}

export function noteSnapshot(attrs: Record<string, unknown>): ManuscriptFootnoteRun | undefined {
  const snapshot = attrs.footnoteSnapshot;
  return snapshot instanceof FootnoteSnapshot && snapshot.note.id === attrs.footnoteId
    ? snapshot.note : undefined;
}

export function noteReference(attrs: Record<string, unknown>): string | undefined {
  return noteSnapshot(attrs)?.referenceTo;
}

// ProseMirror reuses immutable attributes for unchanged blocks. Do not base64-decode
// every picture on every keystroke. Mutable or externally supplied JSON is still checked.
const checkedFigures = new WeakSet<ManuscriptFigure>();
function checkedFigure(value: unknown): value is ManuscriptFigure {
  if (checkedFigures.has(value as ManuscriptFigure)) return true;
  if (!validManuscriptFigure(value)) return false;
  if (Object.isFrozen(value)) checkedFigures.add(value);
  return true;
}

function withoutHeadingNumber(format: import("@academiccloud/compute-contracts/manuscript-types").ParagraphFormat) {
  const copy = {...format};
  delete copy.headingNumbering;
  return copy;
}

// Reject incompatible edits before they reach history, view state or autosave.
export function manuscriptGuard(reject: (reason: "note" | "table" | "section" | "toc" | "figure") => void) {
  return new Plugin({
    appendTransaction(transactions, oldState, state) {
      // Join direct typing, IME, paste and find/replace to their protection flag
      // in the same history event. Never reinterpret replay or a saved snapshot.
      if (!transactions.some(tr => tr.docChanged) || transactions.some(tr =>
        isHistoryTransaction(tr) || tr.getMeta("researchTableEdit") || tr.getMeta("addToHistory") === false)) return null;
      const changed = state.tr;
      state.doc.forEach((table, pos) => {
        if (table.type.name === "paragraph" && table.attrs.paragraphFormat?.headingNumbering) {
          const format = withoutHeadingNumber(table.attrs.paragraphFormat);
          changed.setNodeAttribute(pos, "paragraphFormat", Object.keys(format).length ? format : null);
          return;
        }
        if (!table.attrs.manuscriptResearch) return;
        const old = oldState.doc.nodeAt(transactions.reduceRight((p, tr) => tr.mapping.invert().map(p), pos));
        if (!old || old === table || old.attrs.manuscriptBlockId !== table.attrs.manuscriptBlockId) return;
        table.forEach((row, rowPos, r) => {
          if (old.maybeChild(r) === row) return;
          row.forEach((cell, cellPos, c) => {
            const info: ResearchCell | undefined = cell.attrs.researchCell;
            const before = old.maybeChild(r)?.maybeChild(c);
            if (info && !info.manual && before && before.attrs.researchCell?.id === info.id && !before.content.eq(cell.content))
              changed.setNodeAttribute(pos + rowPos + cellPos + 2, "researchCell", {...info, manual:true});
          });
        });
      });
      return changed.docChanged ? changed : null;
    },
    filterTransaction(tr) {
      if (!tr.docChanged) return true;
      const notes: ManuscriptFootnoteRun[] = [];
      let supported = true;
      let validToc = true;
      let validFigures = true;
      let settings: ManuscriptDocumentV1["pageSettings"] | undefined = tr.doc.attrs.pageSettings;
      try {
        if (settings) pageGeometry(settings);
        // Removing a break or changing an earlier section can invalidate later
        // inherited columns even when the changed section alone still fits.
        tr.doc.forEach(node => {
          if (node.type.name !== "scholarlyPageBreak" || node.attrs.section == null) return;
          if (settings) settings = resolveSectionSettings(settings, node.attrs.section);
          else if (!isSectionSettings(node.attrs.section)) throw new RangeError();
        });
      } catch {
        reject("section");
        return false;
      }
      tr.doc.descendants((node, _pos, parent) => {
        if (!supported) return false;
        if (node.type.name === "image") {
          if (parent !== tr.doc || !checkedFigure(node.attrs.figure)) validFigures = false;
          return false;
        }
        if (node.type.name === "scholarlyToc" && (parent !== tr.doc || !validManuscriptTocSettings(node.attrs.settings))) {
          validToc = false;
          return false;
        }
        if (node.type.name === "scholarlyFootnote") {
          const referenceTo = noteReference(node.attrs);
          notes.push({ type: "footnote", text: node.attrs.footnoteText, id: node.attrs.footnoteId, placement: node.attrs.placement, ...(referenceTo && { referenceTo }) });
        } else if (node.type.name === "table") {
          const rows: JSONContent[] = node.toJSON().content ?? [];
          supported = parent === tr.doc && validManuscriptTableGrid({
            rows: rows.map(row => row.content ?? []), ...tableGrid(rows), ...researchData(node.attrs.manuscriptResearch,rows),
          });
        } else if (node.attrs.rowspan > 1 || (node.type.name === "scholarlyPageBreak" && parent !== tr.doc)) {
          supported = false;
        }
      });
      if (!validFigures) { reject("figure"); return false; }
      if (!validToc) { reject("toc"); return false; }
      if (supported && validNoteOrder([{ id: "anchors", type: "paragraph", children: notes }])) return true;
      reject(supported ? "note" : "table");
      return false;
    },
  });
}

function inlineNodesToTiptap(
  nodes: readonly ManuscriptInlineNode[],
  fnIndex: ReadonlyMap<string, string>,
  nextInstance: () => string,
): JSONContent[] {
  const out: JSONContent[] = [];
  for (const n of nodes) {
    if (n.type === "footnote") {
      out.push({
        type: "scholarlyFootnote",
        attrs: scholarlyFootnoteAttrs(n, fnIndex.get(n.referenceTo ?? n.id) ?? "?"),
      });
      continue;
    }
    if (!n.text) continue;
    const marks: Array<{ type: string; attrs?: Record<string, unknown> }> = [];
    if (n.typography || n.bold === false) marks.push({ type: "textStyle",
      attrs: { ...(n.typography && { typography: n.typography }), ...(n.bold === false && {regular:true}) } });
    if (n.bold) marks.push({ type: "bold" });
    if (n.italic) marks.push({ type: "italic" });
    if (n.underline) marks.push({ type: "underline" });
    if (n.textBookmark) marks.push({type:"textBookmark", attrs:{bookmark:n.textBookmark}});
    if (n.captionSequence) marks.push({type:"captionSequence", attrs:{number:n.captionSequence}});
    if (n.captionReference) marks.push({type:"captionReference", attrs:{reference:n.captionReference, value:n.text, instance:nextInstance()}});
    if (n.href) marks.push({ type: "link", attrs: { href: n.href } });
    out.push({ type: "text", text: n.text, ...(marks.length ? { marks } : {}) });
  }
  return out;
}

export function manuscriptToTiptapJson(doc: ManuscriptDocumentV1, live?: import("@tiptap/pm/model").Node): JSONContent {
  // Equal ProseMirror marks merge when the text between them is deleted. Give each
  // field its own editor-only identity, retaining it on a save echo for undo.
  let instances: string[] | undefined;
  let index = 0;
  function nextInstance() {
    if (!instances) {
      const current: string[] = [];
      live?.descendants(node => {
        const field = node.marks.find(mark => mark.type.name === "captionReference");
        if (field) current.push(field.attrs.instance);
      });
      instances = current;
    }
    return instances[index++] ?? crypto.randomUUID();
  }
  const fnOrder = new Map(allDocumentFootnotes(doc).map(note => [note.id, formatNoteNumber(note.number,note.placement,doc.pageSettings)]));

  const content: JSONContent[] = [];
  for (const b of doc.blocks) {
    if (b.type === "heading") {
      content.push({
        type: "heading",
        attrs: { manuscriptBlockId: b.id, level: b.level, ...formatAttrs(b) },
        content: inlineNodesToTiptap(b.children, fnOrder, nextInstance),
      });
    } else if (b.type === "paragraph") {
      const c = inlineNodesToTiptap(b.children, fnOrder, nextInstance);
      content.push({
        type: "paragraph",
        attrs: { manuscriptBlockId: b.id, manuscriptIndent: b.firstLineIndent ?? true, ...(b.styleRole && { styleRole: b.styleRole }), ...formatAttrs(b) },
        ...(c.length ? { content: c } : {}),
      });
    } else if (b.type === "blockquote") {
      content.push({
        type: "blockquote",
        attrs: { manuscriptBlockId: b.id },
        content: [{ type: "paragraph", attrs: formatAttrs(b), content: inlineNodesToTiptap(b.children, fnOrder, nextInstance) }],
      });
    } else if (b.type === "list") {
      content.push({
        type: b.ordered ? "orderedList" : "bulletList",
        attrs: { manuscriptBlockId: b.id },
        content: b.items.map((item) => ({
          type: "listItem",
          content: [{ type: "paragraph", content: inlineNodesToTiptap(item, fnOrder, nextInstance) }],
        })),
      });
    } else if (b.type === "table") {
      const { alignments, cantSplitRows, ...format } = b.tableFormat ?? {};
      content.push({
        type: "table",
        attrs: {
          manuscriptResearch: !!b.research,
          manuscriptBlockId: b.id, manuscriptCaption: b.caption || null, ...(b.captionNumber && {captionNumber:b.captionNumber}),
          manuscriptTableFormat: b.tableFormat ? format : null, manuscriptHasAlignments: Boolean(alignments),
          manuscriptHasSplitRules: Boolean(cantSplitRows),
        },
        content: b.rows.map((row, rowIdx) => {
          let column = 0;
          const content = row.map((cell, index) => {
            const colspan = b.columnSpans?.[rowIdx]?.[index] ?? 1;
            // CSS pixels are 15 twips. Keep fractional widths until writing Word data.
            const colwidth = b.columnWidthsTwips?.slice(column, column + colspan).map(width => width / 15);
            column += colspan;
            const alignment = alignments?.[rowIdx]?.[index];
            return {
              type: b.headerRow && rowIdx === 0 ? "tableHeader" : "tableCell",
              attrs: { colspan, colwidth: colwidth ?? null, researchCell:b.research?.cells[rowIdx]?.[index] ?? null },
              content: [{ type: "paragraph",
                ...(alignment && { attrs: { textAlign: alignment === "both" ? "justify" : alignment } }),
                content: inlineNodesToTiptap(
                  typeof cell === "string" ? [{ type: "text", text: cell }] : cell, fnOrder, nextInstance,
                ),
              }],
            };
          });
          const split = cantSplitRows?.[rowIdx];
          return { type: "tableRow", attrs: { manuscriptRowSplit: split === null ? "default" : split === false ? "allow" : "prevent" }, content };
        }),
      });
    } else if (b.type === "figure") {
      const figure = Object.freeze({...b});
      if (!checkedFigure(figure)) throw new RangeError("invalid_manuscript_figure");
      content.push({type:"image", attrs:{manuscriptBlockId:b.id, figure}});
    } else if (b.type === "toc") {
      const { minLevel, maxLevel, pageNumbers, hyperlinks } = b;
      content.push({ type: "scholarlyToc", attrs: { manuscriptBlockId: b.id, settings: { minLevel, maxLevel, pageNumbers, hyperlinks } } });
    } else if (b.type === "page_break") {
      content.push({ type: "scholarlyPageBreak", attrs: { manuscriptBlockId: b.id, section: b.section ?? null } });
    }
  }
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

export function manuscriptRunFormat(marks: JSONContent["marks"] = []) {
  const style = marks.find(m => m.type === "textStyle")?.attrs;
  const typography = style?.typography;
  const bold = marks.some(m => m.type === "bold") ? true : style?.regular ? false : undefined;
  return {
    ...(validTypography(typography) && { typography }),
    ...(bold !== undefined && { bold }),
    ...(marks.some(m => m.type === "italic") && { italic: true }),
    ...(marks.some(m => m.type === "underline") && { underline: true }),
  };
}

function tiptapInlineToManuscript(
  nodes: readonly JSONContent[] | undefined,
  footnotesById: ReadonlyMap<string, ManuscriptFootnoteRun>,
): ManuscriptInlineNode[] {
  const out: ManuscriptInlineNode[] = [];
  for (const n of nodes ?? []) {
    if (n.type === "scholarlyFootnote") {
      const id = String(n.attrs?.footnoteId ?? "");
      const existing = noteSnapshot(n.attrs ?? {}) ?? footnotesById.get(id);
      // An absent property means "older client" to Core. Explicitly clear a
      // direct override when the history step restores an unformatted note.
      if (existing && !existing.referenceTo && !existing.noteFormat && footnotesById.get(id)?.noteFormat) {
        out.push({ ...existing, noteFormat: {} });
        continue;
      }
      out.push(existing ?? { type: "footnote", ...(n.attrs?.placement === "endnote" ? {placement: "endnote" as const} : {}), id: id || `fn_${crypto.randomUUID().slice(0, 8)}`, text: String(n.attrs?.footnoteText ?? "") });
    } else if (n.type === "text" && typeof n.text === "string" && n.text.length > 0) {
      const marks = n.marks ?? [];
      const reference = marks.find(m => m.type === "captionReference")?.attrs?.reference;
      const textBookmark = marks.find(m => m.type === "textBookmark")?.attrs?.bookmark;
      const captionSequence = marks.find(m => m.type === "captionSequence")?.attrs?.number;
      const linkMark = marks.find((m) => m.type === "link");
      const href = typeof linkMark?.attrs?.href === "string" ? linkMark.attrs.href : undefined;
      out.push({
        type: "text",
        text: n.text,
        ...manuscriptRunFormat(marks),
        ...(reference && {captionReference:reference}),
        ...(textBookmark && {textBookmark}),
        ...(captionSequence && {captionSequence}),
        ...(href ? { href } : {}),
      });
    } else if (n.type === "hardBreak") {
      out.push({ type: "text", text: "\n" });
    }
  }
  return out;
}

function tableFormatting(node: JSONContent, previous?: ManuscriptTableFormat): { tableFormat?: ManuscriptTableFormat } {
  const format = node.attrs?.manuscriptTableFormat;
  // Word stores one alignment per physical cell, including horizontally merged cells.
  const alignments = (node.content ?? []).map(row => (row.content ?? []).map((cell): CellAlignment | null => {
    const align = alignOf(cell.content?.[0]?.attrs?.textAlign);
    return align === "justify" ? "both" : align ?? null;
  }));
  const hasAlignments = node.attrs?.manuscriptHasAlignments === true || alignments.some(row => row.some(Boolean));
  const base = validTableFormat(format, []) && !format.alignments && !format.cantSplitRows ? format : undefined;
  const cantSplitRows = (node.content ?? []).map(row => {
    const split = row.attrs?.manuscriptRowSplit;
    return split === "default" ? null : split !== "allow";
  });
  const hasSplitRules = node.attrs?.manuscriptHasSplitRules === true || !!previous?.cantSplitRows || cantSplitRows.some(flag => flag !== true);
  if (hasAlignments || hasSplitRules) return { tableFormat: {
    ...base, ...(hasAlignments && { alignments }), ...(hasSplitRules && { cantSplitRows }),
  } };
  // Explicitly clear a previously saved alignment when undoing the first format change.
  return base || previous ? { tableFormat: base ?? {} } : {};
}

function researchData(enabled:unknown, rows: readonly JSONContent[]) {
  if (!enabled) return {};
  const cells = rows.map(row => (row.content ?? []).map((cell):ResearchCell => cell.attrs?.researchCell));
  return {research:{cells}};
}

function tableGrid(rows: readonly JSONContent[]) {
  const columnSpans = rows.map(row => (row.content ?? []).map(cell => Number(cell.attrs?.colspan ?? 1)));
  const merged = columnSpans.some(row => row.some(span => span > 1));
  const widths: number[] = [];
  let columns = 0;
  for (const row of rows) {
    let column = 0;
    for (const cell of row.content ?? []) {
      const span = Number(cell.attrs?.colspan ?? 1);
      const pixels = cell.attrs?.colwidth;
      if (Array.isArray(pixels)) pixels.forEach((width, i) => {
        if (width > 0) widths[column + i] = Math.round(width * 15);
      });
      column += span;
    }
    columns = Math.max(columns, column);
  }
  if (!merged && !widths.length) return {};
  const columnWidthsTwips = Array.from({ length: columns }, (_, index) =>
    widths[index] ?? Math.round(defaultNoteTableWidthTwips / columns));
  return { columnWidthsTwips, ...(merged && { columnSpans }) };
}

function flattenTextBlocks(nodes: readonly JSONContent[] | undefined, footnotes: ReadonlyMap<string, ManuscriptFootnoteRun>): ManuscriptInlineNode[] {
  const out: ManuscriptInlineNode[] = [];
  for (const node of nodes ?? []) {
    const inline = node.type === "text" || node.type === "hardBreak" || node.type === "scholarlyFootnote";
    const children = inline ? tiptapInlineToManuscript([node], footnotes) : flattenTextBlocks(node.content, footnotes);
    if (!inline && out.length && children.length) out.push({ type: "text", text: "\n" });
    out.push(...children);
  }
  return out;
}

function alignOf(raw: unknown): ManuscriptTextAlign | undefined {
  return raw === "left" || raw === "center" || raw === "right" || raw === "justify" ? raw : undefined;
}

export function tiptapJsonToManuscriptBlocks(
  json: JSONContent,
  existingBlocks: readonly ManuscriptBlockNode[],
  footnotesById: ReadonlyMap<string, ManuscriptFootnoteRun>,
): ManuscriptBlockNode[] {
  const blocks: ManuscriptBlockNode[] = [];
  const items = json.content ?? [];
  const usedIds = new Set<string>();
  let previousById: Map<string, ManuscriptBlockNode> | undefined;

  function previousBlock(id:string) {
    // Older nodes may lack the indent attribute. Resolve them by stable ID after moves.
    if (!previousById) {
      previousById = new Map();
      for (const block of existingBlocks) {
        if (!previousById.has(block.id)) previousById.set(block.id, block);
      }
    }
    return previousById.get(id);
  }

  function paragraphIndent(id: string, indent: unknown): boolean {
    if (indent != null) return indent !== false && indent !== "false";
    const previous = previousBlock(id);
    return previous?.type === "paragraph" ? previous.firstLineIndent ?? true : true;
  }

  // Omitted fields preserve older clients' settings. An explicit empty object
  // clears a direct override when the user resets it or undoes the first edit.
  const hadFormats = existingBlocks.some(block => "paragraphFormat" in block && block.paragraphFormat);
  function textBlockFormat(id: string, node?: JSONContent, quote = false) {
    const align = alignOf(node?.attrs?.textAlign);
    const value = node?.attrs?.paragraphFormat;
    const previous = (hadFormats || quote) && previousBlock(id);
    const inherited = previous && "paragraphFormat" in previous ? previous.paragraphFormat : undefined;
    const local = validParagraphFormat(value) ? value :
      value === null && inherited ? {} : inherited;
    const paragraphFormat = (quote || node?.type !== "heading") && local?.headingNumbering
      ? withoutHeadingNumber(local) : local;
    // Legacy editors never sent quote alignment. Signal a deliberate removal
    // even when the previous quote had no other paragraph overrides.
    const clearedAlign = quote && !align && previous && previous.type === "blockquote" && previous.align;
    return { ...(align && { align }), ...((paragraphFormat || clearedAlign) && { paragraphFormat: paragraphFormat ?? {} }) };
  }

  items.forEach((node, index) => {
    const sourceId = typeof node.attrs?.manuscriptBlockId === "string" ? node.attrs.manuscriptBlockId : null;
    const id = sourceId && !usedIds.has(sourceId) ? sourceId : `blk_${index + 1}_${crypto.randomUUID().slice(0, 6)}`;
    usedIds.add(id);
    if (node.type === "heading") {
      const lvl = node.attrs?.level === 1 || node.attrs?.level === 2 || node.attrs?.level === 3 ? node.attrs.level : 2;
      blocks.push({ id, type: "heading", level: lvl, ...textBlockFormat(id, node), children: tiptapInlineToManuscript(node.content, footnotesById) });
    } else if (node.type === "paragraph") {
      const firstLineIndent = paragraphIndent(id, node.attrs?.manuscriptIndent);
      const styleRole = paragraphRole(node.attrs?.styleRole);
      blocks.push({ id, type: "paragraph", ...(styleRole && { styleRole }), ...textBlockFormat(id, node), firstLineIndent, children: tiptapInlineToManuscript(node.content, footnotesById) });
    } else if (node.type === "blockquote") {
      blocks.push({ id, type: "blockquote", ...textBlockFormat(id, node.content?.[0], true), children: flattenTextBlocks(node.content, footnotesById) });
    } else if (node.type === "bulletList" || node.type === "orderedList") {
      const listItems = (node.content ?? []).map((li) => {
        return flattenTextBlocks(li.content, footnotesById);
      });
      blocks.push({ id, type: "list", ordered: node.type === "orderedList", items: listItems.length ? listItems : [[]] });
    } else if (node.type === "table") {
      const previous = previousBlock(id);
      const rows = (node.content ?? []).map((row,r) => (row.content ?? []).map((cell,c) => {
        const runs: ManuscriptInlineNode[] = [];
        cell.content?.forEach((paragraph, i) => {
          if (i) runs.push({ type: "text", text: "\n" });
          runs.push(...flattenTextBlocks([paragraph], footnotesById));
        });
        // A plain string from an older editor cannot signal intentional deletion of the last note.
        if (previous?.type === "table" && Array.isArray(previous.rows[r]?.[c])) return runs;
        return runs.every(run => run.type === "text" && run.bold === undefined && !run.italic && !run.underline && !run.captionReference && !run.captionSequence && !run.textBookmark && !run.href && !run.typography)
          ? manuscriptCellText(runs) : runs;
      }));
      const headerRow = Boolean(node.content?.[0]?.content?.some((cell) => cell.type === "tableHeader"));
      const caption = typeof node.attrs?.manuscriptCaption === "string" ? node.attrs.manuscriptCaption : null;
      blocks.push({
        id, type: "table", ...(caption ? { caption } : {}), ...(node.attrs?.captionNumber && {captionNumber:node.attrs.captionNumber}), headerRow, ...tableGrid(node.content ?? []),
        ...researchData(node.attrs?.manuscriptResearch,node.content ?? []),
        ...tableFormatting(node, previous?.type === "table" ? previous.tableFormat : undefined),
        rows: rows.length ? rows : [[""]],
      });
    } else if (node.type === "image") {
      const figure = node.attrs?.figure;
      if (!checkedFigure(figure)) throw new RangeError("invalid_manuscript_figure");
      blocks.push(figure.id === id ? figure : {...figure, id});
    } else if (node.type === "scholarlyToc") {
      const settings = node.attrs?.settings;
      if (!validManuscriptTocSettings(settings)) throw new RangeError("invalid_manuscript_toc");
      blocks.push({ id, type: "toc", ...settings });
    } else if (node.type === "scholarlyPageBreak" || node.type === "horizontalRule") {
      const previous = previousBlock(id);
      const section = node.attrs?.section;
      blocks.push({ id, type: "page_break",
        ...(isSectionSettings(section) ? { section } :
          previous?.type === "page_break" && previous.section !== undefined ? { section: null } : {}) });
    }
  });
  return blocks.length ? blocks : [{ id: "blk_1", type: "paragraph", firstLineIndent: true, children: [] }];
}

export function extractAutoToc(doc: ManuscriptDocumentV1): Array<{ id: string; level: 1 | 2 | 3; text: string }> {
  return manuscriptTocEntries(doc.blocks, DEFAULT_MANUSCRIPT_TOC);
}
