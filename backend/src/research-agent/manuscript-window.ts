import { canEditManuscriptNoteText, manuscriptCellText, manuscriptTocEntries } from "@academiccloud/compute-contracts/manuscript-types";
import { resolveSectionSettings, standardColumns, standardMargins, standardRunningElements } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { blockFootnotes, UNAVAILABLE_SOURCE_TITLE } from "../manuscripts/bibliography.js";
import type { ManuscriptFootnoteRun, ManuscriptDetailView, ManuscriptBibliographyResponse, ManuscriptBlockNode } from "../contracts/manuscripts.js";
import type { Json } from "./contracts.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";
import { PROPOSAL_PAUSE_NOTE } from "./operations-tools.js";
import { z } from "zod";
import { figureMetadata, notePrivateRequests, noteSharedRequests } from "../manuscripts/structured-edits.js";
import { PROPOSE_EVIDENCE_CARD_TOOL, PROPOSE_MANUSCRIPT_PATCH_TOOL, READ_MANUSCRIPT_CONTENT_TOOL } from "./manuscript-tools-contract.js";
import { providerDigest, providerObject } from "./provider-model.js";

// Leave room for the workspace, tool definitions and answer. One long note can
// exceed the normal page target, but is bounded to 20,000 UTF-16 units by Core.
const PAGE_BYTES = 48 * 1024;
const encoded = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;
const bibliographyPattern = /^([a-f0-9]{16}):([1-9][0-9]{0,15}):bib:([0-9]{1,8})$/u;
const cursorPattern = /^[a-f0-9]{16}:[1-9][0-9]{0,15}:[1-9][0-9]{0,4}:[1-9][0-9]{0,4}:[0-9]{1,9}:[0-9]{1,8}(?::h)?$/u;

type ReadInput = { manuscriptId: string; headingsOnly?: boolean; startBlock?: number; endBlock?: number; cursor?: string; firstWords?: number; firstCharacters?: number; tableRow?:number; tableColumn?:number };

const words = new Intl.Segmenter("und", { granularity: "word" });
const characters = new Intl.Segmenter("und", { granularity: "grapheme" });

function openingQuote(block: ManuscriptBlockNode, input: ReadInput) {
  if (!("children" in block)) throw new ResearchToolError("invalid_input");
  const original = block.children.map(node => node.type === "text" ? node.text : "").join("");
  const requested = input.firstWords ?? input.firstCharacters!;
  const segments = input.firstWords ? words : characters;
  let count = 0, end = 0;
  for (const part of segments.segment(original)) {
    if (input.firstWords && !part.isWordLike) continue;
    end = part.index + part.segment.length;
    if (++count === requested) break;
  }
  const text = original.slice(0, end);
  if (encoded(text) > PAGE_BYTES) throw new ResearchToolError("budget_exhausted");
  return { text, count, requested, unit: input.firstWords ? "word" : "character" };
}

function describeAnchor(node: ManuscriptFootnoteRun) {
  return { noteId: node.id, ...(node.referenceTo && { referenceTo: node.referenceTo }),
    ...(node.lockedReferenceText !== undefined && {lockedReferenceText:node.lockedReferenceText}) };
}

export class AgentNoteCounter {
  private readonly numbers = new Map<string, number>();
  get n() { return this.numbers.size; }
  number(node: ManuscriptFootnoteRun) {
    if (node.referenceTo) return this.numbers.get(node.referenceTo);
    this.numbers.set(node.id, this.n + 1);
    return this.n;
  }
}

