import { fontFace, isParagraphSpacing, isRunningContent, mergeRunningContent, standardParagraphSpacing, type ParagraphSpacing } from "./manuscript-page-layout.js";
import { shortestEditScript } from "./edit-script.js";
import { validNoteFormat } from "./manuscript-footnote-layout.js";
import type { ManuscriptDocumentV1, ManuscriptBlockNode, ManuscriptFootnoteRun, ManuscriptInlineNode, ManuscriptPageSettings, ManuscriptTextRun } from "./manuscript-types.js";

/** Local Word paragraph overrides. Lengths are twips except firstLineChars
 * (hundredths of a character) and automatic line spacing (240 per line).
 * Negative first-line values are hanging indents relative to the left edge. */
export interface ParagraphTab {
  pos: number;
  align: "left" | "center" | "right" | "decimal" | "clear";
  leader?: "none" | "dot" | "hyphen" | "underscore";
}
export interface ParagraphFormat {
  headingNumbering?: "decimal";
  left?: number;
  right?: number;
  firstLine?: number;
  firstLineChars?: number;
  before?: number;
  after?: number;
  line?: number;
  lineRule?: "auto" | "exact" | "atLeast";
  keepNext?: boolean;
  keepLines?: boolean;
  pageBreakBefore?: boolean;
  widowControl?: boolean;
  tabs?: ParagraphTab[];
}
export type ParagraphFormatPatch = {[K in keyof ParagraphFormat]?: ParagraphFormat[K] | null};

function within(value:unknown, lower:number, upper=31680):value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= lower && value <= upper;
}
function paragraphProperties(value:unknown, patch:boolean):boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const props = value as ParagraphFormatPatch;
  for (const [key,item] of Object.entries(props)) {
    if (patch && item === null && ["left","right","firstLine","firstLineChars","before","after","line","lineRule",
      "keepNext","keepLines","pageBreakBefore","widowControl","tabs","headingNumbering"].includes(key)) continue;
    switch (key) {
      case "headingNumbering": if (item!=="decimal") return false; break;
      case "left": case "right": case "firstLine": if (!within(item,-31680)) return false; break;
      case "firstLineChars": if (!within(item,-10000,10000)) return false; break;
      case "before": case "after": if (!within(item,0)) return false; break;
      case "line": if (!within(item,1,props.lineRule === "auto" ? 2400 : 31680)) return false; break;
      case "lineRule": if (typeof item !== "string" || !["auto","exact","atLeast"].includes(item)) return false; break;
      case "keepNext": case "keepLines": case "pageBreakBefore": case "widowControl":
        if (typeof item !== "boolean") return false;
        break;
      case "tabs": {
        if (!Array.isArray(item) || item.length > 64) return false;
        let last = -1;
        for (const tab of item) {
          if (!tab || typeof tab !== "object" || Array.isArray(tab) ||
            Object.keys(tab).some(k=>k!=="pos" && k!=="align" && k!=="leader") ||
            !within(tab.pos,0) || tab.pos <= last || !["left","center","right","decimal","clear"].includes(tab.align) ||
            (tab.leader !== undefined && !["none","dot","hyphen","underscore"].includes(tab.leader))) return false;
          last = tab.pos;
        }
        break;
      }
      default: return false;
    }
  }
  return (props.firstLine == null || props.firstLineChars == null) && (props.line == null) === (props.lineRule == null);
}

export function validParagraphFormat(value:unknown):value is ParagraphFormat {
  return paragraphProperties(value,false);
}
export function validParagraphFormatPatch(value:unknown):value is ParagraphFormatPatch {
  return paragraphProperties(value,true);
}

