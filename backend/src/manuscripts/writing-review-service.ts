import { readAuthorship } from "./review-authorship.js";
import { position } from "./review-window.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { WorkspaceRepository } from "../workspace/model.js";
import { collectFootnotesFromDocument } from "./bibliography.js";
import type { ChangeHistoryService } from "../workspace/change-history-service.js";
import type { ManuscriptDocumentV1, ManuscriptInlineNode } from "../contracts/manuscripts.js";

export type EvidenceStance = "supporting" | "refuting" | "hypothesis" | "unverified" | "neutral";

export interface ManuscriptComment {
  readonly id: string;
  readonly manuscriptId: string;
  readonly blockId: string;
  readonly anchorQuote: string;
  readonly body: string;
  readonly status: "open" | "resolved";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ManuscriptTrackChange {
  readonly id: string;
  readonly manuscriptId: string;
  readonly blockId: string;
  readonly changeKind: "insert" | "delete" | "replace";
  readonly beforeText: string;
  readonly afterText: string;
  readonly authorKind: "human" | "agent";
  readonly status: "pending" | "accepted" | "rejected";
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface RevisionBlockDiff {
  readonly blockId: string;
  readonly status: "unchanged" | "added" | "removed" | "modified";
  readonly beforeText: string;
  readonly afterText: string;
}

export interface EvidenceImpactReport {
  readonly projectId: string;
  readonly totalEvidenceCards: number;
  readonly conflictGroups: ReadonlyArray<{ conflictGroupId: string; supportingIds: string[]; refutingIds: string[]; otherIds: string[] }>;
  readonly impactedEvidence: ReadonlyArray<{
    readonly evidenceId: string;
    readonly fileId: string;
    readonly recordedSourceId: string;
    readonly currentSourceId: string | null;
    readonly physicalPage: number | null;
    readonly reason: "source_version_changed" | "source_missing";
    readonly affectedManuscriptIds: readonly string[];
  }>;
}

function revisionSnapshot(contentJson: string) {
  const parsed = JSON.parse(contentJson) as ManuscriptDocumentV1;
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.blocks as unknown)) throw new Error("invalid_input");
  const blocks = new Map<string, { block: ManuscriptDocumentV1["blocks"][number]; text: string }>();
  const inline = (children: readonly ManuscriptInlineNode[]) => children.map((node) => node.type === "footnote" ? (node.referenceTo ? `[参见注 ${node.referenceTo}]` : `[脚注 ${node.id}: ${node.text}]`) : node.text).join("");
  for (const block of parsed.blocks) {
    const { id } = block;
    if (typeof id !== "string" || !id || blocks.has(id)) throw new Error("invalid_input");
    const text = block.type === "figure" ? [block.caption,block.alt].filter(Boolean).join("\n") :
      "children" in block ? inline(block.children) : block.type === "list" ? block.items.map(inline).join("\n") : block.type === "table" ? `${block.caption ?? ""}\n${block.rows.map((row) => row.map(cell => typeof cell === "string" ? cell : inline(cell)).join("\t")).join("\n")}` : "";
    blocks.set(id, { block, text });
  }
  return { blocks, pageSettings: parsed.pageSettings, review: parsed.wordReview };
}

export class WritingReviewService {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly sources: Pick<WorkspaceRepository,"evidenceSourceVersions">,
    private readonly changeHistory?: ChangeHistoryService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private requireManuscript(accountId: string, manuscriptId: string): { id: string; project_id: string } {
    const row = this.database
      .prepare("SELECT id, project_id FROM research_manuscripts WHERE id = ? AND account_id = ? AND archived_at IS NULL AND EXISTS (SELECT 1 FROM research_projects p WHERE p.id = research_manuscripts.project_id AND p.account_id = research_manuscripts.account_id AND p.archived_at IS NULL AND p.status <> 'archived')")
      .get(manuscriptId, accountId) as { id: string; project_id: string } | undefined;
    if (!row) throw new Error("not_found");
    return row;
  }

