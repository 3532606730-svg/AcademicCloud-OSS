import { TextStyle } from "@tiptap/extension-text-style";
import type { Editor } from "@tiptap/core";
import type { Mark, Node } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { closeHistory } from "@tiptap/pm/history";
import { fontFace } from "@academiccloud/compute-contracts/manuscript-page-layout";
import {
  type AcademicStyleRole, resolveAcademicStyle, manuscriptFontSlot, forEachTypographyRange,
  formatManuscriptRun, validTypography, validFontRules, typographyCss, manuscriptHeadingNumbers, type ParagraphFormat,
  type ManuscriptFormatChange, type ManuscriptPageSettings, type ManuscriptTypography,
} from "@academiccloud/compute-contracts/manuscript-types";

export function readTypographyAttribute(element: HTMLElement) {
  const raw = element.getAttribute("data-ms-typography");
  if (!raw || raw.length > 2048) return;
  try {
    const t: unknown = JSON.parse(raw);
    if (validTypography(t)) return t;
  } catch { /* Ignore invalid clipboard attributes. */ }
}

export const ManuscriptTextStyle = TextStyle.extend({
  addProseMirrorPlugins() {
    // szCs only changes complex script glyphs. Keep the original mark intact
    // for selection, collaboration and undo. Cache unchanged subtrees on edits.
    const cache = new WeakMap<Node, {from:number;to:number;size:number}[]>();
    function ranges(node: Node) {
      const known = cache.get(node);
      if (known) return known;
      const spans: {from:number;to:number;size:number}[] = [];
      const t = node.isText && typographyOf(node.marks);
      if (node.text && t && t.fontSizeCsPt && t.fontSizeCsPt !== t.fontSizePt && validTypography(t)) {
        const size = t.fontSizeCsPt;
        forEachTypographyRange(node.text,t,(from,to,slot) => {
          if (slot === "cs") spans.push({from,to,size});
        });
      }
      node.forEach((child,offset) => {
        const base = offset + (child.isLeaf ? 0 : 1);
        for (const {from,to,size} of ranges(child)) spans.push({from:base+from,to:base+to,size});
      });
      cache.set(node,spans);
      return spans;
    }
    let previous: Node | undefined, current = DecorationSet.empty;
    return [new Plugin({props:{decorations({doc}) {
      if (previous !== doc) {
        const decorations = ranges(doc).map(({from,to,size}) =>
          Decoration.inline(from,to,{style:"font-size:"+size+"pt"}));
        // Split and pasted headings can temporarily share a block ID. Use
        // positions as unique keys for this immutable document snapshot.
        const headings: {id:string; level:1|2|3; paragraphFormat?:ParagraphFormat; from:number; to:number}[] = [];
        doc.forEach((node, from) => {
          if (node.type.name !== "heading") return;
          const {level, paragraphFormat} = node.attrs;
          if (level === 1 || level === 2 || level === 3)
            headings.push({id:String(from), level, paragraphFormat, from, to:from + node.nodeSize});
        });
        const numbers = manuscriptHeadingNumbers(headings);
        for (const {id,from,to} of headings) {
          const label = numbers.get(id);
          if (label) decorations.push(Decoration.node(from,to,{"data-ms-heading-number":label}));
        }
        current = DecorationSet.create(doc,decorations);
        previous = doc;
      }
      return current;
    }}})];
  },
  addKeyboardShortcuts() {
    return {"Mod-b": () => {
      const editor = this.editor;
      const settings = editor.state.doc.attrs.pageSettings;
      if (!settings) return false;
      return applyManuscriptFormat(editor,"selection",{bold:readManuscriptFormat(editor,settings).bold !== true});
    }};
  },
  addAttributes() {
    return {
      regular: {
        default: false,
        parseHTML: el => el.getAttribute("data-ms-regular") === "1",
        renderHTML: ({regular}) => regular ? {"data-ms-regular":"1",style:"font-weight:400"} : {},
      },
      typography: {
        default: null,
        parseHTML: el => readTypographyAttribute(el) ?? null,
        renderHTML: ({ typography: t }) => validTypography(t) ? {
          "data-ms-typography": JSON.stringify(t),
          style: typographyCss(t),
          ...(t.lang || t.langEastAsia || t.langBidi ? { lang: t.lang ?? t.langEastAsia ?? t.langBidi } : {}),
        } : {},
      },
    };
  },
});

type Scope = "selection" | "paragraph" | "all";
export function manuscriptFormatRange(editor: Editor, scope: Scope) {
  const { doc, selection: { from, to, $from, $to } } = editor.state;
  if (scope === "all") return { from: 0, to: doc.content.size };
  if (scope === "paragraph") return { from: $from.depth ? $from.start() : from, to: $to.depth ? $to.end() : to };
  return { from, to };
}

function regularOf(marks: readonly Mark[]) {
  return marks.some(mark => mark.type.name === "textStyle" && mark.attrs.regular);
}

function typographyOf(marks: readonly Mark[]): ManuscriptTypography | undefined {
  return marks.find(mark => mark.type.name === "textStyle")?.attrs.typography ?? undefined;
}

