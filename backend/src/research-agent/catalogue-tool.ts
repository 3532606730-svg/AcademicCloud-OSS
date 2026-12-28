import { createHash } from "node:crypto";
import { HoldingSortError } from "../library/holding-sort.js";
import { LibraryError, type CatalogueDiscoveryPage, type LibraryService } from "../library/library-service.js";
import { CATALOGUE_DISCOVERY_TOOL, operationLibrary } from "./catalogue-contract.js";
import type { CoreExecutionContext, Json } from "./contracts.js";
import { providerDigest, providerInteger, providerJson, providerObject } from "./provider-model.js";
import type { ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

import { inventoryDigest, INVENTORY_PAGE_SIZE as PAGE_SIZE, INVENTORY_PAGES as MAX_INVENTORY_PAGES,
  type InventoryPage } from "../library/catalogue-inventory.js";

const MAX_LISTED_TITLES = PAGE_SIZE * MAX_INVENTORY_PAGES;
export type InventoryReader = (account: string, library: string, cursor: string | null, digestOnly: boolean) =>
  Promise<{pages: InventoryPage[]} | {digest: string} | undefined>;
// Leave room for the receipt, continuation, separators and canonical JSON accounting.
const INVENTORY_BYTES = 240 * 1024;
const continuation = /^([a-f0-9]{64}):([0-9]|[1-4][0-9]|50):([A-Za-z0-9_-]{0,8000})$/u;
export type CataloguePageReader = (accountId: string, libraryId: string, cursor: string | null, limit: number) => Promise<CatalogueDiscoveryPage>;
export type CatalogueSummaryReader = (accountId: string, libraryId: string) => Promise<Json | undefined>;
export const CATALOGUE_DISCOVERY_INSTRUCTION = `Call ${CATALOGUE_DISCOVERY_TOOL} once with {}. Core reads all pages and returns totals. Report the total and explain that this was a read-only check and no PDFs were catalogued. If the tool fails, report that the check could not finish. The browser shows the list.`;
export const CATALOGUE_SELECTION_INSTRUCTION_ID = "catalogue_tool_selection_v1";
export const CATALOGUE_SELECTION_INSTRUCTION = `Call ${CATALOGUE_DISCOVERY_TOOL} once with {}. Core displays the verified totals. This tool is read-only. Processing states describe availability only and do not establish why a PDF is uncatalogued. Do not infer a cause or suggest a required operation.`;
export const CATALOGUE_DISCOVERY_DESCRIPTION = "Count uncatalogued PDFs and their processing states in the authorized catalogue. Reads all pages internally. Returns counts only.";
export const CATALOGUE_DISCOVERY_INPUT = { type: "object", properties: {}, additionalProperties: false } as const;

/** A positive result represents a complete traversal. Identity is only for local replay validation. */
export function cataloguePublicSummary(value: Json) {
  providerObject(value, ["uncataloguedPdfCount", "noRetainedOcrCount", "noSharedIndexCount", "noCurrentSourceCount", "identityDigest"]);
  providerInteger(value.uncataloguedPdfCount, 0, Number.MAX_SAFE_INTEGER);
  const total = value.uncataloguedPdfCount;
  if (typeof value.identityDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.identityDigest)) throw new ResearchToolError("invalid_input");
  for (const count of ["noRetainedOcrCount", "noSharedIndexCount", "noCurrentSourceCount"] as const) providerInteger(value[count], 0, total);
  return { uncataloguedPdfCount: total, noRetainedOcrCount: value.noRetainedOcrCount as number,
    noSharedIndexCount: value.noSharedIndexCount as number, noCurrentSourceCount: value.noCurrentSourceCount as number };
}

/** The catalogue dispatcher currently matches Chinese requests. Only Core
 * observations can become the answer for this narrow count-and-list task. */
