import { manuscriptBlockRuns, manuscriptCellText, manuscriptReplacement, type ManuscriptFootnoteRun, type ManuscriptTextRun } from "@academiccloud/compute-contracts/manuscript-types";
import type { ManuscriptBlockNode, ManuscriptInlineNode } from "../contracts/manuscripts.js";
import type { RefusalReason } from "../research-agent/refusal-reasons.js";
import { ManuscriptError } from "./validation.js";

export function invalid(reason?: RefusalReason): never { throw new ManuscriptError("invalid_input", undefined, reason && { reason }); }
export function conflict(reason?: RefusalReason): never { throw new ManuscriptError("conflict", undefined, reason && { reason }); }

type Runs = readonly ManuscriptInlineNode[];
type TextSpan = { node: ManuscriptTextRun; index: number; from: number; to: number };
type Span = { node: ManuscriptInlineNode; index: number; from: number; to: number };
type Quotation = { nodes: Runs; spans: Span[]; marks: readonly string[] };

/** How read_manuscript_content shows a note inside a paragraph. */
const NOTE_MARK = /\[fn\d+\]/gu;
export const withoutNoteMarks = (text: string) => text.replace(NOTE_MARK, "");
/** Notes and fields that Word computes keep their place. The wording around them can change. */
const isFixed = (node: ManuscriptInlineNode) => node.type !== "text" || node.captionReference !== undefined || node.captionSequence !== undefined;

/** The block as the model reads it, without its note marks. */
export function plainBlockText(block: ManuscriptBlockNode): string {
  if ("children" in block) return manuscriptCellText(block.children);
  if (block.type === "list") return block.items.map(item => "- " + manuscriptCellText(item)).join("\n");
  if (block.type === "table") return block.rows.map(row => row.map(manuscriptCellText).join(" | ")).join("\n");
  return block.type === "figure" ? block.caption : "";
}

/** Find a quotation that occurs exactly once. It shows notes as the marks the model read. */
export function findQuotation(groups: readonly Runs[], quotation: string): Quotation & { group: number } {
  if (!quotation.trim() || quotation.includes("\0")) invalid("text_not_matched");
  const noted = groups.some(nodes => nodes.some(node => node.type === "footnote"));
  const quote = noted ? quotation.replace(NOTE_MARK, "\0") : quotation;
  let found: { group: number; start: number } | undefined, marksDiffer = false;
  for (const [group, nodes] of groups.entries()) {
    // A second occurrence split across formatting runs also makes the quotation ambiguous.
    const visible = nodes.map(node => node.type === "text" ? node.text : "\0").join("");
    const start = visible.indexOf(quote);
    if (start < 0) { marksDiffer ||= visible.replaceAll("\0", "").includes(quote.replaceAll("\0", "")); continue; }
    if (found || visible.indexOf(quote, start + 1) >= 0) invalid("text_repeated");
    found = { group, start };
  }
  if (!found) return marksDiffer ? invalid("note_marks") : conflict("text_not_matched");
  const { group, start } = found, nodes = groups[group]!, spans: Span[] = [];
  let offset = 0;
  for (const [index, node] of nodes.entries()) {
    const length = node.type === "text" ? node.text.length : 1;
    const from = Math.max(0, start - offset), to = Math.min(length, start + quote.length - offset);
    if (from < to) spans.push({ node, index, from, to });
    offset += length;
  }
  return { group, nodes, spans, marks: noted ? quotation.match(NOTE_MARK) ?? [] : [] };
}

/** Replace the quoted wording. Notes and fields inside the quotation stay at the marks the new wording gives them. */
export function rewriteQuotation({ nodes, spans, marks }: Quotation, quotation: string, replacement: string): ManuscriptInlineNode[] {
  const result: ManuscriptInlineNode[][] = nodes.map(node => [node]);
  const noted = nodes.some(node => node.type === "footnote");
  let quoted = quotation, rest = replacement, mark = 0, pending: TextSpan[] = [], last: number | undefined;
  const write = (text: string, before?: number) => {
    if (noted && text.search(NOTE_MARK) >= 0) invalid("note_marks");
    if (pending.length) {
      const pieces = manuscriptReplacement(pending.map(({ node, from, to }) => ({ text: node.text.slice(from, to), href: node.href })), text) ?? conflict("text_not_matched");
      for (const [i, { node, index, from, to }] of pending.entries()) result[index] = [{ ...node, text: node.text.slice(0, from) + pieces[i]! + node.text.slice(to) }];
      pending = [];
    } else if (text) {
      // Two notes can stand side by side. New words between them look like the text before them.
      const at = before ?? last!;
      const plain = (node: ManuscriptInlineNode): node is ManuscriptTextRun => !isFixed(node);
      const near = nodes.slice(0, at).findLast(plain) ?? nodes.slice(at).find(plain);
      const run: ManuscriptTextRun = { type: "text", text, ...(near && { ...(near.bold !== undefined && { bold: near.bold }), ...(near.italic && { italic: true }),
        ...(near.underline && { underline: true }), ...(near.typography && { typography: near.typography }) }) };
      if (before === undefined) result[at]!.push(run); else result[at]!.unshift(run);
    }
  };
  const count = (text: string, part: string) => text.split(part).length - 1;
  for (const span of spans) {
    const { node, index, from, to } = span;
    if (!isFixed(node)) { pending.push(span as TextSpan); continue; }
    const literal = node.type === "text" ? node.text : marks[mark++]!;
    const position = pending.reduce((sum, item) => sum + item.to - item.from, 0);
    let start = -1;
    if (node.type === "text") {
      // A computed number such as 1 may also occur in the wording. Without the same count its place is unclear.
      if (from > 0 || to < literal.length || !literal || count(quoted, literal) !== count(rest, literal)) invalid("text_has_field");
      for (let i = 0; i <= count(quoted.slice(0, position), literal); i++) start = rest.indexOf(literal, start + 1);
    } else start = rest.indexOf(literal);
    if (start < 0) invalid(node.type === "text" ? "text_has_field" : "note_marks");
    write(rest.slice(0, start), index);
    quoted = quoted.slice(position + literal.length);
    rest = rest.slice(start + literal.length);
    last = index;
  }
  write(rest);
  return result.flat();
}

