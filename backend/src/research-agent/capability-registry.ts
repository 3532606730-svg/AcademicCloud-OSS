import type { ToolRegistry } from "./contracts.js";

export type CapabilityDomain =
  | "library_catalogue"
  | "document_coverage_and_identity"
  | "fulltext_search_and_reading"
  | "ocr_cloud_and_local"
  | "collections_and_workspace"
  | "research_projects_and_evidence"
  | "manuscripts_and_export"
  | "external_academic_sources"
  | "admin_auth_and_ops";

export type CapabilityAgentExposure =
  | "exposed_read"
  | "exposed_write"
  | "exposed_propose_commit"
  | "planned_next"
  | "intentionally_excluded";

export type CapabilityApprovalPolicy =
  | "read_only"
  | "user_request"
  | "explicit_human_approval"
  | "human_only_surface";

export interface PlatformCapabilityEntry {
  readonly id: string;
  readonly domain: CapabilityDomain;
  readonly title: string;
  readonly coreService: string;
  readonly httpRoutes: readonly string[];
  readonly agentExposure: CapabilityAgentExposure;
  readonly agentTools: readonly string[];
  readonly approvalPolicy: CapabilityApprovalPolicy;
  readonly rationale: string;
}

/**
 * Single authoritative registry mapping every AcademicCloud business capability
 * to its Core service, HTTP routes, Research Agent tool coverage, and human
 * approval boundary.
 *
 * CI enforces bidirectional parity between this registry and RESEARCH_TOOLS_REGISTRY:
 * any newly added Agent tool MUST be registered here, and every new natural-language-
 * suitable platform feature MUST be evaluated and recorded here before release.
 */