// Every edit explicitly sets or clears just the selected local properties.
// Paired values change together. An empty patch restores all inherited values.
export function patchParagraphFormat(current:ParagraphFormat|undefined,patch:ParagraphFormatPatch):ParagraphFormat {
  if (!validParagraphFormatPatch(patch)) throw new RangeError("invalid_paragraph_format");
  if (!Object.keys(patch).length) return {};
  const result = {...current};
  if ("firstLine" in patch || "firstLineChars" in patch) {
    delete result.firstLine;
    delete result.firstLineChars;
  }
  if ("line" in patch || "lineRule" in patch) {
    delete result.line;
    delete result.lineRule;
  }
  for (const [key,item] of Object.entries(patch)) {
    if (item === null) delete result[key as keyof ParagraphFormat];
    else Object.assign(result,{[key]:item});
  }
  if (!validParagraphFormat(result)) throw new RangeError("invalid_paragraph_format");
  return result;
}

export function paragraphFormatCss(format?:ParagraphFormat):Record<string,string> {
  if (!format || !validParagraphFormat(format)) return {};
  const style:Record<string,string> = {};
  for (const [field,property] of [["left","marginLeft"],["right","marginRight"],["before","marginTop"],["after","marginBottom"],["firstLine","textIndent"]] as const) {
    const value = format[field];
    if (value !== undefined) style[property] = value / 20 + "pt";
  }
  if (format.firstLineChars !== undefined) style.textIndent = format.firstLineChars / 100 + "em";
  if (format.line !== undefined) style.lineHeight = format.lineRule === "auto" ? String(format.line/240)
    : format.lineRule === "atLeast" ? "max(1em, "+format.line/20+"pt)" : format.line/20+"pt";
  if (format.keepLines !== undefined) style.breakInside = format.keepLines ? "avoid" : "auto";
  if (format.keepNext !== undefined) style.breakAfter = format.keepNext ? "avoid" : "auto";
  if (format.pageBreakBefore !== undefined) style.breakBefore = format.pageBreakBefore ? "page" : "auto";
  if (format.widowControl !== undefined) style.widows = style.orphans = format.widowControl ? "2" : "1";
  return style;
}

/** Word slots are independent. Absence means inheritance, including for complex scripts. */
export interface ManuscriptTypography {
  readonly ascii?: string;
  readonly hAnsi?: string;
  readonly eastAsia?: string;
  readonly cs?: string;
  readonly lang?: string;
  readonly langEastAsia?: string;
  readonly langBidi?: string;
  readonly fontSizePt?: number;
  readonly fontSizeCsPt?: number;
  readonly spacingTwips?: number;
  readonly verticalAlign?: "superscript" | "subscript" | "baseline";
  readonly strike?: boolean;
}

const scripts = {
  Digit: /^\p{Decimal_Number}/u, Han: /^\p{Script=Han}/u, Latin: /^\p{Script=Latin}/u,
  Cyrillic: /^\p{Script=Cyrillic}/u, Kana: /^[\p{Script=Hiragana}\p{Script=Katakana}ー]/u,
  Mongolian: /^\p{Script=Mongolian}/u, Tibetan: /^\p{Script=Tibetan}/u, Arabic: /^\p{Script=Arabic}/u,
};
type Script = keyof typeof scripts;
const scriptNames = Object.keys(scripts) as Script[];
export interface ManuscriptFontRule {
  readonly script: Script;
  readonly fontFamily: string;
  /** BCP 47 filter, never inferred from the characters themselves. */
  readonly language?: string;
}

export interface ManuscriptFormatChange {
  readonly typography?: ManuscriptTypography | undefined;
  readonly fontRules?: readonly ManuscriptFontRule[] | undefined;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
}

function locale(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return undefined;
  try { return new Intl.Locale(value).baseName.toLowerCase(); }
  catch { return undefined; }
}

export function validTypography(value: unknown): value is ManuscriptTypography {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, v]) => {
    switch (key) {
      case "ascii": case "hAnsi": case "eastAsia": case "cs":
        return typeof v === "string" && fontFace(v) === v;
      case "lang": case "langEastAsia": case "langBidi": return !!locale(v);
      case "fontSizePt": case "fontSizeCsPt":
        return typeof v === "number" && Number.isInteger(v * 2) && v >= 1 && v <= 1638;
      case "spacingTwips": return Number.isInteger(v) && Math.abs(v) <= 31680;
      case "verticalAlign": return v === "superscript" || v === "subscript" || v === "baseline";
      case "strike": return typeof v === "boolean";
      default: return false;
    }
  });
}