function textGroups(block: ManuscriptBlockNode): readonly Runs[] {
  return "children" in block ? [block.children] : block.type === "list" ? block.items : invalid("block_type");
}
function withGroup(block: ManuscriptBlockNode, group: number, nodes: ManuscriptInlineNode[]): ManuscriptBlockNode {
  if ("children" in block) return { ...block, children: nodes };
  return block.type === "list" ? { ...block, items: block.items.map((item, i) => i === group ? nodes : item) } : block;
}

export function replaceQuotedText(block: ManuscriptBlockNode, expectedText: string, replacementText: string): ManuscriptBlockNode {
  const groups = textGroups(block);
  // A list is read with a dash before each entry.
  const dash = block.type === "list" && expectedText.startsWith("- ") && replacementText.startsWith("- ") ? 2 : 0;
  const quotation = expectedText.slice(dash);
  const found = findQuotation(groups, quotation);
  return withGroup(block, found.group, rewriteQuotation(found, quotation, replacementText.slice(dash)));
}

/** Put a note mark right after a quoted passage, or at the end of the text when no passage is named. */
export function placeManuscriptNote(block: ManuscriptBlockNode, note: ManuscriptFootnoteRun, afterText?: string): ManuscriptBlockNode {
  if (!("children" in block) && block.type !== "list") return invalid("note_place");
  const groups = textGroups(block);
  if (afterText === undefined) return withGroup(block, groups.length - 1, [...groups.at(-1) ?? [], note]);
  const { group, nodes, spans } = findQuotation(groups, block.type === "list" && afterText.startsWith("- ") ? afterText.slice(2) : afterText);
  const { node, index, to } = spans.at(-1)!, updated = [...nodes];
  if (node.type === "text" && !isFixed(node) && to < node.text.length) {
    updated.splice(index, 1, { ...node, text: node.text.slice(0, to) }, note, { ...node, text: node.text.slice(to) });
  } else {
    let at = index + 1;
    while (updated[at]?.type === "footnote") at++;
    updated.splice(at, 0, note);
  }
  return withGroup(block, group, updated);
}

/** Give a list new entries. An entry that stays, or is reworded in place, keeps its formatting and notes. */
export function replaceListEntries(block: Extract<ManuscriptBlockNode, { type: "list" }>, entries: readonly string[]): ManuscriptInlineNode[][] {
  const shown = (nodes: Runs) => nodes.map(node => node.type === "text" ? node.text : "\0").join("");
  const open = new Map(block.items.map((item, i) => [i, shown(item)]));
  const taken = entries.map(entry => {
    const same = [...open].find(([, text]) => text === entry.replace(NOTE_MARK, "\0"));
    if (same) open.delete(same[0]);
    return same?.[0];
  });
  return entries.map((entry, i) => {
    const kept = taken[i];
    if (kept !== undefined) return [...block.items[kept]!];
    if (open.has(i) && open.get(i)!.trim() && (entry.match(NOTE_MARK)?.length ?? 0) === open.get(i)!.split("\0").length - 1) {
      const marks = entry.match(NOTE_MARK) ?? [];
      let mark = 0;
      const quotation = open.get(i)!.replaceAll("\0", () => marks[mark++]!);
      open.delete(i);
      return rewriteQuotation(findQuotation([block.items[i]!], quotation), quotation, entry);
    }
    if (entry.search(NOTE_MARK) >= 0) return invalid("note_marks");
    return [{ type: "text" as const, text: entry }];
  });
}

/** A mark elsewhere may repeat a note. Removing the note would leave it without text. */
export function assertNotesUnused(remaining: readonly ManuscriptBlockNode[], removed: Runs): void {
  const ids = new Set(removed.flatMap(run => run.type === "footnote" && !run.referenceTo ? [run.id] : []));
  if (ids.size && remaining.some(block => manuscriptBlockRuns(block).some(run => run.type === "footnote" && run.referenceTo !== undefined && ids.has(run.referenceTo))))
    invalid("note_repeated");
}