function describeStructure(block: ManuscriptBlockNode): Record<string, Json> {
  const details: Record<string, Json> = { id: block.id };
  if (block.type === "figure") Object.assign(details, figureMetadata(block));
  if (block.type === "toc") {
    const { minLevel, maxLevel, pageNumbers, hyperlinks } = block;
    Object.assign(details, { minLevel, maxLevel, pageNumbers, hyperlinks, entries: [], partialEntries: true });
  }
  if (block.type === "paragraph") details.styleRole = block.styleRole ?? "body";
  if ("align" in block && block.align) details.align = block.align;
  if ("children" in block && block.paragraphFormat) details.paragraphFormat = block.paragraphFormat as unknown as Json;
  if ("firstLineIndent" in block && block.firstLineIndent !== undefined) details.firstLineIndent = block.firstLineIndent;
  if (block.type === "table") {
    details.headerRow = block.headerRow;
    details.caption = block.caption ?? null;
    if (block.captionNumber) details.captionNumber={...block.captionNumber};
    details.columnCounts = block.rows.map(row => row.length);
    // Keep cell boundaries explicit even for text containing pipes and newlines.
    // Never expose raw links, source identifiers or note contents through cell metadata.
    if (block.research) details.researchTable = true;
    if (block.tableFormat?.rules) details.rules = {...block.tableFormat.rules};
    const table = {
      ...(block.research && {cells:block.research.cells.map(row => row.map(({status,manual}) => ({status,manual})))}),
      rows: block.rows.map(row => row.map(cell => typeof cell === "string" ? cell :
        cell.map(node => node.type === "text" ? { text: node.text,
          ...(node.bold !== undefined && { bold: node.bold }), ...(node.italic && { italic: true }),
          ...(node.underline && { underline: true }),
          ...(node.captionReference && {captionReference:{...node.captionReference}}),
          ...(node.typography && { typography: { ...node.typography } }) } : describeAnchor(node)))),
      ...(block.columnSpans && { columnSpans: block.columnSpans }),
      ...(block.columnWidthsTwips && { columnWidthsTwips: block.columnWidthsTwips }),
    };
    if (encoded(table) < PAGE_BYTES / 4) Object.assign(details, table);
    else details.partialRows = true;
  }
  if ("children" in block || block.type === "list") {
    const groups = block.type === "list" ? block.items : [block.children];
    let remaining = 128, bytes = 0;
    const runs: Json[] = [];
    for (const [item, nodes] of groups.entries()) {
      for (const node of nodes) {
        if (!remaining--) return { ...details, runs, partialRuns: true };
        const run = node.type === "footnote" ? describeAnchor(node) : {
          ...(block.type === "list" && { item: item + 1 }), utf16Length: node.text.length,
          ...(node.bold !== undefined && { bold: node.bold }), ...(node.italic && { italic: true }), ...(node.underline && { underline: true }),
          ...(node.href && { linked: true }),
          ...(node.captionReference && {captionReference:{...node.captionReference}}),
          ...(node.typography && { typography: { ...node.typography } }),
        };
        if ((bytes += encoded(run)) > PAGE_BYTES / 4) return { ...details, runs, partialRuns: true };
        runs.push(run);
      }
    }
    details.runs = runs;
  }
  return details;
}