export function renderCatalogueSummary(value: Json): string {
  const stats = cataloguePublicSummary(value);
  const lines = [`共找到 ${stats.uncataloguedPdfCount} 份未编目 PDF。本次仅核查馆藏，未执行编目。`];
  if (stats.uncataloguedPdfCount > 0) {
    lines.push(`其中 ${stats.noRetainedOcrCount} 份无留存 OCR，${stats.noSharedIndexCount} 份无共享全文索引。`);
    if (stats.noCurrentSourceCount > 0) lines.push(`${stats.noCurrentSourceCount} 份的当前来源不可用。`);
    lines.push("这些状态无法说明资料未编目的原因。完整清单见下方。");
  }
  return lines.join("\n\n");
}

/** With listTitles the model also gets the list itself (title, OCR and index state), so it can work with the books rather than only the count. */
export function createCatalogueDiscoveryTool(store: ResearchAgentStore, library: Pick<LibraryService, "discoverCatalogue">,
  options: { listTitles?: boolean; scopedRecords?: boolean; readPage?: CataloguePageReader; readInventory?: InventoryReader; readSummary?: CatalogueSummaryReader; explicitRecordsOnly?: boolean; paged?: boolean } = {}): RegisteredResearchTool {
  const listTitles = options.listTitles === true;
  const scopedRecords = options.scopedRecords === true;
  const paged = scopedRecords && options.paged === true;
  const cursorSchema = { type:"string",pattern:continuation.source };
  // Hints contain only hashes. A miss (including after restart) performs a full live read.
  const fingerprints = new Map<string, string>();
  async function read(context: CoreExecutionContext, input: Json, saved?: Json): Promise<Json> {
    const savedDigest = (saved as {identityDigest?:string} | undefined)?.identityDigest;
    const libraryId = store.inRunTransaction(context, run => {
      const { scope, workspace } = run.envelope;
      if (options.explicitRecordsOnly && (input as {records?:boolean}).records && scope.kind !== "library") throw new ResearchToolError("tool_not_allowed");
      const libraryId = operationLibrary(scope,workspace);
      if (!libraryId) throw new ResearchToolError("tool_not_allowed");
      return libraryId;
    });
    const includeTitles = listTitles && (!scopedRecords || (input as { records?: boolean }).records === true);
    if (!includeTitles && options.readSummary) {
      const summary = await options.readSummary(context.authenticatedAccountId, libraryId);
      if (context.signal.aborted) throw new ResearchToolError("cancelled");
      // Only an older server without the summary projection falls back to paged reads.
      if (summary !== undefined) {
        cataloguePublicSummary(summary);
        return summary;
      }
    }
    const digest = createHash("sha256");
    const files = new Set<string>();
    const cursors = new Set<string>();
    let noRetainedOcrCount = 0, noSharedIndexCount = 0, noCurrentSourceCount = 0;
    const items: Json[] = [];
    const windowed = paged && includeTitles;
    const legacy = windowed && savedDigest ? createHash("sha256") : undefined;
    const after = (input as {cursor?:string}).cursor;
    const resume = after && continuation.exec(after);
    let cursor: string | null = resume && resume[3] || null;
    let pages = 0, bytes = 0, nextCursor: string | undefined;
    function collect(page: InventoryPage) {
      if (context.signal.aborted) throw new ResearchToolError("cancelled");
      if (page.entries.length > PAGE_SIZE || (page.nextCursor !== null &&
          (!/^[A-Za-z0-9_-]{1,8000}$/u.test(page.nextCursor) || page.nextCursor === cursor || cursors.has(page.nextCursor))))
        throw new ResearchToolError("source_changed");
      if (cursor) cursors.add(cursor);
      // Resume inside a filtered holding page. Re-read only the boundary page to detect
      // a changed edition, order or membership before skipping a previously listed prefix.
      const fingerprint = () => providerDigest([libraryId, cursor, page.nextCursor,
        page.entries.map(({holding,sourceId})=>[holding.file.id,holding.artifactId,holding.versionId,sourceId])]);
      let start = 0;
      if (resume && pages===0) {
        start = Number(resume[2]);
        if (start > page.entries.length || resume[1] !== fingerprint()) throw new ResearchToolError("source_changed");
      }
      pages++;
      for (const [index,row] of page.entries.entries()) {
        if (index < start) continue;
        const fileId = row.holding.file.id;
        if (files.has(fileId)) throw new ResearchToolError("source_changed");
        if (includeTitles && items.length < MAX_LISTED_TITLES) {
          const item = {
            title: row.holding.canonicalTitle ?? row.holding.file.displayName,
            resourceId: fileId,
            ...(row.sourceId ? { source: { resourceId: fileId, artifactId: row.holding.artifactId, artifactVersionId: row.holding.versionId, sourceId: row.sourceId } } : {}),
            ocr: row.retainedOcr !== "none",
            indexed: row.sharedIndex !== "unindexed",
          };
          if (windowed) {
            bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
            if (bytes > INVENTORY_BYTES) {
              if (!items.length) throw new ResearchToolError("context_unavailable");
              nextCursor = [fingerprint(),index,cursor ?? ""].join(":");
              return;
            }
          }
          items.push(item);
        }
        files.add(fileId);
        if (row.retainedOcr === "none") noRetainedOcrCount++;
        if (row.sharedIndex === "unindexed") noSharedIndexCount++;
        if (row.sourceId === null) noCurrentSourceCount++;
        // A paged inventory exposes availability, never which OCR copy supplied it.
        // Keep summary digests compatible with the aggregate Library query.
        legacy?.update(JSON.stringify([fileId, row.sourceId, row.retainedOcr, row.sharedIndex]));
        digest.update(JSON.stringify(windowed && row.sourceId
          ? [fileId, row.holding.artifactId, row.holding.versionId, row.sourceId, row.retainedOcr !== "none", row.sharedIndex]
          : [fileId, row.sourceId, row.retainedOcr, row.sharedIndex]));
      }
      if (windowed && page.nextCursor && pages >= MAX_INVENTORY_PAGES) {
        nextCursor = [fingerprint(),page.entries.length,cursor ?? ""].join(":");
        return;
      }
      cursor = page.nextCursor;
    }
    try {
      let windowDigest: string | undefined;
      let batch: InventoryPage[] | undefined;
      if (windowed && options.readInventory) {
        const verify = saved && fingerprints.get(providerDigest([context.authenticatedAccountId, libraryId, input, saved]));
        const load = (digestOnly: boolean) => options.readInventory!(context.authenticatedAccountId, libraryId, cursor, digestOnly);
        let live = await load(!!verify);
        if (context.signal.aborted) throw new ResearchToolError("cancelled");
        if (live && "digest" in live) {
          if (verify && saved && live.digest === verify) return saved;
          // A changed row may be past the byte boundary. Compare the actual visible window below.
          live = await load(false);
        }
        if (live) {
          if (!("pages" in live) || !Array.isArray(live.pages) || !live.pages.length || live.pages.length > MAX_INVENTORY_PAGES)
            throw new ResearchToolError("context_unavailable");
          batch = live.pages;
          windowDigest = inventoryDigest(batch);
        }
      }
      if (batch) {
        for (const page of batch) {
          collect(page);
          if (cursor === null || nextCursor) break;
        }
        if (cursor !== null && !nextCursor) throw new ResearchToolError("context_unavailable");
      } else if (options.readPage) {
        do {
          collect(await options.readPage(context.authenticatedAccountId, libraryId, cursor, PAGE_SIZE));
        } while (cursor !== null && !nextCursor);
      } else {
        store.inRunTransaction(context, () => {
          do {
            collect(library.discoverCatalogue(context.authenticatedAccountId, libraryId, "uncatalogued", cursor, PAGE_SIZE));
          } while (cursor !== null && !nextCursor);
        });
      }
      // A partial inventory must never present its own row count as a library total.
      const totals = !after && !nextCursor ? {
        uncataloguedPdfCount: files.size, noRetainedOcrCount, noSharedIndexCount, noCurrentSourceCount,
      } : {};
      const identityDigest = legacy && legacy.digest("hex") === savedDigest ? savedDigest : digest.digest("hex");
      const result: Json = { ...totals, identityDigest,
        ...(nextCursor && { nextCursor }),
        ...(includeTitles ? { libraryId, items, listed: items.length } : {}) };
      if (windowDigest) {
        if (fingerprints.size >= 64) fingerprints.delete(fingerprints.keys().next().value!);
        fingerprints.set(providerDigest([context.authenticatedAccountId, libraryId, input, result]), windowDigest);
      }
      return result;
    } catch (error) {
      if (error instanceof HoldingSortError) throw new ResearchToolError("source_changed");
      if (error instanceof LibraryError && error.code === "not_found") throw new ResearchToolError("not_found_or_forbidden");
      if (error instanceof LibraryError && error.code === "concurrent_change") throw new ResearchToolError("source_changed");
      throw error;
    }
  }
  return {
    definition: {
      name: CATALOGUE_DISCOVERY_TOOL, version: paged ? "catalogue_discovery_v6" : scopedRecords ? (options.explicitRecordsOnly ? "catalogue_discovery_v4" : "catalogue_discovery_v5") : listTitles ? "catalogue_discovery_v3" : "catalogue_discovery_v2", effect: "read", replay: "reauthorize_read",
      requiredPermissions: ["library:read"], timeoutMs: 10_000, maxOutputBytes: listTitles ? 262_144 : 2048,
      description: scopedRecords ? "Count uncatalogued PDFs in the authorized Library. The default {} returns counts only; the human-visible list stays in the app. "
        + (options.explicitRecordsOnly ? "Only when the researcher selected explicit Library scope may records:true return up to 500 titles, source/version handles and OCR/index states to the selected model. "
          : "Set records:true to return up to 500 authorized titles, source/version handles and OCR/index states when needed for this task. ")
        + "Use records:true only for a requested inventory, not a count. This read starts no cataloguing."
        + (paged ? " Each window is limited by bytes and pages. listed is this window only. Pass records:true and nextCursor as cursor until no nextCursor remains, even after an empty window. Use {} for complete counts." : "")
        : listTitles ? "List the library's PDFs that have no catalogue record yet, with libraryId, each title, source handle (usable directly with read_canonical_metadata, read_indexed_pages, and propose_catalogue_patch), and whether OCR text and a full-text index exist. "
        + "Takes no arguments. Use it for questions about uncatalogued or unprocessed holdings; the researcher also sees the list." : CATALOGUE_DISCOVERY_DESCRIPTION,
      inputSchema: scopedRecords ? { type: "object", additionalProperties: false, properties: { records: { type: "boolean" }, ...(paged ? { cursor: cursorSchema } : {}) } } : CATALOGUE_DISCOVERY_INPUT,
      outputSchema: { type: "object", required: paged ? ["identityDigest"] : ["uncataloguedPdfCount", "noRetainedOcrCount", "noSharedIndexCount", "noCurrentSourceCount", "identityDigest"], properties: {
        uncataloguedPdfCount: { type: "integer" }, noRetainedOcrCount: { type: "integer" }, noSharedIndexCount: { type: "integer" },
        noCurrentSourceCount: { type: "integer" }, identityDigest: { type: "string" },
        ...(paged ? { nextCursor: cursorSchema } : {}),
        ...(listTitles ? { libraryId: { type: "string" }, items: { type: "array" }, listed: { type: "integer" } } : {}),
      } },
    },
    parse(input) {
      providerObject(input, [], paged ? ["records","cursor"] : scopedRecords ? ["records"] : []);
      if ("cursor" in input && (input.records!==true || typeof input.cursor!=="string" ||
        !continuation.test(input.cursor))) throw new ResearchToolError("invalid_input");
      if ("records" in input && typeof input.records !== "boolean") throw new ResearchToolError("invalid_input");
      return scopedRecords ? input as Json : {};
    },
    execute: async (context, input) => ({ ok: true, value: await read(context, input), receiptIds: [], operationReceiptId: null }),
    async revalidate(context, input, result, phase) {
      if (phase === "fresh" || !result.ok) return;
      if (providerJson(await read(context, input, result.value)) !== providerJson(result.value)) throw new ResearchToolError("source_changed");
    },
  };
}
