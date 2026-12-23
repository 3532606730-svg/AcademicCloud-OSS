import { createHash, randomUUID } from "node:crypto";
import { buildZipArchive, exportManuscriptToDocx, exportManuscriptToPrintHtml } from "@academiccloud/compute-contracts/manuscript-export";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { DEFAULT_MANUSCRIPT_PAGE_SETTINGS, type ManuscriptFootnoteRun } from "../contracts/manuscripts.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import { matchesCollectionImage, matchesImageCitation, type CollectionImage } from "../directory/collection-image.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { manuscriptMarkdown, publicationDocument } from "./publication-manuscript.js";

export type ArgumentClaimKind = "thesis" | "sub_claim" | "hypothesis" | "historiographical_critique";
export type ArgumentClaimStatus = "draft" | "supported" | "contested" | "revised";

export interface ArgumentClaimRecord {
  readonly id: string;
  readonly projectId: string;
  readonly manuscriptId: string | null;
  readonly claimText: string;
  readonly claimKind: ArgumentClaimKind;
  readonly status: ArgumentClaimStatus;
  readonly supportingEvidenceIds: readonly string[];
  readonly counterEvidenceIds: readonly string[];
  readonly rebuttalNotes: string;
  readonly confidenceNote: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IntegrityFinding {
  readonly code: string;
  readonly severity: "error" | "warning" | "info";
  readonly area: "quotation" | "footnote" | "evidence_conflict" | "argument" | "bibliography";
  readonly targetId: string;
  readonly message: string;
  readonly suggestion: string;
}

export interface AcademicIntegrityReport {
  readonly projectId: string;
  readonly manuscriptId: string | null;
  readonly checkedAt: string;
  readonly score: number;
  readonly summary: { errors: number; warnings: number; infos: number; verifiedFootnotes: number; totalFootnotes: number };
  readonly findings: readonly IntegrityFinding[];
  readonly disclosure: string;
}

const CLAIM_KINDS = new Set<ArgumentClaimKind>(["thesis", "sub_claim", "hypothesis", "historiographical_critique"]);
const CLAIM_STATUSES = new Set<ArgumentClaimStatus>(["draft", "supported", "contested", "revised"]);

function safeJson<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

type HoldingReference = { library_id: string | null; file_id: string | null; source_id: string | null };
type Evidence = HoldingReference & { id: string; project_source_id: string | null; physical_page: number | null; stance: string; locator: string | null; collection_image_json: string | null };
type ProjectSource = HoldingReference & { id: string; kind: string; bibliography_json: string | null };
type HoldingStatus = "current" | "unavailable" | "source_changed" | "fileless";

function checkNote(note: ManuscriptFootnoteRun, evidence: Map<string, Evidence>, sources: Map<string, ProjectSource>,
  resolve: (library: string, file: string, version: string) => HoldingStatus) {
  const link = note.sourceLink;
  if (!link) return "unbound";
  const card = link.evidenceCardId ? evidence.get(link.evidenceCardId) : undefined;
  if (link.evidenceCardId && !card) return "missing_evidence";
  if (card && ((link.projectSourceId && card.project_source_id !== link.projectSourceId) ||
    (card.physical_page && link.physicalPage && card.physical_page !== link.physicalPage))) return "binding_mismatch";
  const projectSourceId = link.projectSourceId ?? card?.project_source_id;
  const source = projectSourceId ? sources.get(projectSourceId) : undefined;
  if (projectSourceId && !source) return "missing_source";
  const refs: HoldingReference[] = [
    { library_id: link.libraryId, file_id: link.fileId, source_id: link.sourceId }, ...(card ? [card] : []), ...(source ? [source] : []),
  ];
  const libraries = new Set(refs.map(r => r.library_id).filter((id): id is string => !!id));
  const files = new Set(refs.map(r => r.file_id).filter((id): id is string => !!id));
  const versions = new Set(refs.map(r => r.source_id).filter((id): id is string => !!id));
  if (libraries.size > 1 || files.size > 1 || (source?.kind === "fileless_bibliography" && (libraries.size || files.size || versions.size))) return "binding_mismatch";
  if (card?.collection_image_json) {
    const record = safeJson<{ url?: string }>(source?.bibliography_json ?? "", {})?.url ?? null;
    if (source?.kind !== "fileless_bibliography" || !matchesImageCitation(link, card.project_source_id, card.locator) ||
      !matchesCollectionImage(JSON.parse(card.collection_image_json), record, card.locator)) return "binding_mismatch";
    return card.stance === "unverified" ? "unverified_evidence" : "external_image";
  }
  const [library] = libraries, [file] = files;
  if (!library || !file || !versions.size) return "unbound";
  for (const version of versions) {
    const status = resolve(library, file, version);
    if (status !== "current") return status === "source_changed" ? "source_changed" : "missing_holding";
  }
  return card?.stance === "unverified" ? "unverified_evidence" : "verified";
}

export class ScholarlyPublicationService {
  constructor(private readonly database: SqliteDatabase, private readonly projects?: Pick<ResearchProjectsService, "resolveHolding" | "projectEvidenceText">) {}

