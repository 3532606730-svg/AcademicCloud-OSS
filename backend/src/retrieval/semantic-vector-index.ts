import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { stagedManuscriptText, withManuscriptText, indexSources, scopedIndexSource, sourceChunk, type IndexSourceRow, type SemanticSearchScope } from "./semantic-index-sources.js";
import { createHash, hash, randomUUID } from "node:crypto";
import { foldHistoricalVariants } from "@academiccloud/compute-contracts/han-fold";
import { cachedPrepare, type SqliteDatabase } from "../persistence/sqlite/database.js";

export type SemanticEntityType =
  | "library_holding"
  | "page_note"
  | "evidence_card"
  | "project_memory"
  | "manuscript"
  | "translation";

export const LOCAL_SEMANTIC_MODEL_ID = "ac-local-multilingual-hash-v1";
const VECTOR_DIM = 128;

export interface SemanticVectorHit {
  readonly entityType: SemanticEntityType;
  readonly entityId: string;
  readonly title: string;
  readonly chunkText: string;
  readonly similarity: number;
  readonly updatedAt: string;
}

export interface SemanticIndexStats {
  readonly modelId: string;
  readonly indexedCount: number;
  readonly countsByType: Record<SemanticEntityType, number>;
  readonly updatedAt: string | null;
}

export function computeLocalMultilingualVector(text: string): number[] {
  const folded = foldHistoricalVariants(text.normalize("NFKC")).toLowerCase().trim();
  const vec = new Float64Array(VECTOR_DIM);
  if (!folded) return Array.from(vec);

  // Cache projections within one document only. Preserve v1 feature order and weights.
  const features = new Map<string, Buffer>();
  const addFeature = (feature: string, weight: number) => {
    let digest = features.get(feature);
    if (!digest) {
      digest = hash("sha256",feature,"buffer");
      if (features.size < 8192) features.set(feature, digest);
    }
    const bucket1 = digest.readUInt16BE(0) % VECTOR_DIM;
    const sign1 = (digest[2]! & 1) === 0 ? 1 : -1;
    const bucket2 = digest.readUInt16BE(3) % VECTOR_DIM;
    const sign2 = (digest[5]! & 1) === 0 ? 1 : -1;
    vec[bucket1]! += sign1 * weight;
    vec[bucket2]! += sign2 * weight * 0.5;
  };

  const words = folded.match(/[a-z0-9\u00c0-\u024f\u0400-\u04ff\u1800-\u18af]{2,}/gu) ?? [];
  for (const w of words.slice(0, 600)) {
    addFeature(`w:${w}`, 2.0);
    if (w.length >= 4) {
      for (let i = 0; i <= Math.min(w.length - 3, 24); i++) {
        addFeature(`c3:${w.slice(i, i + 3)}`, 0.75);
      }
    }
  }

  const cjkRuns = folded.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]+/gu) ?? [];
  for (const run of cjkRuns.slice(0, 400)) {
    const chars = Array.from(run);
    for (let i = 0; i < Math.min(chars.length, 300); i++) {
      addFeature(`u:${chars[i]}`, 1.0);
      if (i + 1 < chars.length) addFeature(`b:${chars[i]}${chars[i + 1]}`, 2.2);
      if (i + 2 < chars.length) addFeature(`t:${chars[i]}${chars[i + 1]}${chars[i + 2]}`, 1.6);
    }
  }

  let normSq = 0;
  for (let i = 0; i < VECTOR_DIM; i++) normSq += vec[i]! * vec[i]!;
  if (normSq === 0) return Array.from(vec);
  const invNorm = 1 / Math.sqrt(normSq);
  return Array.from(vec, (v) => Number((v * invNorm).toFixed(5)));
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!, vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const rebuilding = new WeakSet<SqliteDatabase>();

function emptyCounts(): Record<SemanticEntityType, number> {
  return {library_holding:0, page_note:0, evidence_card:0, project_memory:0, manuscript:0, translation:0};
}

// Hash the ordered source rows, including empty entries and raw manuscript JSON.
// Length framing avoids ambiguous joins and keeps large bodies out of JSON.stringify.
function sourceFingerprint() {
  const digest = createHash("sha256");
  return {
    add(type:SemanticEntityType, row:{id:string; title:string; body:string|Buffer}) {
      digest.update(JSON.stringify([type,row.id,row.title,Buffer.byteLength(row.body)])).update(row.body);
    },
    finish:()=>digest.digest("hex"),
  };
}

export class LocalSemanticVectorIndex {
  private readonly liveVectors = new Map<string,number[]>();
  private liveAccount?:string;
  constructor(private readonly database: SqliteDatabase) {}