export type ManuscriptLanguages = Pick<ManuscriptTypography, "lang" | "langEastAsia" | "langBidi">;

export function validDefaultLanguages(value: unknown): value is ManuscriptLanguages {
  return validTypography(value) && Object.keys(value).every(k => k === "lang" || k === "langEastAsia" || k === "langBidi");
}

export function validFontRules(value: unknown): value is readonly ManuscriptFontRule[] {
  const keys = new Set<string>();
  return Array.isArray(value) && value.length > 0 && value.length <= 64 && value.every(rule => {
    if (!rule || typeof rule !== "object" || !Object.hasOwn(scripts, rule.script) ||
        typeof rule.script !== "string" || typeof rule.fontFamily !== "string" || fontFace(rule.fontFamily) !== rule.fontFamily ||
        Object.keys(rule).some(k => !["script", "language", "fontFamily"].includes(k))) return false;
    const tag = rule.language === undefined ? "*" : locale(rule.language);
    const key = rule.script + "/" + tag;
    if (!tag || keys.has(key)) return false;
    keys.add(key);
    return true;
  });
}

export const academicStyleRoles = ["body", "heading1", "heading2", "heading3", "quote", "table", "caption", "abstract", "bibliography", "footnote", "endnote", "title"] as const;
export const paragraphStyleRoles = ["body","abstract","bibliography","title","caption"] as const;
export type ParagraphStyleRole = typeof paragraphStyleRoles[number];
export function isParagraphStyleRole(value: unknown): value is ParagraphStyleRole {
  return paragraphStyleRoles.some(role => role === value);
}
export function showManuscriptTitle(document:ManuscriptDocumentV1) {
  return document.pageSettings.includeTitleParagraph !== false &&
    !document.blocks.some(block => block.type === "paragraph" && block.styleRole === "title");
}
export function defaultAcademicAlignment(role:AcademicStyleRole):"center"|undefined {
  return role === "title" || role === "caption" ? "center" : undefined;
}
export type AcademicStyleRole = typeof academicStyleRoles[number];
export interface AcademicStyle {
  readonly color?: string;
  readonly bold?: boolean;
  readonly fontFamily?: string;
  readonly latinFontFamily?: string;
  readonly fontSizePt?: number;
  readonly lineSpacing?: number;
  readonly paragraphSpacing?: ParagraphSpacing;
}
export type AcademicStyles = Partial<Record<AcademicStyleRole, AcademicStyle>>;

export function validAcademicStyles(value: unknown): value is AcademicStyles {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([role, style]) => academicStyleRoles.includes(role as AcademicStyleRole)
    && !!style && typeof style === "object" && !Array.isArray(style)
    && Object.entries(style).every(([key, v]) => {
      switch (key) {
        case "color": return typeof v === "string" && /^#[0-9a-f]{6}$/iu.test(v);
        case "bold": return typeof v === "boolean";
        case "fontFamily": case "latinFontFamily": return typeof v === "string" && fontFace(v) === v;
        case "fontSizePt": return typeof v === "number" && Number.isInteger(v * 2) && v >= 4 && v <= 72;
        case "lineSpacing": return typeof v === "number" && v >= 1 && v <= 3;
        case "paragraphSpacing": return isParagraphSpacing(v) && Object.keys(v).every(k => k === "before" || k === "after");
        default: return false;
      }
    }));
}

export function defaultRoleBold(role:AcademicStyleRole) { return role.startsWith("heading") || role==="caption" || role==="title"; }