export function withManuscriptPaging(tool: RegisteredResearchTool): RegisteredResearchTool {
  if (tool.definition.name==="propose_shared_manuscript_patch") {
    const input=tool.definition.inputSchema as {properties:Record<string,Json>};
    const {$schema,...edits}=z.toJSONSchema(noteSharedRequests);
    return {...tool,definition:{...tool.definition,
      description:tool.definition.description+" Use note_text to change the wording of an existing footnote or endnote, also of a linked citation, which keeps its link to the source. Copy the full current note text to expectedText and supply the whole new note in text. Notes with a table or linked labels and repeated note markers cannot be changed this way.",
      inputSchema:{...input,properties:{...input.properties,edits:edits as Json}}}};
  }
  if (tool.definition.name === PROPOSE_EVIDENCE_CARD_TOOL) {
    const input = tool.definition.inputSchema as { properties: Record<string, Json> };
    return {...tool,definition:{...tool.definition,version:"v2",
      description:tool.definition.description.replace("To save originalText,", "For public websites use webReadId. For Library originalText,"),
      inputSchema:{...input,properties:{...input.properties,
        webReadId:{type:"string",maxLength:128,description:"For a public webpage, pass readId from read_public_webpage in this run and a contiguous verbatim originalText. Omit Library fields, projectSourceId and receipts. Approval saves a web citation with the quote."},
        evidenceReceiptIds:{...input.properties.evidenceReceiptIds as Record<string,Json>,description:"Supply page receipts for Library quotes only."},
      }}}};
  }
  if (tool.definition.name === PROPOSE_MANUSCRIPT_PATCH_TOOL) {
    const input = tool.definition.inputSchema as { properties: Record<string, Json> };
    const { $schema, ...edits } = z.toJSONSchema(notePrivateRequests);
    return { ...tool, definition: { ...tool.definition, version: "v5",
      description: "Propose ordered edits of a private draft for the researcher to review: wording, formatting, tables, figures, contents list, sections, existing notes or Word reviews. Copy expectedRevision from manuscript.revision in read_manuscript_content and use the 1-based block numbers, rows and columns shown there. On conflict read again. Never include unrequested changes. Preserve citations and arguments. Verify after approval. " +
        "Wording: op=replace rewords a passage or a whole paragraph, heading, quotation or list entry. Quote the current text exactly with its note marks such as [fn1] and keep every mark at its place in the new wording. op=list gives a list new entries, op=cell changes a table cell, op=block_quotation switches between paragraph and indented quotation, op=remove deletes a block. One replacement needs only blockIndex, expectedText and replacementText. " +
        "Notes: add each new footnote with propose_manuscript_footnote. For a footnote or endnote with textEditable=true use op=note_text with its id as noteId, complete expectedText and the whole new note in text. This also rewords a linked citation, for example to another citation style. Its link stays, so keep to the same source and page. Leave the placement unchanged. op=remove_note deletes a note with its mark. Change several notes in one call. Use seriesNumber for the number within each placement. " +
        "Word review: ONE edit per approval, only as explicitly requested. Read read_manuscript_review_state first. Use its revision and wordRevision id for op=review accept/reject (keep current/restore previous reading) or root wordComment id for resolve/reopen or as parentId for reply. Never decide earlier notes or replacement history here. For op=comment quote a unique exact passage in a paragraph or one table cell. New comments and replies are labelled AI and signed by the approving account. Never supply author or time. " +
        "Research tables: design them from the question, not a fixed template. Insert a research_table with columns and dataRows, omit unsearched cells. Use op=research to expand, merge, split, sort, style or verify. Read project evidence first. Use evidenceIds from the same project for all claims. On desktop cite at most four different originals per approval. Save page quotations as approved evidence cards first if needed. Keep attested, explicit negation, not_found within examined sources, inference and dispute distinct. Use label only for non-factual dimensions. " +
        "Figures: op=figure with changed settings, insert with sourceBlockIndex to copy, move to reposition, or remove with the exact caption as expectedText. Only metadata is visible. Never supply image data or paths. " +
        "Layout: insert a toc block for a dynamic table of contents, op=toc with all four settings updates it. Combine ALL page settings (fontFamily, fontSizePt, lineSpacing multiplier, margins etc.) in ONE op=page. They set the document defaults and the first section. Insert a page_break block with section.kind to start a new section, op=section updates an existing break. runningContent holds custom headers, footers and page numbering. runningElements only shows or hides them, its footer switch controls the entire footer. Use settings.academicStyles for role overrides, e.g. heading1 or footnote. They leave explicit note sizes intact: make note text uniform with op=format, target=footnotes or endnotes and only typography.fontSizePt. " +
        "op=format sets styleRole, paragraphFormat, character typography, script-specific fontRules, emphasis, alignment or indentation by block number, paragraphs, headings or blockquotes. target=all formats the characters of body text including headings, lists and tables, excluding notes. Keep firstLineIndent separate from custom first-line offsets." + PROPOSAL_PAUSE_NOTE,
      inputSchema: { ...input, required: ["manuscriptId", "expectedRevision"], properties: { ...input.properties, edits: edits as Json } },
    } };
  }
  if (tool.definition.name !== READ_MANUSCRIPT_CONTENT_TOOL) return tool;
  const input = tool.definition.inputSchema as { properties: Record<string, Json> };
  const output = tool.definition.outputSchema as { properties: Record<string, Json> };
  return {
    ...tool,
    definition: {
      ...tool.definition, version: "4",
      description: "Read a private draft with its numbered paragraphs, notes, tables and settings. For section titles or outline changes read and verify with headingsOnly=true. Read manuscript.revision, pageSettings and formatted blocks. Compare tables by reading each startBlock with tableRow=1. Follow nextTableCell and check revisions. Inspect footnotes and audit citations before updating; manual cells are protected. toc entries show only complete headings on this page. If partialEntries, follow cursors or read the requested headings to verify. For document settings, including custom header/footer content, explicitly request startBlock=1 and endBlock=1. To inspect a section break and its own running content set startBlock=endBlock to its index. Other ranges omit custom header/footer text. Read draft paragraphs with numbered notes. For the first N words use startBlock and firstWords=N. For N characters use startBlock and firstCharacters=N. Copy openingQuote.text exactly. For whole paragraphs use startBlock through endBlock inclusive. To continue a truncated range send only manuscriptId and cursor=nextCursor. Join fragments in order. Follow renderedBibliography.nextCursor separately with manuscriptId and cursor to finish the rendered entries and citations. A sourceStatus of not_checked only means that this reading did not ask the Library. audit_manuscript_citations asks it.",
      inputSchema: { ...input, properties: { ...input.properties,
        headingsOnly: { type: "boolean", description: "Only structural headings with original block numbers and levels. Omits body, note contents and bibliography." },
        tableRow:{type:"integer",minimum:1,maximum:2000,description:"Read table cells from this row of startBlock, including statuses, manual flags and citation anchors."},
        tableColumn:{type:"integer",minimum:1,maximum:100},
        cursor: { type: "string", pattern: `(?:${cursorPattern.source}|${bibliographyPattern.source})` },
        firstWords: { type: "integer", minimum: 1, maximum: 1000, description: "Number of opening words to quote from one block, excluding note markers." },
        firstCharacters: { type: "integer", minimum: 1, maximum: 1000, description: "Number of opening grapheme clusters, including punctuation." },
      } },
      outputSchema: { ...output, properties: { ...output.properties, nextTableCell:{type:"object"}, nextCursor: { type: "string" }, openingQuote: { type: "object" } } },
    },
    parse(input) {
      providerObject(input, ["manuscriptId"], ["startBlock", "endBlock", "headingsOnly", "cursor", "firstWords", "firstCharacters", "tableRow","tableColumn"]);
      const { cursor, headingsOnly, firstWords, firstCharacters, tableRow, tableColumn, ...range } = input;
      const parsed = tool.parse(range as Json);
      if (headingsOnly !== undefined && typeof headingsOnly !== "boolean") throw new ResearchToolError("invalid_input");
      if (headingsOnly) {
        if ([cursor, firstWords, firstCharacters, tableRow, tableColumn].some(value => value !== undefined)) {
          throw new ResearchToolError("invalid_input");
        }
        return { ...range, headingsOnly } as Json;
      }
      if (tableRow !== undefined || tableColumn !== undefined) {
        if (cursor !== undefined || firstWords !== undefined || firstCharacters !== undefined ||
            !range.startBlock || (range.endBlock !== undefined && range.endBlock !== range.startBlock) ||
            typeof tableRow !== "number" || !Number.isInteger(tableRow) || tableRow < 1 || tableRow > 2000 ||
            (tableColumn !== undefined && (typeof tableColumn !== "number" || !Number.isInteger(tableColumn) || tableColumn < 1 || tableColumn > 100))) {
          throw new ResearchToolError("invalid_input");
        }
        return {...input,endBlock:range.startBlock} as Json;
      }
      if (firstWords !== undefined || firstCharacters !== undefined) {
        const count = firstWords ?? firstCharacters;
        if (cursor !== undefined || (firstWords !== undefined && firstCharacters !== undefined) ||
            typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 1000 ||
            range.startBlock === undefined || (range.endBlock !== undefined && range.startBlock !== range.endBlock)) {
          throw new ResearchToolError("invalid_input");
        }
        return { ...input, endBlock: range.startBlock } as Json;
      }
      if (cursor === undefined) return parsed;
      if (typeof cursor !== "string" || (!cursorPattern.test(cursor) && !bibliographyPattern.test(cursor)) || range.startBlock !== undefined || range.endBlock !== undefined) {
        throw new ResearchToolError("invalid_input");
      }
      return { manuscriptId: input.manuscriptId as string, cursor };
    },
  };
}

