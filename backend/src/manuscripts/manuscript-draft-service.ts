import { MAX_MANUSCRIPT_BYTES } from "@academiccloud/compute-contracts/manuscript-types";
import { createHash, randomUUID } from "node:crypto";

import { previousAuthorship, readAuthorship, reviewAuthorship } from "./review-authorship.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { ManuscriptCitationStyle, ManuscriptDetailView, ManuscriptDocumentV1,
  ManuscriptRevisionView, ManuscriptSummaryView, ManuscriptType } from "../contracts/manuscripts.js";
import type { ResearchProjectsService } from "./projects-service.js";
import {
  countDocumentStats,
  createEmptyManuscriptDocument,
  ManuscriptError,
  normalizeCitationStyle,
  normalizeManuscriptDocument,
  normalizeManuscriptType,
  normalizeShortText,
} from "./validation.js";

interface ManuscriptRow {
  id: string;
  project_id: string;
  project_title: string;
  account_id: string;
  title: string;
  manuscript_type: ManuscriptType;
  citation_style: ManuscriptCitationStyle;
  content_json: string;
  authored_review_json: string | null;
  word_count: number;
  footnote_count: number;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

interface RevisionRow {
  id: string;
  manuscript_id: string;
  account_id: string;
  revision: number;
  title: string;
  content_json: string;
  authored_review_json: string | null;
  word_count: number;
  footnote_count: number;
  change_summary: string;
  created_at: string;
}

function mapSummary(row: ManuscriptRow): ManuscriptSummaryView {
  return {
    id: row.id,
    projectId: row.project_id,
    projectTitle: row.project_title,
    title: row.title,
    manuscriptType: row.manuscript_type,
    citationStyle: row.citation_style,
    wordCount: row.word_count,
    footnoteCount: row.footnote_count,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

function mapDetail(row: ManuscriptRow): ManuscriptDetailView {
  return {
    ...mapSummary(row),
    ...(row.authored_review_json && {authoredReview:readAuthorship(row.authored_review_json)!}),
    content: JSON.parse(row.content_json) as ManuscriptDocumentV1,
  };
}

// Use the existing account-scoped version history. Moving a range as the
// paragraph changes and extending an active insertion are ordinary typing.
// Preserve the last pending state before any revision disappears, including
// an undo. Disappearance alone does not establish acceptance or rejection.
function reviewCheckpoint(before:ManuscriptDocumentV1["wordReview"],after:ManuscriptDocumentV1["wordReview"]) {
  if (before===after) return false;
  const old=before?.comments ?? [], next=after?.comments ?? [];
  if (old.length!==next.length) return true;
  const byId=new Map(next.map(c=>[c.id,c]));
  for (const c of old) {
    const n=byId.get(c.id);
    if (!n || n.parentId!==c.parentId || n.done!==c.done || n.author!==c.author ||
        n.text!==c.text || n.date!==c.date || n.dateUtc!==c.dateUtc) return true;
  }
  const pending=after?.revisions ?? [];
  if (!before?.revisions.length) return pending.length>0;
  const remaining=new Set(pending.map(r=>r.id));
  return before.revisions.some(r=>!remaining.has(r.id));
}

export class ManuscriptDraftService {
  constructor(protected readonly db: SqliteDatabase, protected readonly projects: ResearchProjectsService,
    private readonly hasLoginName = true) {}

  reviewLogin(actor:AuthenticatedAccount):string|null {
    return this.hasLoginName ? actor.loginName : null;
  }

  listManuscripts(
    actor: AuthenticatedAccount,
    options: { projectId?: string; includeArchived?: boolean } = {},
  ): ManuscriptSummaryView[] {
    if (options.projectId) {
      this.projects.getProject(actor, options.projectId);
    }
    const rows = this.db
      .prepare<[string, string | null, string | null, number], ManuscriptRow>(
        `SELECT m.*, p.title AS project_title
         FROM research_manuscripts m
         JOIN research_projects p ON p.id = m.project_id AND p.account_id = m.account_id
         WHERE m.account_id = ?
           AND (? IS NULL OR m.project_id = ?)
           AND (? = 1 OR m.archived_at IS NULL)
         ORDER BY m.updated_at DESC, m.id ASC`,
      )
      .all(actor.id, options.projectId ?? null, options.projectId ?? null, options.includeArchived ? 1 : 0);
    return rows.map(mapSummary);
  }

  getManuscript(actor: AuthenticatedAccount, manuscriptId: string): ManuscriptDetailView {
    const row = this.db
      .prepare<[string, string], ManuscriptRow>(
        `SELECT m.*, p.title AS project_title
         FROM research_manuscripts m
         JOIN research_projects p ON p.id = m.project_id AND p.account_id = m.account_id
         WHERE m.id = ? AND m.account_id = ?`,
      )
      .get(manuscriptId, actor.id);
    if (!row) throw new ManuscriptError("not_found");
    return mapDetail(row);
  }

  createManuscript(
    actor: AuthenticatedAccount,
    projectId: string,
    input: {
      title: unknown;
      manuscriptType?: unknown;
      citationStyle?: unknown;
      content?: unknown;
      syncedAuthoredReview?: unknown;
      changeSummary?: unknown;
      offlineCopy?: { sourceId: string; expectedAccountId: string; requestId: string };
    },
    synchronizedId?: string,
  ): ManuscriptDetailView {
    const copy = input.offlineCopy;
    if (copy && copy.expectedAccountId !== actor.id) throw new ManuscriptError("not_found");
    this.projects.getProject(actor, projectId);
    const title = normalizeShortText(input.title, 240, true);
    const manuscriptType =
      input.manuscriptType !== undefined ? normalizeManuscriptType(input.manuscriptType) : "article";
    const citationStyle =
      input.citationStyle !== undefined ? normalizeCitationStyle(input.citationStyle) : "lishi_yanjiu";
    const doc =
      input.content !== undefined ? normalizeManuscriptDocument(input.content) : createEmptyManuscriptDocument();
    const contentJson = JSON.stringify(doc);
    if (Buffer.byteLength(contentJson, "utf8") > MAX_MANUSCRIPT_BYTES) {
      throw new ManuscriptError("payload_too_large", "manuscript content exceeds 8 MiB limit");
    }
    const { wordCount, footnoteCount } = countDocumentStats(doc);
    const changeSummary =
      input.changeSummary !== undefined ? normalizeShortText(input.changeSummary, 500, false) : "Initial draft";
    const id = copy ? "mscopy_" + createHash("sha256").update(JSON.stringify([actor.id, projectId, copy.sourceId, copy.requestId])).digest("hex") : synchronizedId ?? randomUUID();
    const revId = randomUUID();
    const now = new Date().toISOString();

    const insertTx = this.db.transaction(() => {
      let authored = synchronizedId && input.syncedAuthoredReview != null
        ? reviewAuthorship(doc.wordReview,undefined,undefined,{login:this.reviewLogin(actor),ids:input.syncedAuthoredReview}) : undefined;
      if (copy) {
        const source = this.getManuscript(actor, copy.sourceId);
        if (source.projectId !== projectId) throw new ManuscriptError("not_found");
        const first = this.db.prepare<[string, string], { title: string; content_json: string }>(
          "SELECT title, content_json FROM research_manuscript_revisions WHERE account_id = ? AND manuscript_id = ? AND revision = 1",
        ).get(actor.id, id);
        if (first) {
          if (first.title !== title || first.content_json !== contentJson) throw new ManuscriptError("conflict");
          return;
        }
        const project = this.projects.getProject(actor, projectId);
        if (project.archivedAt || project.status === "archived") throw new ManuscriptError("conflict");
        // Keep only entries the source draft or its own history can verify.
        // Copying an offline conflict is not a new signing action.
        if (doc.wordReview) authored=reviewAuthorship(doc.wordReview,source.content.wordReview,source.authoredReview,
          undefined,previousAuthorship(this.db,actor.id,copy.sourceId));
      }
      const authoredJson=authored ? JSON.stringify(authored) : null;
      this.db
        .prepare(
          `INSERT INTO research_manuscripts
            (id, project_id, account_id, title, manuscript_type, citation_style, content_json, word_count, footnote_count, revision, created_at, updated_at, archived_at, authored_review_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?)`,
        )
        .run(id, projectId, actor.id, title, manuscriptType, citationStyle, contentJson, wordCount, footnoteCount, now, now, authoredJson);

      this.db
        .prepare(
          `INSERT INTO research_manuscript_revisions
            (id, manuscript_id, account_id, revision, title, content_json, word_count, footnote_count, change_summary, created_at, authored_review_json)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(revId, id, actor.id, title, contentJson, wordCount, footnoteCount, changeSummary, now, authoredJson);
    });
    insertTx();
    return this.getManuscript(actor, id);
  }

  updateManuscript(
    actor: AuthenticatedAccount,
    manuscriptId: string,
    input: {
      title?: unknown;
      manuscriptType?: unknown;
      citationStyle?: unknown;
      content?: unknown;
      syncedAuthoredReview?: unknown;
      archived?: boolean;
      changeSummary?: unknown;
      createRevisionSnapshot?: boolean;
      preservePriorRevision?: boolean;
      expectedAccountId?: string;
      authoredReview?: unknown;
      revision: number;
    },
    restoringRevision = false,
  ): ManuscriptDetailView {
    if (input.expectedAccountId !== undefined && input.expectedAccountId !== actor.id) throw new ManuscriptError("not_found");
    const existing = this.getManuscript(actor, manuscriptId);
    if (existing.revision !== input.revision) {
      throw new ManuscriptError("conflict", "manuscript revision mismatch");
    }
    const title = input.title !== undefined ? normalizeShortText(input.title, 240, true) : existing.title;
    const manuscriptType =
      input.manuscriptType !== undefined ? normalizeManuscriptType(input.manuscriptType) : existing.manuscriptType;
    const citationStyle =
      input.citationStyle !== undefined ? normalizeCitationStyle(input.citationStyle) : existing.citationStyle;
    const normalized = input.content !== undefined ? normalizeManuscriptDocument(input.content, restoringRevision ? undefined : existing.content) : existing.content;
    // An omitted review means "inherit" for clients predating Word review.
    // A deliberate restore to a plain snapshot must instead clear it on peers.
    const doc = restoringRevision && existing.content.wordReview && !normalized.wordReview
      ? {...normalized,wordReview:{comments:[],revisions:[]}} : normalized;
    const contentJson = JSON.stringify(doc);
    if (Buffer.byteLength(contentJson, "utf8") > MAX_MANUSCRIPT_BYTES) {
      throw new ManuscriptError("payload_too_large", "manuscript content exceeds 8 MiB limit");
    }
    const { wordCount, footnoteCount } = countDocumentStats(doc);
    const now = new Date().toISOString();
    const archivedAt =
      input.archived === true ? existing.archivedAt ?? now : input.archived === false ? null : existing.archivedAt;
    const nextRevision = existing.revision + 1;
    const changeSummary =
      input.changeSummary !== undefined ? normalizeShortText(input.changeSummary, 500, false) : "";

    if (input.authoredReview !== undefined && (input.expectedAccountId !== actor.id || input.content === undefined))
      throw new ManuscriptError("invalid_input","missing_review_identity");
    const requested=input.authoredReview ?? input.syncedAuthoredReview;
    const authored = restoringRevision ? input.syncedAuthoredReview :
      reviewAuthorship(doc.wordReview,existing.content.wordReview,existing.authoredReview,
        requested !== undefined && requested !== null ? {login:this.reviewLogin(actor),ids:requested} : undefined,
        previousAuthorship(this.db,actor.id,manuscriptId));
    const authoredJson=authored ? JSON.stringify(authored) : null;
    const checkpoint=reviewCheckpoint(existing.content.wordReview,doc.wordReview) ||
      authoredJson !== (existing.authoredReview ? JSON.stringify(existing.authoredReview) : null);
    const updateTx = this.db.transaction(() => {
      if (input.preservePriorRevision || checkpoint) {
        this.db.prepare(`INSERT INTO research_manuscript_revisions
          (id,manuscript_id,account_id,revision,title,content_json,authored_review_json,word_count,footnote_count,change_summary,created_at)
          SELECT ?,id,account_id,revision,title,content_json,authored_review_json,word_count,footnote_count,'Before update',updated_at
          FROM research_manuscripts WHERE id=? AND account_id=? AND revision=?
          ON CONFLICT(manuscript_id,revision) DO NOTHING`).run(randomUUID(),manuscriptId,actor.id,input.revision);
      }
      const res = this.db
        .prepare(
          `UPDATE research_manuscripts
           SET title = ?, manuscript_type = ?, citation_style = ?, content_json = ?, authored_review_json = ?, word_count = ?, footnote_count = ?, archived_at = ?, revision = ?, updated_at = ?
           WHERE id = ? AND account_id = ? AND revision = ?
             AND (? = 0 OR (archived_at IS NULL AND EXISTS (
               SELECT 1 FROM research_projects p
               WHERE p.id = research_manuscripts.project_id AND p.account_id = research_manuscripts.account_id
                 AND p.archived_at IS NULL AND p.status <> 'archived'
             )))`,
        )
        .run(
          title,
          manuscriptType,
          citationStyle,
          contentJson,
          authoredJson,
          wordCount,
          footnoteCount,
          archivedAt,
          nextRevision,
          now,
          manuscriptId,
          actor.id,
          input.revision,
          input.expectedAccountId === undefined ? 0 : 1,
        );
      if (res.changes !== 1) throw new ManuscriptError("conflict", "concurrent manuscript edit");

      if (input.createRevisionSnapshot !== false || checkpoint) {
        this.db
          .prepare(
            `INSERT INTO research_manuscript_revisions
              (id, manuscript_id, account_id, revision, title, content_json, authored_review_json, word_count, footnote_count, change_summary, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(randomUUID(), manuscriptId, actor.id, nextRevision, title, contentJson, authoredJson, wordCount, footnoteCount, changeSummary, now);
      }
    });
    updateTx();
    return this.getManuscript(actor, manuscriptId);
  }

  listRevisions(actor: AuthenticatedAccount, manuscriptId: string, limit = 50): ManuscriptRevisionView[] {
    this.getManuscript(actor, manuscriptId);
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare<[string, string, number], RevisionRow>(
        `SELECT * FROM research_manuscript_revisions
         WHERE manuscript_id = ? AND account_id = ?
         ORDER BY revision DESC
         LIMIT ?`,
      )
      .all(manuscriptId, actor.id, safeLimit);
    return rows.map((r) => ({
      id: r.id,
      manuscriptId: r.manuscript_id,
      revision: r.revision,
      title: r.title,
      wordCount: r.word_count,
      footnoteCount: r.footnote_count,
      changeSummary: r.change_summary,
      createdAt: r.created_at,
    }));
  }

  restoreRevision(
    actor: AuthenticatedAccount,
    manuscriptId: string,
    targetRevision: number,
    expectedCurrentRevision: number,
  ): ManuscriptDetailView {
    this.getManuscript(actor, manuscriptId);
    const snap = this.db
      .prepare<[string, string, number], RevisionRow>(
        `SELECT * FROM research_manuscript_revisions
         WHERE manuscript_id = ? AND account_id = ? AND revision = ?`,
      )
      .get(manuscriptId, actor.id, targetRevision);
    if (!snap) throw new ManuscriptError("not_found", "target revision not found");
    return this.updateManuscript(actor, manuscriptId, {
      title: snap.title,
      expectedAccountId: actor.id,
      content: JSON.parse(snap.content_json),
      syncedAuthoredReview: readAuthorship(snap.authored_review_json),
      revision: expectedCurrentRevision,
      preservePriorRevision: true,
      changeSummary: `Restored from revision #${targetRevision}`,
      createRevisionSnapshot: true,
    }, true);
  }

}