  private activeActor(accountId: string): AuthenticatedAccount {
    const actor = this.database.prepare<[string], AuthenticatedAccount>(
      "SELECT id, login_name AS loginName, role FROM accounts WHERE id=? AND state='active' AND archived_at IS NULL",
    ).get(accountId);
    if (!actor) throw new Error("not_found");
    return actor;
  }

  private assertProject(accountId: string, projectId: string): { id: string; title: string; description: string; research_question: string } {
    const row = this.database.prepare<[string, string], { id: string; title: string; description: string; research_question: string }>(
      "SELECT id, title, description, research_question FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'",
    ).get(projectId, accountId);
    if (!row) throw new Error("not_found");
    return row;
  }

  private assertEvidenceIds(accountId: string, projectId: string, ids: readonly string[]): string[] {
    const clean = [...new Set(ids.map((s) => s.trim()).filter(Boolean))].slice(0, 60);
    for (const eid of clean) {
      const ok = this.database.prepare<[string, string, string], { id: string }>(
        "SELECT id FROM research_project_evidence WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL",
      ).get(eid, projectId, accountId);
      if (!ok) throw new Error("not_found");
    }
    return clean;
  }

  private mapClaim(r: Record<string, unknown>): ArgumentClaimRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      manuscriptId: r.manuscript_id ? String(r.manuscript_id) : null,
      claimText: String(r.claim_text),
      claimKind: String(r.claim_kind) as ArgumentClaimKind,
      status: String(r.status) as ArgumentClaimStatus,
      supportingEvidenceIds: safeJson<string[]>(String(r.supporting_evidence_ids_json), []),
      counterEvidenceIds: safeJson<string[]>(String(r.counter_evidence_ids_json), []),
      rebuttalNotes: String(r.rebuttal_notes),
      confidenceNote: String(r.confidence_note),
      revision: Number(r.revision),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // --- 1. Argument & Counter-Evidence Matrix ---
  listArguments(accountId: string, projectId: string): {
    claims: ArgumentClaimRecord[];
    summary: { total: number; supported: number; contested: number; needsEvidence: number; unaddressedCounters: number };
  } {
    this.assertProject(accountId, projectId);
    const claims = this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM argument_claims WHERE account_id = ? AND project_id = ? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 200",
    ).all(accountId, projectId).map((r) => this.mapClaim(r));
    return {
      claims,
      summary: {
        total: claims.length,
        supported: claims.filter((c) => c.status === "supported").length,
        contested: claims.filter((c) => c.status === "contested" || c.counterEvidenceIds.length > 0).length,
        needsEvidence: claims.filter((c) => c.supportingEvidenceIds.length === 0).length,
        unaddressedCounters: claims.filter((c) => c.counterEvidenceIds.length > 0 && !c.rebuttalNotes.trim()).length,
      },
    };
  }