  private liveVector(account:string, text:string) {
    if (this.liveAccount !== account) {
      this.liveVectors.clear();
      this.liveAccount = account;
    }
    // Only the authorized current chunk can supply this key. Never cache a hit or its permissions.
    const key = hash("sha256",text);
    const cached = this.liveVectors.get(key);
    if (cached) return cached;
    const vector = computeLocalMultilingualVector(text);
    if (this.liveVectors.size >= 4096) this.liveVectors.delete(this.liveVectors.keys().next().value!);
    this.liveVectors.set(key,vector);
    return vector;
  }

  deleteEntity(accountId: string, entityType: SemanticEntityType, entityId: string): void {
    cachedPrepare(this.database)(
      "DELETE FROM account_semantic_vectors WHERE account_id = ? AND entity_type = ? AND entity_id = ?",
    ).run(accountId, entityType, entityId);
  }

  private *searchableRows(readText:(id:string)=>string, accountId: string, modelId: string, types: readonly SemanticEntityType[], includeVector: boolean, scope:SemanticSearchScope = {}) {
    // Only the built-in model can compute an absent or stale vector here.
    // Statistics still describe persisted, current entries, not transient hits.
    const liveFallback = includeVector && modelId === LOCAL_SEMANTIC_MODEL_ID;
    for (const type of types) {
      const sql = scopedIndexSource(type,scope);
      type IndexedRow = IndexSourceRow & { indexed_title: string | null; indexed_text: string | null; vector_json: string | null; updated_at: string | null; source_updated_at: string };
      const rows = cachedPrepare(this.database)<{account:string; model:string; type:string; project:string|null; library:string|null}, IndexedRow>(`
        SELECT live.id, live.title, ${type === "manuscript" ? "''" : "live.body"} AS body, live.updated_at AS source_updated_at, v.title AS indexed_title, v.chunk_text AS indexed_text,
          ${includeVector ? "v.vector_json" : "NULL"} AS vector_json, v.updated_at
        FROM (${sql}) live ${liveFallback ? "LEFT JOIN" : "JOIN"} account_semantic_vectors v ON v.entity_id = live.id
          AND v.account_id = @account AND v.model_id = @model AND v.entity_type = @type`
      ).iterate({ account: accountId, model: modelId, type, project:scope.projectId ?? null, library:scope.libraryId ?? null });
      for (const row of rows) {
        const chunk = sourceChunk(type, row, readText);
        const current = chunk.title === row.indexed_title && chunk.text === row.indexed_text;
        if (!chunk.text || (!current && !liveFallback)) continue;
        yield { type, id:row.id, chunk, vectorJson:current ? row.vector_json : null,
          updatedAt:current && row.updated_at ? row.updated_at : row.source_updated_at };
      }
    }
  }

  stats(accountId: string, modelId = LOCAL_SEMANTIC_MODEL_ID): SemanticIndexStats {
    const countsByType = emptyCounts();
    let indexedCount = 0;
    let updatedAt: string | null = null;
    return withManuscriptText(this.database,accountId,readText => {
      for (const {type, updatedAt:stamp} of this.searchableRows(readText,accountId, modelId, Object.keys(indexSources) as SemanticEntityType[],false)) {
        countsByType[type]++;
        indexedCount++;
        if (!updatedAt || stamp > updatedAt) updatedAt = stamp;
      }
      return { modelId, indexedCount, countsByType, updatedAt };
    });
  }