export const ACADEMICCLOUD_CAPABILITY_REGISTRY: readonly PlatformCapabilityEntry[] = Object.freeze([
  {
    id:"cap.workspace.turn_attachment",domain:"collections_and_workspace",title:"Read and search the file attached to this question",
    coreService:"ResearchAgentStore.attachmentForRun",httpRoutes:["POST /api/research-agent/conversations/:id/attachment-parts","POST /api/research-agent/conversations/:id/turns"],
    agentExposure:"exposed_read",agentTools:["read_attached_file"],approvalPolicy:"read_only",
    rationale:"The selected model can read bounded portions of this turn's account-private file until the run ends.",
  },
  {
    id:"cap.workspace.inspect_workstation",domain:"collections_and_workspace",title:"Discover product features and current research tools",
    coreService:"ResearchAgentStore.inRunTransaction",httpRoutes:["POST /api/research-agent/conversations/:id/turns"],
    agentExposure:"exposed_read",agentTools:["inspect_workstation"],approvalPolicy:"read_only",
    rationale:"Use the capability registry and the current scoped tool projection without revealing credentials or private documents.",
  },
  {
    id:"cap.library.cataloguing_details",domain:"library_catalogue",title:"Inspect catalogue suggestions and failed items",
    coreService:"catalogueDetails",httpRoutes:["POST /api/libraries/:libraryId/metadata/cataloguing-details"],
    agentExposure:"exposed_read",agentTools:["read_cataloguing_details"],approvalPolicy:"read_only",
    rationale:"Only the Owner's authorized batch and active selected versions are visible. No metadata edits.",
  },
  // --- 1. Library & Catalogue ---
  {
    id:"cap.library.catalogue_changes",domain:"library_catalogue",title:"Check recorded catalogue changes and undos",
    coreService:"catalogBatchHistory.history",httpRoutes:["GET /api/libraries/:libraryId/catalog-batches/history"],
    agentExposure:"exposed_read",agentTools:["read_catalogue_changes"],approvalPolicy:"read_only",
    rationale:"Only counts from the current account's authorized Library history. No record contents.",
  },
  {
    id:"cap.library.cataloguing_queue",domain:"library_catalogue",title:"Queue whole-Library cataloguing",coreService:"LibraryCataloguingQueue.start",
    httpRoutes:["POST /api/libraries/:libraryId/metadata/cataloguing-queue","POST /api/libraries/:libraryId/metadata/cataloguing-queue/selected"],agentExposure:"exposed_write",agentTools:["start_library_cataloguing"],
    approvalPolicy:"user_request",rationale:"Managers can queue eligible source generations on the existing zero-fee Local Pull worker.",
  },
  {
    id:"cap.library.cataloguing_receipt",domain:"library_catalogue",title:"Library cataloguing submission receipt",coreService:"LibraryCataloguingQueue.status",
    httpRoutes:["GET /api/libraries/:libraryId/metadata/cataloguing-queue/:batchId","POST /api/libraries/:libraryId/metadata/cataloguing-queue/latest"],agentExposure:"exposed_read",agentTools:["read_library_cataloguing_status"],
    approvalPolicy:"read_only",rationale:"Returns the manager's submitted job counts or traversal checkpoint.",
  },
  {
    id: "cap.library.uncatalogued_discovery",
    domain: "library_catalogue",
    title: "Uncatalogued PDF discovery & holding states",
    coreService: "LibraryService.discoverCatalogue",
    httpRoutes: ["GET /api/libraries/:libraryId/catalogue/discover"],
    agentExposure: "exposed_read",
    agentTools: ["discover_uncatalogued_library_pdfs"],
    approvalPolicy: "read_only",
    rationale: "Counts uncatalogued PDFs by default. A request for individual records may disclose bounded titles and source handles only within an explicitly selected Library.",
  },
  {
    id: "cap.library.canonical_metadata_read",
    domain: "library_catalogue",
    title: "Canonical bibliographic metadata & bibliography read",
    coreService: "CanonicalMetadataService.getDetails",
    httpRoutes: ["GET /api/libraries/:libraryId/files/:fileId/metadata"],
    agentExposure: "exposed_read",
    agentTools: ["read_canonical_metadata"],
    approvalPolicy: "read_only",
    rationale: "Records verifiable canonical metadata receipts required before proposing catalogue edits.",
  },
  {
    id: "cap.library.canonical_metadata_write",
    domain: "library_catalogue",
    title: "Canonical bibliographic metadata cataloguing & editing",
    coreService: "CanonicalMetadataService.updateMetadata",
    httpRoutes: ["PUT /api/libraries/:libraryId/files/:fileId/metadata", "POST /api/research-agent/proposals/:id/catalogue-commit"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["propose_catalogue_patch", "commit_confirmed_operation"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Evidence-backed metadata patches require explicit human confirmation and optimistic version check, including single-page desktop OCR catalogue proposals committed directly on Core.",
  },
  {
    id: "cap.library.pdf_processing_states",
    domain: "library_catalogue",
    title: "Library-wide PDF text extraction & shared OCR queue state",
    coreService: "DocumentSearchService.textStates",
    httpRoutes: ["GET /api/libraries/:libraryId/search/text-states", "GET /api/libraries/:libraryId/text-processing"],
    agentExposure: "exposed_read",
    agentTools: ["list_library_pdfs", "read_library_ocr_status"],
    approvalPolicy: "read_only",
    rationale: "Gives exact library-wide counts across text_waiting, text_failed, ocr_waiting, ocr_failed, no_text, ready.",
  },
  {
    id: "cap.library.start_text_processing",
    domain: "ocr_cloud_and_local",
    title: "Process current shared Library PDFs on Local Pull",
    coreService: "LibraryTextProcessing.start",
    httpRoutes: ["POST /api/libraries/:libraryId/text-processing","POST /api/libraries/:libraryId/text-processing/selected"],
    agentExposure: "exposed_write",
    agentTools: ["start_library_ocr"],
    approvalPolicy: "user_request",
    rationale: "A researcher can request a zero-cost run against current shared sources. The receipt follows the existing worker jobs and no paid fallback is invoked.",
  },
  {
    id: "cap.library.version_provenance",
    domain: "library_catalogue",
    title: "Registered PDF version family and source review",
    coreService: "LibraryResourceRelationService.provenance",
    httpRoutes: ["GET /api/libraries/:libraryId/holdings/:fileId/provenance"],
    agentExposure: "exposed_read",
    agentTools: ["read_library_provenance"],
    approvalPolicy: "read_only",
    rationale: "Gives scoped, current version links and separate checksum duplicates for selecting witnesses before reading their text.",
  },
  {
    id: "cap.library.file_upload_and_relations",
    domain: "library_catalogue",
    title: "Binary PDF upload, multipart upload, deletion & holding relations",
    coreService: "DriveService / LibraryService / LibraryResourceRelationService",
    httpRoutes: ["POST /api/drive/uploads*", "DELETE /api/drive/files/:id", "POST /api/libraries/:id/relations"],
    agentExposure: "intentionally_excluded",
    agentTools: [],
    approvalPolicy: "human_only_surface",
    rationale: "Binary file upload requires local OS file selection and browser direct-to-OSS signed upload; destructive deletion stays human-only.",
  },

  // --- 2. Document Coverage & File Identity ---
  {
    id: "cap.coverage.document_text_and_cost",
    domain: "document_coverage_and_identity",
    title: "Per-document text coverage, file checksum identity & Cloud OCR cost estimate",
    coreService: "LocalOcrService.estimateCloudBook + SqliteDocumentTextRepository + DuplicateLookupService",
    httpRoutes: ["GET /api/reader/local-ocr/cloud-engines", "GET /api/reader/local-ocr/book-progress"],
    agentExposure: "exposed_read",
    agentTools: ["inspect_document_text_coverage"],
    approvalPolicy: "read_only",
    rationale: "Supplies authoritative page counts, native/shared/private OCR coverage, file checksums, and upfront DeepSeek Cloud OCR cost before any OCR decision.",
  },
  {
    id: "cap.identity.duplicate_lookup",
    domain: "document_coverage_and_identity",
    title: "Byte-identical duplicate lookup by file checksum",
    coreService: "DuplicateLookupService.lookupDuplicates",
    httpRoutes: ["POST /api/research/duplicates/lookup"],
    agentExposure: "exposed_read",
    agentTools: ["lookup_duplicate_files"],
    approvalPolicy: "read_only",
    rationale: "Prevents misclassifying same-title multi-volume works as duplicates by checking authoritative stored file checksums.",
  },

  {
    id: "cap.agent.tool_discovery", domain: "research_projects_and_evidence", title: "Load authorized research tool signatures",
    coreService: "ResearchToolRegistry", httpRoutes: [], agentExposure: "exposed_read", agentTools: ["load_research_tools"],
    approvalPolicy: "read_only", rationale: "Compatible models discover the same scoped signatures. Confirmed commits remain Core-only.",
  },

  // --- 3. Full-Text Search & Reading ---
  {
    id: "cap.retrieval.fulltext_search",
    domain: "fulltext_search_and_reading",
    title: "Full-text library & private OCR correction search",
    coreService: "DocumentSearchService / ResearchIndexedReader",
    httpRoutes: ["GET /api/libraries/:libraryId/search"],
    agentExposure: "exposed_read",
    agentTools: ["search_indexed_passages"],
    approvalPolicy: "read_only",
    rationale: "Searches full-text index across open collection, named collection, single document, or whole library.",
  },
  {
    id: "cap.retrieval.page_and_selection_reading",
    domain: "fulltext_search_and_reading",
    title: "Indexed page reading, active reader page, selection & receipt revalidation",
    coreService: "SharedReaderTextService / ResearchIndexedReader / ResearchReadEvidence",
    httpRoutes: ["GET /api/libraries/:libraryId/files/:fileId/reader-text"],
    agentExposure: "exposed_read",
    agentTools: ["read_indexed_pages", "read_current_page", "read_current_selection", "revalidate_evidence"],
    approvalPolicy: "read_only",
    rationale: "Provides citation-grade page reads with cryptographic receipt tracking.",
  },

  // --- 4. Unified Cloud & Local OCR ---
  {
    id: "cap.ocr.hybrid_compute_capabilities",
    domain: "ocr_cloud_and_local",
    title: "Inspect local PC compute devices, paid Cloud OCR engines & no-silent-fallback policy",
    coreService: "LocalOcrService.devices / cloudEngines",
    httpRoutes: ["GET /api/reader/local-ocr/devices", "GET /api/reader/local-ocr/cloud-engines"],
    agentExposure: "exposed_read",
    agentTools: ["inspect_compute_capabilities"],
    approvalPolicy: "read_only",
    rationale: "Reports existing account-bound OCR providers and distinguishes paired connectors that return results to Core from managed desktop OCR.",
  },
  {
    id: "cap.ocr.desktop_device_only",
    domain: "ocr_cloud_and_local",
    title: "Recognize scoped PDF pages on the current desktop and keep text on that device",
    coreService: "ResearchAgentOperations.authorizeDesktopOcr / finishDesktopOcr",
    httpRoutes: ["POST /api/research-agent/proposals/:id/desktop-ocr", "POST /api/research-agent/proposals/:id/desktop-ocr-result"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["propose_device_ocr"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Reuses the human approval ledger and verifies the exact current source. Native execution only sends outcome counts to Core.",
  },
  {
    id: "cap.ocr.cloud_book_start",
    domain: "ocr_cloud_and_local",
    title: "Start DeepSeek Official Native Cloud OCR whole-book job",
    coreService: "LocalOcrService.startCloudBook",
    httpRoutes: ["POST /api/reader/local-ocr/books"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["propose_cloud_ocr", "commit_confirmed_operation"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Reuses unified LocalOcrService + DeepSeek Official Native OCR API; displays exact page count, cost estimate, and privacy notice for human confirmation before billing.",
  },
  {
    id: "cap.ocr.book_lifecycle_observe_and_wait",
    domain: "ocr_cloud_and_local",
    title: "Discover OCR jobs, inspect diagnostics & wait for Cloud OCR settlement",
    coreService: "LocalOcrService.books / bookEvents / requestEvents / waitForBookSettlement",
    httpRoutes: ["GET /api/reader/local-ocr/books", "GET /api/reader/local-ocr/books/:id/events", "GET /api/reader/local-ocr/requests/:id/events"],
    agentExposure: "exposed_read",
    agentTools: ["discover_ocr_book_jobs", "discover_ocr_requests", "read_ocr_book_diagnostics", "read_ocr_request_diagnostics", "wait_ocr_book_job"],
    approvalPolicy: "read_only",
    rationale: "Lets the Agent track Cloud and local OCR progress end-to-end inside chat without switching to the Reader.",
  },
  {
    id: "cap.ocr.book_pause_cancel_resume",
    domain: "ocr_cloud_and_local",
    title: "Pause, cancel, and resume Cloud or local OCR book jobs",
    coreService: "LocalOcrService.controlBook",
    httpRoutes: ["POST /api/reader/local-ocr/books/:id/pause", "POST /api/reader/local-ocr/books/:id/cancel", "POST /api/reader/local-ocr/books/:id/resume"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["inspect_ocr_book_resume", "propose_ocr_book_control", "propose_ocr_retry", "commit_confirmed_operation"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Full job lifecycle control (pause, cancel, resume) over both Cloud OCR and paired local device jobs with human approval.",
  },
  {
    id: "cap.ocr.page_retry_local",
    domain: "ocr_cloud_and_local",
    title: "Retry failed single-page local-device OCR task",
    coreService: "LocalOcrService.createRequest (via executeClientPageRetry)",
    httpRoutes: ["POST /api/research-agent/approvals/page-retries/:proposalId/execute"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["inspect_ocr_page_retry", "propose_ocr_page_retry"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Browser renders the single page locally after confirmation and submits directly to Core.",
  },
  {
    id: "cap.ocr.private_results_read_and_correct",
    domain: "ocr_cloud_and_local",
    title: "Read and proofread/correct account-private OCR text",
    coreService: "LocalOcrService.results / result / correct",
    httpRoutes: ["GET /api/reader/local-ocr/results", "PATCH /api/reader/local-ocr/results/:id"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["discover_private_ocr", "read_private_ocr", "propose_ocr_correction", "commit_confirmed_operation"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Enables reading newly OCR'd pages directly for downstream cataloguing/research and submitting human-confirmed OCR corrections.",
  },

  // --- 5. Collections & Workspace ---
  {
    id: "cap.workspace.collections_read",
    domain: "collections_and_workspace",
    title: "List personal research collections & collection holdings",
    coreService: "WorkspaceRepository.listCollections / listCollectionItems",
    httpRoutes: ["GET /api/workspace/collections", "GET /api/workspace/collections/:id/items"],
    agentExposure: "exposed_read",
    agentTools: ["list_research_collections", "list_project_sources"],
    approvalPolicy: "read_only",
    rationale: "Lets the Agent scope queries and workflows to a researcher's named collection.",
  },

  // --- 6. Research Projects, Bibliography & Evidence Cards ---
  {
    id: "cap.research.projects_sources_evidence_read",
    domain: "research_projects_and_evidence",
    title: "Read private research projects, linked/fileless bibliography sources & evidence cards",
    coreService: "ResearchProjectsService.listProjects / getProject / listSources / listEvidence",
    httpRoutes: ["GET /api/research-projects", "GET /api/research-projects/:id/sources", "GET /api/research-projects/:id/evidence"],
    agentExposure: "exposed_read",
    agentTools: ["list_research_projects", "read_research_project_workspace"],
    approvalPolicy: "read_only",
    rationale: "Gives the Agent full visibility into the researcher's private projects, citations, and evidence cards.",
  },
  {
    id: "cap.research.projects_sources_evidence_write",
    domain: "research_projects_and_evidence",
    title: "Link library sources & create structured evidence cards in private research projects",
    coreService: "ResearchProjectsService.addLibrarySource / createEvidence",
    httpRoutes: ["POST /api/research-projects/:id/sources", "POST /api/research-projects/:id/evidence"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["propose_project_source_link", "propose_evidence_card", "commit_confirmed_operation"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Allows the Agent to propose linking verified Library holdings and drafting structured Evidence Cards under ADR-014 isolation with explicit human confirmation.",
  },

  {
    id: "cap.workspace.saved_library_views",
    domain: "collections_and_workspace",
    title: "Save private Library queries and reapply them to currently authorized holdings",
    coreService: "SavedLibraryViews / LibraryService.searchHoldings",
    httpRoutes: ["GET /api/workspace/saved-library-views", "PUT /api/workspace/saved-library-views/:id",
      "PATCH /api/workspace/saved-library-views/:id/archive", "GET /api/workspace/saved-library-views/:id/results"],
    agentExposure: "exposed_read",
    agentTools: ["list_saved_library_views", "run_saved_library_view"],
    approvalPolicy: "read_only",
    rationale: "Exposes account-private saved Library views and revision-bound execution against currently authorized holdings under ADR-014.",
  },
  {
    id: "cap.workspace.research_inbox",
    domain: "collections_and_workspace",
    title: "Inspect private Research Inbox triage items & duplicate-aware upload intake",
    coreService: "ResearchInbox.list",
    httpRoutes: ["GET /api/workspace/research-inbox", "POST /api/workspace/research-inbox", "PATCH /api/workspace/research-inbox/:id"],
    agentExposure: "exposed_read",
    agentTools: ["list_research_inbox"],
    approvalPolicy: "read_only",
    rationale: "Lets the Agent inspect the researcher's own private intake queue while keeping triage mutations and binary upload confirmation human-driven.",
  },
  {
    id: "cap.scholarly.textual_collation_and_chronology",
    domain: "research_projects_and_evidence",
    title: "Deterministic textual witness collation & historical chronology conversion",
    coreService: "ResearchAgentCollation / ResearchAgentChronology (ADR-079)",
    httpRoutes: [],
    agentExposure: "exposed_read",
    agentTools: ["collate_textual_witnesses", "convert_historical_date"],
    approvalPolicy: "read_only",
    rationale: "Pure deterministic witness alignment (Myers SES with Han variant folding) and versioned East/Inner Asian reign-title, 干支, and tabular Hijri conversion.",
  },
  {
    id: "cap.scholarly.citation_formatting",
    domain: "manuscripts_and_export",
    title: "Deterministic CSL scholarly citation formatting for Library holdings",
    coreService: "CitationService.generate",
    httpRoutes: ["POST /api/libraries/:libraryId/holdings/:fileId/citation"],
    agentExposure: "exposed_read",
    agentTools: ["format_scholarly_citation"],
    approvalPolicy: "read_only",
    rationale: "Reuses Core's citeproc-js CitationService (Chicago, 《历史研究》, 《文史哲》, GB/T 7714) with scope and source-version revalidation.",
  },

  // --- 7. Manuscripts & Scholarly Export ---
  {
    id: "cap.manuscripts.read",
    domain: "manuscripts_and_export",
    title: "Read private manuscript content, structure, footnotes & deterministic citation audit",
    coreService: "ManuscriptsService.listManuscripts / getManuscript / ResearchProjectsService.listSources / listEvidence",
    httpRoutes: ["GET /api/research-projects/:projectId/manuscripts", "GET /api/manuscripts/:id"],
    agentExposure: "exposed_read",
    agentTools: ["read_manuscript_content", "audit_manuscript_citations"],
    approvalPolicy: "read_only",
    rationale: "Allows the Agent to inspect drafts, deterministically audit footnote links/source freshness/初引复引, verify claims against library holdings, and propose citations/edits.",
  },
  {
    id: "cap.manuscripts.edit_and_export",
    domain: "manuscripts_and_export",
    title: "Propose source-verified footnotes and local text edits to private manuscripts",
    coreService: "ManuscriptsService.updateManuscript / CitationService / ScholarlyExportService",
    httpRoutes: ["PATCH /api/manuscripts/:id", "POST /api/manuscripts/:id/export/docx", "GET /api/citations/*"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["propose_manuscript_footnote", "propose_manuscript_patch", "commit_confirmed_operation"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Records verified footnotes and exact text edits in the same human approval ledger with revision CAS and revision snapshots.",
  },

  // --- 8. External Academic Sources ---
  {
    id: "cap.external.scholarly_search",
    domain: "external_academic_sources",
    title: "List & search configured external scholarly APIs (Crossref, OpenAlex, etc.)",
    coreService: "ResearchSourcesService.settings / search / readDocument",
    httpRoutes: ["GET /api/research-sources", "POST /api/research-sources/search"],
    agentExposure: "exposed_read",
    agentTools: ["list_external_research_sources", "search_external_research_sources", "read_external_research_document"],
    approvalPolicy: "read_only",
    rationale: "Per-turn webEnabled gate protects licensed article-text windows and archival manifest metadata. Reads require an account-bound search handle and current rights and issue no Library evidence.",
  },
  {
    id:"cap.workspace.named_task_status",domain:"collections_and_workspace",title:"Verify a selected shared assignment",
    coreService:"SharedProjectTasks.status",httpRoutes:["GET /api/shared-projects/:id/tasks/:task/status"],
    agentExposure:"exposed_read",agentTools:["check_named_task_status"],approvalPolicy:"read_only",
    rationale:"Only the selected assignment status and revision follow a fresh check of both participants and the active material.",
  },
  {
    id:"cap.workspace.named_discussion_locator", domain:"collections_and_workspace", title:"Locate a selected named discussion on its PDF page",
    coreService:"SharedPageAnnotations.locate", httpRoutes:["GET /api/shared-projects/:id/annotations/:note/locator"],
    agentExposure:"exposed_read", agentTools:["locate_named_discussion"], approvalPolicy:"read_only",
    rationale:"A user-selected named annotation is checked against both active members, the shared revision, source and page. Only its physical page is model-visible.",
  },
  {
    id: "cap.external.global_databases_and_web",
    domain: "external_academic_sources",
    title: "Global academic database catalog, 721-entry Handbook directory, federated multi-database search & public webpage extraction",
    coreService: "ResearchSourcesService.catalog / federatedSearch / readPublicWebpage + DATABASE_DIRECTORY",
    httpRoutes: [
      "GET /api/research-sources/catalog",
      "POST /api/research-sources/catalog/:key/activate",
      "POST /api/research-sources/federated-search",
      "POST /api/research-sources/web/read",
      "GET /api/directory",
    ],
    agentExposure: "exposed_read",
    agentTools: [
      "list_global_academic_databases",
      "search_database_directory",
      "federated_academic_search",
      "read_public_webpage",
    ],
    approvalPolicy: "read_only",
    rationale: "Unified extensible global academic database registry with DOI/title deduplication, per-source capability matrix, @mozilla/readability webpage reader under PublicSourceEgress, and strict 4-tier provenance separation.",
  },
  {
    id: "cap.retrieval.global_hybrid_search",
    domain: "fulltext_search_and_reading",
    title: "Unified global hybrid search across library, fulltext, notes, evidence, projects, memory, translations & manuscripts",
    coreService: "GlobalHybridSearchService.search",
    httpRoutes: ["POST /api/search/global"],
    agentExposure: "exposed_read",
    agentTools: ["global_hybrid_search"],
    approvalPolicy: "read_only",
    rationale: "Combines strict philological exact matching and historical variant-folded hybrid search across all authorized scholarly entities with direct jump locators.",
  },
  {
    id: "cap.research.project_memory",
    domain: "research_projects_and_evidence",
    title: "Persistent per-project scholarly memory (goals, methods, concepts, judgments, open questions, glossary, style rules)",
    coreService: "ProjectMemoryService.list / create / update / archive",
    httpRoutes: [
      "GET /api/research-projects/:projectId/memory",
      "POST /api/research-projects/:projectId/memory",
      "PATCH /api/research-projects/:projectId/memory/:memoryId",
      "DELETE /api/research-projects/:projectId/memory/:memoryId",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: ["read_project_memory", "save_project_memory_entry"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Maintains cross-session research memory with explicit epistemic status (user_confirmed/hypothesis/ai_inferred) and reversible ChangeHistory undo.",
  },
  {
    id: "cap.research.bibliography_import",
    domain: "research_projects_and_evidence",
    title: "Import bibliographies (BibTeX/RIS/CSL-JSON/DOI/ISBN/browser capture) into projects",
    coreService: "autoParseBibliographyText / resolveIdentifierToBibliography / ResearchProjectsService.addFilelessSource",
    httpRoutes: ["POST /api/research/bibliography/import", "POST /api/research/browser-capture"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["import_bibliography_records"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Allows both direct workstation import, browser clipper intake, and human-confirmed Agent batch bibliography import with deduplication.",
  },
  {
    id: "cap.reader.page_mapping_and_translations",
    domain: "fulltext_search_and_reading",
    title: "Physical-to-printed/citation page mappings & independent bilingual academic translations",
    coreService: "ReaderScholarlyService.listPageMappings / createPageMapping / listTranslations / saveTranslation / updateTranslation",
    httpRoutes: [
      "GET /api/reader/page-mappings",
      "POST /api/reader/page-mappings",
      "GET /api/reader/page-mappings/resolve",
      "GET /api/reader/translations",
      "POST /api/reader/translations",
      "PATCH /api/reader/translations/:id",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: [
      "read_document_page_mappings",
      "save_document_page_mapping",
      "read_document_translations",
      "save_document_translation",
      "revise_document_translation",
    ],
    approvalPolicy: "explicit_human_approval",
    rationale: "Stores page mappings and bilingual translations independently without ever overwriting original PDFs or raw OCR, with reversible ChangeHistory receipts.",
  },
  {
    id: "cap.scholarly.history_graph_and_alignment",
    domain: "research_projects_and_evidence",
    title: "Historical parallel text alignment, text transmission analysis, prosopography/entity graph & timeline",
    coreService: "HistoryToolsService + alignParallelTexts + analyzeTextTransmission",
    httpRoutes: [
      "POST /api/history/align-parallel",
      "POST /api/history/text-transmission",
      "GET /api/research-projects/:projectId/history-graph",
      "POST /api/research-projects/:projectId/history-entities",
      "POST /api/research-projects/:projectId/history-relations",
      "POST /api/research-projects/:projectId/timeline-events",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: [
      "align_parallel_texts",
      "analyze_text_transmission",
      "read_project_history_graph",
      "record_history_entity",
      "record_history_relation",
      "record_timeline_event",
    ],
    approvalPolicy: "explicit_human_approval",
    rationale: "Enables Agent-operated historical prosopography, timelines, parallel alignment, and text-reuse analysis with strict separation of algorithmic clues from confirmed judgments.",
  },
  {
    id: "cap.manuscripts.review_and_evidence_impact",
    domain: "manuscripts_and_export",
    title: "Manuscript margin comments, tracked changes, revision diffs & evidence stance/source-impact alerts",
    coreService: "WritingReviewService",
    httpRoutes: [
      "GET /api/manuscripts/:id/comments",
      "POST /api/manuscripts/:id/comments",
      "GET /api/manuscripts/:id/track-changes",
      "POST /api/manuscripts/:id/track-changes",
      "GET /api/manuscripts/:id/revisions/diff",
      "PATCH /api/research-projects/:projectId/evidence/:evidenceId/stance",
      "GET /api/research-projects/:projectId/evidence-impact",
    ],
    agentExposure: "exposed_read",
    agentTools: ["read_manuscript_review_state", "detect_evidence_impact"],
    approvalPolicy: "read_only",
    rationale: "Gives the Agent complete visibility into review comments, pending tracked edits, revision diffs, evidence conflicts, and impacted manuscript citations.",
  },
  {
    id: "cap.workspace.global_change_history_and_undo",
    domain: "collections_and_workspace",
    title: "Global Change History audit log & reversible undo across human and AI edits",
    coreService: "ChangeHistoryService.list / undo",
    httpRoutes: ["GET /api/history/changes", "POST /api/history/changes/:id/undo"],
    agentExposure: "exposed_propose_commit",
    agentTools: ["list_change_history", "undo_change_history_entry"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Provides unified before/after diff inspection and server-authorized undo across reversible workspace and scholarly mutations.",
  },
  {
    id: "cap.external.academic_subscriptions",
    domain: "external_academic_sources",
    title: "Academic subscriptions (scholars, keywords, journals, RSS/Atom, database queries) with zero-surprise budget cap",
    coreService: "AcademicSubscriptionsService",
    httpRoutes: [
      "GET /api/subscriptions",
      "POST /api/subscriptions",
      "PATCH /api/subscriptions/:id/active",
      "POST /api/subscriptions/:id/check",
      "GET /api/subscriptions/items",
      "POST /api/subscriptions/items/:itemId/triage",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: ["list_academic_subscriptions", "create_academic_subscription", "triage_subscription_item"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Lets scholars and the Agent monitor new literature via official APIs and RSS/Atom with $0 default LLM spend and one-click triage into projects.",
  },
  {
    id: "cap.workspace.unified_task_center",
    domain: "collections_and_workspace",
    title: "Unified Task Center aggregating Agent runs, OCR book jobs, resumable checkpoints & spend",
    coreService: "TaskCenterService.snapshot / createCheckpoint / controlCheckpoint",
    httpRoutes: ["GET /api/task-center", "POST /api/task-center/checkpoints", "POST /api/task-center/checkpoints/:id/control"],
    agentExposure: "exposed_read",
    agentTools: ["inspect_task_center"],
    approvalPolicy: "read_only",
    rationale: "Provides real-time visibility into active, paused, pending-approval, and failed long-running research jobs across sessions.",
  },

  {
    id: "cap.scholarly.glossary_and_knowledge_graph",
    domain: "research_projects_and_evidence",
    title: "Personal scholarly glossary, bi-directional links, knowledge graph, citation network & recommendations",
    coreService: "ScholarlyKnowledgeService",
    httpRoutes: [
      "GET /api/scholarly/glossary", "POST /api/scholarly/glossary",
      "POST /api/scholarly/links", "GET /api/scholarly/backlinks", "GET /api/scholarly/knowledge-graph",
      "GET /api/research-projects/:projectId/citation-network", "GET /api/research-projects/:projectId/recommendations",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: [
      "list_glossary_terms", "save_glossary_term",
      "read_knowledge_graph", "create_scholarly_link",
      "build_citation_network", "recommend_literature",
    ],
    approvalPolicy: "explicit_human_approval",
    rationale: "Provides variant-aware glossary lookup, cross-entity knowledge graphs, local citation historiography, and zero-hallucination semantic recommendations.",
  },
  {
    id: "cap.scholarly.classical_tei_and_corpus",
    domain: "fulltext_search_and_reading",
    title: "Classical text transcription, punctuation, collation apparatus, TEI P5 XML & parallel academic corpus",
    coreService: "ClassicalTeiService",
    httpRoutes: [
      "GET /api/scholarly/transcriptions", "POST /api/scholarly/transcriptions",
      "POST /api/scholarly/transcriptions/import-tei", "POST /api/scholarly/corpus/search",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: ["read_classical_transcriptions", "save_classical_transcription", "search_academic_corpus"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Supports ancient book transcription, punctuation, apparatus criticus, TEI P5 XML interchange, and multilingual parallel corpus retrieval.",
  },
  {
    id: "cap.scholarly.arguments_integrity_and_publication",
    domain: "manuscripts_and_export",
    title: "Argument & counter-evidence matrix, deterministic academic integrity audit, digital publication & deliverable bundles",
    coreService: "ScholarlyPublicationService",
    httpRoutes: [
      "GET /api/research-projects/:projectId/arguments", "POST /api/research-projects/:projectId/arguments",
      "GET /api/research-projects/:projectId/integrity-check",
      "GET /api/research-projects/:projectId/digital-publication",
      "POST /api/research-projects/:projectId/deliverable-bundle",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: ["list_argument_claims", "save_argument_claim", "run_academic_integrity_check"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Tracks claims against supporting and counter evidence, audits quotation/footnote integrity deterministically, and produces reproducible scholarly bundles.",
  },
  {
    id: "cap.agent.skills_mcp_and_deep_research",
    domain: "research_projects_and_evidence",
    title: "Research skills, MCP integrations and saved search history",
    coreService: "SkillsAndMcpService / DeepResearchService",
    httpRoutes: [
      "GET /api/research-agent/skills", "POST /api/research-agent/skills",
      "GET /api/research-agent/mcp-servers", "POST /api/research-agent/mcp-servers/:id/discover", "POST /api/research-agent/mcp-servers/:id/call",
      "GET /api/research-agent/deep-research", "POST /api/research-agent/deep-research",
    ],
    agentExposure: "exposed_read",
    agentTools: ["list_research_skills", "list_deep_research_runs", "investigate_sources"],
    approvalPolicy: "read_only",
    rationale: "Exposes reusable scholarly skills and revalidated source locators while keeping MCP server registration and tool execution strictly gated by human policy.",
  },
  {
    id: "cap.agent.start_deep_research", domain: "research_projects_and_evidence",
    title: "Start and retain a private search", coreService: "DeepResearchService.enqueueApproved",
    httpRoutes: ["POST /api/research-agent/deep-research"], agentExposure: "exposed_propose_commit",
    agentTools: ["start_deep_research", "commit_confirmed_operation"], approvalPolicy: "explicit_human_approval",
    rationale: "The confirmed operation records a single private task. External research also requires the run’s web scope.",
  },
  {
    id: "cap.collab.shared_manuscript_editions",
    domain: "manuscripts_and_export",
    title: "Explicit whole-manuscript collaborative editing, revision history, contribution ledger & inline suggestions",
    coreService: "SharedManuscriptsService",
    httpRoutes: [
      "GET /api/shared-projects/:id/manuscripts", "POST /api/shared-projects/:id/manuscripts",
      "POST /api/shared-projects/:id/manuscripts/:edition/save",
      "GET /api/shared-projects/:id/manuscripts/:edition/revisions",
      "POST /api/shared-projects/:id/manuscripts/:edition/restore",
      "POST /api/shared-projects/:id/manuscripts/:edition/suggestions",
      "POST /api/shared-projects/:id/manuscripts/:edition/suggestions/:suggestion/resolve",
      "GET /api/shared-manuscripts", "GET /api/shared-manuscripts/:edition",
      "GET /api/shared-manuscripts/:edition/suggestions", "POST /api/shared-manuscripts/:edition/suggestions",
      "POST /api/shared-manuscripts/:edition/suggestions/:suggestion/resolve",
    ],
    agentExposure: "exposed_propose_commit",
    agentTools: ["read_shared_manuscript_edition", "propose_shared_review", "decide_shared_review", "propose_shared_manuscript_patch"],
    approvalPolicy: "explicit_human_approval",
    rationale: "Read direct and project editions with active membership. Each attributed comment, reply, edit suggestion, decision or editor patch requires a separate approval and a current grant.",
  },

  // --- 9. Administration, Credentials, Auth & Infrastructure Ops ---
  {
    id: "cap.admin.auth_credentials_ops",
    domain: "admin_auth_and_ops",
    title: "Account auth, API key vault, AI budgets, invites, backups & system ops",
    coreService: "AuthService / ModelProviderRegistryService / AiGatewayService / AccountAdministrationService / SystemStatusService",
    httpRoutes: ["/api/auth/*", "/api/ai/providers*", "/api/ai/gateway*", "/api/accounts/*", "/api/ops/*"],
    agentExposure: "intentionally_excluded",
    agentTools: [],
    approvalPolicy: "human_only_surface",
    rationale: "Security boundary: the Agent must never read/modify API credentials, budget caps, auth sessions, or operator infrastructure settings.",
  },
]);

export interface CapabilityAuditReport {
  readonly registryVersion: string;
  readonly registeredToolCount: number;
  readonly unregisteredTools: readonly string[];
  readonly missingDeclaredTools: readonly string[];
  readonly ok: boolean;
}

/**
 * Verifies bidirectional parity between a live ResearchToolRegistry and
 * ACADEMICCLOUD_CAPABILITY_REGISTRY. Optional tool groups (external sources,
 * manuscripts) can be passed via `optionalTools` when testing minimal cores.
 */
export function auditResearchToolRegistry(
  registry: ToolRegistry,
  options: { optionalTools?: ReadonlySet<string> } = {},
): CapabilityAuditReport {
  const registered = new Set(registry.tools.map((tool) => tool.name));
  const declared = new Set<string>();
  for (const entry of ACADEMICCLOUD_CAPABILITY_REGISTRY) {
    for (const toolName of entry.agentTools) {
      declared.add(toolName);
    }
  }
  const optional = options.optionalTools ?? new Set<string>();
  const unregisteredTools = [...registered].filter((name) => !declared.has(name)).sort();
  const missingDeclaredTools = [...declared].filter((name) => !registered.has(name) && !optional.has(name)).sort();

  return {
    registryVersion: registry.version,
    registeredToolCount: registered.size,
    unregisteredTools,
    missingDeclaredTools,
    ok: unregisteredTools.length === 0 && missingDeclaredTools.length === 0,
  };
}
