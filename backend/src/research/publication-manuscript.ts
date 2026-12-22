import { manuscriptTocEntries } from "@academiccloud/compute-contracts/manuscript-types";
import { DEFAULT_MANUSCRIPT_PAGE_SETTINGS, type ManuscriptDocumentV1, type ManuscriptInlineNode } from "../contracts/manuscripts.js";
import { normalizeManuscriptDocument } from "../manuscripts/validation.js";

export function publicationDocument(json: string): ManuscriptDocumentV1 {
  const raw = JSON.parse(json);
  if (raw.schemaVersion === 1) return normalizeManuscriptDocument(raw);
  if (raw.version !== 1 || !Array.isArray(raw.blocks)) throw new Error("invalid_input");
  // Early collaborative editions used text and runs. Keep their notes when adapting to the writing model.
  const blocks = raw.blocks.map((b: Record<string, unknown>, index: number) => {
    const id = b.id ?? `block-${index + 1}`;
    if (b.children || b.items || b.rows || b.type === "page_break" || b.type === "toc" || b.type === "figure") return { ...b, id };
    const runs = Array.isArray(b.runs) ? b.runs as Record<string, unknown>[] : [];
    let children = runs.map((r, i) => r.type === "footnote" || r.footnoteId ? {
      type: "footnote", id: r.footnoteId ?? r.id ?? `${id}-note-${i + 1}`, text: r.citationText ?? r.text ?? "",
      sourceLink: r.sourceLink ?? { projectSourceId: r.projectSourceId, evidenceCardId: r.evidenceCardId,
        fileId: r.sourceFileId, sourceId: r.sourceId, libraryId: r.libraryId, physicalPage: r.physicalPage },
    } : { ...r, type: "text", text: r.text ?? "" });
    if (typeof b.text === "string" && b.text !== children.filter(r => r.type === "text").map(r => r.text).join("")) {
      children = [{ type: "text", text: b.text }, ...children.filter(r => r.type === "footnote")];
    }
    return { ...b, id, type: b.type ?? "paragraph", level: b.level ?? 1, children };
  });
  return normalizeManuscriptDocument({ schemaVersion: 1, pageSettings: DEFAULT_MANUSCRIPT_PAGE_SETTINGS, blocks });
}

function markdownText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/([\\`*_\[\]|~])/gu, "\\$1").replace(/^(\s*)([#>+-])(?=\s|$)/gmu, "$1\\$2")
    .replace(/^(\s*\d+)([.)])(?=\s|$)/gmu, "$1\\$2");
}

function tableMarkdown(rows: readonly (readonly string[])[], headerRow: boolean): string {
  if (!rows.length) return "";
  const width = Math.max(...rows.map(row => row.length));
  const line = (cells: readonly string[]) => "| " + Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ") + " |";
  const cells = rows.map(row => row.map(s => s.replaceAll("\n", "<br>")));
  return [line(headerRow ? cells[0]! : []), line(Array<string>(width).fill("---")), ...(headerRow ? cells.slice(1) : cells).map(line)].join("\n");
}

export function manuscriptMarkdown(title: string, doc: ManuscriptDocumentV1): string {
  const keys = new Map<string, string>();
  const definitions: string[] = [];
  let noteNumber = 0, endnoteNumber = 0;
  function inlines(nodes: readonly ManuscriptInlineNode[]): string {
    return nodes.map(n => {
      if (n.type === "footnote") {
        if (n.referenceTo) return `[^${keys.get(n.referenceTo)}]`;
        const key = n.placement === "endnote" ? `end-${++endnoteNumber}` : String(++noteNumber);
        keys.set(n.id, key);
        const body = n.layout?.map(part => part.type === "paragraph" ? markdownText(part.text) :
          tableMarkdown(part.rows.map(row => row.map(cell => markdownText(cell.join("\n")))), false)).join("\n\n") ?? markdownText(n.text);
        definitions.push(`[^${key}]: ${body.replaceAll("\n", "\n    ")}`);
        return `[^${key}]`;
      }
      let text = markdownText(n.text).replaceAll("\n", "  \n");
      if (n.bold) text = `**${text}**`;
      if (n.italic) text = `*${text}*`;
      if (n.underline) text = `<u>${text}</u>`;
      if (n.href && /^https?:\/\//iu.test(n.href)) {
        const destination = n.href.replace(/[<>\s\\]/gu, c => encodeURIComponent(c));
        text = `[${text}](<${destination}>)`;
      }
      return text;
    }).join("");
  }
  const targets = new Map<string,string>();
  if (doc.blocks.some(block => block.type === "toc" && block.hyperlinks)) {
    for (const block of doc.blocks) if (block.type === "heading") targets.set(block.id, "heading-" + targets.size);
  }
  const content = doc.blocks.map(block => {
    switch (block.type) {
      case "heading": return (targets.has(block.id) ? `<a id="${targets.get(block.id)}"></a>\n\n` : "") + "#".repeat(block.level + 1) + " " + inlines(block.children);
      case "paragraph": return inlines(block.children);
      case "blockquote": return inlines(block.children).split("\n").map(line => "> " + line).join("\n");
      case "list": return block.items.map((item, index) => (block.ordered ? `${index + 1}. ` : "- ") + inlines(item).replaceAll("\n", "\n    ")).join("\n");
      case "table": return [block.caption && markdownText(block.caption), tableMarkdown(
        block.rows.map((row, r) => row.flatMap((cell, c) => [
          typeof cell === "string" ? markdownText(cell) : inlines(cell),
          ...Array<string>((block.columnSpans?.[r]?.[c] ?? 1) - 1).fill(""),
        ])), block.headerRow)].filter(Boolean).join("\n\n");
      case "figure": return ["![" + markdownText(block.alt) + "](" + block.src + ")", markdownText(block.caption)].filter(Boolean).join("\n\n");
      case "toc": return manuscriptTocEntries(doc.blocks, block).map(entry => {
        const label = markdownText(entry.text);
        const text = block.hyperlinks ? `[${label}](#${targets.get(entry.id)})` : label;
        return "  ".repeat(entry.level - block.minLevel) + "- " + text;
      }).join("\n");
      case "page_break": return "---";
    }
  });
  return ["# " + markdownText(title), ...content, ...definitions].join("\n\n") + "\n";
}