  createArgument(accountId: string, projectId: string, input: {
    manuscriptId?: string | null; claimText: string; claimKind?: ArgumentClaimKind; status?: ArgumentClaimStatus;
    supportingEvidenceIds?: string[]; counterEvidenceIds?: string[]; rebuttalNotes?: string; confidenceNote?: string;
  }): ArgumentClaimRecord {
    this.assertProject(accountId, projectId);
    const claimText = input.claimText?.trim();
    if (!claimText || claimText.length > 4000) throw new Error("invalid_input");
    const claimKind = input.claimKind ?? "sub_claim";
    const status = input.status ?? "draft";
    if (!CLAIM_KINDS.has(claimKind) || !CLAIM_STATUSES.has(status)) throw new Error("invalid_input");
    if (input.manuscriptId) {
      const ms = this.database.prepare<[string, string, string], { id: string }>(
        "SELECT id FROM research_manuscripts WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL",
      ).get(input.manuscriptId, projectId, accountId);
      if (!ms) throw new Error("not_found");
    }
    const supporting = this.assertEvidenceIds(accountId, projectId, input.supportingEvidenceIds ?? []);
    const counter = this.assertEvidenceIds(accountId, projectId, input.counterEvidenceIds ?? []);
    const id = `arg_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO argument_claims
        (id, account_id, project_id, manuscript_id, claim_text, claim_kind, status, supporting_evidence_ids_json, counter_evidence_ids_json, rebuttal_notes, confidence_note, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, accountId, projectId, input.manuscriptId ?? null, claimText, claimKind, status,
      JSON.stringify(supporting), JSON.stringify(counter),
      (input.rebuttalNotes ?? "").trim().slice(0, 8000), (input.confidenceNote ?? "").trim().slice(0, 2000), now, now);
    const row = this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM argument_claims WHERE id = ? AND account_id = ?",
    ).get(id, accountId)!;
    return this.mapClaim(row);
  }

  updateArgument(accountId: string, projectId: string, id: string, input: {
    claimText?: string; claimKind?: ArgumentClaimKind; status?: ArgumentClaimStatus;
    supportingEvidenceIds?: string[]; counterEvidenceIds?: string[]; rebuttalNotes?: string; confidenceNote?: string; revision: number;
  }): ArgumentClaimRecord {
    const existing = this.database.prepare<[string, string, string], Record<string, unknown>>(
      "SELECT * FROM argument_claims WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL",
    ).get(id, projectId, accountId);
    if (!existing) throw new Error("not_found");
    if (Number(existing.revision) !== input.revision) throw new Error("concurrent_change");
    const claimText = input.claimText !== undefined ? input.claimText.trim() : String(existing.claim_text);
    if (!claimText || claimText.length > 4000) throw new Error("invalid_input");
    const claimKind = input.claimKind ?? (String(existing.claim_kind) as ArgumentClaimKind);
    const status = input.status ?? (String(existing.status) as ArgumentClaimStatus);
    if (!CLAIM_KINDS.has(claimKind) || !CLAIM_STATUSES.has(status)) throw new Error("invalid_input");
    const supporting = input.supportingEvidenceIds ? this.assertEvidenceIds(accountId, projectId, input.supportingEvidenceIds) : safeJson<string[]>(String(existing.supporting_evidence_ids_json), []);
    const counter = input.counterEvidenceIds ? this.assertEvidenceIds(accountId, projectId, input.counterEvidenceIds) : safeJson<string[]>(String(existing.counter_evidence_ids_json), []);
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE argument_claims SET claim_text = ?, claim_kind = ?, status = ?, supporting_evidence_ids_json = ?, counter_evidence_ids_json = ?,
        rebuttal_notes = ?, confidence_note = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND account_id = ? AND revision = ?
    `).run(claimText, claimKind, status, JSON.stringify(supporting), JSON.stringify(counter),
      input.rebuttalNotes !== undefined ? input.rebuttalNotes.trim().slice(0, 8000) : String(existing.rebuttal_notes),
      input.confidenceNote !== undefined ? input.confidenceNote.trim().slice(0, 2000) : String(existing.confidence_note),
      now, id, accountId, input.revision);
    return this.mapClaim(this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM argument_claims WHERE id = ? AND account_id = ?",
    ).get(id, accountId)!);
  }

  archiveArgument(accountId: string, projectId: string, id: string): void {
    const now = new Date().toISOString();
    const res = this.database.prepare(
      "UPDATE argument_claims SET archived_at = ?, updated_at = ? WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL",
    ).run(now, now, id, projectId, accountId);
    if (res.changes === 0) throw new Error("not_found");
  }

  // --- 2. Academic Integrity Check ---
  runAcademicIntegrityCheck(accountId: string, projectId: string, manuscriptId?: string | null): AcademicIntegrityReport {
    this.assertProject(accountId, projectId);
    const findings: IntegrityFinding[] = [];
    let verifiedFootnotes = 0;
    let totalFootnotes = 0;

    const evidenceRows = this.database.prepare<[string, string], Evidence>(
      "SELECT id, stance, project_source_id, library_id, file_id, source_id, physical_page, locator, collection_image_json FROM research_project_evidence WHERE account_id = ? AND project_id = ? AND archived_at IS NULL",
    ).all(accountId, projectId);
    const evidenceMap = new Map(evidenceRows.map((e) => [e.id, e]));
    const { claims } = this.listArguments(accountId, projectId);
    const unanswered = new Set(claims.filter(claim => !claim.rebuttalNotes.trim()).flatMap(claim => claim.counterEvidenceIds));

    for (const ev of evidenceRows) {
      if ((ev.stance === "refuting" && unanswered.has(ev.id)) || ev.stance === "unverified") {
        findings.push({
          code: ev.stance === "refuting" ? "evidence_refuting_unresolved" : "evidence_unverified",
          severity: "warning",
          area: "evidence_conflict",
          targetId: ev.id,
          message: ev.stance === "refuting" ? `证据卡 ${ev.locator || ev.id} 是反证，请看文稿里是否已经回应` : `证据卡 ${ev.locator || ev.id} 还没有核对过原文`,
          suggestion: "核对原文的页码或影像幅次，再更新这张证据卡，或在论点里写明回应。",
        });
      }
    }

    for (const c of claims) {
      if (c.supportingEvidenceIds.length === 0) {
        findings.push({
          code: "argument_missing_support",
          severity: "warning",
          area: "argument",
          targetId: c.id,
          message: `论点「${c.claimText.slice(0, 40)}」还没有证据卡支持`,
          suggestion: "关联一张核对过的证据卡，或把它改成待验证的假说。",
        });
      }
      if (c.counterEvidenceIds.length > 0 && !c.rebuttalNotes.trim()) {
        findings.push({
          code: "argument_unaddressed_counter",
          severity: "error",
          area: "argument",
          targetId: c.id,
          message: `论点「${c.claimText.slice(0, 40)}」有 ${c.counterEvidenceIds.length} 条反证还没有回应`,
          suggestion: "看过反证后写明回应，或收窄论点的范围。",
        });
      }
    }

    const sources = this.database.prepare<[string, string], ProjectSource>(
      "SELECT id, kind, library_id, file_id, source_id, bibliography_json FROM research_project_sources WHERE account_id = ? AND project_id = ? AND archived_at IS NULL",
    ).all(accountId, projectId);
    for (const s of sources) {
      if (s.kind === "fileless_bibliography" && s.bibliography_json) {
        const bib = safeJson<Record<string, unknown>>(s.bibliography_json, {});
        if (!bib.title || (!bib.author && !(Array.isArray(bib.authors) && bib.authors.some(name => typeof name === "string" && name.trim())))) {
          findings.push({
            code: "bibliography_incomplete",
            severity: "info",
            area: "bibliography",
            targetId: s.id,
            message: `书目「${String(bib.title ?? s.id)}」缺少作者或题名`,
            suggestion: "补全作者、出版者和年份，生成的引文才完整。",
          });
        }
      }
    }

    const sourceMap = new Map(sources.map(source => [source.id, source]));
    const actor = this.activeActor(accountId);
    const resolutions = new Map<string, HoldingStatus>();
    const resolve = (library: string, file: string, version: string): HoldingStatus => {
      const key = JSON.stringify([library, file, version]), cached = resolutions.get(key);
      if (cached) return cached;
      const result = this.projects?.resolveHolding(actor, library, file, version, true).status ?? "unavailable";
      resolutions.set(key, result);
      return result;
    };
    const manuscripts = this.database.prepare<[string, string, string | null, string | null], { id: string }>(
      "SELECT id FROM research_manuscripts WHERE project_id=? AND account_id=? AND archived_at IS NULL AND (? IS NULL OR id=?) ORDER BY id",
    ).all(projectId, accountId, manuscriptId ?? null, manuscriptId ?? null);
    if (manuscriptId && !manuscripts.length) throw new Error("not_found");
    const read = this.database.prepare<[string, string, string], { id: string; title: string; content_json: string }>(
      "SELECT id,title,content_json FROM research_manuscripts WHERE id=? AND project_id=? AND account_id=? AND archived_at IS NULL");
    for (const { id } of manuscripts) {
      const ms = read.get(id, projectId, accountId);
      if (!ms) throw new Error("concurrent_change");
      const doc = publicationDocument(ms.content_json);
      let unbound = 0, number = 0;
      for (const block of doc.blocks) {
        const groups = "children" in block ? [block.children] : block.type === "list" ? block.items :
          block.type === "table" ? block.rows.flat().map(cell => typeof cell === "string" ? [{type:"text" as const, text:cell}] : cell) : [];
        for (const group of groups) {
          const text = group.map(n => n.type === "text" ? n.text : "").join("");
          const notes = group.filter(n => n.type === "footnote");
          if (/[“「『"][^”」』"]{6,}[”」』"]/.test(text) && notes.length === 0) {
            findings.push({ code: "uncited_direct_quotation", severity: "warning", area: "quotation", targetId: ms.id + ":" + block.id,
              message: `《${ms.title}》有一段引语没有脚注`, suggestion: "核对出处并补上脚注。" });
          }
          for (const note of notes) {
            if (note.referenceTo) continue;
            totalFootnotes++;
            number++;
            const status = checkNote(note, evidenceMap, sourceMap, resolve);
            if (status === "verified") { verifiedFootnotes++; continue; }
            if (status === "external_image") continue;
            if (status === "unbound") { unbound++; continue; }
            const descriptions = { missing_evidence: "引用的证据卡已归档或读不到", missing_source: "引用的来源已从课题移除或读不到",
              binding_mismatch: "与它关联的证据卡、页码或来源对不上", source_changed: "引用的文献已经换过版本",
              missing_holding: "引用的馆藏文献现在打不开，可能已移出资料库，也可能只是离线时没有下载", unverified_evidence: "引用的证据卡还没有核对过原文" };
            findings.push({ code: "footnote_" + status, severity: status === "unverified_evidence" ? "warning" : "error",
              area: "footnote", targetId: ms.id + ":" + note.id, message: `《${ms.title}》脚注 ${number}：${descriptions[status]}`, suggestion: "核对所引版本、页码或影像幅次，再重新关联。" });
          }
        }
      }
      if (unbound) findings.push({ code: "footnotes_without_verified_binding", severity: "info", area: "footnote", targetId: ms.id,
        message: `《${ms.title}》有 ${unbound} 条脚注没有关联到馆藏原件，无法自动核对`, suggestion: "要自动核对的脚注，可以从原文页选中文字后点「引用到文稿」，或从证据卡插入。" });
    }


    const errors = findings.filter((f) => f.severity === "error").length;
    const warnings = findings.filter((f) => f.severity === "warning").length;
    const infos = findings.filter((f) => f.severity === "info").length;
    const score = Math.max(0, Math.min(100, 100 - errors * 15 - warnings * 5 - infos * 2));
    return {
      projectId,
      manuscriptId: manuscriptId ?? null,
      checkedAt: new Date().toISOString(),
      score,
      summary: { errors, warnings, infos, verifiedFootnotes, totalFootnotes },
      findings,
      disclosure: "「已核到原件」指脚注关联的馆藏版本能打开，而且没有变过。外部馆藏影像只核对来源和幅次；影像内容、纯文字脚注和单独的书目记录需要人工核对。这里不逐字比对原文，也不查重。",
    };
  }

  // --- 3. Digital Scholarly Publication (HTML5 + Markdown) & Research Deliverable Bundle (.zip) ---
  buildDigitalPublication(accountId: string, projectId: string, manuscriptId?: string | null): {
    title: string; html: string; markdown: string; sha256: string;
  } {
    const project = this.assertProject(accountId, projectId);
    const ms = manuscriptId
      ? this.database.prepare<[string, string, string], { id: string; title: string; content_json: string }>(
          "SELECT id, title, content_json FROM research_manuscripts WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL",
        ).get(manuscriptId, projectId, accountId)
      : this.database.prepare<[string, string], { id: string; title: string; content_json: string }>(
          "SELECT id, title, content_json FROM research_manuscripts WHERE project_id = ? AND account_id = ? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 1",
        ).get(projectId, accountId);
    const title = ms?.title ?? project.title;
    if (manuscriptId && !ms) throw new Error("not_found");
    const document = ms ? publicationDocument(ms.content_json) : { schemaVersion: 1 as const, pageSettings: DEFAULT_MANUSCRIPT_PAGE_SETTINGS, blocks: [] };
    const html = exportManuscriptToPrintHtml({ title, document }).replace("</head>",
      () => '<meta name="DC.relation" content="' + escapeHtml(project.title) + '"/>\n</head>');
    const markdown = manuscriptMarkdown(title, document);
    const sha256 = createHash("sha256").update(html).digest("hex");
    return { title, html, markdown, sha256 };
  }

  buildDeliverableBundle(accountId: string, projectId: string, manuscriptId?: string | null): {
    filename: string;
    zipBase64: string;
    byteLength: number;
    sha256: string;
    manifest: Record<string, unknown>;
  } {
    const project = this.assertProject(accountId, projectId);
    const pub = this.buildDigitalPublication(accountId, projectId, manuscriptId);
    const integrity = this.runAcademicIntegrityCheck(accountId, projectId, manuscriptId);
    const { claims } = this.listArguments(accountId, projectId);
    const actor = this.activeActor(accountId);
    type BundleCard = Parameters<ResearchProjectsService["projectEvidenceText"]>[1] & {
      collection_image_json: string | null; record_url: string | null;
      id: string; locator: string | null; physical_page: number | null; evidence_kind: string; stance: string; updated_at: string;
    };
    const evidence = this.database.prepare<[string, string], BundleCard>(
      `SELECT e.id, e.locator, e.physical_page, e.evidence_kind, e.stance, e.comparison_id, e.library_id, e.file_id, e.source_id,
        e.original_text, e.translation_text, e.analysis_note, e.updated_at, e.collection_image_json, json_extract(s.bibliography_json, '$.url') AS record_url
        FROM research_project_evidence e LEFT JOIN research_project_sources s ON e.collection_image_json IS NOT NULL
          AND s.id = e.project_source_id AND s.account_id = e.account_id AND s.project_id = e.project_id
          AND s.kind = 'fileless_bibliography' AND s.archived_at IS NULL
        WHERE e.account_id = ? AND e.project_id = ? AND e.archived_at IS NULL ORDER BY e.updated_at DESC, e.id`,
    ).all(accountId, projectId).map(row => {
      const text = this.projects?.projectEvidenceText(actor, row);
      const fileless = !row.library_id && !row.file_id && !row.source_id;
      const image: CollectionImage | null = row.collection_image_json && JSON.parse(row.collection_image_json);
      return {
        ...(image && matchesCollectionImage(image, row.record_url, row.locator) && { collection_image: image, record_url: row.record_url }),
        id: row.id, locator: row.locator, physical_page: row.physical_page, evidence_kind: row.evidence_kind,
        stance: row.stance, source_status: text?.sourceStatus ?? (fileless ? "fileless" : "unavailable"),
        original_text: text?.originalText ?? (fileless ? row.original_text : ""),
        translation_text: text?.translationText ?? (fileless ? row.translation_text : ""),
        analysis_note: text?.analysisNote ?? (fileless ? row.analysis_note : ""), updated_at: row.updated_at,
      };
    });
    const memory = this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT id, entry_kind, title, content, epistemic_status, updated_at FROM research_project_memory WHERE account_id = ? AND project_id = ? AND archived_at IS NULL",
    ).all(accountId, projectId);
    const transcriptions = this.database.prepare<[string, string], { id: string; title: string; tei_xml: string }>(
      "SELECT id, title, tei_xml FROM classical_transcriptions WHERE account_id = ? AND project_id = ? AND archived_at IS NULL",
    ).all(accountId, projectId);
    const deepRuns = this.database.prepare<[string, string], { id: string; topic: string; status: string; reproducibility_hash: string; updated_at: string }>(
      "SELECT id, topic, status, reproducibility_hash, updated_at FROM deep_research_runs WHERE account_id = ? AND project_id = ? ORDER BY updated_at DESC LIMIT 20",
    ).all(accountId, projectId);
    const ms = manuscriptId
      ? this.database.prepare<[string, string, string], { id: string; title: string; content_json: string }>(
          "SELECT id, title, content_json FROM research_manuscripts WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL",
        ).get(manuscriptId, projectId, accountId)
      : this.database.prepare<[string, string], { id: string; title: string; content_json: string }>(
          "SELECT id, title, content_json FROM research_manuscripts WHERE project_id = ? AND account_id = ? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 1",
        ).get(projectId, accountId);

    const entries: Array<{ name: string; data: Buffer }> = [
      { name: "publication.html", data: Buffer.from(pub.html, "utf8") },
      { name: "publication.md", data: Buffer.from(pub.markdown, "utf8") },
      { name: "integrity-report.json", data: Buffer.from(JSON.stringify(integrity, null, 2), "utf8") },
      { name: "arguments.json", data: Buffer.from(JSON.stringify(claims, null, 2), "utf8") },
      { name: "evidence-cards.json", data: Buffer.from(JSON.stringify(evidence, null, 2), "utf8") },
      { name: "project-memory.json", data: Buffer.from(JSON.stringify(memory, null, 2), "utf8") },
      { name: "deep-research-runs.json", data: Buffer.from(JSON.stringify(deepRuns, null, 2), "utf8") },
    ];
    if (ms) {
      try {
        const docx = exportManuscriptToDocx({
          title: ms.title,
          document: publicationDocument(ms.content_json),
        });
        entries.push({ name: "manuscript.docx", data: docx.buffer });
      } catch {
        entries.push({ name: "manuscript.json", data: Buffer.from(ms.content_json, "utf8") });
      }
    }
    for (const tr of transcriptions) {
      if (tr.tei_xml) entries.push({ name: `transcriptions/${tr.id}.tei.xml`, data: Buffer.from(tr.tei_xml, "utf8") });
    }
    const fileDigests = Object.fromEntries(entries.map((e) => [e.name, createHash("sha256").update(e.data).digest("hex")]));
    const manifest = {
      format: "academiccloud-research-bundle-v1",
      generatedAt: new Date().toISOString(),
      project: { id: project.id, title: project.title, researchQuestion: project.research_question },
      counts: { evidence: evidence.length, memory: memory.length, arguments: claims.length, transcriptions: transcriptions.length, deepResearchRuns: deepRuns.length },
      integrityScore: integrity.score,
      files: fileDigests,
    };
    entries.unshift({ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") });
    const zipBytes = buildZipArchive(entries);
    const sha256 = createHash("sha256").update(zipBytes).digest("hex");
    const safeName = project.title.replace(/[^\w\u4e00-\u9fff-]+/g, "_").slice(0, 60) || "research-bundle";
    return {
      filename: `${safeName}-bundle.zip`,
      zipBase64: Buffer.from(zipBytes).toString("base64"),
      byteLength: zipBytes.byteLength,
      sha256,
      manifest,
    };
  }
}
