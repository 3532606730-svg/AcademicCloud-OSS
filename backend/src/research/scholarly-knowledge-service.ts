import { deviceLinkBindings } from "./device-graph-bindings.js";
import { CURRENT_PROJECT_HOLDINGS, READABLE_PROJECT_EVIDENCE, READABLE_TRANSCRIPTION_SOURCES, readableBinding } from "../workspace/document-source-access.js";
import { createHash, randomUUID } from "node:crypto";
import { foldHistoricalVariants } from "@academiccloud/compute-contracts/han-fold";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { activeMemberHoldingTitle } from "../persistence/sqlite/document-text-repository.js";
import { LocalSemanticVectorIndex } from "../retrieval/semantic-vector-index.js";
import { collectFootnotesFromDocument } from "../manuscripts/bibliography.js";
import { publicationDocument } from "./publication-manuscript.js";

export type ScholarlyEntityKind =
  | "holding" | "page_note" | "evidence_card" | "manuscript"
  | "glossary_term" | "project_memory" | "transcription" | "history_entity" | "argument_claim";

export type ScholarlyLinkType = "cites" | "supports" | "contradicts" | "relates" | "defines" | "transcribes" | "refines";
export type CitationRelationKind = "cites" | "co_cited" | "bibliographic_coupling" | "manuscript_footnote" | "responds_to";

export interface GlossaryTermRecord {
  readonly id: string;
  readonly projectId: string | null;
  readonly term: string;
  readonly normalizedTerm: string;
  readonly variants: readonly string[];
  readonly translations: Record<string, string>;
  readonly definition: string;
  readonly usageNotes: string;
  readonly sourceRefs: readonly string[];
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ScholarlyLinkRecord {
  readonly id: string;
  readonly projectId: string | null;
  readonly fromKind: ScholarlyEntityKind;
  readonly fromId: string;
  readonly toKind: ScholarlyEntityKind;
  readonly toId: string;
  readonly linkType: ScholarlyLinkType;
  readonly label: string;
  readonly excerpt: string;
  readonly createdAt: string;
}

export interface KnowledgeGraphNode {
  readonly key: string;
  readonly kind: ScholarlyEntityKind;
  readonly id: string;
  readonly label: string;
  readonly degree: number;
}

export interface CitationNetworkEdge {
  readonly id: string;
  readonly projectId: string | null;
  readonly citingKey: string;
  readonly citingTitle: string;
  readonly citingYear: number | null;
  readonly citedKey: string;
  readonly citedTitle: string;
  readonly citedYear: number | null;
  readonly relationKind: CitationRelationKind;
  readonly sourceOrigin: "local_manuscript" | "project_bibliography" | "external_api" | "manual";
  readonly weight: number;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
}

export interface LiteratureRecommendation {
  readonly fileId: string;
  readonly title: string;
  readonly score: number;
  readonly reasons: readonly string[];
  readonly matchedSnippet: string;
}

const ENTITY_KINDS = new Set<ScholarlyEntityKind>([
  "holding", "page_note", "evidence_card", "manuscript",
  "glossary_term", "project_memory", "transcription", "history_entity", "argument_claim",
]);
const LINK_TYPES = new Set<ScholarlyLinkType>(["cites", "supports", "contradicts", "relates", "defines", "transcribes", "refines"]);
const CITE_KINDS = new Set<CitationRelationKind>(["cites", "co_cited", "bibliographic_coupling", "manuscript_footnote", "responds_to"]);

function safeJson<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function normalizeTerm(term: string): string {
  return foldHistoricalVariants(term.normalize("NFKC")).toLowerCase().trim().slice(0, 240);
}

export function projectKnowledgeGraph(edges:ScholarlyLinkRecord[],
  label:(kind:ScholarlyEntityKind,id:string,project:string|null)=>string) {
  const degree = new Map<string, { kind: ScholarlyEntityKind; id: string; deg: number; project:string|null }>();
  const bump = (kind: ScholarlyEntityKind, id: string, project:string|null) => {
    const key = `${kind}:${id}`;
    const prev = degree.get(key);
    if (prev) prev.deg += 1;
    else degree.set(key, { kind, id, deg: 1, project });
  };
  for (const e of edges) { bump(e.fromKind, e.fromId,e.projectId); bump(e.toKind, e.toId,e.projectId); }
  const nodes: KnowledgeGraphNode[] = [...degree.entries()].map(([key, v]) => ({
    key, kind: v.kind, id: v.id, label: label(v.kind,v.id,v.project), degree: v.deg,
  })).sort((a, b) => b.degree - a.degree);
  return { nodes, edges };
}

export class ScholarlyKnowledgeService {
  private readonly semanticIndex: LocalSemanticVectorIndex;