function decodePosition(cursor: string): [string, number, number, number, number, number] {
  const [key, revision, start, end, offset, note] = cursor.split(":");
  return [key!, Number(revision), Number(start), Number(end), Number(offset), Number(note)];
}

function textWindow(text: string, offset: number, pageBytes: number) {
  // Six bytes cover even a JSON-escaped control character. Keep surrogate pairs intact.
  let end = Math.min(text.length, offset + pageBytes / 6);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
  return text.slice(offset, end);
}

export function readDraftWindow(ms: ManuscriptDetailView, input: ReadInput,
  summarize: (block: ManuscriptBlockNode, count: AgentNoteCounter) => { type: string; text: string },
  bibliography?: () => ManuscriptBibliographyResponse, sourcesChecked = true): Json {
  const pageBytes = 9 * 1024;
  const totalBlocks = ms.content.blocks.length;
  const headingsOnly = input.cursor ? input.cursor.endsWith(":h") : input.headingsOnly;
  const documentKey = providerDigest(headingsOnly ? "headings:" + ms.id : ms.id).slice(0, 16);
  const bibPage = input.cursor && bibliographyPattern.exec(input.cursor);
  if (bibPage) {
    if (!bibliography || bibPage[1] !== documentKey || Number(bibPage[2]) !== ms.revision)
      throw new ResearchToolError("source_changed");
    return { observation: "account_manuscript_content", manuscript: {manuscriptId:ms.id,revision:ms.revision,title:ms.title},
      blocks: [], footnotes: [], truncated: false,
      renderedBibliography: bibliographyWindow(bibliography(), sourcesChecked, documentKey, ms.revision, Number(bibPage[3])) };
  }
  const [key, revision, start, end, offset, noteIndex] = input.cursor
    ? decodePosition(input.cursor)
    : [documentKey, ms.revision, input.startBlock ?? 1, Math.min(totalBlocks, input.endBlock ?? totalBlocks), 0, 0] as const;
  if (key !== documentKey || revision !== ms.revision) throw new ResearchToolError("source_changed");
  if (input.cursor && (start > end || end > totalBlocks)) throw new ResearchToolError("invalid_input");
  const selected = ms.content.blocks[start - 1];
  if (input.tableRow !== undefined) {
    const firstRow = input.tableRow - 1, firstColumn = (input.tableColumn ?? 1) - 1;
    if (selected?.type !== "table" || selected.rows[firstRow]?.[firstColumn] === undefined) throw new ResearchToolError("invalid_input");
    let bytes = 0;
    const originals=new Map<string,ManuscriptFootnoteRun>();
    for (const block of ms.content.blocks) for (const note of blockFootnotes(block))
      if (!note.referenceTo) originals.set(note.id,note);
    const cells:Json[] = [];
    let nextTableCell:Json | undefined;
    scan: for (let r=firstRow; r<selected.rows.length; r++) {
      const row = selected.rows[r]!;
      for (let c=r===firstRow ? firstColumn : 0; c<row.length; c++) {
        const cell = row[c]!;
        const meta = selected.research?.cells[r]?.[c];
        const notes = typeof cell === "string" ? [] : cell.filter(node => node.type === "footnote");
        const entry = {row:r+1,column:c+1,span:selected.columnSpans?.[r]?.[c] ?? 1,text:manuscriptCellText(cell),
          ...(meta && {status:meta.status,manual:meta.manual}),
          notes:notes.slice(0,8).map(node => {
            const link=(node.referenceTo ? originals.get(node.referenceTo) : node)?.sourceLink;
            return {...describeAnchor(node),evidenceId:link?.evidenceCardId ?? null,
              citationLabel:link?.citationLabel ?? null,physicalPage:link?.physicalPage ?? null,locator:link?.locator ?? null};
          }),...(notes.length>8 && {partialNotes:true})};
        if ((bytes += encoded(entry)) > pageBytes && cells.length) {
          nextTableCell = {startBlock:start,tableRow:r+1,tableColumn:c+1};
          break scan;
        }
        cells.push(entry);
      }
    }
    return {observation:"account_manuscript_content",manuscript:{manuscriptId:ms.id,revision:ms.revision,title:ms.title},
      blocks:[{index:start,type:"table",id:selected.id,caption:selected.caption ?? null,headerRow:selected.headerRow,
        rowCount:selected.rows.length,cells,...(selected.captionNumber && {captionNumber:{...selected.captionNumber}}),...(selected.tableFormat?.rules && {rules:{...selected.tableFormat.rules}})}],
      footnotes:[],truncated:!!nextTableCell,...(nextTableCell && {nextTableCell})};
  }
  if ((input.firstWords || input.firstCharacters) && !selected) throw new ResearchToolError("invalid_input");
  const quote = selected && (input.firstWords || input.firstCharacters) ? openingQuote(selected, input) : undefined;
  let effective = ms.content.pageSettings;
  const count = new AgentNoteCounter();
  const series = {footnote:0,endnote:0};
  for (let i = 0; i < Math.min(start - 1, totalBlocks); i++) {
    const prior = ms.content.blocks[i]!;
    if (prior.type === "page_break" && prior.section) effective = resolveSectionSettings(effective,prior.section);
    for (const note of blockFootnotes(prior)) {
      count.number(note);
      series[note.placement ?? "footnote"]++;
    }
  }
  const blocks: Json[] = [], footnotes: Json[] = [];
  const contents: { block: Extract<ManuscriptBlockNode, {type:"toc"}>; entry: Record<string,Json> }[] = [];
  const headings: ManuscriptBlockNode[] = [];
  let bytes = quote ? encoded(quote) : 0;
  let nextCursor: string | undefined;
  let nextStartBlock: number | null = end < totalBlocks ? end + 1 : null;
  for (let index = start; index <= end; index++) {
    const block = ms.content.blocks[index - 1]!;
    if (headingsOnly && block.type !== "heading") {
      for (const item of blockFootnotes(block)) count.number(item);
      continue;
    }
    const firstNumber = count.n + 1;
    const { type, text } = summarize(block, count);
    const notes = headingsOnly ? [] : [...blockFootnotes(block)];
    const seriesNumbers = notes.map(item=>++series[item.placement ?? "footnote"]);
    const from = index === start ? offset : 0;
    let note = index === start ? noteIndex : 0;
    if (from > text.length || note > notes.length || (from < text.length && note > 0) ||
        (from > 0 && /[\uDC00-\uDFFF]/u.test(text[from] ?? ""))) throw new ResearchToolError("invalid_input");
    // Quote reads skip the rest of the paragraph, including when its notes need another page.
    const fragment = quote ? "" : textWindow(text, from, pageBytes);
    const structure = !quote && !from && !note ? describeStructure(block) : {};
    if (!quote && !from && !note && block.type === "page_break" && block.section) {
      const {runningContent, separateMark: _mark, ...overrides} = block.section;
      const single = input.startBlock === index && input.endBlock === index && !input.cursor;
      effective = resolveSectionSettings(effective,block.section);
      Object.assign(structure, {
        section:single && runningContent ? {...overrides,runningContent} : overrides,
        ...(runningContent && {runningOverrides:Object.keys(runningContent)}),
        effectiveLayout:{
          pageSize:effective.pageSize, margins:effective.margins ?? standardMargins, columns:effective.columns ?? standardColumns,
          lineGridPitch:effective.lineGridPitch ?? 0,
          runningElements:effective.runningElements ?? standardRunningElements,
          start:effective.runningContent?.start ?? null, numberFormat:effective.runningContent?.numberFormat ?? "decimal",
        },
      });
    }
    const entry: Record<string,Json> = quote ? { index, type, excerpt: true } : { index, type, text: fragment, ...structure };
    const blockBytes = encoded(entry);
    if (blocks.length && bytes + blockBytes > pageBytes) {
      nextStartBlock = index;
      nextCursor = [documentKey, revision, index, end, 0, 0].join(":");
      break;
    }
    blocks.push(entry);
    bytes += blockBytes;
    if (!quote && !from && !note) {
      if (block.type === "toc") contents.push({ block, entry });
      if (block.type === "heading" && fragment.length === text.length) headings.push(block);
    }
    const until = quote ? text.length : from + fragment.length;
    if (until === text.length) {
      for (; note < notes.length; note++) {
        const item = notes[note]!;
        const row = { number: firstNumber + note, id: item.id, text: item.text,
          placement: item.placement ?? "footnote", blockIndex: index,
          seriesNumber: seriesNumbers[note]!, textEditable: canEditManuscriptNoteText(item),
          ...(item.noteFormat && { noteFormat: item.noteFormat as unknown as Json }),
          citationLabel: item.sourceLink?.citationLabel ?? null, physicalPage: item.sourceLink?.physicalPage ?? null,
          ...(item.sourceLink?.locator && { locator: item.sourceLink.locator }) };
        const size = encoded(row);
        if (bytes + size > pageBytes && (blocks.length > 1 || fragment.length || quote || footnotes.length)) break;
        footnotes.push(row);
        bytes += size;
      }
    }
    if (until < text.length || note < notes.length) {
      nextStartBlock = index;
      nextCursor = [documentKey, revision, index, end, until, note].join(":");
      break;
    }
  }
  if (headingsOnly) {
    return { observation: "account_manuscript_content",
      manuscript: { manuscriptId: ms.id, revision: ms.revision, title: ms.title },
      blocks, footnotes, totalBlocks, nextStartBlock, truncated: !!nextCursor,
      ...(nextCursor && { nextCursor: nextCursor + ":h" }) };
  }
  // Add derived entries only after paging so a preview cannot expose omitted headings.
  for (const { block, entry } of contents) {
    const entries: Json[] = [];
    entry.entries = entries;
    const visible = manuscriptTocEntries(headings, block);
    for (const item of visible) {
      const size = encoded(item);
      if (bytes + size >= pageBytes) break;
      entries.push(item);
      bytes += size;
    }
    entry.partialEntries = start !== 1 || end !== totalBlocks || !!input.cursor || !!nextCursor ||
      entries.length !== visible.length;
  }
  // Running lines can contain private names and titles unrelated to a passage.
  const { runningContent, ...defaults } = ms.content.pageSettings;
  const pageSettings = input.startBlock === 1 && input.endBlock === 1 && !quote && !input.cursor
    ? ms.content.pageSettings : defaults;
  const value: Record<string, Json> = {
    observation: "account_manuscript_content",
    manuscript: quote ? { manuscriptId: ms.id, revision: ms.revision, title: ms.title }
      : { manuscriptId: ms.id, projectId: ms.projectId, projectTitle: ms.projectTitle, title: ms.title,
      pageSettings: pageSettings as unknown as Json, citationStyle: ms.citationStyle, wordCount: ms.wordCount, footnoteCount: ms.footnoteCount, revision: ms.revision },
    blocks, footnotes, ...(!quote && { totalBlocks, nextStartBlock }), truncated: !!nextCursor, ...(nextCursor && { nextCursor }),
  };
  if (quote) {
    value.openingQuote = quote;
  } else if (!input.cursor && start === 1 && end === totalBlocks && bibliography) {
    value.renderedBibliography = bibliographyWindow(bibliography(), sourcesChecked, documentKey, ms.revision, 0);
  }
  return value;
}

