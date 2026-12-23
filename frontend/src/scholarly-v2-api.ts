import { jsonRequest, type ApiRequest } from "./api-request.ts";
import type { SemanticIndexStats } from "../../backend/src/retrieval/semantic-vector-index.ts";
import type {
  CitationNetworkEdge, GlossaryTermRecord, KnowledgeGraphNode, LiteratureRecommendation,
  ScholarlyEntityKind, ScholarlyLinkRecord, ScholarlyLinkType,
} from "../../backend/src/research/scholarly-knowledge-service.ts";
import type { ClassicalTranscriptionRecord, CollationNote, CorpusMatch } from "../../backend/src/research/classical-tei-service.ts";
import type { AcademicIntegrityReport, ArgumentClaimKind, ArgumentClaimRecord, ArgumentClaimStatus } from "../../backend/src/research/scholarly-publication-service.ts";
import type { McpServerConfigRecord, McpToolDescriptor, ResearchSkillRecord, SkillCategory } from "../../backend/src/research-agent/skills-and-mcp-service.ts";
import type { DeepResearchRunRecord, ResearchTaskPage, ResearchTaskSummary } from "../../backend/src/research-agent/deep-research-service.ts";
import type {
  DirectManuscriptAccess, DirectManuscriptInvite, DirectManuscriptListItem, ManuscriptPermission,
  ContributionLedgerEntry, SharedManuscriptDocument, SharedManuscriptEditionView,
  SharedManuscriptRevisionView, SharedManuscriptSuggestionView,
} from "../../backend/src/shared-projects/shared-manuscripts.ts";

export type {
  DirectManuscriptAccess, DirectManuscriptInvite, DirectManuscriptListItem, ManuscriptPermission,
  SemanticIndexStats, GlossaryTermRecord, ScholarlyLinkRecord, KnowledgeGraphNode, CitationNetworkEdge,
  LiteratureRecommendation, ClassicalTranscriptionRecord, CollationNote, CorpusMatch,
  ArgumentClaimRecord, AcademicIntegrityReport, ResearchSkillRecord, McpServerConfigRecord,
  McpToolDescriptor, DeepResearchRunRecord, ResearchTaskSummary, SharedManuscriptEditionView, SharedManuscriptRevisionView,
  SharedManuscriptSuggestionView, ContributionLedgerEntry, SharedManuscriptDocument,
};


import type { SharedManuscriptSave } from "../../backend/src/contracts/shared-manuscript-edits.ts";