/** Role overrides are siblings. Setting body type does not restyle notes or quotations. */
export function resolveAcademicStyle(settings: ManuscriptPageSettings, role: AcademicStyleRole): Required<AcademicStyle> {
  const predefined: Partial<Record<AcademicStyleRole, AcademicStyle>> = {
    title: { fontSizePt: 18, paragraphSpacing: {before:240,after:240} },
    heading1: { fontSizePt: 15, paragraphSpacing: { before: 240, after: 120 } },
    heading2: { fontSizePt: 13, paragraphSpacing: { before: 200, after: 100 } },
    heading3: { fontSizePt: 11, paragraphSpacing: { before: 160, after: 80 } },
    caption: { paragraphSpacing: { before: 120, after: 60 } },
    quote: { fontFamily: "KaiTi", paragraphSpacing: { before: 100, after: 100 } },
  };
  const note = role === "footnote" || role === "endnote";
  return {
    color: "inherit", bold: defaultRoleBold(role),
    fontFamily: fontFace(settings.fontFamily) ?? "SimSun",
    latinFontFamily: fontFace(settings.latinFontFamily) ?? "Times New Roman",
    fontSizePt: note ? 9 : settings.fontSizePt,
    lineSpacing: note ? (typeof settings.noteLineSpacing === "number" ? settings.noteLineSpacing : 1) : settings.lineSpacing,
    paragraphSpacing: note ? {before: 0, after: 40} : settings.paragraphSpacing ?? standardParagraphSpacing,
    ...predefined[role], ...settings.academicStyles?.[role],
  };
}

export function setParagraphRole(block: ManuscriptBlockNode, role: ParagraphStyleRole): Extract<ManuscriptBlockNode, {type:"paragraph"}> {
  if (block.type !== "paragraph") throw new RangeError("invalid_paragraph_role");
  const {styleRole: _previous, ...paragraph} = block;
  return role === "body" ? paragraph : { ...paragraph, styleRole: role };
}

export function mergeManuscriptPageSettings(base: ManuscriptPageSettings, patch: Partial<ManuscriptPageSettings>): ManuscriptPageSettings {
  if (patch.runningContent !== undefined) {
    const content = patch.runningContent;
    if (!isRunningContent(content)) throw new RangeError("invalid_running_content");
    if (Object.keys(content).length) patch = { ...patch, runningContent: mergeRunningContent(base.runningContent,content) };
  }
  const delta = patch.academicStyles;
  if (!delta) return { ...base, ...patch };
  if (!validAcademicStyles(delta)) throw new RangeError("invalid_academic_styles");
  const academicStyles = Object.keys(delta).length ? { ...base.academicStyles } : {};
  for (const role of academicStyleRoles) {
    const style = delta[role];
    if (!style) continue;
    if (!Object.keys(style).length) delete academicStyles[role];
    else academicStyles[role] = { ...academicStyles[role], ...style };
  }
  return { ...base, ...patch, academicStyles };
}

/** Approximate Word's slot selection for a grapheme, without assigning a language. */
export function manuscriptFontSlot(value: string): "ascii" | "eastAsia" | "cs" | "hAnsi" {
  if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー、。〈〉《》「」『』，。：；？！]/u.test(value)) return "eastAsia";
  if (/^[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Tibetan}\p{Script=Mongolian}\p{Script=Devanagari}]/u.test(value)) return "cs";
  return /^[\x00-\x7f]/u.test(value) ? "ascii" : "hAnsi";
}

/** Explicit note size changes are separate from changing a role's defaults. */
export function setManuscriptNoteSize(note: ManuscriptFootnoteRun, placement: "footnote" | "endnote", fontSizePt: number): ManuscriptFootnoteRun {
  if (note.referenceTo || (note.placement ?? "footnote") !== placement || note.noteFormat?.fontSizePt === fontSizePt) return note;
  const noteFormat = { ...note.noteFormat, fontSizePt };
  if (!validNoteFormat(noteFormat)) throw new RangeError("invalid_note_format");
  return { ...note, noteFormat };
}

export function typographyCss(t: ManuscriptTypography): string {
  if (!validTypography(t)) return "";
  const families = [...new Set([t.ascii, t.hAnsi, t.eastAsia, t.cs].filter(Boolean))];
  const size = t.fontSizePt;
  const styles: string[] = [];
  if (families.length) styles.push('font-family:' + families.map(f => '"' + f + '"').join(","));
  if (size) styles.push("font-size:" + size + "pt");
  if (t.spacingTwips !== undefined) styles.push("letter-spacing:" + t.spacingTwips / 20 + "pt");
  if (t.verticalAlign) styles.push("vertical-align:" + ({ superscript: "super", subscript: "sub", baseline: "baseline" })[t.verticalAlign]);
  if (t.strike) styles.push("text-decoration:line-through");
  return styles.join(";");
}

