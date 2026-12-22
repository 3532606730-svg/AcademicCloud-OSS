import { randomUUID } from "node:crypto";
import { UnsupportedNoteStructure } from "./manuscript-ooxml-note.js";
import { validNoteBookmark } from "./manuscript-types.js";

type Kind = "footnote" | "endnote";
type Target = { kind: Kind; wordId: string };
type Bookmark = { name: string; start: number; offset:number; end?: number; target?: Target };
const fail = (): never => { throw new UnsupportedNoteStructure(); };

function noteBookmarks(xml: string) {
  const bookmarks = new Map<string, Bookmark>();
  const ids = new Map<string, Bookmark>();
  const duplicates = new Set<string>();
  let last: Target | undefined, anchors = 0;
  for (const token of xml.matchAll(/<w:(bookmarkStart|bookmarkEnd|footnoteReference|endnoteReference)\b([^>]*)>/gu)) {
    const attrs = token[2]!;
    const id = /\bw:id\s*=\s*["']([^"']+)["']/u.exec(attrs)?.[1];
    if (!id) continue;
    if (token[1] === "bookmarkStart") {
      const name = /\bw:name\s*=\s*["']([^"']+)["']/u.exec(attrs)?.[1];
      if (!name) continue;
      const previous = ids.get(id);
      if (previous) duplicates.add(previous.name);
      if (previous || bookmarks.has(name.toLowerCase())) duplicates.add(name);
      const bookmark = { name, start: anchors, offset:token.index+token[0].length };
      ids.set(id, bookmark);
      bookmarks.set(name.toLowerCase(), bookmark);
    } else if (token[1] === "bookmarkEnd") {
      const bookmark = ids.get(id);
      if (!bookmark) continue;
      if (bookmark.end !== undefined) duplicates.add(bookmark.name);
      bookmark.end = token.index;
      // A range that also includes prose, objects or another field cannot
      // be reattached to the native marker without changing its meaning.
      if (last && anchors === bookmark.start + 1 &&
          /^\s*<w:r\b[^>]*>\s*(?:<w:rPr\b[^>]*?(?:\/>|>(?:(?!<\/w:rPr>|<\/w:r>)[\s\S])*<\/w:rPr>)\s*)?<w:(?:footnote|endnote)Reference\b[^>]*\/>\s*<\/w:r>\s*$/u.test(xml.slice(bookmark.offset,token.index)))
        bookmark.target = last;
    } else {
      last = {kind:token[1] === "endnoteReference" ? "endnote" : "footnote", wordId:id};
      anchors++;
    }
  }
  for (const name of duplicates) bookmarks.delete(name.toLowerCase());
  return bookmarks;
}

/** One walk for split instructions, simple fields and nested results.
 * A nested result is expected in a TOC, but never in a note reference. */
export function* wordFields(xml:string, decode:(s:string)=>string) {
  type Open = {start:number; code:string; simple:boolean; invalid:boolean; separated:boolean; nested:boolean; locked:boolean};
  const fields:Open[]=[];
  const tokens = /<w:instrText\b[^>]*?>([^<]*)<\/w:instrText>|<(\/?)w:(fldChar|fldSimple|t)\b([^>]*)>/gu;
  for (const token of xml.matchAll(tokens)) {
    const active = fields.at(-1);
    if (token[3] === "t") {
      if (active && !active.simple && !active.separated) active.invalid = true;
      continue;
    }
    if (token[1] !== undefined) {
      if (active && (active.simple || active.separated)) active.invalid = true;
      if (active && !active.simple && !active.separated && active.code.length < 512)
        active.code += decode(token[1]);
      continue;
    }
    const attrs = token[4]!;
    const simple = token[3] === "fldSimple";
    const action = simple ? (token[2] ? "end" : "begin") :
      /\bw:fldCharType\s*=\s*["']([^"']+)["']/u.exec(attrs)?.[1];
    if (action === "begin") {
      if (active) {
        active.nested = true;
        if (!active.simple && !active.separated) active.invalid = true;
      }
      const code = simple ? decode(/\bw:instr\s*=\s*(["'])(.*?)\1/su.exec(attrs)?.[2] ?? "") : "";
      const locked = /\bw:fldLock\s*=\s*["'](?:true|1|on)["']/u.test(attrs);
      fields.push({start:token.index, code, simple, invalid:false, separated:false, nested:false,locked});
      if (!simple || !attrs.trimEnd().endsWith("/")) continue;
    } else if (action === "separate" && active) {
      if (active.simple || active.separated) active.invalid = true;
      active.separated = true;
      continue;
    } else if (action !== "end") continue;
    const field = fields.pop();
    if (!field) continue;
    if (field.simple !== simple) field.invalid = true;
    yield {...field,end:token.index+token[0].length,depth:fields.length};
  }
}

/** Resolve each complete field once. Cached field text is never a source of note identity.
 * Temporary IDs exist only during this parse and go through the ordinary run reader. */
export function resolveNoteFields(xml: string, decode: (s:string) => string) {
  const references = new Map<string, Target & {lockedReferenceText?:string}>();
  const bookmarks = noteBookmarks(xml);
  const nativeBookmarks = new Map<string,Target & {name:string}>();
  for (const {name,target} of bookmarks.values()) if (target && validNoteBookmark(name)) {
    nativeBookmarks.set(target.kind+":"+target.wordId,{...target,name});
  }
  let copied = 0;
  const output: string[] = [];
  for (const field of wordFields(xml,decode)) {
    if (!/^\s*NOTEREF\b/iu.test(field.code)) continue;
    const {simple,end} = field;
    // Relative positions, nested fields, cross-paragraph fields and arbitrary field
    // results cannot be represented by a single inline note marker.
    const match = /^\s*NOTEREF\s+(?:"([\p{L}\p{N}_]+)"|([\p{L}\p{N}_]+))(?:\s+\\[fh])*\s*$/iu.exec(field.code);
    if (!match || field.code.length >= 512 || field.depth || field.nested || field.invalid) return fail();
    const fieldXml = xml.slice(field.start,end);
    if (/<w:(?:p|tc|tbl|footnoteReference|endnoteReference|drawing|object|pict|br|tab|bookmarkStart|bookmarkEnd)\b/u.test(fieldXml))
      return fail();
    const bookmark = bookmarks.get((match[1] ?? match[2])!.toLowerCase());
    if (!bookmark?.target || bookmark.end === undefined || bookmark.end >= field.start) return fail();
    const id = randomUUID();
    if (field.locked) {
      // The field walker already rejects text before the separator and nested fields.
      // Word may split a single displayed number into several differently styled runs.
      const lockedReferenceText = Array.from(fieldXml.matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/gu),
        token => decode(token[1]!)).join("");
      references.set(id,{...bookmark.target,lockedReferenceText});
    } else references.set(id,bookmark.target);
    const anchor = '<w:' + bookmark.target.kind + 'Reference w:id="' + id + '"/>';
    output.push(xml.slice(copied,field.start), simple ? "<w:r>" + anchor + "</w:r>" : anchor);
    copied = end;
  }
  return {body: copied ? output.join("") + xml.slice(copied) : xml, references, nativeBookmarks};
}