  constructor(private readonly database: SqliteDatabase, private readonly reader?: ConstructorParameters<typeof import("../manuscripts/projects-service.js").ResearchProjectsService>[2]) {
    this.semanticIndex = new LocalSemanticVectorIndex(database);
  }

  private assertProject(accountId: string, projectId: string | null | undefined): string | null {
    if (!projectId) return null;
    const row = this.database.prepare<[string, string], { id: string }>(
      "SELECT id FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'",
    ).get(projectId, accountId);
    if (!row) throw new Error("not_found");
    return row.id;
  }

  // --- 1. Personal Glossary ---
  private mapGlossary(r: Record<string, unknown>): GlossaryTermRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      term: String(r.term),
      normalizedTerm: String(r.normalized_term),
      variants: safeJson<string[]>(String(r.variants_json), []),
      translations: safeJson<Record<string, string>>(String(r.translations_json), {}),
      definition: String(r.definition),
      usageNotes: String(r.usage_notes),
      sourceRefs: safeJson<string[]>(String(r.source_refs_json), []),
      revision: Number(r.revision),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listGlossary(accountId: string, options: { projectId?: string; includeAccountTerms?: boolean; query?: string; limit?: number } = {}): GlossaryTermRecord[] {
    if (options.projectId) this.assertProject(accountId, options.projectId);
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const rows = options.projectId
      ? this.database.prepare<[string, string, number], Record<string, unknown>>(
          `SELECT * FROM personal_glossary_terms WHERE account_id = ? AND (project_id = ? ${options.includeAccountTerms === false ? "" : "OR project_id IS NULL"})
            AND archived_at IS NULL ORDER BY updated_at DESC, id LIMIT ?`,
        ).all(accountId, options.projectId, limit)
      : this.database.prepare<[string, number], Record<string, unknown>>(
          "SELECT * FROM personal_glossary_terms WHERE account_id = ? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT ?",
        ).all(accountId, limit);
    const list = rows.map((r) => this.mapGlossary(r));
    if (!options.query?.trim()) return list;
    const q = normalizeTerm(options.query);
    return list.filter((item) =>
      item.normalizedTerm.includes(q)
      || item.variants.some((v) => normalizeTerm(v).includes(q))
      || Object.values(item.translations).some((t) => normalizeTerm(t).includes(q))
      || normalizeTerm(item.definition).includes(q),
    );
  }

  createGlossaryTerm(accountId: string, input: {
    projectId?: string | null; term: string; variants?: string[];
    translations?: Record<string, string>; definition?: string; usageNotes?: string; sourceRefs?: string[];
  }): GlossaryTermRecord {
    const projectId = this.assertProject(accountId, input.projectId);
    const term = input.term?.trim();
    if (!term || term.length > 240) throw new Error("invalid_input");
    const norm = normalizeTerm(term);
    if (!norm) throw new Error("invalid_input");
    const id = `gl_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    const variants = (input.variants ?? []).map((v) => v.trim()).filter(Boolean).slice(0, 40);
    const translations = input.translations && typeof input.translations === "object" ? input.translations : {};
    const sourceRefs = (input.sourceRefs ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 50);
    this.database.prepare(`
      INSERT INTO personal_glossary_terms
        (id, account_id, project_id, term, normalized_term, variants_json, translations_json, definition, usage_notes, source_refs_json, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(id, accountId, projectId, term, norm, JSON.stringify(variants), JSON.stringify(translations),
      (input.definition ?? "").trim().slice(0, 8000), (input.usageNotes ?? "").trim().slice(0, 8000), JSON.stringify(sourceRefs), now, now);
    const row = this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM personal_glossary_terms WHERE id = ? AND account_id = ?",
    ).get(id, accountId)!;
    return this.mapGlossary(row);
  }

