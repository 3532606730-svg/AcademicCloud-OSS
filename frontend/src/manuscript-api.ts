import { createJsonWriter, type ApiRequest } from "./api-request.ts";
import type {
  AuthoredReview,
  DocxImportFidelityReport,
  EvidenceCardView,
  EvidenceKind,
  FilelessBibliographyInput,
  ManuscriptBibliographyResponse,
  ManuscriptCitationStyle,
  ManuscriptDetailView,
  ManuscriptDocumentV1,
  ManuscriptExportReceiptView,
  ManuscriptRevisionView,
  ManuscriptSummaryView,
  ManuscriptType,
  ProjectSourceView,
  ResearchProjectStatus,
  ResearchProjectSummary,
} from "../../backend/src/contracts/manuscripts.ts";
import { createSharedProjectsApi, type SharedProjectsApi } from "./shared-projects-api.ts";
import { ApiError } from "./api.ts";

export type {
  AuthoredReview,
  DocxImportFidelityReport,
  EvidenceCardView,
  EvidenceKind,
  FilelessBibliographyInput,
  ManuscriptBibliographyResponse,
  ManuscriptCitationStyle,
  ManuscriptDetailView,
  ManuscriptDocumentV1,
  ManuscriptExportReceiptView,
  ManuscriptRevisionView,
  ManuscriptSummaryView,
  ManuscriptType,
  ProjectSourceView,
  ResearchProjectStatus,
  ResearchProjectSummary,
};

export interface ProjectDetailResponse {
  project: ResearchProjectSummary;
  sources: ProjectSourceView[];
  evidence: EvidenceCardView[];
  manuscripts: ManuscriptSummaryView[];
}

export interface ExportedDocxResult {
  blob: Blob;
  filename: string;
  exportId: string | null;
  sha256: string | null;
}

export interface ManuscriptsApi {
  shared?: SharedProjectsApi;
  listProjects(includeArchived?: boolean, signal?: AbortSignal): Promise<ResearchProjectSummary[]>;
  createProject(input: {
    title: string;
    description?: string;
    researchQuestion?: string;
  }): Promise<ResearchProjectSummary>;
  getProjectDetail(projectId: string, signal?: AbortSignal): Promise<ProjectDetailResponse>;
  updateProject(
    projectId: string,
    input: {
      title?: string;
      description?: string;
      researchQuestion?: string;
      status?: ResearchProjectStatus;
      archived?: boolean;
      revision: number;
    },
  ): Promise<ResearchProjectSummary>;
  addLibrarySource(
    projectId: string,
    input: { libraryId: string; fileId: string; note?: string; expectedSourceId?: string },
  ): Promise<ProjectSourceView>;
  addFilelessSource(
    projectId: string,
    input: { bibliography: FilelessBibliographyInput; note?: string },
  ): Promise<ProjectSourceView>;
  archiveSource(projectId: string, sourceId: string): Promise<void>;
  createEvidence(
    projectId: string,
    input: {
      projectSourceId?: string | null;
      libraryId?: string | null;
      fileId?: string | null;
      sourceId?: string | null;
      readerCapture?: { expectedAccountId: string; requestId?: string };
      physicalPage?: number | null;
      locator?: string | null;
      evidenceKind?: EvidenceKind;
      originalText?: string;
      translationText?: string;
      analysisNote?: string;
    },
  ): Promise<EvidenceCardView>;
  updateEvidence(
    evidenceId: string,
    input: {
      evidenceKind?: EvidenceKind;
      physicalPage?: number | null;
      locator?: string | null;
      originalText?: string;
      translationText?: string;
      analysisNote?: string;
      archived?: boolean;
      revision: number;
    },
  ): Promise<EvidenceCardView>;
  listManuscripts(projectId?: string, signal?: AbortSignal, includeArchived?: boolean): Promise<ManuscriptSummaryView[]>;
  getManuscript(manuscriptId: string, signal?: AbortSignal): Promise<ManuscriptDetailView>;
  createManuscript(
    projectId: string,
    input: {
      title: string;
      manuscriptType?: ManuscriptType;
      citationStyle?: ManuscriptCitationStyle;
      content?: ManuscriptDocumentV1;
    },
  ): Promise<ManuscriptDetailView>;
  updateManuscript(
    manuscriptId: string,
    input: {
      title?: string;
      manuscriptType?: ManuscriptType;
      citationStyle?: ManuscriptCitationStyle;
      content?: ManuscriptDocumentV1;
      archived?: boolean;
      changeSummary?: string;
      createRevisionSnapshot?: boolean;
      expectedAccountId?: string;
      authoredReview?: AuthoredReview;
      revision: number;
    },
  ): Promise<ManuscriptDetailView>;
  listRevisions(manuscriptId: string, signal?: AbortSignal): Promise<ManuscriptRevisionView[]>;
  restoreRevision(manuscriptId: string, targetRevision: number, currentRevision: number): Promise<ManuscriptDetailView>;
  getBibliography(manuscriptId: string, style?: ManuscriptCitationStyle): Promise<ManuscriptBibliographyResponse>;
  listExports(manuscriptId: string, signal?: AbortSignal): Promise<ManuscriptExportReceiptView[]>;
  exportDocx(
    manuscriptId: string,
    options?: { includeBibliography?: boolean; style?: ManuscriptCitationStyle },
  ): Promise<ExportedDocxResult>;
  exportPrintHtml?(
    manuscriptId: string,
    options?: { includeBibliography?: boolean; style?: ManuscriptCitationStyle },
  ): Promise<{ html: string; exportId: string | null }>;
  importDocx(
    projectId: string,
    input: {
      docxBase64: string;
      fallbackTitle?: string;
      title?: string;
      manuscriptType?: ManuscriptType;
      citationStyle?: ManuscriptCitationStyle;
    },
  ): Promise<{ manuscript: ManuscriptDetailView; fidelityReport: DocxImportFidelityReport }>;
}

