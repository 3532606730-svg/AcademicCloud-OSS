import { randomUUID } from "node:crypto";
import { foldHistoricalVariants } from "../retrieval/global-hybrid-search.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { ChangeHistoryService } from "../workspace/change-history-service.js";

export type HistoricalEntityKind = "person" | "place" | "office" | "event" | "work" | "institution" | "concept";
export type EpistemicCertainty = "confirmed" | "probable" | "algorithmic";

export interface HistoricalEntity {
  readonly id: string;
  readonly projectId: string;
  readonly entityKind: HistoricalEntityKind;
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly dateStart: string | null;
  readonly dateEnd: string | null;
  readonly description: string;
  readonly certainty: EpistemicCertainty;
  readonly evidenceIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HistoricalRelation {
  readonly id: string;
  readonly projectId: string;
  readonly sourceEntityId: string;
  readonly targetEntityId: string;
  readonly relationType: string;
  readonly dateLabel: string | null;
  readonly description: string;
  readonly certainty: EpistemicCertainty;
  readonly evidenceIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HistoricalTimelineEvent {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly historicalDateLabel: string;
  readonly ceYearStart: number | null;
  readonly ceYearEnd: number | null;
  readonly location: string;
  readonly summary: string;
  readonly entityIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly certainty: EpistemicCertainty;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ParallelAlignedUnit {
  readonly index: number;
  readonly sourceSegment: string;
  readonly targetSegment: string;
  readonly lengthRatio: number;
  readonly alignmentConfidence: "high" | "medium" | "needs_review";
}

export interface TextTransmissionAnalysis {
  readonly methodologyNotice: string;
  readonly algorithmicOverlapScore: number;
  readonly sharedSegments: readonly string[];
  readonly witnessALength: number;
  readonly witnessBLength: number;
  readonly epistemicStatus: "algorithmic_similarity_only";
}

function splitClauses(text: string): string[] {
  return text
    .replace(/\r\n/gu, "\n")
    .split(/(?<=[。！？；.!?;])\s*|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Deterministic multilingual parallel text aligner (Classical Chinese / Modern / EN / JP / DE / RU / MN). */
export function alignParallelTexts(sourceText: string, targetText: string): {
  sourceCount: number;
  targetCount: number;
  units: ParallelAlignedUnit[];
} {
  const src = splitClauses(sourceText).slice(0, 400);
  const tgt = splitClauses(targetText).slice(0, 400);
  const units: ParallelAlignedUnit[] = [];
  const maxLen = Math.max(src.length, tgt.length);
  for (let i = 0; i < maxLen; i++) {
    const s = src[i] ?? "";
    const t = tgt[i] ?? "";
    const ratio = s.length && t.length ? Number((t.length / s.length).toFixed(2)) : 0;
    const conf = !s || !t ? "needs_review" : (ratio >= 0.15 && ratio <= 8.0 ? "high" : "medium");
    units.push({ index: i + 1, sourceSegment: s, targetSegment: t, lengthRatio: ratio, alignmentConfidence: conf });
  }
  return { sourceCount: src.length, targetCount: tgt.length, units };
}

/** Deterministic n-gram text-reuse & transmission detector. Explicitly separates algorithmic similarity from confirmed philological lineage. */
export function analyzeTextTransmission(witnessA: string, witnessB: string, minSpan = 5): TextTransmissionAnalysis {
  const a = foldHistoricalVariants(witnessA).replace(/[\s\p{P}]+/gu, "");
  const b = foldHistoricalVariants(witnessB).replace(/[\s\p{P}]+/gu, "");
  const k = Math.max(3, Math.min(12, minSpan));
  const gramsA = new Set<string>();
  for (let i = 0; i <= a.length - k; i++) gramsA.add(a.slice(i, i + k));
  const shared: string[] = [];
  let hits = 0;
  const totalB = Math.max(1, b.length - k + 1);
  let i = 0;
  while (i <= b.length - k) {
    const slice = b.slice(i, i + k);
    if (gramsA.has(slice)) {
      let end = i + k;
      while (end < b.length && a.includes(b.slice(i, end + 1))) end++;
      hits += Math.max(1, end - i - k + 1);
      const phrase = b.slice(i, end);
      if (phrase.length >= k && !shared.includes(phrase) && shared.length < 40) shared.push(phrase);
      i = end;
    } else {
      i++;
    }
  }
  const score = Number(Math.min(1, hits / Math.max(1, Math.min(gramsA.size, totalB))).toFixed(4));
  return {
    methodologyNotice: "以下结果为基于异体字归并后的算法文本重合度检测，仅提示潜在史料承袭线索，不能直接等同于经学者考证确认的底本谱系或直接引用关系。",
    algorithmicOverlapScore: score,
    sharedSegments: shared,
    witnessALength: a.length,
    witnessBLength: b.length,
    epistemicStatus: "algorithmic_similarity_only",
  };
}

function parseArr(raw: string): string[] {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
}

export class HistoryToolsService {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly changeHistory?: ChangeHistoryService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private requireProject(accountId: string, projectId: string): void {
    const row = this.database.prepare("SELECT id FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'").get(projectId, accountId);
    if (!row) throw new Error("not_found");
  }

  private requireReferences(accountId: string, projectId: string, evidenceIds: readonly string[] = [], entityIds: readonly string[] = []): void {
    if (!Array.isArray(evidenceIds) || !Array.isArray(entityIds) || evidenceIds.length > 50 || entityIds.length > 50) throw new Error("invalid_input");
    for (const id of evidenceIds) {
      if (typeof id !== "string" || !this.database.prepare("SELECT 1 FROM research_project_evidence WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL").get(id, projectId, accountId)) throw new Error("not_found");
    }
    for (const id of entityIds) {
      if (typeof id !== "string" || !this.database.prepare("SELECT 1 FROM research_project_entities WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL").get(id, projectId, accountId)) throw new Error("not_found");
    }
  }

  getGraph(accountId: string, projectId: string): {
    entities: HistoricalEntity[];
    relations: HistoricalRelation[];
    timeline: HistoricalTimelineEvent[];
  } {
    this.requireProject(accountId, projectId);
    const eRows = this.database.prepare("SELECT * FROM research_project_entities WHERE project_id = ? AND account_id = ? AND archived_at IS NULL ORDER BY entity_kind, canonical_name").all(projectId, accountId) as Array<Record<string, unknown>>;
    const rRows = this.database.prepare("SELECT * FROM research_project_entity_relations WHERE project_id = ? AND account_id = ? AND archived_at IS NULL ORDER BY created_at DESC").all(projectId, accountId) as Array<Record<string, unknown>>;
    const tRows = this.database.prepare("SELECT * FROM research_project_timeline_events WHERE project_id = ? AND account_id = ? AND archived_at IS NULL ORDER BY COALESCE(ce_year_start, 999999) ASC, created_at ASC").all(projectId, accountId) as Array<Record<string, unknown>>;
    return {
      entities: eRows.map((r) => ({
        id: String(r.id), projectId: String(r.project_id), entityKind: r.entity_kind as HistoricalEntityKind,
        canonicalName: String(r.canonical_name), aliases: parseArr(String(r.aliases_json)),
        dateStart: r.date_start ? String(r.date_start) : null, dateEnd: r.date_end ? String(r.date_end) : null,
        description: String(r.description), certainty: r.certainty as EpistemicCertainty,
        evidenceIds: parseArr(String(r.evidence_ids_json)), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
      })),
      relations: rRows.map((r) => ({
        id: String(r.id), projectId: String(r.project_id), sourceEntityId: String(r.source_entity_id), targetEntityId: String(r.target_entity_id),
        relationType: String(r.relation_type), dateLabel: r.date_label ? String(r.date_label) : null,
        description: String(r.description), certainty: r.certainty as EpistemicCertainty,
        evidenceIds: parseArr(String(r.evidence_ids_json)), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
      })),
      timeline: tRows.map((r) => ({
        id: String(r.id), projectId: String(r.project_id), title: String(r.title),
        historicalDateLabel: String(r.historical_date_label),
        ceYearStart: r.ce_year_start !== null ? Number(r.ce_year_start) : null,
        ceYearEnd: r.ce_year_end !== null ? Number(r.ce_year_end) : null,
        location: String(r.location), summary: String(r.summary),
        entityIds: parseArr(String(r.entity_ids_json)), evidenceIds: parseArr(String(r.evidence_ids_json)),
        certainty: r.certainty as EpistemicCertainty, createdAt: String(r.created_at), updatedAt: String(r.updated_at),
      })),
    };
  }

  createEntity(accountId: string, projectId: string, input: {
    entityKind: HistoricalEntityKind; canonicalName: string; aliases?: readonly string[];
    dateStart?: string | null; dateEnd?: string | null; description?: string;
    certainty?: EpistemicCertainty; evidenceIds?: readonly string[]; actorKind?: "human" | "agent";
  }): { entity: HistoricalEntity; changeId: string | null } {
    return this.database.transaction(() => {
      this.requireProject(accountId, projectId);
      this.requireReferences(accountId, projectId, input.evidenceIds);
      if (!["person", "place", "office", "event", "work"].includes(input.entityKind)) throw new Error("invalid_input");
      const name = input.canonicalName?.trim();
      if (!name || name.length > 240) throw new Error("invalid_input");
      const id = `ent_${randomUUID().replace(/-/gu, "")}`;
      const ts = this.now().toISOString();
      const certainty = input.certainty ?? (input.actorKind === "agent" ? "algorithmic" : "confirmed");
      if (!["confirmed", "probable", "algorithmic"].includes(certainty)) throw new Error("invalid_input");
      this.database.prepare(`
        INSERT INTO research_project_entities
          (id, project_id, account_id, entity_kind, canonical_name, aliases_json, date_start, date_end, description, certainty, evidence_ids_json, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(id, projectId, accountId, input.entityKind, name, JSON.stringify((input.aliases ?? []).slice(0, 30)),
        input.dateStart ?? null, input.dateEnd ?? null, (input.description ?? "").slice(0, 8000), certainty,
        JSON.stringify((input.evidenceIds ?? []).slice(0, 50)), ts, ts);
      const entity = this.getGraph(accountId, projectId).entities.find((e) => e.id === id)!;
      const chg = this.changeHistory?.record({
        accountId, entityType: "history_entity", entityId: id, actionKind: "create",
        summary: `记录历史实体：${name} (${input.entityKind})`, actorKind: input.actorKind ?? "human", after: entity,
      });
      return { entity, changeId: chg?.id ?? null };
    }).immediate();
  }

  createRelation(accountId: string, projectId: string, input: {
    sourceEntityId: string; targetEntityId: string; relationType: string; dateLabel?: string | null;
    description?: string; certainty?: EpistemicCertainty; evidenceIds?: readonly string[]; actorKind?: "human" | "agent";
  }): { relation: HistoricalRelation; changeId: string | null } {
    return this.database.transaction(() => {
      this.requireProject(accountId, projectId);
      this.requireReferences(accountId, projectId, input.evidenceIds, [input.sourceEntityId, input.targetEntityId]);
      const relType = input.relationType?.trim();
      if (!relType || relType.length > 120) throw new Error("invalid_input");
      const id = `rel_${randomUUID().replace(/-/gu, "")}`;
      const ts = this.now().toISOString();
      const certainty = input.certainty ?? (input.actorKind === "agent" ? "algorithmic" : "confirmed");
      if (!["confirmed", "probable", "algorithmic"].includes(certainty)) throw new Error("invalid_input");
      this.database.prepare(`
        INSERT INTO research_project_entity_relations
          (id, project_id, account_id, source_entity_id, target_entity_id, relation_type, date_label, description, certainty, evidence_ids_json, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(id, projectId, accountId, input.sourceEntityId, input.targetEntityId, relType, input.dateLabel ?? null,
        (input.description ?? "").slice(0, 4000), certainty, JSON.stringify((input.evidenceIds ?? []).slice(0, 50)), ts, ts);
      const relation = this.getGraph(accountId, projectId).relations.find((r) => r.id === id)!;
      const chg = this.changeHistory?.record({
        accountId, entityType: "history_relation", entityId: id, actionKind: "create",
        summary: `记录实体关系：${relType}`, actorKind: input.actorKind ?? "human", after: relation,
      });
      return { relation, changeId: chg?.id ?? null };
    }).immediate();
  }

  createTimelineEvent(accountId: string, projectId: string, input: {
    title: string; historicalDateLabel?: string; ceYearStart?: number | null; ceYearEnd?: number | null;
    location?: string; summary?: string; entityIds?: readonly string[]; evidenceIds?: readonly string[];
    certainty?: EpistemicCertainty; actorKind?: "human" | "agent";
  }): { event: HistoricalTimelineEvent; changeId: string | null } {
    return this.database.transaction(() => {
      this.requireProject(accountId, projectId);
      this.requireReferences(accountId, projectId, input.evidenceIds, input.entityIds);
      for (const year of [input.ceYearStart, input.ceYearEnd]) if (year !== undefined && year !== null && (!Number.isSafeInteger(year) || year < -5000 || year > 3000)) throw new Error("invalid_input");
      if (input.ceYearStart != null && input.ceYearEnd != null && input.ceYearStart > input.ceYearEnd) throw new Error("invalid_input");
      const title = input.title?.trim();
      if (!title || title.length > 240) throw new Error("invalid_input");
      const id = `evt_${randomUUID().replace(/-/gu, "")}`;
      const ts = this.now().toISOString();
      const certainty = input.certainty ?? (input.actorKind === "agent" ? "algorithmic" : "confirmed");
      if (!["confirmed", "probable", "algorithmic"].includes(certainty)) throw new Error("invalid_input");
      this.database.prepare(`
        INSERT INTO research_project_timeline_events
          (id, project_id, account_id, title, historical_date_label, ce_year_start, ce_year_end, location, summary, entity_ids_json, evidence_ids_json, certainty, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(id, projectId, accountId, title, (input.historicalDateLabel ?? "").slice(0, 160),
        input.ceYearStart ?? null, input.ceYearEnd ?? null, (input.location ?? "").slice(0, 240),
        (input.summary ?? "").slice(0, 8000), JSON.stringify((input.entityIds ?? []).slice(0, 50)),
        JSON.stringify((input.evidenceIds ?? []).slice(0, 50)), certainty, ts, ts);
      const event = this.getGraph(accountId, projectId).timeline.find((t) => t.id === id)!;
      const chg = this.changeHistory?.record({
        accountId, entityType: "timeline_event", entityId: id, actionKind: "create",
        summary: `记录时间线事件：${title}`, actorKind: input.actorKind ?? "human", after: event,
      });
      return { event, changeId: chg?.id ?? null };
    }).immediate();
  }
}