  // File authors are untrusted display names, including a match on the current login.
  private nativeReview(accountId:string,manuscriptId:string) {
    const row=this.database.prepare<[string,string],{revision:number;content_json:string;authored_review_json:string|null}>(
      "SELECT revision,content_json,authored_review_json FROM research_manuscripts WHERE account_id=? AND id=?"
    ).get(accountId,manuscriptId)!;
    const native=(JSON.parse(row.content_json) as ManuscriptDocumentV1).wordReview;
    const owned=readAuthorship(row.authored_review_json);
    const comments=new Set(owned?.comments), revisions=new Set(owned?.revisions);
    return {
      revision:row.revision,
      comments:(native?.comments ?? []).map(({anchor,endAnchor,...comment})=>({
        ...comment,verifiedSelf:comments.has(comment.id),anchor:position(anchor),
        ...(endAnchor && {endAnchor:position(endAnchor)}),
      })),
      revisions:(native?.revisions ?? []).map(({anchor,moveFrom,...change})=>({
        ...change,...(moveFrom && {moveFrom:position(moveFrom)}),verifiedSelf:revisions.has(change.id),anchor:position(anchor),
      })),
    };
  }

  reviewState(accountId:string,manuscriptId:string,projectId:string|undefined,diff?:{from:number;to:number}) {
    return this.database.transaction(()=>{
      const comments=this.listComments(accountId,manuscriptId,projectId);
      const trackChanges=this.listTrackChanges(accountId,manuscriptId);
      const revisionDiff=diff ? this.diffRevisions(accountId,manuscriptId,diff.from,diff.to) : null;
      const word=this.nativeReview(accountId,manuscriptId);
      return {word,comments,trackChanges,revisionDiff};
    })();
  }

