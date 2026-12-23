import { LOCAL_OCR_BOOK_FEATURE } from "@academiccloud/compute-contracts";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { LocalOcrError } from "../local-ocr/model.js";
import type { LocalOcrService } from "../local-ocr/service.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { DuplicateLookupService } from "../research/duplicate-lookup-service.js";
import { researchCoverageCounts } from "../persistence/sqlite/document-text-repository.js";
import { OCR_EXTRACTOR, TEXT_EXTRACTOR } from "../retrieval/document-text-model.js";
import type { WorkspaceRepository } from "../workspace/model.js";
import {
  isStrictEvidenceScope, selectedWholeSource, type AgentRunState,
  RESEARCH_LIBRARY_ID_FIELD,
  RESEARCH_LIBRARY_ID_NOTE,
  type CoreExecutionContext,
  type Json,
  type SourceVersion,
  type ToolDefinition,
} from "./contracts.js";
import { usesV40Tools } from "./research-instructions.js";
import { sameResearchSource, ResearchProjectScopeError, type ResearchProjectScope } from "./project-scope.js";
import { DESKTOP_OCR_PAGE_LIMIT } from "./desktop-ocr.js";
import { providerId, providerInteger, providerJson, providerObject } from "./provider-model.js";
import type { ResearchAgentPrincipal, ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

export const INSPECT_DOCUMENT_TEXT_COVERAGE_TOOL = "inspect_document_text_coverage";
export const INSPECT_COMPUTE_CAPABILITIES_TOOL = "inspect_compute_capabilities";
export const LOOKUP_DUPLICATE_FILES_TOOL = "lookup_duplicate_files";
export const WAIT_OCR_BOOK_JOB_TOOL = "wait_ocr_book_job";

const MAX_COVERAGE_BATCH = 50;
/** A desktop report describes the gaps of every book in detail. */
const MAX_DEVICE_BATCH = 20;
const ID_SCHEMA: Json = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" };
const OPTIONAL_LIBRARY_ID_SCHEMA: Json = { anyOf: [ID_SCHEMA, { type: "null" }], description: RESEARCH_LIBRARY_ID_FIELD };
const SOURCE_SCHEMA: Json = {
  type: "object",
  additionalProperties: false,
  properties: {
    resourceId: ID_SCHEMA,
    artifactId: ID_SCHEMA,
    artifactVersionId: ID_SCHEMA,
    sourceId: ID_SCHEMA,
  },
  required: ["resourceId", "artifactId", "artifactVersionId", "sourceId"],
};

function toJson(value: unknown, maxBytes = 262_144): Json {
  return JSON.parse(providerJson(value, maxBytes)) as Json;
}

function asId(value: unknown): string {
  providerId(value);
  return value;
}

function parseSource(value: unknown): SourceVersion {
  providerObject(value, ["resourceId", "artifactId", "artifactVersionId", "sourceId"]);
  return {
    resourceId: asId(value.resourceId),
    artifactId: asId(value.artifactId),
    artifactVersionId: asId(value.artifactVersionId),
    sourceId: asId(value.sourceId),
  };
}

function liveActor(persistence: Persistence, principal: ResearchAgentPrincipal): AuthenticatedAccount {
  const account = persistence.repositories.accounts.findById(principal.accountId);
  if (!account || account.state !== "active" || account.authRevision !== principal.authRevision) {
    throw new ResearchToolError("not_found_or_forbidden");
  }
  return { id: account.id, loginName: account.loginName, role: account.role };
}

type DeviceCoverage = {
  libraryId: string; source: SourceVersion; title: string; expiresAt: number; offline: boolean;
  coverage: {pageCount:number|null; nativeTextPages:number; sharedOcrPages:number; coveredPages:number} | null;
  /** Pages of the copy on this computer that have text, from its text layer or from recognition here. */
  device?: {pageCount:number; readable:number};
};
export type DeviceCoverageRead = (account:string,ids:string[],replay:boolean,signal:AbortSignal)=>Promise<DeviceCoverage[]>;

export interface DeviceCoverageAccess {
  report?: import("./desktop-ocr.js").ReadDesktopOcr;
  read: DeviceCoverageRead;
  cached(account:string, ids:string[]):Promise<ReadonlyMap<string,Pick<DeviceCoverage,"source"|"libraryId"|"expiresAt">>>;
}

export interface CoverageAndOcrToolServices {
  deviceCoverage?: DeviceCoverageAccess & { permitted:(run:AgentRunState)=>boolean };
  database: SqliteDatabase;
  persistence: Persistence;
  workspace: Pick<WorkspaceRepository, "resolveResources">;
  store: Pick<ResearchAgentStore, "inRunTransaction">;
  projectScope: ResearchProjectScope;
  localOcr: LocalOcrService;
  duplicateLookup?: Pick<DuplicateLookupService, "lookupDuplicates">;
  now?: () => Date;
}

interface ExtractionRow {
  extractor: string;
  state: string;
  page_count: number | null;
  error_code: string | null;
}

export function createCoverageAndOcrTools(services: CoverageAndOcrToolServices, legacyDesktopReport = false): RegisteredResearchTool[] {
  const now = services.now ?? (() => new Date());

  const authorizeResource = (
    context: CoreExecutionContext,
    resourceId: string,
  ): {
    principal: ResearchAgentPrincipal;
    actor: AuthenticatedAccount;
    source: SourceVersion;
    libraryId: string | null;
    displayName: string;
    canonicalTitle: string | null;
    ownerDomainId: string;
    fileSizeBytes: number;
    checksumAlgorithm: string;
    checksum: string;
    recordId: string | null;
  } =>
    services.store.inRunTransaction(context, (run) => {
      if (isStrictEvidenceScope(run.envelope.scope)) throw new ResearchToolError("tool_not_allowed");
      const principal: ResearchAgentPrincipal = {
        accountId: context.authenticatedAccountId,
        authRevision: context.authRevision,
      };
      const actor = liveActor(services.persistence, principal);
      const workspaceResource = services.workspace.resolveResources(principal.accountId, [resourceId])[0];
      if (!workspaceResource) throw new ResearchToolError("not_found_or_forbidden");
      let resolved: { source: SourceVersion; libraryId: string | null };
      try {
        resolved = services.projectScope.resolveContextSource(principal, resourceId, workspaceResource.sourceId);
        if (resolved.libraryId === null) {
          services.projectScope.authorizeAccountProjectSourceForPrincipal(principal, run, resolved.source);
        } else {
          services.projectScope.authorizeSourceForPrincipal(principal, run, resolved.source, resolved.libraryId);
        }
      } catch (error) {
        if (error instanceof ResearchProjectScopeError) throw new ResearchToolError(error.code);
        throw error;
      }
      const ownerDomainId = resolved.libraryId ? `library:${resolved.libraryId}` : `account:${principal.accountId}`;
      const file = services.persistence.repositories.files.findByDomainId(ownerDomainId, resourceId);
      const docSource = services.persistence.repositories.files.findCurrentDocumentSource(resourceId);
      if (!file || file.state !== "active" || !docSource) throw new ResearchToolError("not_found_or_forbidden");

      const metaRow = services.database
        .prepare<[string, string], { record_id: string | null; canonical_title: string | null }>(
          `SELECT a.record_id, m.canonical_title
           FROM scholarly_artifact_versions v
           JOIN scholarly_artifacts a ON a.id = v.artifact_id AND a.owner_domain_id = v.owner_domain_id AND a.attachment_state = 'attached'
           LEFT JOIN scholarly_record_metadata m ON m.record_id = a.record_id AND m.owner_domain_id = a.owner_domain_id
           WHERE v.owner_domain_id = ? AND v.stored_file_id = ?
           LIMIT 1`,
        )
        .get(ownerDomainId, resourceId);

      return {
        principal,
        actor,
        source: resolved.source,
        libraryId: resolved.libraryId,
        displayName: file.displayName,
        canonicalTitle: metaRow?.canonical_title ?? null,
        ownerDomainId,
        fileSizeBytes: docSource.sizeBytes,
        checksumAlgorithm: docSource.checksumAlgorithm,
        checksum: docSource.checksum,
        recordId: metaRow?.record_id ?? null,
      };
    });

  const device = services.deviceCoverage;
  /** The documents of a request that belong to the current question. Without `all`, only a request without any is refused. */
  function permittedTargets(context: CoreExecutionContext, ids: string[], all=false): string[] {
    return services.store.inRunTransaction(context,run=>{
      let permitted=ids;
      if (usesV40Tools(run.envelope.registryVersion) && run.envelope.scope.kind==="objects")
        permitted=permitted.filter(id=>selectedWholeSource(run.envelope,id));
      if (device && !device.permitted(run)) throw new ResearchToolError("tool_not_allowed");
      if (device && run.envelope.scope.kind==="project") {
        try {
          const members=new Set(services.projectScope.collectionResourceIds(context,run,{}));
          permitted=permitted.filter(id=>members.has(id));
        } catch (error) {
          if (error instanceof ResearchProjectScopeError) throw new ResearchToolError(error.code);
          throw error;
        }
      }
      if (all ? permitted.length!==ids.length : !permitted.length) throw new ResearchToolError("tool_not_allowed");
      return permitted;
    });
  }
  /** The documents a recorded result reports on. */
  function reportedTargets(result: Json, ids: string[]): string[] {
    const documents=(result as {documents?:{source?:{resourceId?:unknown}}[]}|null)?.documents;
    const reported=Array.isArray(documents) ? documents.map(entry=>entry?.source?.resourceId) : [];
    if (!reported.length || reported.some(id=>typeof id!=="string" || !ids.includes(id))) throw new ResearchToolError("source_changed");
    return reported as string[];
  }
  const notChecked=(ids: string[], documents: readonly {source:SourceVersion}[]) => {
    const checked=new Set(documents.map(entry=>entry.source.resourceId));
    const missing=ids.filter(id=>!checked.has(id));
    return missing.length ? {notChecked:missing} : {};
  };
  type CoverageEdition = {source:SourceVersion;libraryId:string|null};
  function verifyCoverageEdition(previous:Json|undefined, count:number, index:number, current:CoverageEdition) {
    if (previous===undefined) return;
    const saved=(previous as {documents?:CoverageEdition[]}|null)?.documents;
    const entry=saved?.[index];
    if (saved?.length!==count || !entry?.source || entry.libraryId!==current.libraryId || !sameResearchSource(entry.source,current.source))
      throw new ResearchToolError("source_changed");
  }
  function checkDeviceEdition(context:CoreExecutionContext, run:AgentRunState, grant:Pick<DeviceCoverage,"source"|"libraryId"|"expiresAt">) {
    const {source,libraryId,expiresAt}=grant;
    if (expiresAt<=Date.now()) throw new ResearchToolError("not_found_or_forbidden");
    const expected=selectedWholeSource(run.envelope,source.resourceId);
    if (run.envelope.scope.kind==="objects" && !expected) throw new ResearchToolError("tool_not_allowed");
    if (expected && !sameResearchSource(source,expected)) throw new ResearchToolError("source_changed");
    try { services.projectScope.deviceSourceScope({accountId:context.authenticatedAccountId,authRevision:context.authRevision},run,source,libraryId); }
    catch(error) {
      if (error instanceof ResearchProjectScopeError) throw new ResearchToolError(error.code);
      throw error;
    }
  }
  async function readDeviceCoverage(context: CoreExecutionContext, ids: string[], previous?: Json, grantsOnly=false) {
    if (!device) throw new ResearchToolError("capability_unavailable");

    const accountId=context.authenticatedAccountId;
    const replay=grantsOnly || previous!==undefined;
    let grants;
    try { grants=await device.read(accountId,ids,replay,context.signal); }
    catch (error) {
      // One document out of reach: ask for each alone and report the others.
      if (replay || ids.length===1 || !(error instanceof ResearchToolError) || error.code!=="not_found_or_forbidden") throw error;
      const found: typeof ids=[], alone: Awaited<ReturnType<DeviceCoverageAccess["read"]>>=[];
      for (const id of ids) {
        try { alone.push(...await device.read(accountId,[id],false,context.signal)); found.push(id); }
        catch (single) { if (!(single instanceof ResearchToolError) || single.code!=="not_found_or_forbidden") throw single; }
      }
      if (!found.length) throw error;
      ids=found; grants=alone;
    }
    return services.store.inRunTransaction(context, run=>{
      if (!device.permitted(run)) throw new ResearchToolError("tool_not_allowed");
      if (grants.length!==ids.length)
        throw new ResearchToolError("source_changed");
      return grants.map(({source,libraryId,title,expiresAt,coverage,offline,device:local},i)=>{
        if (source.resourceId!==ids[i]) throw new ResearchToolError("not_found_or_forbidden");
        checkDeviceEdition(context,run,{source,libraryId,expiresAt});
        verifyCoverageEdition(previous,ids.length,i,{source,libraryId});
        const pageCount=coverage?.pageCount ?? null, coveredPages=coverage?.coveredPages ?? null;
        return {resourceId:source.resourceId,libraryId,source,displayName:title,
          sharedIndex:offline ? "offline" : !coverage ? "unavailable" : "checked",
          pageCount,nativeTextPages:coverage?.nativeTextPages ?? null,sharedOcrPages:coverage?.sharedOcrPages ?? null,coveredPages,
          uncoveredPages:pageCount!==null && coveredPages!==null ? pageCount-coveredPages : null,
          coverageRatio:pageCount && coveredPages!==null ? Number((coveredPages/pageCount).toFixed(4)) : null,
          ...(local && {onThisComputer:{pageCount:local.pageCount,readablePages:local.readable}})};
      });
    });
  }

  const inspectCoverageTool: RegisteredResearchTool = {
    definition: {
      name: INSPECT_DOCUMENT_TEXT_COVERAGE_TOOL,
      version: "v1",
      effect: "read",
      replay: "reauthorize_read",
      requiredPermissions: device ? ["source:read"] : ["source:read", "own_private_ocr"],
      timeoutMs: 15_000,
      maxOutputBytes: 262_144,
      description: device ? "Check how much text Library PDFs have, by resourceIds. The counts cover the Library's shared index. onThisComputer counts the pages of the local copy that can be read because of a text layer or recognition on this computer. When it is missing, unknown or zero shared counts do not establish that a PDF needs OCR: read the requested pages to verify. Duplicates and prices are not measured." :
        "Inspect factual text coverage, file identity (size and exact checksum to distinguish same-title multi-volume works from true duplicates), " +
        "and upfront DeepSeek Cloud OCR cost/eligibility for 1 to 50 authorized PDF resourceIds. " +
        "Use this before deciding whether a PDF lacks usable text or needs OCR (never infer missing text from search zero-hits or ocr_waiting alone).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["resourceIds"],
        properties: {
          resourceIds: {
            type: "array",
            minItems: 1,
            maxItems: MAX_COVERAGE_BATCH,
            uniqueItems: true,
            items: ID_SCHEMA,
          },
          purpose: { enum: ["rich_layout_recognition", "text_recognition"] },
        },
      },
      outputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["observation", "observedAt", ...(!device ? ["availableCloudEngines", "privateOcrQuota"] : []), "documents"],
        properties: {
          observation: { const: "core_document_text_coverage" },
          observedAt: { type: "string", format: "date-time" },
          availableCloudEngines: { type: "array" },
          privateOcrQuota: { type: "object" },
          documents: { type: "array" },
          notChecked: { type: "array", items: ID_SCHEMA, description: "Requested documents that do not exist, are not accessible or lie outside the current question." },
        },
      },
    } satisfies ToolDefinition,
    parse(input: Json): Json {
      providerObject(input, ["resourceIds"], ["purpose"]);
      if (!Array.isArray(input.resourceIds) || input.resourceIds.length < 1 || input.resourceIds.length > MAX_COVERAGE_BATCH) {
        throw new ResearchToolError("invalid_input");
      }
      const ids = input.resourceIds.map(asId);
      if (new Set(ids).size !== ids.length) throw new ResearchToolError("invalid_input");
      if (
        input.purpose !== undefined &&
        input.purpose !== "rich_layout_recognition" &&
        input.purpose !== "text_recognition"
      ) {
        throw new ResearchToolError("invalid_input");
      }
      return {
        resourceIds: ids,
        ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      };
    },
    execute(context, input) {
      const parsed = input as { resourceIds: string[]; purpose?: "rich_layout_recognition" | "text_recognition" };
      const accountId = context.authenticatedAccountId;
      const permitted=permittedTargets(context,parsed.resourceIds);
      if (device) return readDeviceCoverage(context,permitted).then(documents=>({
        ok:true as const,value:toJson({observation:"core_document_text_coverage",observedAt:now().toISOString(),documents,...notChecked(parsed.resourceIds,documents)}),
        receiptIds:[],operationReceiptId:null,
      }));
      const availableCloudEngines = services.localOcr.cloudEngines(accountId);
      const privateOcrQuota = services.localOcr.resultQuota(accountId);

      let refused: ResearchToolError | null = null;
      const accessible = permitted.flatMap((resourceId) => {
        try { return [authorizeResource(context, resourceId)]; }
        catch (error) {
          if (!(error instanceof ResearchToolError) || !["not_found_or_forbidden", "tool_not_allowed"].includes(error.code)) throw error;
          refused ??= error;
          return [];
        }
      });
      if (!accessible.length) throw refused ?? new ResearchToolError("not_found_or_forbidden");
      const documents = accessible.map((auth) => {
        const extractions = services.database
          .prepare<[string, string], ExtractionRow>(
            "SELECT extractor, state, page_count, error_code FROM document_text_extractions WHERE file_id = ? AND source_id = ?",
          )
          .all(auth.source.resourceId, auth.source.sourceId);

        const textExt = extractions.find((row) => row.extractor === TEXT_EXTRACTOR) ?? null;
        const ocrExt = extractions.find((row) => row.extractor === OCR_EXTRACTOR) ?? null;
        const pageCount = textExt?.page_count ?? ocrExt?.page_count ?? null;

        const counts = researchCoverageCounts(services.database, auth.source.resourceId, auth.source.sourceId, accountId);
        let identicalFileCountInScope = 1;
        if (services.duplicateLookup && (auth.checksumAlgorithm === "md5" || auth.checksumAlgorithm === "sha256")) {
          const dup = services.duplicateLookup.lookupDuplicates(auth.actor, {
            algorithm: auth.checksumAlgorithm,
            checksum: auth.checksum,
            ...(auth.libraryId ? { scope: "library" as const, libraryId: auth.libraryId } : { scope: "personal" as const }),
            limit: 25,
          });
          identicalFileCountInScope = Math.max(1, dup.matches.length);
        }

        const estimate = services.localOcr.estimateCloudBook(accountId, {
          resourceId: auth.source.resourceId,
          sourceId: auth.source.sourceId,
          pageCount,
          ...(parsed.purpose ? { purpose: parsed.purpose } : {}),
        });

        const uncoveredPages = pageCount !== null ? Math.max(0, pageCount - counts.covered_pages) : null;
        const coverageRatio = pageCount !== null && pageCount > 0 ? Number((counts.covered_pages / pageCount).toFixed(4)) : null;

        return {
          resourceId: auth.source.resourceId,
          libraryId: auth.libraryId,
          source: auth.source,
          displayName: auth.displayName,
          canonicalTitle: auth.canonicalTitle,
          catalogued: auth.canonicalTitle !== null,
          fileSizeBytes: auth.fileSizeBytes,
          checksumAlgorithm: auth.checksumAlgorithm,
          checksum: auth.checksum,
          identicalFileCountInScope,
          pageCount,
          nativeTextPages: counts.native_usable,
          sharedOcrPages: counts.shared_ocr_usable,
          privateOcrPages: counts.private_ocr_pages,
          coveredPages: counts.covered_pages,
          uncoveredPages,
          coverageRatio,
          textExtraction: textExt ? { state: textExt.state, pageCount: textExt.page_count, errorCode: textExt.error_code } : null,
          sharedOcrPipeline: ocrExt ? { state: ocrExt.state, pageCount: ocrExt.page_count, errorCode: ocrExt.error_code } : null,
          cloudOcr: {
            eligible: estimate.eligible,
            ineligibleReason: estimate.ineligibleReason,
            recommendedDeviceId: estimate.selectedEngine?.deviceId ?? null,
            providerName: estimate.selectedEngine?.providerName ?? null,
            endpointOrigin: estimate.selectedEngine?.endpointOrigin ?? null,
            purpose: estimate.purpose,
            pagesToBill: estimate.pagesToBill,
            estimatedCostCny: estimate.estimatedCostCny,
            estimatedCostUsd: estimate.estimatedCostUsd,
            alreadySavedPrivateOcrPagesCount: estimate.alreadySavedPrivateOcrPagesCount,
            missingPrivateOcrPagesCount: estimate.missingPrivateOcrPagesCount,
            accountBusy: estimate.accountBusy,
            existingActiveBookJobId: estimate.existingActiveBookJobId,
          },
        };
      });

      return {
        ok: true,
        value: toJson({
          observation: "core_document_text_coverage",
          observedAt: now().toISOString(),
          availableCloudEngines,
          privateOcrQuota,
          documents,
          ...notChecked(parsed.resourceIds, documents),
        }),
        receiptIds: [],
        operationReceiptId: null,
      };
    },
    async revalidate(context, input, result, phase) {
      if (!result.ok) return;
      const reported=reportedTargets(result.value,(input as { resourceIds: string[] }).resourceIds);
      permittedTargets(context,reported,true);
      if (device) {
        if (phase!=="fresh") await readDeviceCoverage(context,reported,result.value);
        return;
      }
      for (const [index,resourceId] of reported.entries()) {
        const current=authorizeResource(context,resourceId);
        verifyCoverageEdition(result.value,reported.length,index,current);
      }
    },
  };

  const lookupDuplicatesTool: RegisteredResearchTool | null = services.duplicateLookup
    ? {
        definition: {
          name: LOOKUP_DUPLICATE_FILES_TOOL,
          version: "v1",
          effect: "read",
          replay: "reauthorize_read",
          requiredPermissions: ["source:read"],
          timeoutMs: 10_000,
          maxOutputBytes: 65_536,
          description:
            "Check whether an authorized file has true byte-identical duplicate copies in your authorized scope using its stored file checksum (MD5/SHA-256). " +
            "Always use this (or file checksums) before calling documents duplicates; same-title multi-volume works with different checksums are NOT duplicates.",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["resourceId"],
            properties: {
              resourceId: ID_SCHEMA,
              limit: { type: "integer", minimum: 1, maximum: 50 },
            },
          },
          outputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["observation", "observedAt", "resourceId", "checksumAlgorithm", "checksum", "fileSizeBytes", "duplicateCount", "matches"],
            properties: {
              observation: { const: "core_duplicate_file_lookup" },
              observedAt: { type: "string", format: "date-time" },
              resourceId: ID_SCHEMA,
              checksumAlgorithm: { type: "string" },
              checksum: { type: "string" },
              fileSizeBytes: { type: "integer", minimum: 0 },
              duplicateCount: { type: "integer", minimum: 0 },
              matches: { type: "array" },
            },
          },
        },
        parse(input: Json): Json {
          providerObject(input, ["resourceId"], ["limit"]);
          const resourceId = asId(input.resourceId);
          if (input.limit !== undefined) providerInteger(input.limit, 1, 50);
          return { resourceId, ...(input.limit !== undefined ? { limit: input.limit } : {}) };
        },
        execute(context, input) {
          const parsed = input as { resourceId: string; limit?: number };
          const auth = authorizeResource(context, parsed.resourceId);
          if (auth.checksumAlgorithm !== "md5" && auth.checksumAlgorithm !== "sha256") {
            throw new ResearchToolError("capability_unavailable");
          }
          const result = services.duplicateLookup!.lookupDuplicates(auth.actor, {
            algorithm: auth.checksumAlgorithm,
            checksum: auth.checksum,
            ...(auth.libraryId ? { scope: "library" as const, libraryId: auth.libraryId } : { scope: "personal" as const }),
            limit: parsed.limit ?? 25,
          });
          return {
            ok: true,
            value: toJson({
              observation: "core_duplicate_file_lookup",
              observedAt: now().toISOString(),
              resourceId: auth.source.resourceId,
              checksumAlgorithm: auth.checksumAlgorithm,
              checksum: auth.checksum,
              fileSizeBytes: auth.fileSizeBytes,
              duplicateCount: Math.max(0, result.matches.length - 1),
              matches: result.matches.map((m) => ({
                scope: m.scope,
                libraryId: m.libraryId,
                resourceId: m.fileId,
                displayName: m.displayName,
                sizeBytes: m.sizeBytes,
                createdAt: m.createdAt,
                isTarget: m.fileId === auth.source.resourceId,
              })),
            }),
            receiptIds: [],
            operationReceiptId: null,
          };
        },
        revalidate(context, input, result) {
          if (!result.ok) return;
          const parsed = input as { resourceId: string };
          authorizeResource(context, parsed.resourceId);
        },
      }
    : null;

  const waitBookTool: RegisteredResearchTool = {
    definition: {
      name: WAIT_OCR_BOOK_JOB_TOOL,
      version: "v1",
      effect: "read",
      replay: "reauthorize_read",
      requiredPermissions: ["source:read", "own_private_ocr"],
      timeoutMs: 60_000,
      maxOutputBytes: 16_384,
      description:
        "Wait briefly (up to 45 seconds, default 25 seconds) for an in-flight Cloud OCR book job to complete or settle, then return its live state and saved page count. " +
        "After a cloud OCR job finishes, use discover_private_ocr and read_private_ocr to read the recognized text." +
        RESEARCH_LIBRARY_ID_NOTE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["target", "bookId"],
        properties: {
          libraryId: OPTIONAL_LIBRARY_ID_SCHEMA,
          target: SOURCE_SCHEMA,
          bookId: ID_SCHEMA,
          maxWaitSeconds: { type: "integer", minimum: 1, maximum: 45 },
        },
      },
      outputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["observation", "observedAt", "bookId", "state", "pageCount", "savedPhysicalPageCount", "errorCode", "completed"],
        properties: {
          observation: { const: "core_book_ocr_wait" },
          observedAt: { type: "string", format: "date-time" },
          bookId: ID_SCHEMA,
          state: { enum: ["queued", "running", "paused", "failed", "cancelled", "succeeded"] },
          pageCount: { type: "integer", minimum: 1 },
          savedPhysicalPageCount: { type: "integer", minimum: 0 },
          errorCode: { anyOf: [{ type: "string" }, { type: "null" }] },
          completed: { type: "boolean" },
        },
      },
    },
    parse(input: Json): Json {
      providerObject(input, ["target", "bookId"], ["libraryId", "maxWaitSeconds"]);
      const libraryId = input.libraryId === undefined || input.libraryId === null ? null : asId(input.libraryId);
      const target = parseSource(input.target);
      const bookId = asId(input.bookId);
      if (input.maxWaitSeconds !== undefined) providerInteger(input.maxWaitSeconds, 1, 45);
      return toJson({
        libraryId,
        target,
        bookId,
        ...(input.maxWaitSeconds !== undefined ? { maxWaitSeconds: input.maxWaitSeconds } : {}),
      });
    },
    async execute(context, input) {
      const parsed = input as unknown as { libraryId: string | null; target: SourceVersion; bookId: string; maxWaitSeconds?: number };
      const auth = authorizeResource(context, parsed.target.resourceId);
      if (auth.source.sourceId !== parsed.target.sourceId || auth.libraryId !== parsed.libraryId) {
        throw new ResearchToolError("source_changed");
      }
      try {
        const job = await services.localOcr.waitForBookSettlement(
          context.authenticatedAccountId,
          parsed.bookId,
          (parsed.maxWaitSeconds ?? 25) * 1000,
          context.signal,
        );
        if (job.resourceId !== parsed.target.resourceId || job.sourceId !== parsed.target.sourceId) {
          throw new ResearchToolError("source_changed");
        }
        return {
          ok: true,
          value: toJson({
            observation: "core_book_ocr_wait",
            observedAt: now().toISOString(),
            bookId: job.id,
            state: job.state,
            pageCount: job.pageCount,
            savedPhysicalPageCount: job.savedPhysicalPages.length,
            errorCode: job.errorCode,
            completed: job.state === "succeeded",
          }),
          receiptIds: [],
          operationReceiptId: null,
        };
      } catch (error) {
        if (error instanceof LocalOcrError) {
          throw new ResearchToolError(error.code === "invalid_request" ? "invalid_input" : "not_found_or_forbidden");
        }
        throw error;
      }
    },
    revalidate(context, input, result) {
      if (!result.ok) return;
      const parsed = input as unknown as { libraryId: string | null; target: SourceVersion; bookId: string };
      const auth = authorizeResource(context, parsed.target.resourceId);
      if (auth.source.sourceId !== parsed.target.sourceId || auth.libraryId !== parsed.libraryId) {
        throw new ResearchToolError("source_changed");
      }
      try {
        const job = services.localOcr.book(context.authenticatedAccountId, parsed.bookId);
        if (job.resourceId !== parsed.target.resourceId || job.sourceId !== parsed.target.sourceId) {
          throw new ResearchToolError("source_changed");
        }
      } catch (error) {
        if (error instanceof LocalOcrError) throw new ResearchToolError("not_found_or_forbidden");
        throw error;
      }
    },
  };

  async function desktopDevice(context: CoreExecutionContext, resourceIds?: string[]) {
    const report = services.store.inRunTransaction(context, run => run.envelope.desktopOcr);
    const requested = resourceIds ?? [];
    if (!device) {
      for (const id of requested) authorizeResource(context,id);
    } else {
      permittedTargets(context,requested,true);
    }
    const books = report?.books.filter(book => !resourceIds || resourceIds.includes(book.resourceId)) ?? [];
    // A desktop report is a gap snapshot, never an authority. Recheck the exact
    // cached editions together, without fetching page text or scanning the shared index.
    if (device?.report && report && requested.length) {
      const missing=requested.filter(id=>!books.some(book=>book.resourceId===id));
      if (missing.length) {
        const more=await device.report(context.authenticatedAccountId,report.instanceId,missing);
        permittedTargets(context,requested,true);
        books.push(...more);
      }
    }
    const cachedIds = books.filter(book=>book.libraryId!==null).map(book=>book.resourceId);
    const cached = device && cachedIds.length ? await device.cached(context.authenticatedAccountId,cachedIds) : undefined;
    if (device) {
      const others = requested.filter(id=>!books.some(book=>book.resourceId===id));
      if (others.length) await readDeviceCoverage(context,others,undefined,true);
      permittedTargets(context,requested,true);
    }
    if (!report) return undefined;
    const sources = books.flatMap(book => {
      try {
        const grant = device && book.libraryId!==null ? cached?.get(book.resourceId) : authorizeResource(context, book.resourceId);
        if (!grant) throw new ResearchToolError("not_found_or_forbidden");
        if ("expiresAt" in grant) services.store.inRunTransaction(context,run=>checkDeviceEdition(context,run,grant));
        const { source, libraryId } = grant;
        if (source.sourceId !== book.sourceId || libraryId !== book.libraryId) throw new ResearchToolError("source_changed");
        if (legacyDesktopReport) return [{ source, libraryId, pageCount: book.pageCount,
          pendingPageCount: book.pendingPages.length, pendingPageSample: book.pendingPages.slice(0, 20) }];
        const scannedPages = book.scannedPages ?? Math.min(book.pageCount, DESKTOP_OCR_PAGE_LIMIT);
        return [{ source, libraryId, pageCount: book.pageCount, scannedPages, unscannedPages: book.pageCount - scannedPages,
          pendingPageCount: book.pendingPageCount ?? book.pendingPages.length, reportedPageCount: book.pendingPages.length,
          wholeBookAvailable: Boolean(book.snapshotId) || (scannedPages === book.pageCount && (book.pendingPageCount ?? book.pendingPages.length) === book.pendingPages.length),
          pendingPageSample: book.pendingPages.slice(0, 20) }];
      } catch (error) {
        if (error instanceof ResearchToolError && !resourceIds) return [];
        throw error;
      }
    });
    const summaries = services.database.prepare<[string, string], { target_json: string; outcome_json: string }>(
      "SELECT target_json,outcome_json FROM research_agent_operation_receipts WHERE account_id=? AND run_id=? AND operation='ocr_retry' ORDER BY committed_at DESC LIMIT 16",
    ).all(context.authenticatedAccountId, context.runId);
    const completed = summaries.flatMap(row => {
      const target = JSON.parse(row.target_json) as SourceVersion;
      const outcome = (JSON.parse(row.outcome_json) as { desktopOcr?: { savedPages: number; searchablePages: number; reviewPages?: number; reportedBy: string } }).desktopOcr;
      return outcome && sources.some(item => item.source.resourceId === target.resourceId && item.source.sourceId === target.sourceId)
        ? [{ source: target, ...outcome }] : [];
    });
    return { observation: "desktop_client_reported", engine: "windows_media_ocr", languages: report.languages, costModel: "free_local",
      ...(report.automaticLanguage && { automaticLanguage: true }),
      retention: "device_only", sources, completed,
      coverage: "reported_editions_only",
      unreportedResourceIds: requested.filter(id=>!sources.some(item=>item.source.resourceId===id)) };
  }

  const inspectComputeCapabilitiesTool: RegisteredResearchTool = {
    definition: {
      name: INSPECT_COMPUTE_CAPABILITIES_TOOL,
      version: "v1",
      effect: "read",
      replay: "reauthorize_read",
      description:
        "Inspect this account's paired OCR connectors and configured paid Cloud OCR engines. Paired connectors compute on the device " +
        "and return OCR results to AcademicCloud. A connected desktop may report locally cached sources, installed languages and gaps. " +
        "Desktop results stay on that device and update Core with counts only. " +
        "Without resourceIds this is a bounded snapshot. For larger sets, page through holdings and supply up to 20 resourceIds per call " +
        "to check other cached editions. Unreported resources have unknown local OCR status. " +
        (legacyDesktopReport ? "" : "Unscanned pages have unknown coverage. " +
          "When wholeBookAvailable, one approval covers all pending gaps. Otherwise only reportedPageCount gaps are available. ") +
        "Use text coverage to identify missing pages and distinguish the available paths before asking the user to approve any processing.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          resourceIds: {
            type: "array",
            minItems: 0,
            maxItems: MAX_DEVICE_BATCH,
            uniqueItems: true,
            items: ID_SCHEMA,
          },
        },
        required: [],
      },
      outputSchema: {
        type: "object",
        additionalProperties: false,
        required: [
          "observation",
          "observedAt",
          "localDevices",
          "cloudEngines",
          "policy",
          "checkedResourceCount",
        ],
        properties: {
          observation: { const: "hybrid_compute_capabilities" },
          observedAt: { type: "string", format: "date-time" },
          localDevices: { type: "array" },
          cloudEngines: { type: "array" },
          policy: { type: "object" },
          checkedResourceCount: { type: "integer", minimum: 0, maximum: MAX_DEVICE_BATCH },
          desktopDevice: { type: "object" },
        },
      },
      requiredPermissions: ["source:read", "own_private_ocr"],
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    },
    parse(input: Json): Json {
      providerObject(input, [], ["resourceIds"]);
      const rawIds = input.resourceIds;
      if (rawIds !== undefined) {
        if (!Array.isArray(rawIds) || rawIds.length > MAX_DEVICE_BATCH) throw new ResearchToolError("invalid_input");
        const ids = rawIds.map(asId);
        if (new Set(ids).size !== ids.length) throw new ResearchToolError("invalid_input");
        return toJson({ resourceIds: ids });
      }
      return toJson({});
    },
    async execute(context, input) {
      const parsed = input as unknown as { resourceIds?: string[] };
      const principal: ResearchAgentPrincipal = {
        accountId: context.authenticatedAccountId,
        authRevision: context.authRevision,
      };
      services.store.inRunTransaction(context, (run) => {
        if (isStrictEvidenceScope(run.envelope.scope) || run.envelope.scope.kind === "reader_selection") throw new ResearchToolError("tool_not_allowed");
        liveActor(services.persistence, principal);
      });

      const localDevices = services.localOcr.devices(principal.accountId).map((device) => ({
        online: device.online,
        costModel: "free_local" as const,
        bookOcrReady: device.online && device.transportFeatures.includes(LOCAL_OCR_BOOK_FEATURE),
        singlePageOcrReady: device.online && device.capabilities.inputMimeTypes.includes("image/png"),
        scriptHints: [...device.capabilities.scriptHints],
        retention: "returns_to_academiccloud" as const,
      }));

      const cloudEngines = services.localOcr.cloudEngines(principal.accountId).map((engine) => ({
        providerName: engine.providerName,
        costModel: "paid_cloud_per_page" as const,
        requiresExplicitHumanConfirmation: true,
      }));

      const desktop = await desktopDevice(context, parsed.resourceIds);

      return {
        ok: true,
        value: toJson({
          observation: "hybrid_compute_capabilities",
          observedAt: now().toISOString(),
          localDevices,
          cloudEngines,
          policy: {
            noSilentFallback: true,
            managedDesktopOcrAvailableToAgent: desktop?.sources.some(source => source.pendingPageCount > 0) ?? false,
            pairedConnectorReturnsResultsToCore: true,
          },
          checkedResourceCount: parsed.resourceIds?.length ?? 0,
          ...(desktop ? { desktopDevice: desktop } : {}),
        }),
        receiptIds: [],
        operationReceiptId: null,
      };
    },
    async revalidate(context, input, result, phase) {
      if (device && phase==="fresh") return;
      const parsed = input as unknown as { resourceIds?: string[] };
      const principal: ResearchAgentPrincipal = {
        accountId: context.authenticatedAccountId,
        authRevision: context.authRevision,
      };
      services.store.inRunTransaction(context, (run) => {
        if (isStrictEvidenceScope(run.envelope.scope) || run.envelope.scope.kind === "reader_selection") throw new ResearchToolError("tool_not_allowed");
        liveActor(services.persistence, principal);
      });
      if (result.ok) {
        const recorded = (result.value as Record<string, Json>).desktopDevice;
        const current = await desktopDevice(context, parsed.resourceIds);
        const sourceFacts = (value: unknown) => (value as { sources?: unknown } | undefined)?.sources ?? null;
        if (providerJson(sourceFacts(recorded)) !== providerJson(sourceFacts(current))) throw new ResearchToolError("source_changed");
      }
    },
  };

  return [
    inspectCoverageTool,
    inspectComputeCapabilitiesTool,
    ...(lookupDuplicatesTool ? [lookupDuplicatesTool] : []),
    waitBookTool,
  ];
}