  async rebuildAccountIndex(accountId: string, modelId = LOCAL_SEMANTIC_MODEL_ID): Promise<SemanticIndexStats> {
    const db = this.database;
    if (db.inTransaction || rebuilding.has(db)) throw new Error("concurrent_change");
    const now = new Date().toISOString();
    const stage = "semantic_" + randomUUID().replaceAll("-", "");
    const version = cachedPrepare(db)<[],{writes:number; external:number}>(
      "SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version");
    const start = version.get()!;
    let staged = 0;
    const types = Object.keys(indexSources) as SemanticEntityType[];
    const countsByType = emptyCounts();
    const stagedSources = sourceFingerprint();
    const check = () => {
      const current = version.get()!;
      if (current.external === start.external && current.writes === start.writes + staged) return;
      // Unrelated commits (including other accounts) are normal. Under the
      // publication lock compare the actual readable rows, never timestamps.
      const live = sourceFingerprint();
      // In a UTF-8 database we can hash the bytes without decoding long JSON documents.
      const body = db.pragma("encoding",{simple:true}) === "UTF-8" ? "CAST(body AS BLOB)" : "body";
      for (const type of types) {
        const rows = cachedPrepare(db)<{account:string}, {id:string; title:string; body:string|Buffer}>(
          `SELECT id,title,${body} AS body FROM (${indexSources[type].sql}) ORDER BY id`).iterate({account:accountId});
        for (const row of rows) live.add(type,row);
      }
      if (live.finish() !== stagedSources.finish()) throw new Error("concurrent_change");
    };
    rebuilding.add(db);
    try {
      db.exec(`CREATE TEMP TABLE ${stage} AS SELECT * FROM account_semantic_vectors WHERE 0`);
      const insert = db.prepare(`INSERT INTO temp.${stage}
        (id, account_id, entity_type, entity_id, title, chunk_text, vector_json, model_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      let lastYield = performance.now();
      for (const type of types) {
        const batchSize = type === "manuscript" ? 1 : 64;
        const read = cachedPrepare(db)<{account:string; after:string; limit:number}, IndexSourceRow>(`
          SELECT id,title,body FROM (${indexSources[type].sql}) WHERE id > @after ORDER BY id LIMIT @limit`);
        let after = "";
        for (;;) {
          const rows = read.all({account:accountId,after,limit:batchSize});
          for (const row of rows) {
            stagedSources.add(type,row);
            const chunk = sourceChunk(type, row, () => stagedManuscriptText(db,accountId,row));
            if (chunk.text) {
              insert.run(`sv_${randomUUID().replaceAll("-", "")}`, accountId, type, row.id, chunk.title,
                chunk.text, JSON.stringify(computeLocalMultilingualVector(chunk.text)), modelId, now);
              countsByType[type]++;
              staged++;
            }
            after = row.id;
            if (performance.now() - lastYield >= 12) {
              await yieldToEventLoop();
              lastYield = performance.now();
            }
          }
          if (rows.length < batchSize) break;
        }
      }
      await yieldToEventLoop();
      db.transaction(() => {
        check();
        db.prepare("DELETE FROM account_semantic_vectors WHERE account_id = ? AND model_id = ?").run(accountId, modelId);
        db.exec(`INSERT INTO account_semantic_vectors SELECT * FROM temp.${stage}`);
      }).immediate();
    } finally {
      rebuilding.delete(db);
      if (db.open) db.exec(`DROP TABLE IF EXISTS temp.${stage}`);
    }
    return { modelId, indexedCount:staged, countsByType, updatedAt:staged ? now : null };
  }

  search(
    accountId: string,
    query: string,
    options: SemanticSearchScope & { entityTypes?: readonly SemanticEntityType[]; limit?: number; minSimilarity?: number; modelId?: string; allowUnindexedHoldings?: boolean } = {},
  ): SemanticVectorHit[] {
    const modelId = options.modelId ?? LOCAL_SEMANTIC_MODEL_ID;
    const minSim = options.minSimilarity ?? 0.18;
    const limit = Math.max(1, Math.min(60, options.limit ?? 25));
    const queryVec = computeLocalMultilingualVector(query);
    if (queryVec.every((v) => v === 0)) return [];

    // Preserve lexical-only behavior until this account has built its index.
    const recommendation = options.allowUnindexedHoldings && options.entityTypes?.length === 1 && options.entityTypes[0] === "library_holding";
    if (!recommendation && !cachedPrepare(this.database)("SELECT 1 FROM account_semantic_vectors WHERE account_id=? AND model_id=? LIMIT 1")
      .get(accountId,modelId)) return [];
    const types = options.entityTypes?.length ? [...new Set(options.entityTypes)] : Object.keys(indexSources) as SemanticEntityType[];
    const hits: SemanticVectorHit[] = [];
    const byRank = (a:SemanticVectorHit,b:SemanticVectorHit) => b.similarity - a.similarity || a.entityId.localeCompare(b.entityId);
    return withManuscriptText(this.database,accountId,readText => {
      for (const {type, id, chunk, vectorJson, updatedAt} of this.searchableRows(readText,accountId, modelId, types,true,options)) {
        let vector: number[];
        if (vectorJson === null) vector = this.liveVector(accountId,chunk.text);
        else {
          try { vector = JSON.parse(vectorJson) as number[]; } catch { continue; }
        }
        const similarity = cosineSimilarity(queryVec, vector);
        if (similarity < minSim) continue;
        const hit: SemanticVectorHit = {entityType:type, entityId:id, title:chunk.title, chunkText:chunk.text,
          similarity:Number(similarity.toFixed(4)), updatedAt};
        if (hits.length === limit && byRank(hit,hits[limit-1]!) >= 0) continue;
        const position = hits.findIndex(existing => byRank(hit,existing) < 0);
        if (position < 0) hits.push(hit);
        else hits.splice(position,0,hit);
        if (hits.length > limit) hits.pop();
      }
      return hits;
    });
  }
}