export function createManuscriptsApi(
  request: ApiRequest,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): ManuscriptsApi {
  const enc = encodeURIComponent;
  const json = createJsonWriter(request);

  return {
    shared: createSharedProjectsApi(request),
    listProjects: (includeArchived = false, signal) =>
      request<{ projects: ResearchProjectSummary[] }>(
        `/api/projects${includeArchived ? "?includeArchived=true" : ""}`,
        signal ? { signal } : {},
      ).then((r) => r.projects),
    createProject: (input) =>
      json<{ project: ResearchProjectSummary }>("/api/projects", "POST", input).then((r) => r.project),
    getProjectDetail: (projectId, signal) =>
      request<ProjectDetailResponse>(`/api/projects/${enc(projectId)}`, { cache: "no-store", ...(signal && { signal }) }),
    updateProject: (projectId, input) =>
      json<{ project: ResearchProjectSummary }>(`/api/projects/${enc(projectId)}`, "PATCH", input).then((r) => r.project),
    addLibrarySource: (projectId, input) =>
      json<{ source: ProjectSourceView }>(`/api/projects/${enc(projectId)}/sources`, "POST", {
        kind: "library_holding",
        ...input,
      }).then((r) => r.source),
    addFilelessSource: (projectId, input) =>
      json<{ source: ProjectSourceView }>(`/api/projects/${enc(projectId)}/sources`, "POST", {
        kind: "fileless_bibliography",
        ...input,
      }).then((r) => r.source),
    archiveSource: (projectId, sourceId) =>
      request<void>(`/api/projects/${enc(projectId)}/sources/${enc(sourceId)}`, { method: "DELETE" }),
    createEvidence: (projectId, input) =>
      json<{ evidence: EvidenceCardView }>(`/api/projects/${enc(projectId)}/evidence`, "POST", input).then(
        (r) => r.evidence,
      ),
    updateEvidence: (evidenceId, input) =>
      json<{ evidence: EvidenceCardView }>(`/api/evidence/${enc(evidenceId)}`, "PATCH", input).then((r) => r.evidence),
    listManuscripts: (projectId, signal, includeArchived = false) =>
      request<{ manuscripts: ManuscriptSummaryView[] }>(
        "/api/manuscripts" + (projectId || includeArchived ? "?" + new URLSearchParams({ ...(projectId && { projectId }), ...(includeArchived && { includeArchived: "true" }) }) : ""),
        signal ? { signal } : {},
      ).then((r) => r.manuscripts),
    getManuscript: (manuscriptId, signal) =>
      request<{ manuscript: ManuscriptDetailView }>(
        `/api/manuscripts/${enc(manuscriptId)}`,
        signal ? { signal } : {},
      ).then((r) => r.manuscript),
    createManuscript: (projectId, input) =>
      json<{ manuscript: ManuscriptDetailView }>(`/api/projects/${enc(projectId)}/manuscripts`, "POST", input).then(
        (r) => r.manuscript,
      ),
    updateManuscript: (manuscriptId, input) =>
      json<{ manuscript: ManuscriptDetailView }>(`/api/manuscripts/${enc(manuscriptId)}`, "PATCH", input).then(
        (r) => r.manuscript,
      ),
    listRevisions: (manuscriptId, signal) =>
      request<{ revisions: ManuscriptRevisionView[] }>(
        `/api/manuscripts/${enc(manuscriptId)}/revisions`,
        signal ? { signal } : {},
      ).then((r) => r.revisions),
    restoreRevision: (manuscriptId, targetRevision, currentRevision) =>
      json<{ manuscript: ManuscriptDetailView }>(
        `/api/manuscripts/${enc(manuscriptId)}/revisions/${targetRevision}/restore`,
        "POST",
        { currentRevision },
      ).then((r) => r.manuscript),
    getBibliography: (manuscriptId, style) =>
      json<ManuscriptBibliographyResponse>(
        `/api/manuscripts/${enc(manuscriptId)}/bibliography`,
        "POST",
        style ? { style } : {},
      ),
    listExports: (manuscriptId, signal) =>
      request<{ exports: ManuscriptExportReceiptView[] }>(
        `/api/manuscripts/${enc(manuscriptId)}/exports`,
        signal ? { signal } : {},
      ).then((r) => r.exports),
    async exportDocx(manuscriptId, options = {}) {
      const response = await fetcher(`/api/manuscripts/${enc(manuscriptId)}/export/docx`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options),
      });
      if (!response.ok) {
        let code = "request_failed";
        try {
          const err = (await response.json()) as { error?: string };
          if (err.error) code = err.error;
        } catch {
          // keep default code
        }
        throw new ApiError(response.status, code);
      }
      const blob = await response.blob();
      const disp = response.headers.get("content-disposition") ?? "";
      const utf8Match = /filename\*=UTF-8''([^;]+)/iu.exec(disp);
      const filename = utf8Match ? decodeURIComponent(utf8Match[1]!) : "manuscript.docx";
      return {
        blob,
        filename,
        exportId: response.headers.get("x-academiccloud-export-id"),
        sha256: response.headers.get("x-academiccloud-export-sha256"),
      };
    },
    async exportPrintHtml(manuscriptId, options = {}) {
      const response = await fetcher(`/api/manuscripts/${enc(manuscriptId)}/export/print-html`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options),
      });
      if (!response.ok) {
        throw new ApiError(response.status, "request_failed");
      }
      return {
        html: await response.text(),
        exportId: response.headers.get("x-academiccloud-export-id"),
      };
    },
    importDocx: (projectId, input) =>
      json<{ manuscript: ManuscriptDetailView; fidelityReport: DocxImportFidelityReport }>(
        `/api/projects/${enc(projectId)}/manuscripts/import-docx`,
        "POST",
        input,
      ),
  };
}