/** Use the same grapheme boundaries for native editor decorations and print. */
export function forEachTypographyRange(text:string, t:ManuscriptTypography,
  visit:(from:number,to:number,slot:ReturnType<typeof manuscriptFontSlot>)=>void) {
  if (!text) return;
  let from = 0, slot = manuscriptFontSlot(text);
  if (t.langEastAsia || t.langBidi || t.fontSizeCsPt || t.cs || t.eastAsia || t.hAnsi && t.ascii !== t.hAnsi) {
    for (const {segment,index} of graphemes.segment(text)) {
      const next = manuscriptFontSlot(segment);
      if (next === slot) continue;
      visit(from,index,slot);
      from = index;
      slot = next;
    }
  }
  visit(from,text.length,slot);
}

function scriptOf(text: string) {
  return scriptNames.find(name => scripts[name].test(text));
}

function matchFont(script: Script, typography: ManuscriptTypography, rules: readonly ManuscriptFontRule[]) {
  const east = script === "Han" || script === "Kana";
  const complex = script === "Arabic" || script === "Mongolian" || script === "Tibetan";
  const tag = locale((east ? typography.langEastAsia : complex ? typography.langBidi : undefined) ?? typography.lang);
  let priority = -1, family: string | undefined;
  for (const rule of rules) {
    if (rule.script !== script) continue;
    const filter = locale(rule.language);
    if (filter && tag !== filter && !tag?.startsWith(filter + "-")) continue;
    const weight = filter?.length ?? 0;
    if (priority < weight) { family = rule.fontFamily; priority = weight; }
  }
  if (!family) return;
  // Each fragment contains only the targeted graphemes. Some Word versions use
  // hAnsi for traditional vertical scripts, others use the complex-script slot.
  return east ? { eastAsia: family } : complex ? { cs: family, hAnsi: family } : { ascii: family, hAnsi: family };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const REPLACEMENT_EDITS = 2_000;
/** Letters that share a font slot in Word. Digits are set in the Latin font unless a run holds nothing else. */
function slotOf(text: string): string | undefined {
  let digits = false;
  for (const { segment } of graphemes.segment(text)) {
    const script = scriptOf(segment);
    if (script === "Digit") digits = true;
    else if (script) return script === "Kana" ? "Han" : script;
  }
  return digits ? "Digit" : undefined;
}

/** Give a revised passage back to its original formatting runs, one text for each run and in their order. The runs contain only
 * the quoted characters, never surrounding notes or fields. Kept characters keep their run. New text joins the run before it, or
 * the next run that is set in its script. A link grows only by text written inside it. */
export function manuscriptReplacement(spans:readonly {text:string;href?:string | undefined}[], replacement:string):string[] | undefined {
  if (!spans.length || spans.some(s=>!s.text)) return;
  if (spans.length===1) return [replacement];
  const output = spans.map(()=>"");
  if (!replacement) return output;
  const owners: number[] = [];
  const before = Array.from(graphemes.segment(spans.map(s=>s.text).join("")),({segment})=>segment);
  const revised = Array.from(graphemes.segment(replacement),({segment})=>segment);
  let end = 0, offset = 0, run = -1;
  for (const segment of before) {
    while (offset>=end) end+=spans[++run]!.text.length;
    owners.push(run);
    offset+=segment.length;
  }
  let head = 0, tail = 0;
  while (head<before.length && head<revised.length && before[head]===revised[head]) head++;
  while (tail<before.length-head && tail<revised.length-head && before[before.length-1-tail]===revised[revised.length-1-tail]) tail++;
  const kept: (number|undefined)[] = revised.map((_,i)=>i<head ? i : i>=revised.length-tail ? before.length-revised.length+i : undefined);
  for (const op of shortestEditScript(before.slice(head,before.length-tail),revised.slice(head,revised.length-tail),REPLACEMENT_EDITS) ?? [])
    if (op.kind==="equal") kept[head+op.b]=head+op.a;

  const slots = spans.map(s=>slotOf(s.text));
  let current = 0;
  for (let i=0; i<revised.length;) {
    const original = kept[i];
    if (original!==undefined) { current=owners[original]!; output[current]+=revised[i++]!; continue; }
    let until = i;
    while (until<revised.length && kept[until]===undefined) until++;
    const last = until<revised.length ? owners[kept[until]!]! : spans.length-1;
    // The first writable run from here to the run that follows the new text.
    const inside = current===last;
    const next = (from:number, fits:(slot:string|undefined)=>boolean) => {
      for (let s=from; s<=last; s++) if ((inside || !spans[s]!.href) && fits(slots[s])) return s;
      return undefined;
    };
    for (; i<until; i++) {
      const slot = slotOf(revised[i]!);
      const same = (other:string|undefined) => other===slot || (slot==="Digit" && other==="Latin") || (slot==="Latin" && other==="Digit");
      const place = next(current,()=>true) ?? current;
      current = slot && !same(slots[place]) ? next(place,same) ?? place : place;
      output[current]+=revised[i]!;
    }
  }
  return output;
}

/** Shared by ProseMirror range edits and revision-checked Agent patches. */
export function formatManuscriptRun(run: ManuscriptTextRun, change: ManuscriptFormatChange): ManuscriptTextRun[] {
  const { typography, fontRules, bold, italic, underline } = change;
  const base = { ...run, ...(bold !== undefined && { bold }), ...(italic !== undefined && { italic }),
    ...(underline !== undefined && { underline }), ...(typography && { typography: { ...run.typography, ...typography } }) };
  if (!fontRules?.length || !run.text) return [base];
  const result: ManuscriptTextRun[] = [];
  const cache = new Map<Script, ReturnType<typeof matchFont>>();
  let start = 0, last: ReturnType<typeof matchFont>;
  function flush(end: number) {
    if (end > start) result.push({ ...base, text: run.text.slice(start, end),
      ...(last && { typography: { ...base.typography, ...last } }) });
    start = end;
  }
  // Keep inter-word gaps inside a font span only when both sides agree.
  // Characters between different scripts, note anchors and symbols stay untouched.
  let neutral: number | undefined;
  for (const { segment, index } of graphemes.segment(run.text)) {
    const script = scriptOf(segment);
    if (!script && last && /^[\p{Zs}\p{P}]+$/u.test(segment)) { neutral ??= index; continue; }
    if (script && !cache.has(script)) cache.set(script, matchFont(script, run.typography ?? {}, fontRules));
    const overrides = script ? cache.get(script) : undefined;
    if (overrides !== last && (!last || !overrides || last.ascii !== overrides.ascii || last.eastAsia !== overrides.eastAsia || last.cs !== overrides.cs)) {
      if (neutral !== undefined) { flush(neutral); last = undefined; }
      if (last || overrides) flush(index);
      last = overrides;
    }
    neutral = undefined;
  }
  if (neutral !== undefined) { flush(neutral); last = undefined; }
  flush(run.text.length);
  return result;
}

export function formatManuscriptBlock(block: ManuscriptBlockNode, change: ManuscriptFormatChange): ManuscriptBlockNode {
  if ((change.typography && !validTypography(change.typography)) || (change.fontRules && !validFontRules(change.fontRules))) {
    throw new RangeError("invalid_manuscript_format");
  }
  const format = (nodes: readonly ManuscriptInlineNode[]) =>
    nodes.flatMap<ManuscriptInlineNode>(node => node.type === "text" ? formatManuscriptRun(node, change) : [node]);
  if ("children" in block) return { ...block, children: format(block.children) };
  if (block.type === "list") return { ...block, items: block.items.map(format) };
  if (block.type === "table") return { ...block, rows: block.rows.map(row => row.map(cell => {
    if (typeof cell !== "string") return format(cell);
    if (!cell) return cell;
    const runs = formatManuscriptRun({ type: "text", text: cell }, change);
    return runs.some(r => r.typography || r.bold !== undefined || r.italic || r.underline) ? runs : cell;
  })) };
  return block;
}