function bibliographyWindow(bib: ManuscriptBibliographyResponse, sourcesChecked: boolean, key: string,
  revision: number, start: number): Json {
  const entries: Json[] = [], citations: Json[] = [];
  const total = bib.bibliographyEntries.length + bib.footnotes.length;
  if (start > total) throw new ResearchToolError("source_changed");
  let available = start ? 9 * 1024 : 9 * 1024 / 2, at = start;
  for (; at < total; at++) {
    const entry = bib.bibliographyEntries[at];
    let row: Json;
    if (entry) {
      row = !sourcesChecked && entry.displayTitle === UNAVAILABLE_SOURCE_TITLE
        ? { sourceId: entry.sourceId, sourceStatus: "not_checked" }
        : { sourceId: entry.sourceId, displayTitle: entry.displayTitle, rendered: entry.rendered };
    } else {
      const item = bib.footnotes[at - bib.bibliographyEntries.length]!;
      row = { number: item.number, id: item.id, renderedCitation: item.renderedCitation ?? item.text,
        sourceStatus: !sourcesChecked && item.sourceStatus === "unavailable" ? "not_checked" : item.sourceStatus };
    }
    available -= encoded(row);
    // A single long citation must still advance the cursor.
    if (available < 0 && at > start) break;
    (entry ? entries : citations).push(row);
  }
  return { style: bib.style, entries, footnotes: citations, partial: at < total,
    ...(at < total && { nextCursor: [key, revision, "bib", at].join(":") }) };
}