  updateGlossaryTerm(accountId: string, id: string, input: {
    term?: string; variants?: string[]; translations?: Record<string, string>;
    definition?: string; usageNotes?: string; sourceRefs?: string[]; revision: number;
  }): GlossaryTermRecord {
    const existing = this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM personal_glossary_terms WHERE id = ? AND account_id = ? AND archived_at IS NULL",
    ).get(id, accountId);
    if (!existing) throw new Error("not_found");
    if (Number(existing.revision) !== input.revision) throw new Error("concurrent_change");
    const nextTerm = input.term !== undefined ? input.term.trim() : String(existing.term);
    if (!nextTerm || nextTerm.length > 240) throw new Error("invalid_input");
    const now = new Date().toISOString();
    this.database.prepare(`
      UPDATE personal_glossary_terms SET term = ?, normalized_term = ?, variants_json = ?, translations_json = ?,
        definition = ?, usage_notes = ?, source_refs_json = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND account_id = ? AND revision = ?
    `).run(
      nextTerm, normalizeTerm(nextTerm),
      input.variants ? JSON.stringify(input.variants.map((v) => v.trim()).filter(Boolean).slice(0, 40)) : String(existing.variants_json),
      input.translations ? JSON.stringify(input.translations) : String(existing.translations_json),
      input.definition !== undefined ? input.definition.trim().slice(0, 8000) : String(existing.definition),
      input.usageNotes !== undefined ? input.usageNotes.trim().slice(0, 8000) : String(existing.usage_notes),
      input.sourceRefs ? JSON.stringify(input.sourceRefs.map((s) => s.trim()).filter(Boolean).slice(0, 50)) : String(existing.source_refs_json),
      now, id, accountId, input.revision,
    );
    return this.mapGlossary(this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM personal_glossary_terms WHERE id = ? AND account_id = ?",
    ).get(id, accountId)!);
  }

  archiveGlossaryTerm(accountId: string, id: string): void {
    const res = this.database.prepare(
      "UPDATE personal_glossary_terms SET archived_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND archived_at IS NULL",
    ).run(new Date().toISOString(), new Date().toISOString(), id, accountId);
    if (res.changes === 0) throw new Error("not_found");
  }

  // --- 2. Bi-Directional Scholarly Links & Knowledge Graph ---
  private mapLink(r: Record<string, unknown>): ScholarlyLinkRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      fromKind: String(r.from_kind) as ScholarlyEntityKind,
      fromId: String(r.from_id),
      toKind: String(r.to_kind) as ScholarlyEntityKind,
      toId: String(r.to_id),
      linkType: String(r.link_type) as ScholarlyLinkType,
      label: String(r.label),
      excerpt: String(r.excerpt),
      createdAt: String(r.created_at),
    };
  }

  createLink(accountId: string, input: {
    projectId?: string | null; fromKind: ScholarlyEntityKind; fromId: string;
    toKind: ScholarlyEntityKind; toId: string; linkType?: ScholarlyLinkType; label?: string; excerpt?: string;
  }): ScholarlyLinkRecord {
    const projectId = this.assertProject(accountId, input.projectId);
    const linkType = input.linkType ?? "relates";
    if (!ENTITY_KINDS.has(input.fromKind) || !ENTITY_KINDS.has(input.toKind) || !LINK_TYPES.has(linkType)) throw new Error("invalid_input");
    const fromId = input.fromId?.trim(), toId = input.toId?.trim();
    if (!fromId || !toId || (fromId === toId && input.fromKind === input.toKind)) throw new Error("invalid_input");
    const id = `sl_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO scholarly_links (id, account_id, project_id, from_kind, from_id, to_kind, to_id, link_type, label, excerpt, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, from_kind, from_id, to_kind, to_id, link_type)
      DO UPDATE SET label = excluded.label, excerpt = excluded.excerpt, project_id = COALESCE(excluded.project_id, scholarly_links.project_id)
    `).run(id, accountId, projectId, input.fromKind, fromId, input.toKind, toId, linkType,
      (input.label ?? "").trim().slice(0, 240), (input.excerpt ?? "").trim().slice(0, 2000), now);
    const row = this.database.prepare<[string, string, string, string, string, string], Record<string, unknown>>(
      "SELECT * FROM scholarly_links WHERE account_id = ? AND from_kind = ? AND from_id = ? AND to_kind = ? AND to_id = ? AND link_type = ?",
    ).get(accountId, input.fromKind, fromId, input.toKind, toId, linkType)!;
    return this.mapLink(row);
  }

  deleteLink(accountId: string, id: string): void {
    const res = this.database.prepare("DELETE FROM scholarly_links WHERE id = ? AND account_id = ?").run(id, accountId);
    if (res.changes === 0) throw new Error("not_found");
  }

  private deviceEndpoint(account: string, project: string, kind: ScholarlyEntityKind, id: string) {
    if (!this.reader?.scopedHolding) return;
    if (kind !== "holding" && kind !== "page_note" && kind !== "transcription" && kind !== "evidence_card") return;
    const bindings = deviceLinkBindings(this.database,account,project,kind,id);
    return bindings.some(({libraryId:library,resourceId:file,sourceId:source}) =>
      !file && !library && !source ? kind === "evidence_card" || kind === "transcription" :
        !!file && !!library && !!source && this.reader!.scopedHolding!(account,library,file,kind==="holding")?.sourceId === source);
  }

  /** A link can point outside its owning project. Check both ends before
   * returning even the edge label, or applying an approved project edit. */
  private projectEndpoint(account: string, project: string, kind: ScholarlyEntityKind, id: string): boolean {
    const device = this.deviceEndpoint(account,project,kind,id);
    if (device !== undefined) return device;
    let sql: string;
    switch (kind) {
      case "holding":
        sql = `SELECT 1 FROM (${CURRENT_PROJECT_HOLDINGS}) WHERE account_id=? AND project_id=? AND file_id=?`;
        break;
      case "page_note":
        sql = `SELECT 1 FROM personal_page_notes n JOIN (${CURRENT_PROJECT_HOLDINGS}) h
          ON h.account_id=n.account_id AND h.file_id=n.file_id AND n.source_id IN (h.source_id,h.legacy_version_id)
          WHERE n.account_id=? AND h.project_id=? AND n.id=? AND n.deleted_at IS NULL`;
        break;
      case "transcription":
        sql = `SELECT 1 FROM classical_transcriptions t WHERE t.account_id=? AND t.project_id=? AND t.id=?
          AND t.archived_at IS NULL AND ${readableBinding("t","t.account_id","transcription")}`;
        break;
      case "evidence_card":
        sql = `SELECT 1 FROM research_project_evidence e WHERE e.account_id=? AND e.project_id=? AND e.id=?
          AND e.archived_at IS NULL AND ${READABLE_PROJECT_EVIDENCE}`;
        break;
      default: {
        if (!ENTITY_KINDS.has(kind)) return false;
        const table = { glossary_term:"personal_glossary_terms", manuscript:"research_manuscripts",
          project_memory:"research_project_memory", history_entity:"research_project_entities", argument_claim:"argument_claims" }[kind];
        sql = `SELECT 1 FROM ${table} WHERE account_id=? AND project_id=? AND id=? AND archived_at IS NULL`;
      }
    }
    return !!this.database.prepare(sql).get(account, project, id);
  }

  private accountEndpoint(account: string, kind: ScholarlyEntityKind, id: string) {
    if (!ENTITY_KINDS.has(kind)) return false;
    if (kind === "holding") return !this.reader?.scopedHolding && !!activeMemberHoldingTitle(this.database,account,id);
    if (kind === "page_note") return !this.reader?.scopedHolding && !!this.database.prepare(
      `SELECT 1 FROM personal_page_notes n JOIN (${READABLE_TRANSCRIPTION_SOURCES}) s
        ON s.account_id=n.account_id AND s.file_id=n.file_id AND n.source_id IN (s.source_id,s.legacy_version_id)
        WHERE n.account_id=? AND n.id=? AND n.deleted_at IS NULL`).get(account,id);
    const table = { glossary_term:"personal_glossary_terms", manuscript:"research_manuscripts",
      project_memory:"research_project_memory", history_entity:"research_project_entities", argument_claim:"argument_claims",
      evidence_card:"research_project_evidence", transcription:"classical_transcriptions" }[kind];
    const row = this.database.prepare<[string,string],{project_id:string|null}>(
      `SELECT project_id FROM ${table} WHERE account_id=? AND id=? AND archived_at IS NULL`).get(account,id);
    if (!row) return false;
    if (row.project_id) return !!this.database.prepare(
      "SELECT 1 FROM research_projects WHERE account_id=? AND id=? AND archived_at IS NULL AND status<>'archived'"
    ).get(account,row.project_id) && this.projectEndpoint(account,row.project_id,kind,id);
    if (kind === "glossary_term") return true;
    if (kind !== "transcription") return false;
    const binding = readableBinding("t","t.account_id",this.reader?.scopedHolding ? "device_transcription" : "transcription");
    return !!this.database.prepare(`SELECT 1 FROM classical_transcriptions t WHERE t.account_id=? AND t.id=? AND ${binding}`).get(account,id);
  }

  private projectLinks(account: string, project: string | undefined, rows: Iterable<Record<string, unknown>>, limit: number, recordsOnly: boolean) {
    const valid = new Map<string, boolean>();
    const visible = (edge: ScholarlyLinkRecord, kind: ScholarlyEntityKind, id: string) => {
      if (recordsOnly && ["holding","page_note","evidence_card","transcription"].includes(kind)) return false;
      const owner = project ?? edge.projectId;
      const key = JSON.stringify([owner,kind,id]);
      if (!valid.has(key)) {
        const active = !owner || !!this.database.prepare(
          "SELECT 1 FROM research_projects WHERE account_id=? AND id=? AND archived_at IS NULL AND status<>'archived'"
        ).get(account,owner);
        valid.set(key, active && (owner ? this.projectEndpoint(account,owner,kind,id) : this.accountEndpoint(account,kind,id)));
      }
      return valid.get(key);
    };
    const links: ScholarlyLinkRecord[] = [];
    for (const row of rows) {
      const edge = this.mapLink(row);
      if (visible(edge, edge.fromKind, edge.fromId) && visible(edge, edge.toKind, edge.toId)) links.push(edge);
      if (links.length === limit) break;
    }
    return links;
  }

  assertProjectLink(account: string, project: string | undefined, link: Pick<ScholarlyLinkRecord,"fromKind"|"fromId"|"toKind"|"toId"|"linkType">, preparing: boolean): void {
    this.assertProject(account,project);
    const {fromKind, toKind, linkType} = link;
    const from = link.fromId.trim(), to = link.toId.trim();
    if (!ENTITY_KINDS.has(fromKind) || !ENTITY_KINDS.has(toKind) || !LINK_TYPES.has(linkType) ||
        !from || !to || (fromKind === toKind && from === to)) throw new Error("invalid_input");
    const visible = (kind:ScholarlyEntityKind,id:string) => project ? this.projectEndpoint(account,project,kind,id) : this.accountEndpoint(account,kind,id);
    if (!visible(fromKind,from) || !visible(toKind,to))
      throw new Error("not_found");
    // A consumed approval may replay its own receipt. A new create must never overwrite a link.
    if (!preparing) return;
    if (this.database.prepare(`SELECT 1 FROM scholarly_links WHERE account_id=? AND from_kind=? AND from_id=?
        AND to_kind=? AND to_id=? AND link_type=?`).get(account,fromKind,from,toKind,to,linkType))
      throw new Error("concurrent_change");
  }

  getBacklinks(accountId: string, kind: ScholarlyEntityKind, entityId: string, projectId?: string, recordsOnly = false): { outgoing: ScholarlyLinkRecord[]; incoming: ScholarlyLinkRecord[] } {
    if (!ENTITY_KINDS.has(kind) || !entityId.trim()) throw new Error("invalid_input");
    if (projectId) this.assertProject(accountId,projectId);
    const links = (end:"from"|"to") => this.projectLinks(accountId,projectId,this.database.prepare<string[],Record<string,unknown>>(
      `SELECT * FROM scholarly_links WHERE account_id=? ${projectId ? "AND project_id=?" : ""} AND ${end}_kind=? AND ${end}_id=? ORDER BY created_at DESC, id`
    ).iterate(accountId,...(projectId ? [projectId] : []),kind,entityId),200,recordsOnly);
    return { outgoing: links("from"), incoming: links("to") };
  }

  private resolveNodeLabel(accountId: string, kind: ScholarlyEntityKind, id: string, project: string | null): string {
    if (kind === "glossary_term") {
      const r = this.database.prepare<[string, string], { term: string }>("SELECT term FROM personal_glossary_terms WHERE id = ? AND account_id = ?").get(id, accountId);
      return r?.term ?? id;
    }
    if (kind === "manuscript") {
      const r = this.database.prepare<[string, string], { title: string }>("SELECT title FROM research_manuscripts WHERE id = ? AND account_id = ?").get(id, accountId);
      return r?.title ?? id;
    }
    if (kind === "project_memory") {
      const r = this.database.prepare<[string, string], { title: string }>("SELECT title FROM research_project_memory WHERE id = ? AND account_id = ?").get(id, accountId);
      return r?.title ?? id;
    }
    if (kind === "evidence_card") {
      const r = this.database.prepare<[string, string], { locator: string | null; original_text: string }>("SELECT locator, original_text FROM research_project_evidence WHERE id = ? AND account_id = ?").get(id, accountId);
      return r ? (r.locator || r.original_text.slice(0, 48) || id) : id;
    }
    if (kind === "transcription") {
      const r = this.database.prepare<[string, string], { title: string }>("SELECT title FROM classical_transcriptions WHERE id = ? AND account_id = ?").get(id, accountId);
      return r?.title ?? id;
    }
    if (kind === "argument_claim") {
      const r = this.database.prepare<[string, string], { claim_text: string }>("SELECT claim_text FROM argument_claims WHERE id = ? AND account_id = ?").get(id, accountId);
      return r ? r.claim_text.slice(0, 56) : id;
    }
    if (kind === "holding") {
      if (this.reader?.scopedHolding && project) {
        for (const {libraryId,sourceId} of deviceLinkBindings(this.database,accountId,project,kind,id)) {
          const resource = libraryId && this.reader.scopedHolding(accountId,libraryId,id,true);
          if (resource && resource.sourceId === sourceId) return resource.title;
        }
        return id;
      }
      return activeMemberHoldingTitle(this.database, accountId, id) ?? id;
    }
    return id;
  }

  getKnowledgeGraph(accountId: string, projectId?: string, recordsOnly = false): { nodes: KnowledgeGraphNode[]; edges: ScholarlyLinkRecord[] } {
    if (projectId) this.assertProject(accountId, projectId);
    const edges = this.projectLinks(accountId,projectId,this.database.prepare<string[], Record<string, unknown>>(
      `SELECT * FROM scholarly_links WHERE account_id=? ${projectId ? "AND project_id=?" : ""} ORDER BY created_at DESC, id`,
    ).iterate(accountId,...(projectId ? [projectId] : [])),400,recordsOnly);
    return projectKnowledgeGraph(edges,(kind,id,project)=>this.resolveNodeLabel(accountId,kind,id,project));
  }

  // --- 3. Citation Network & Historiography ---
  private mapCitationEdge(r: Record<string, unknown>): CitationNetworkEdge {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      citingKey: String(r.citing_key),
      citingTitle: String(r.citing_title),
      citingYear: r.citing_year !== null ? Number(r.citing_year) : null,
      citedKey: String(r.cited_key),
      citedTitle: String(r.cited_title),
      citedYear: r.cited_year !== null ? Number(r.cited_year) : null,
      relationKind: String(r.relation_kind) as CitationRelationKind,
      sourceOrigin: String(r.source_origin) as CitationNetworkEdge["sourceOrigin"],
      weight: Number(r.weight),
      metadata: safeJson<Record<string, unknown>>(String(r.metadata_json), {}),
      createdAt: String(r.created_at),
    };
  }

  addCitationEdge(accountId: string, input: {
    projectId?: string | null; citingKey: string; citingTitle: string; citingYear?: number | null;
    citedKey: string; citedTitle: string; citedYear?: number | null;
    relationKind?: CitationRelationKind; sourceOrigin?: CitationNetworkEdge["sourceOrigin"]; weight?: number;
  }): CitationNetworkEdge {
    const projectId = this.assertProject(accountId, input.projectId);
    const relationKind = input.relationKind ?? "cites";
    if (!CITE_KINDS.has(relationKind) || !input.citingKey?.trim() || !input.citedKey?.trim()) throw new Error("invalid_input");
    const id = `cn_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO citation_network_edges
        (id, account_id, project_id, citing_key, citing_title, citing_year, cited_key, cited_title, cited_year, relation_kind, source_origin, weight, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)
      ON CONFLICT(account_id, project_id, citing_key, cited_key, relation_kind)
      DO UPDATE SET weight = citation_network_edges.weight + excluded.weight, citing_title = excluded.citing_title, cited_title = excluded.cited_title
    `).run(
      id, accountId, projectId, input.citingKey.trim().slice(0, 240), input.citingTitle.trim().slice(0, 400),
      input.citingYear ?? null, input.citedKey.trim().slice(0, 240), input.citedTitle.trim().slice(0, 400),
      input.citedYear ?? null, relationKind, input.sourceOrigin ?? "manual", Math.max(0.1, input.weight ?? 1.0), now,
    );
    const row = this.database.prepare<[string, string | null, string, string, string], Record<string, unknown>>(
      "SELECT * FROM citation_network_edges WHERE account_id = ? AND project_id IS ? AND citing_key = ? AND cited_key = ? AND relation_kind = ?",
    ).get(accountId, projectId, input.citingKey.trim().slice(0, 240), input.citedKey.trim().slice(0, 240), relationKind)!;
    return this.mapCitationEdge(row);
  }

  buildProjectCitationNetwork(accountId: string, projectId: string): {
    edges: CitationNetworkEdge[];
    historiography: { chronologicalNodes: Array<{ key: string; title: string; year: number | null; inDegree: number; outDegree: number }>; topCited: Array<{ key: string; title: string; citations: number }> };
  } {
    this.assertProject(accountId, projectId);
    const manuscripts = this.database.prepare<[string, string], { id: string; title: string; content_json: string; updated_at: string }>(
      "SELECT id, title, content_json, updated_at FROM research_manuscripts WHERE account_id = ? AND project_id = ? AND archived_at IS NULL",
    ).all(accountId, projectId);
    const sources = this.database.prepare<[string, string], { id: string; file_id: string | null; bibliography_json: string | null }>(
      "SELECT id, file_id, bibliography_json FROM research_project_sources WHERE account_id = ? AND project_id = ? AND archived_at IS NULL",
    ).all(accountId, projectId);
    const sourceMeta = new Map<string, { id: string; fileId: string | null; title: string; year: number | null }>();
    for (const s of sources) {
      const bib = s.bibliography_json ? safeJson<Record<string, unknown>>(s.bibliography_json, {}) : {};
      const holding = s.file_id ? activeMemberHoldingTitle(this.database, accountId, s.file_id) : null;
      if (s.file_id && !holding) continue;
      const title = typeof bib.title === "string" && bib.title.trim() ? bib.title.trim() : holding ?? s.id;
      const yrMatch = String(bib.year ?? bib.publishedYear ?? "").match(/\b(1\d{3}|20\d{2})\b/);
      const source = { id: s.id, fileId: s.file_id, title, year: yrMatch ? Number(yrMatch[1]) : null };
      sourceMeta.set(s.id, source);
      if (s.file_id) sourceMeta.set(s.file_id, source);
    }
    const edges = this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM citation_network_edges WHERE account_id = ? AND project_id = ? AND NOT (source_origin = 'local_manuscript' AND relation_kind = 'manuscript_footnote') ORDER BY weight DESC, created_at DESC, id LIMIT 300",
    ).all(accountId, projectId).map((r) => this.mapCitationEdge(r));
    for (const ms of manuscripts) {
      const citedIds = new Set<string>();
      for (const { sourceLink } of collectFootnotesFromDocument(publicationDocument(ms.content_json))) {
        const reference = sourceLink?.projectSourceId ?? sourceLink?.fileId;
        const source = reference && sourceMeta.get(reference);
        if (source && (!sourceLink?.fileId || sourceLink.fileId === source.fileId)) citedIds.add(source.id);
      }
      for (const cid of citedIds) {
        const meta = sourceMeta.get(cid)!;
        edges.push({
          id: "cn_" + createHash("sha256").update(JSON.stringify([projectId, ms.id, cid])).digest("hex").slice(0, 32),
          projectId, citingKey: `ms:${ms.id}`, citingTitle: ms.title, citingYear: null,
          citedKey: `src:${cid}`, citedTitle: meta.title, citedYear: meta.year,
          relationKind: "manuscript_footnote", sourceOrigin: "local_manuscript", weight: 1, createdAt: ms.updated_at, metadata: {},
        });
      }
    }
    edges.sort((a, b) => b.weight - a.weight || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    edges.splice(300);
    const nodes = new Map<string, { key: string; title: string; year: number | null; inDegree: number; outDegree: number }>();
    for (const e of edges) {
      const a = nodes.get(e.citingKey) ?? { key: e.citingKey, title: e.citingTitle, year: e.citingYear, inDegree: 0, outDegree: 0 };
      a.outDegree += e.weight;
      nodes.set(e.citingKey, a);
      const b = nodes.get(e.citedKey) ?? { key: e.citedKey, title: e.citedTitle, year: e.citedYear, inDegree: 0, outDegree: 0 };
      b.inDegree += e.weight;
      nodes.set(e.citedKey, b);
    }
    const chronologicalNodes = [...nodes.values()].sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999));
    const topCited = [...nodes.values()].filter((n) => n.inDegree > 0).sort((a, b) => b.inDegree - a.inDegree).slice(0, 15)
      .map((n) => ({ key: n.key, title: n.title, citations: n.inDegree }));
    return { edges, historiography: { chronologicalNodes, topCited } };
  }

  // --- 4. Smart Literature Recommendations (Local Semantic + Bibliography Overlap, Zero Hallucination) ---
  recommendLiterature(accountId: string, projectId: string, limit = 10): {
    projectId: string;
    querySummary: string;
    recommendations: LiteratureRecommendation[];
  } {
    this.assertProject(accountId, projectId);
    const proj = this.database.prepare<[string, string], { title: string; description: string; research_question: string }>(
      "SELECT title, description, research_question FROM research_projects WHERE id = ? AND account_id = ?",
    ).get(projectId, accountId)!;
    const memories = this.database.prepare<[string, string], { title: string; content: string }>(
      "SELECT title, content FROM research_project_memory WHERE account_id = ? AND project_id = ? AND archived_at IS NULL LIMIT 15",
    ).all(accountId, projectId);
    const linkedFiles = new Set(
      this.database.prepare<[string, string], { file_id: string }>(
        "SELECT file_id FROM research_project_sources WHERE account_id = ? AND project_id = ? AND archived_at IS NULL AND file_id IS NOT NULL",
      ).all(accountId, projectId).map((r) => r.file_id),
    );
    const querySummary = [proj.title, proj.research_question, proj.description, ...memories.map((m) => m.title)].filter(Boolean).join(" ").slice(0, 600);
    const semanticHits = this.semanticIndex.search(accountId, querySummary, { allowUnindexedHoldings:true, entityTypes: ["library_holding"], limit: Math.min(40, limit * 3), minSimilarity: 0.08 });
    const recommendations: LiteratureRecommendation[] = [];
    for (const hit of semanticHits) {
      if (linkedFiles.has(hit.entityId)) continue;
      const currentTitle = activeMemberHoldingTitle(this.database, accountId, hit.entityId);
      if (!currentTitle) continue;
      recommendations.push({
        fileId: hit.entityId,
        title: currentTitle,
        score: hit.similarity,
        reasons: ["与课题研究问题或项目记忆中的字词相近"],
        matchedSnippet: currentTitle.slice(0, 220),
      });
      if (recommendations.length >= limit) break;
    }
    return { projectId, querySummary: querySummary.slice(0, 200), recommendations };
  }
}