export function applyManuscriptFormat(editor: Editor, scope: Scope, change: ManuscriptFormatChange): boolean {
  const { state, view } = editor;
  const { from, to } = manuscriptFormatRange(editor, scope);
  const style = state.schema.marks.textStyle;
  if (!style || (change.typography && !validTypography(change.typography)) ||
      (change.fontRules && !validFontRules(change.fontRules))) return false;
  const tr = closeHistory(state.tr);
  const flags = (["bold", "italic", "underline"] as const).filter(key => change[key] !== undefined);
  if (from === to) {
    if (change.fontRules || !state.selection.$from.parent.inlineContent) return false;
    const marks = state.storedMarks ?? state.selection.$from.marks();
    const current = typographyOf(marks);
    if (change.typography || change.bold !== undefined) {
      const typography = change.typography ? {...current,...change.typography} : current;
      const regular = change.bold === undefined ? regularOf(marks) : !change.bold;
      if (typography || regular) tr.addStoredMark(style.create({typography,regular}));
      else tr.removeStoredMark(style);
    }
    for (const key of flags) {
      const type = state.schema.marks[key]!;
      if (change[key]) tr.addStoredMark(type.create());
      else tr.removeStoredMark(type);
    }
  } else {
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isText) return;
      const start = Math.max(pos, from), end = Math.min(pos + node.nodeSize, to);
      const text = node.text!.slice(start - pos, end - pos);
      const typography = typographyOf(node.marks);
      const runs = formatManuscriptRun({ type: "text", text, ...(typography && { typography }) }, change);
      let cursor = start;
      for (const run of runs) {
        const next = cursor + run.text.length;
        const regular = run.bold === undefined ? regularOf(node.marks) : !run.bold;
        if (run.typography !== typography || regular !== regularOf(node.marks)) {
          if (run.typography || regular) tr.addMark(cursor,next,style.create({typography:run.typography,regular}));
          else tr.removeMark(cursor,next,style);
        }
        cursor = next;
      }
      for (const key of flags) {
        const type = state.schema.marks[key]!;
        if (change[key]) tr.addMark(start, end, type.create());
        else tr.removeMark(start, end, type);
      }
    });
    if (!tr.docChanged) return false;
  }
  view.dispatch(tr.setMeta("skipTrailingNode", true));
  return true;
}

export { academicEditorCss } from "./academic-editor-css.ts";

/** Compare resolved values, not merely the mark on the first selected character. */
export function readManuscriptFormat(editor: Editor, settings: ManuscriptPageSettings) {
  const { doc, selection: { from, to, $from }, storedMarks } = editor.state;
  const families = new Set<string>(), sizes = new Set<number>();
  const flags = {bold:new Set<boolean>(),italic:new Set<boolean>(),underline:new Set<boolean>()};
  const value = (set:Set<boolean>) => set.size > 1 ? "mixed" as const : set.has(true);
  const east = fontFace(settings.fontFamily) ?? "SimSun";
  function collect(text: string, marks: readonly Mark[], pos: number) {
    const t = typographyOf(marks);
    const at = doc.resolve(pos);
    let role: AcademicStyleRole = "body";
    let localSize: number | undefined;
    for (let d = at.depth; d > 0; d--) {
      const parent = at.node(d);
      if (parent.type.name === "table") { role = "table"; localSize = parent.attrs.manuscriptTableFormat?.fontSizePt; }
      if (parent.type.name === "heading") role = (["heading1", "heading2", "heading3"] as const)[parent.attrs.level - 1] ?? "body";
      if (parent.type.name === "blockquote") role = "quote";
      if (parent.type.name === "paragraph" && parent.attrs.styleRole) role = parent.attrs.styleRole;
    }
    const resolved = resolveAcademicStyle(settings, role);
    flags.bold.add(marks.some(m=>m.type.name==="bold") || (!regularOf(marks) && resolved.bold));
    flags.italic.add(marks.some(m=>m.type.name==="italic"));
    flags.underline.add(marks.some(m=>m.type.name==="underline"));
    const simple = t?.fontSizePt ?? localSize ?? resolved.fontSizePt;
    const defaultEast = resolved.fontFamily, latin = resolved.latinFontFamily;
    // Ignore neutral separators between scripts when reporting a mixed selection.
    for (const char of text) {
      if (families.size > 1 && sizes.size > 1) break;
      if (/[\p{M}\p{Z}\p{P}\s]/u.test(char)) continue;
      const slot = manuscriptFontSlot(char);
      const complex = slot === "cs";
      families.add(slot === "eastAsia" ? t?.eastAsia ?? defaultEast : complex ? t?.cs ?? t?.hAnsi ?? "Times New Roman"
        : t?.[slot] ?? latin);
      sizes.add(complex ? t?.fontSizeCsPt ?? simple : simple);
    }
    if (!text || !/[^\p{M}\p{Z}\p{P}\s]/u.test(text)) {
      sizes.add(simple);
      if (!text || t?.eastAsia || t?.ascii || t?.hAnsi) families.add(t?.eastAsia ?? t?.ascii ?? t?.hAnsi ?? defaultEast);
    }
  }
  if (from === to) {
    const before = Array.from($from.nodeBefore?.text?.slice(-2) ?? "").at(-1);
    const after = Array.from($from.nodeAfter?.text?.slice(0, 2) ?? "")[0];
    collect(before ?? after ?? "", storedMarks ?? $from.marks(), from);
  } else {
    doc.nodesBetween(from, to, (node, pos) => {
      if (families.size > 1 && sizes.size > 1 && Object.values(flags).every(set=>set.size>1)) return false;
      if (node.isText) collect(node.text!.slice(Math.max(0, from - pos), to - pos), node.marks, pos);
    });
  }
  return { bold:value(flags.bold), italic:value(flags.italic), underline:value(flags.underline),
    fontFamily: families.size > 1 ? null : [...families][0] ?? east,
    fontSizePt: sizes.size > 1 ? null : [...sizes][0] ?? settings.fontSizePt };
}