  listComments(accountId: string, manuscriptId: string, projectId?: string): ManuscriptComment[] {
    const manuscript = this.requireManuscript(accountId, manuscriptId);
    if (projectId !== undefined && manuscript.project_id !== projectId) throw new Error("not_found");
    const rows = this.database
      .prepare("SELECT * FROM manuscript_comments WHERE manuscript_id = ? AND account_id = ? AND archived_at IS NULL ORDER BY created_at DESC")
      .all(manuscriptId, accountId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id), manuscriptId: String(r.manuscript_id), blockId: String(r.block_id),
      anchorQuote: String(r.anchor_quote), body: String(r.body), status: r.status as "open" | "resolved",
      createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    }));
  }

  addComment(accountId: string, manuscriptId: string, input: { blockId: string; anchorQuote?: string; body: string; actorKind?: "human" | "agent" }): ManuscriptComment {
    return this.database.transaction(() => {
      this.requireManuscript(accountId, manuscriptId);
      const body = input.body?.trim();
      if (!body || !input.blockId?.trim()) throw new Error("invalid_input");
      const id = `cmt_${randomUUID().replace(/-/gu, "")}`;
      const ts = this.now().toISOString();
      this.database.prepare(`
        INSERT INTO manuscript_comments (id, manuscript_id, account_id, block_id, anchor_quote, body, status, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL)
      `).run(id, manuscriptId, accountId, input.blockId.trim().slice(0, 128), (input.anchorQuote ?? "").slice(0, 2000), body.slice(0, 8000), ts, ts);
      const comment = this.listComments(accountId, manuscriptId).find((c) => c.id === id)!;
      this.changeHistory?.record({
        accountId, entityType: "manuscript_comment", entityId: id, actionKind: "create",
        summary: `添加文稿批注`, actorKind: input.actorKind ?? "human", after: comment,
      });
      return comment;
    }).immediate();
  }

  resolveComment(accountId: string, manuscriptId: string, commentId: string, status: "open" | "resolved"): ManuscriptComment {
    if (!["open", "resolved"].includes(status)) throw new Error("invalid_input");
    this.requireManuscript(accountId, manuscriptId);
    const ts = this.now().toISOString();
    const res = this.database
      .prepare("UPDATE manuscript_comments SET status = ?, updated_at = ? WHERE id = ? AND manuscript_id = ? AND account_id = ? AND archived_at IS NULL")
      .run(status, ts, commentId, manuscriptId, accountId);
    if (res.changes !== 1) throw new Error("not_found");
    return this.listComments(accountId, manuscriptId).find((c) => c.id === commentId)!;
  }

  listTrackChanges(accountId: string, manuscriptId: string): ManuscriptTrackChange[] {
    this.requireManuscript(accountId, manuscriptId);
    const rows = this.database
      .prepare("SELECT * FROM manuscript_track_changes WHERE manuscript_id = ? AND account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200")
      .all(manuscriptId, accountId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id), manuscriptId: String(r.manuscript_id), blockId: String(r.block_id),
      changeKind: r.change_kind as "insert" | "delete" | "replace",
      beforeText: String(r.before_text), afterText: String(r.after_text),
      authorKind: r.author_kind as "human" | "agent",
      status: r.status as "pending" | "accepted" | "rejected",
      createdAt: String(r.created_at), resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    }));
  }

  recordTrackChange(accountId: string, manuscriptId: string, input: {
    blockId: string; changeKind: "insert" | "delete" | "replace"; beforeText: string; afterText: string; authorKind?: "human" | "agent";
  }): ManuscriptTrackChange {
    this.requireManuscript(accountId, manuscriptId);
    if (!input.blockId?.trim() || !["insert", "delete", "replace"].includes(input.changeKind) || typeof input.beforeText !== "string" || typeof input.afterText !== "string" || input.beforeText.length > 20_000 || input.afterText.length > 20_000) throw new Error("invalid_input");
    const id = `trk_${randomUUID().replace(/-/gu, "")}`;
    const ts = this.now().toISOString();
    this.database.prepare(`
      INSERT INTO manuscript_track_changes (id, manuscript_id, account_id, block_id, change_kind, before_text, after_text, author_kind, status, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
    `).run(id, manuscriptId, accountId, input.blockId.slice(0, 128), input.changeKind, input.beforeText.slice(0, 20_000), input.afterText.slice(0, 20_000), input.authorKind ?? "human", ts);
    return this.getTrackChange(accountId, manuscriptId, id);
  }

  private getTrackChange(accountId: string, manuscriptId: string, changeId: string): ManuscriptTrackChange {
    const r = this.database.prepare("SELECT * FROM manuscript_track_changes WHERE id = ? AND manuscript_id = ? AND account_id = ?").get(changeId, manuscriptId, accountId) as Record<string, unknown> | undefined;
    if (!r) throw new Error("not_found");
    return { id: String(r.id), manuscriptId: String(r.manuscript_id), blockId: String(r.block_id), changeKind: r.change_kind as ManuscriptTrackChange["changeKind"], beforeText: String(r.before_text), afterText: String(r.after_text), authorKind: r.author_kind as "human" | "agent", status: r.status as ManuscriptTrackChange["status"], createdAt: String(r.created_at), resolvedAt: r.resolved_at ? String(r.resolved_at) : null };
  }

  decideTrackChange(accountId: string, manuscriptId: string, changeId: string, decision: "accepted" | "rejected"): ManuscriptTrackChange {
    if (!["accepted", "rejected"].includes(decision)) throw new Error("invalid_input");
    this.requireManuscript(accountId, manuscriptId);
    const ts = this.now().toISOString();
    const res = this.database
      .prepare("UPDATE manuscript_track_changes SET status = ?, resolved_at = ? WHERE id = ? AND manuscript_id = ? AND account_id = ? AND status = 'pending'")
      .run(decision, ts, changeId, manuscriptId, accountId);
    if (res.changes !== 1) {
      this.getTrackChange(accountId, manuscriptId, changeId);
      throw new Error("concurrent_change");
    }
    return this.getTrackChange(accountId, manuscriptId, changeId);
  }

  diffRevisions(accountId: string, manuscriptId: string, fromRevision: number, toRevision: number): {
    fromRevision: number; toRevision: number; diffs: RevisionBlockDiff[];
    nonTextChanges?: { pageSettings: boolean; review: boolean; blocks: number; order: boolean };
  } {
    this.requireManuscript(accountId, manuscriptId);
    const getRev = (rev: number) => this.database
      .prepare("SELECT content_json FROM research_manuscript_revisions WHERE manuscript_id = ? AND account_id = ? AND revision = ?")
      .get(manuscriptId, accountId, rev) as { content_json: string } | undefined;
    const beforeRow = getRev(fromRevision);
    const afterRow = getRev(toRevision);
    if (!beforeRow || !afterRow) throw new Error("not_found");
    const before = revisionSnapshot(beforeRow.content_json);
    const after = revisionSnapshot(afterRow.content_json);
    const beforeMap = before.blocks;
    const afterMap = after.blocks;
    let blocks = 0;
    const allIds = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
    const diffs: RevisionBlockDiff[] = [];
    for (const blockId of allIds) {
      const b = beforeMap.get(blockId)?.text;
      const a = afterMap.get(blockId)?.text;
      if (b === undefined && a !== undefined) diffs.push({ blockId, status: "added", beforeText: "", afterText: a });
      else if (b !== undefined && a === undefined) diffs.push({ blockId, status: "removed", beforeText: b, afterText: "" });
      else if (b !== a) diffs.push({ blockId, status: "modified", beforeText: b ?? "", afterText: a ?? "" });
      else if (!isDeepStrictEqual(beforeMap.get(blockId)?.block, afterMap.get(blockId)?.block)) blocks++;
    }
    const oldOrder = [...beforeMap.keys()].filter(id => afterMap.has(id));
    const newOrder = [...afterMap.keys()].filter(id => beforeMap.has(id));
    return { fromRevision, toRevision, diffs, nonTextChanges: {
      pageSettings: !isDeepStrictEqual(before.pageSettings, after.pageSettings),
      review: !isDeepStrictEqual(before.review, after.review),
      blocks,
      order: oldOrder.some((id, index) => id !== newOrder[index]),
    } };
  }

  updateEvidenceStance(accountId: string, projectId: string, evidenceId: string, input: {
    stance: EvidenceStance; claimRef?: string | null; conflictGroupId?: string | null;
  }): { id: string; stance: EvidenceStance; claimRef: string | null; conflictGroupId: string | null } {
    return this.database.transaction(() => {
      if (!this.database.prepare("SELECT 1 FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'").get(projectId, accountId)) throw new Error("not_found");
      if (!["supporting", "refuting", "hypothesis", "unverified", "neutral"].includes(input.stance)) throw new Error("invalid_input");
      const existing = this.database
        .prepare("SELECT id, original_text, translation_text, analysis_note, stance, claim_ref, conflict_group_id FROM research_project_evidence WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL")
        .get(evidenceId, projectId, accountId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error("not_found");
      const claimRef = input.claimRef === undefined ? existing.claim_ref as string | null : input.claimRef;
      const conflictGroupId = input.conflictGroupId === undefined ? existing.conflict_group_id as string | null : input.conflictGroupId;
      if ((claimRef !== null && (typeof claimRef !== "string" || claimRef.length > 400)) || (conflictGroupId !== null && (typeof conflictGroupId !== "string" || conflictGroupId.length > 128))) throw new Error("invalid_input");
      const ts = this.now().toISOString();
      this.database.prepare(`
        UPDATE research_project_evidence
        SET stance = ?, claim_ref = ?, conflict_group_id = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND project_id = ? AND account_id = ?
      `).run(input.stance, claimRef, conflictGroupId, ts, evidenceId, projectId, accountId);
      this.changeHistory?.record({
        accountId, entityType: "evidence_card", entityId: evidenceId, actionKind: "update",
        summary: `更新证据立场为 ${input.stance}`, actorKind: "human",
        before: { stance: existing.stance, claimRef: existing.claim_ref, conflictGroupId: existing.conflict_group_id },
        after: { stance: input.stance, claimRef, conflictGroupId },
      });
      return { id: evidenceId, stance: input.stance, claimRef, conflictGroupId };
    }).immediate();
  }

  /** Detects evidence conflicts and flags evidence cards / manuscripts impacted when an underlying source version changes. */
  async detectEvidenceImpact(accountId: string, projectId: string): Promise<EvidenceImpactReport> {
    const project = this.database
      .prepare("SELECT id FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'");
    if (!project.get(projectId, accountId)) throw new Error("not_found");
    const targets = this.database.prepare<[string, string], {file_id: string}>(
      "SELECT DISTINCT file_id FROM research_project_evidence WHERE project_id=? AND account_id=? AND archived_at IS NULL AND file_id IS NOT NULL"
    ).all(projectId, accountId);
    const requestedIds = new Set(targets.map(row => row.file_id));
    const currentVersions = await this.sources.evidenceSourceVersions(accountId, [...requestedIds]);
    const versions = new Map(currentVersions.map(source => [source.resourceId, source]));
    if (!project.get(projectId, accountId)) throw new Error("not_found");
    const cards = this.database.prepare(`
      SELECT e.id,e.file_id,e.source_id,e.project_source_id,e.library_id,e.physical_page,e.stance,e.conflict_group_id
      FROM research_project_evidence e
      WHERE e.project_id = ? AND e.account_id = ? AND e.archived_at IS NULL ORDER BY e.id
    `).all(projectId, accountId) as Array<{
      id: string; file_id: string | null; source_id: string | null; stance: EvidenceStance;
      conflict_group_id: string | null; project_source_id: string | null; library_id: string | null; physical_page: number | null;
    }>;

    const conflicts = new Map<string, { supportingIds: string[]; refutingIds: string[]; otherIds: string[] }>();
    type Impact = EvidenceImpactReport["impactedEvidence"][number] & {affectedManuscriptIds: string[]};
    type CitationTarget = {impact: Impact; libraryId: string | null; association: string | null};
    const impacted: Impact[] = [];
    const byId = new Map<string, CitationTarget>();
    const byFile = new Map<string, CitationTarget[]>();
    const byAssociation = new Map<string, CitationTarget[]>();
    function index(map: Map<string, CitationTarget[]>, key: string, target: CitationTarget) {
      const existing = map.get(key);
      if (existing) existing.push(target); else map.set(key, [target]);
    }

    for (const c of cards) {
      if (c.conflict_group_id) {
        let grp = conflicts.get(c.conflict_group_id);
        if (!grp) { grp = { supportingIds: [], refutingIds: [], otherIds: [] }; conflicts.set(c.conflict_group_id, grp); }
        if (c.stance === "supporting") grp.supportingIds.push(c.id);
        else if (c.stance === "refuting") grp.refutingIds.push(c.id);
        else grp.otherIds.push(c.id);
      }
      if (c.file_id && c.source_id) {
        if (!requestedIds.has(c.file_id)) throw new Error("concurrent_change");
        const available = versions.get(c.file_id);
        const source = available?.libraryId === c.library_id ? available : undefined;
        if (source && (source.sourceId === c.source_id || source.legacyVersionId === c.source_id)) continue;
        const impact: Impact = {
          evidenceId: c.id,
          fileId: c.file_id,
          recordedSourceId: c.source_id,
          currentSourceId: source?.sourceId ?? null,
          physicalPage: c.physical_page,
          reason: source ? "source_version_changed" : "source_missing",
          affectedManuscriptIds: [],
        };
        impacted.push(impact);
        const target = {impact, libraryId: c.library_id, association: c.project_source_id};
        byId.set(c.id, target);
        index(byFile, c.file_id, target);
        if (c.project_source_id) index(byAssociation, c.project_source_id, target);
      }
    }
    if (impacted.length) {
      // Read each document once. Only saved citation links establish a dependency.
      const manuscripts = this.database.prepare<[string, string], {id: string; content_json: string}>(
        "SELECT id,content_json FROM research_manuscripts WHERE project_id=? AND account_id=? AND archived_at IS NULL ORDER BY id");
      for (const manuscript of manuscripts.iterate(projectId, accountId)) {
        const matched = new Set<Impact>();
        for (const note of collectFootnotesFromDocument(JSON.parse(manuscript.content_json) as ManuscriptDocumentV1)) {
          const link = note.sourceLink;
          if (!link) continue;
          const candidates = link.evidenceCardId ? [byId.get(link.evidenceCardId)]
            : link.projectSourceId ? byAssociation.get(link.projectSourceId)
            : link.fileId && link.sourceId ? byFile.get(link.fileId) : [];
          for (const target of candidates ?? []) {
            if (!target) continue;
            const {impact, association, libraryId} = target;
            if ((!link.projectSourceId || link.projectSourceId === association)
              && (!link.libraryId || link.libraryId === libraryId)
              && (!link.fileId || link.fileId === impact.fileId)
              && (!link.sourceId || link.sourceId === impact.recordedSourceId)
              && (!link.physicalPage || !impact.physicalPage || link.physicalPage === impact.physicalPage)) matched.add(impact);
          }
        }
        for (const impact of matched) impact.affectedManuscriptIds.push(manuscript.id);
      }
    }

    return {
      projectId,
      totalEvidenceCards: cards.length,
      conflictGroups: [...conflicts.entries()].map(([conflictGroupId, g]) => ({ conflictGroupId, ...g })),
      impactedEvidence: impacted,
    };
  }
}