export function createScholarlyV2Api(request: ApiRequest) {
  const direct = "/api/shared-manuscripts";
  const reviewQuery = "?formatChanges=1&moveChanges=1";
  const owned = (id: string) => direct + "/owned/" + encodeURIComponent(id);
  const editions = (share: string | null) => share === null ? direct : `/api/shared-projects/${encodeURIComponent(share)}/manuscripts`;
  const collaboration = <T,>(account: string, path: string, data?: unknown) => request<T>(path, {
    ...(data !== undefined && { method: "POST", body: JSON.stringify(data) }),
    headers: { "x-ac-workspace-account": account, ...(data !== undefined && { "content-type": "application/json" }) },
  });
  return {
    // Semantic Vector Index
    semanticStats: () => request<SemanticIndexStats>("/api/search/semantic/stats"),
    rebuildSemanticIndex: () => request<SemanticIndexStats>("/api/search/semantic/rebuild", jsonRequest("POST", {})),

    // Personal Glossary
    listGlossary: (opts: { projectId?: string; query?: string } = {}) => {
      const sp = new URLSearchParams();
      if (opts.projectId) sp.set("projectId", opts.projectId);
      if (opts.query) sp.set("query", opts.query);
      const q = sp.toString();
      return request<{ terms: GlossaryTermRecord[] }>(`/api/scholarly/glossary${q ? `?${q}` : ""}`).then((r) => r.terms);
    },
    createGlossaryTerm: (input: { projectId?: string | null; term: string; variants?: string[]; translations?: Record<string, string>; definition?: string; usageNotes?: string }) =>
      request<{ term: GlossaryTermRecord }>("/api/scholarly/glossary", jsonRequest("POST", input)).then((r) => r.term),
    archiveGlossaryTerm: (id: string) => request<{ ok: boolean }>(`/api/scholarly/glossary/${encodeURIComponent(id)}`, { method: "DELETE" }),

    // Bi-Directional Links & Knowledge Graph
    createLink: (input: { projectId?: string | null; fromKind: ScholarlyEntityKind; fromId: string; toKind: ScholarlyEntityKind; toId: string; linkType?: ScholarlyLinkType; label?: string }) =>
      request<{ link: ScholarlyLinkRecord }>("/api/scholarly/links", jsonRequest("POST", input)).then((r) => r.link),
    deleteLink: (id: string) => request<{ ok: boolean }>(`/api/scholarly/links/${encodeURIComponent(id)}`, { method: "DELETE" }),
    getKnowledgeGraph: (projectId?: string) =>
      request<{ nodes: KnowledgeGraphNode[]; edges: ScholarlyLinkRecord[] }>(`/api/scholarly/knowledge-graph${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`),

    // Citation Network & Recommendations
    getCitationNetwork: (projectId: string) =>
      request<{ edges: CitationNetworkEdge[]; historiography: { chronologicalNodes: Array<{ key: string; title: string; year: number | null; inDegree: number; outDegree: number }>; topCited: Array<{ key: string; title: string; citations: number }> } }>(
        `/api/research-projects/${encodeURIComponent(projectId)}/citation-network`,
      ),
    getRecommendations: (projectId: string, limit = 10) =>
      request<{ projectId: string; querySummary: string; recommendations: LiteratureRecommendation[] }>(
        `/api/research-projects/${encodeURIComponent(projectId)}/recommendations?limit=${limit}`,
      ),

    // Classical Transcriptions, TEI P5 XML & Academic Corpus
    listTranscriptions: (projectId?: string) =>
      request<{ transcriptions: ClassicalTranscriptionRecord[] }>(`/api/scholarly/transcriptions${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`).then((r) => r.transcriptions),
    getTranscription: (id: string) =>
      request<{ transcription: ClassicalTranscriptionRecord }>(`/api/scholarly/transcriptions/${encodeURIComponent(id)}`).then(r => r.transcription),
    createTranscription: (input: { projectId?: string | null; fileId?: string; sourceId?: string; physicalPage?: number; title: string; baseText?: string; punctuatedText?: string; collationNotes?: CollationNote[]; layoutDirection?: "vertical" | "horizontal"; status?: "draft" | "proofread" | "verified" }) =>
      request<{ transcription: ClassicalTranscriptionRecord }>("/api/scholarly/transcriptions", jsonRequest("POST", input)).then((r) => r.transcription),
    importTeiXml: (teiXml: string, projectId?: string | null) =>
      request<{ transcription: ClassicalTranscriptionRecord }>("/api/scholarly/transcriptions/import-tei", jsonRequest("POST", { teiXml, ...(projectId ? { projectId } : {}) })).then((r) => r.transcription),
    searchCorpus: (query: string, opts: { projectId?: string; exact?: boolean } = {}) =>
      request<{ matches: CorpusMatch[] }>("/api/scholarly/corpus/search", jsonRequest("POST", { query, ...opts })).then((r) => r.matches),

    // Arguments, Academic Integrity, Digital Publication & Deliverable Bundle
    listArguments: (projectId: string) =>
      request<{ claims: ArgumentClaimRecord[]; summary: { total: number; supported: number; contested: number; needsEvidence: number; unaddressedCounters: number } }>(
        `/api/research-projects/${encodeURIComponent(projectId)}/arguments`,
      ),
    createArgument: (projectId: string, input: { claimText: string; claimKind?: ArgumentClaimKind; status?: ArgumentClaimStatus; supportingEvidenceIds?: string[]; counterEvidenceIds?: string[]; rebuttalNotes?: string }) =>
      request<{ claim: ArgumentClaimRecord }>(`/api/research-projects/${encodeURIComponent(projectId)}/arguments`, jsonRequest("POST", input)).then((r) => r.claim),
    updateArgument: (projectId: string, id: string, input: { status?: ArgumentClaimStatus; rebuttalNotes?: string; revision: number }) =>
      request<{ claim: ArgumentClaimRecord }>(`/api/research-projects/${encodeURIComponent(projectId)}/arguments/${encodeURIComponent(id)}`, jsonRequest("PATCH", input)).then((r) => r.claim),
    runIntegrityCheck: (projectId: string, manuscriptId?: string) =>
      request<AcademicIntegrityReport>(`/api/research-projects/${encodeURIComponent(projectId)}/integrity-check${manuscriptId ? `?manuscriptId=${encodeURIComponent(manuscriptId)}` : ""}`),
    buildDigitalPublication: (projectId: string, manuscriptId?: string) =>
      request<{ title: string; html: string; markdown: string; sha256: string }>(`/api/research-projects/${encodeURIComponent(projectId)}/digital-publication${manuscriptId ? `?manuscriptId=${encodeURIComponent(manuscriptId)}` : ""}`),
    buildDeliverableBundle: (projectId: string, manuscriptId?: string) =>
      request<{ filename: string; zipBase64: string; byteLength: number; sha256: string; manifest: Record<string, unknown> }>(
        `/api/research-projects/${encodeURIComponent(projectId)}/deliverable-bundle`,
        jsonRequest("POST", { ...(manuscriptId ? { manuscriptId } : {}) }),
      ),

    // Reusable Skills, MCP Servers & Deep Research
    listSkills: (onlyEnabled = false) =>
      request<{ skills: ResearchSkillRecord[] }>(`/api/research-agent/skills${onlyEnabled ? "?onlyEnabled=true" : ""}`).then((r) => r.skills),
    createSkill: (input: { slug: string; title: string; description?: string; category?: SkillCategory; systemGuidance: string; outputTemplate?: string }) =>
      request<{ skill: ResearchSkillRecord }>("/api/research-agent/skills", jsonRequest("POST", input)).then((r) => r.skill),
    archiveSkill: (id: string) => request<{ ok: boolean }>(`/api/research-agent/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),

    listMcpServers: () => request<{ servers: McpServerConfigRecord[] }>("/api/research-agent/mcp-servers").then((r) => r.servers),
    upsertMcpServer: (input: { name: string; transport: "stdio" | "http"; endpointOrCommand: string; args?: string[]; allowedTools?: string[]; approvalPolicy?: "always_ask" | "read_auto_write_ask"; enabled?: boolean }) =>
      request<{ server: McpServerConfigRecord }>("/api/research-agent/mcp-servers", jsonRequest("POST", input)).then((r) => r.server),
    deleteMcpServer: (id: string) => request<{ ok: boolean }>(`/api/research-agent/mcp-servers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    discoverMcpTools: (id: string) => request<{ server: McpServerConfigRecord; tools: McpToolDescriptor[] }>(`/api/research-agent/mcp-servers/${encodeURIComponent(id)}/discover`, jsonRequest("POST", {})),

    callMcpTool: (id:string, toolName:string, args:Record<string,unknown>) => request<{toolName:string; result:unknown}>(`/api/research-agent/mcp-servers/${encodeURIComponent(id)}/call`, jsonRequest("POST", {toolName,arguments:args})),

    listDeepResearch: (projectId: string | undefined, signal: AbortSignal, cursor?: string) => {
      const query = new URLSearchParams({ view: "history" });
      if (projectId) query.set("projectId", projectId);
      if (cursor) query.set("cursor", cursor);
      return request<ResearchTaskPage>(`/api/research-agent/deep-research?${query}`, { signal, cache: "no-store" });
    },
    getDeepResearch: (id: string, signal: AbortSignal) => request<{ run: DeepResearchRunRecord }>(
      `/api/research-agent/deep-research/${encodeURIComponent(id)}`, { signal, cache: "no-store" }).then(result => result.run),
    startDeepResearch: (input: { projectId?: string | null; topic: string; researchQuestion: string; localQueries?: string[]; useExternalDatabases?: boolean; sourceKeys?: string[]; background?: boolean }) =>
      request<{ run: DeepResearchRunRecord }>("/api/research-agent/deep-research", jsonRequest("POST", input)).then((r) => r.run),
    controlDeepResearch: (id: string, action: "pause" | "resume" | "cancel") =>
      request<{ run: DeepResearchRunRecord }>(`/api/research-agent/deep-research/${encodeURIComponent(id)}/control`, jsonRequest("POST", { action })).then((r) => r.run),

    // Both scopes use the same edition, revision, review and restore contracts.
    listDirectManuscripts: (account: string, after?: string) =>
      collaboration<{ items: DirectManuscriptListItem[]; after: string | null }>(account, direct + (after ? "?after=" + encodeURIComponent(after) : "")),
    directManuscriptAccess: (account: string, draft: string) => collaboration<DirectManuscriptAccess>(account, owned(draft)),
    inviteDirectManuscript: (account: string, draft: string, input: DirectManuscriptInvite) =>
      collaboration<DirectManuscriptAccess>(account, owned(draft) + "/invite", input),
    revokeDirectMember: (account: string, draft: string, grant: string) =>
      collaboration<DirectManuscriptAccess>(account, owned(draft) + "/members/" + encodeURIComponent(grant) + "/revoke", {}),
    manuscriptEditionAccess: (account: string, id: string, share: string | null = null) =>
      collaboration<DirectManuscriptListItem & { revision: number; reviews: number; openReviews: number; accessScope?: string; reviewVersion?: number }>(
        account, editions(share) + "/" + encodeURIComponent(id) + "/access"),
    getSharedEdition: (account: string, share: string | null, id: string) =>
      collaboration<{ edition: SharedManuscriptEditionView }>(account, editions(share) + "/" + encodeURIComponent(id)).then(r => r.edition),
    listSharedManuscripts: (share: string, account: string) =>
      collaboration<{ editions: SharedManuscriptEditionView[] }>(account, editions(share)).then(r => r.editions),
    publishSharedManuscript: (share: string, account: string, input: { sourceManuscriptId: string; requestId: string; snapshot: NonNullable<DirectManuscriptInvite["snapshot"]> }) =>
      collaboration<{ edition: SharedManuscriptEditionView }>(account, editions(share), input).then(r => r.edition),
    saveSharedManuscript: (share: string | null, id: string, account: string, input: SharedManuscriptSave) =>
      collaboration<{ edition: SharedManuscriptEditionView; revision: SharedManuscriptRevisionView }>(account, editions(share) + "/" + encodeURIComponent(id) + "/save", input),
    listSharedManuscriptRevisions: (share: string | null, id: string, account: string) =>
      collaboration<{ revisions: SharedManuscriptRevisionView[] }>(account, editions(share) + "/" + encodeURIComponent(id) + "/revisions").then(r => r.revisions),
    restoreSharedManuscript: (share: string | null, id: string, account: string, input: { targetRevision: number; expectedRevision: number; accessScope?:string }) =>
      collaboration<{ edition: SharedManuscriptEditionView }>(account, editions(share) + "/" + encodeURIComponent(id) + "/restore", input).then(r => r.edition),
    listSharedManuscriptContributions: (share: string | null, id: string, account: string) =>
      collaboration<{ contributions: ContributionLedgerEntry[] }>(account, editions(share) + "/" + encodeURIComponent(id) + "/contributions").then(r => r.contributions),
    manuscriptReviewCopy:(share:string|null,id:string,account:string,input:{accessScope:string;expectedRevision:number})=>
      collaboration<{title:string;document:import("./manuscript-api.ts").ManuscriptDocumentV1;manuscriptRevision:number;reviewVersion?:number}>(
        account,editions(share)+"/"+encodeURIComponent(id)+"/review-copy"+reviewQuery,input),
    listSharedManuscriptSuggestions: (share: string | null, id: string, account: string) =>
      collaboration<{ suggestions: SharedManuscriptSuggestionView[] }>(account, editions(share) + "/" + encodeURIComponent(id) + "/suggestions" + reviewQuery).then(r => r.suggestions),
    addSharedManuscriptSuggestion: (share: string | null, id: string, account: string, input: { accessScope?:string; parentId?:string; anchor?:SharedManuscriptSuggestionView["anchor"]; blockId: string; kind: "comment" | "replace" | "insert" | "delete"; expectedRevision?: number; quoteText?: string; proposedText?: string; rationale?: string }) =>
      collaboration<{ suggestion: SharedManuscriptSuggestionView }>(account, editions(share) + "/" + encodeURIComponent(id) + "/suggestions", input).then(r => r.suggestion),
    resolveSharedManuscriptSuggestion: (share: string | null, id: string, suggestion: string, account: string, decision: "accepted" | "rejected" | "withdrawn" | "open", accessScope?:string, expectedRevision?:number) =>
      collaboration<{ suggestion: SharedManuscriptSuggestionView; edition: SharedManuscriptEditionView }>(account,
        editions(share) + "/" + encodeURIComponent(id) + "/suggestions/" + encodeURIComponent(suggestion) + "/resolve" + reviewQuery, { decision, accessScope, expectedRevision }),
    revokeSharedManuscript: (share: string | null, id: string, account: string) =>
      collaboration<{ ok: boolean }>(account, editions(share) + "/" + encodeURIComponent(id) + "/revoke", {}),
  };
}

export type ScholarlyV2Api = ReturnType<typeof createScholarlyV2Api>;
