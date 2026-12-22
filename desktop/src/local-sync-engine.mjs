import { readBoundedJson, unversionedCore } from "./cloud-account.mjs";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { toNamespacedPath } from "node:path";
import { existsSync } from "node:fs";

import {collectionKind,collectionRow,collectionItemKey,collectionContent,validCollectionEntry,bindCollectionItem,possibleParent,writeCollection,sortCollectionChanges} from "./local-sync-collections.mjs";

const packagedTypes = new URL("../compute-runtime/node_modules/@academiccloud/compute-contracts/dist/manuscript-types.js", import.meta.url);
const { manuscriptBlockRuns } = await import(existsSync(packagedTypes) ? packagedTypes :
  new URL("../../compute-contracts/dist/manuscript-types.js", import.meta.url));

const protocol = "academiccloud-workstation-sync-v2";
const tables = { collection:"personal_collections",collection_item:"personal_collection_items",project:"research_projects", project_source:"research_project_sources", memory:"research_project_memory", evidence:"research_project_evidence", manuscript:"research_manuscripts", page_note:"personal_page_notes", highlight:"personal_text_highlights", reader_progress:"personal_reader_progress", translation:"document_translations" };
const readerKind = kind=>kind==="page_note" || kind==="highlight" || kind==="reader_progress" || kind==="translation";
const authoredReviewMarker=32;
// Imported Word threads and revisions have no verified account IDs. An explicit
// empty review also matters: it clears the last revision on the other device.
function needsReviewSync(row,base) {
  return base?.local_hash==="pending-review" || row?.authored_review_json!=null ||
    (typeof row?.content_json==="string" && JSON.parse(row.content_json)?.wordReview!=null);
}
const translationMarker=16; // Legacy scope markers 0–10 remain valid for their original signed cursors.
const hasTranslations=db=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='document_translations'").get();
const translationIdentity=["library_id","file_id","source_id","project_id","physical_page","scope_kind","source_language","target_language","source_text","glossary_snapshot_json","model_label"];
function projectReadable(db,account,row) {
  if (row.project_id===null) return true;
  const project=get(db,account,"project",row.project_id);
  return project?.archived_at===null && project.status!=="archived" && !baseRow(db,"project",row.project_id)?.conflict_json;
}
async function authorizeReader(kind,row,authorize) {
  if (kind==="translation") {
    if (row.file_id===null) return row.library_id===null && row.source_id===null;
    return authorize(row.file_id,row.source_id,row.library_id);
  }
  return authorize(row.file_id,row.source_id);
}
const progressId=(account,source)=>createHash("sha256").update(JSON.stringify([account,source])).digest("hex");
function bindProgress(db,account,source) {
  const wire=progressId(account,source);
  db.prepare("INSERT OR IGNORE INTO workstation_progress_keys(account_id,source_id,wire_id) VALUES(?,?,?)").run(account,source,wire);
  return wire;
}
const linkedFields = ["file_id","library_id","project_source_id","source_id","comparison_id","comparison_text_basis","source_fingerprint"];
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id);
// Omit new nullable columns so old clean rows and frozen receipts keep their original hashes.
const fingerprint = row => createHash("sha256").update(JSON.stringify(collectionContent(row),
  (key,value)=>(key==="collection_image_json" || key==="authored_review_json") && value===null ? undefined : value)).digest("hex");
const cursorPattern = /^[0-9]{1,16}\.[A-Za-z0-9_-]{43}$/u;
const imageId = id => /^iiif_[a-f0-9]{64}$/u.test(id);
function syncableEvidence(record) {
  if (record.collection_image_json == null) return !imageId(record.id) && linkedFields.every(name => record[name] === null);
  if (typeof record.collection_image_json !== "string" || !validId(record.project_source_id) || record.physical_page !== null ||
    record.evidence_kind !== "data_point" || linkedFields.some(name=>name!=="project_source_id" && record[name]!==null)) return false;
  let image;
  try { image=JSON.parse(record.collection_image_json); } catch { return false; }
  if (!image || Object.keys(image).length!==6 || !Number.isSafeInteger(image.number) || image.number<1 ||
    !Number.isSafeInteger(image.count) || image.count<image.number ||
    ![image.key,image.nativeId,image.label,image.imageUrl].every(field=>typeof field==="string")) return false;
  const identity=[record.account_id,record.project_id,record.project_source_id,image.number,image.imageUrl];
  return record.id==="iiif_"+createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function canKeepDeviceVersion(kind, incoming) {
  return kind !== "project_source" && !incoming.revokedCollectionItem && !incoming.record?.archived_at
    && (Boolean(incoming.record) || collectionKind(kind));
}

function conflictPreview(db, account, kind, record) {
  if (!record) return null;
  if (kind === "collection_item") return { included: true };
  if (kind === "project_source") return { kind: record.kind, archived_at: record.archived_at };
  if (kind === "collection") {
    const parent = record.parent_id && collectionRow(db, account, "collection", record.parent_id);
    return { name: record.name, archived_at: record.archived_at, atRoot: record.parent_id === null, parentName: parent?.name ?? null };
  }
  return record;
}

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try { const result = work(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

function openDevice(path, account) {
  if (!validId(account) || !existsSync(path)) throw new Error("sync_device_unavailable");
  const db = new DatabaseSync(toNamespacedPath(path));
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF");
    if (!db.prepare("SELECT 1 FROM accounts WHERE id=? AND state='active'").get(account)
      || db.prepare("SELECT 1 FROM accounts WHERE id<>?").get(account)) throw new Error("sync_device_partition_invalid");
    db.exec(`CREATE TABLE IF NOT EXISTS device_sync_checkpoint(id INTEGER PRIMARY KEY CHECK(id=1),cursor TEXT,last_synced_at TEXT);
      CREATE TABLE IF NOT EXISTS device_sync_base(kind TEXT,id TEXT,version INTEGER NOT NULL,local_hash TEXT NOT NULL,
        conflict_json TEXT,local_version INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS device_sync_reader_retry(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS device_sync_collection_retry(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS device_sync_attempt(kind TEXT,id TEXT,operation_id TEXT NOT NULL,payload TEXT NOT NULL,
        local_hash TEXT NOT NULL,PRIMARY KEY(kind,id));`);
    const baseColumns=db.prepare("PRAGMA table_info(device_sync_base)").all();
    if (!baseColumns.some(c=>c.name==="review_deferred"))
      db.exec("ALTER TABLE device_sync_base ADD COLUMN review_deferred INTEGER NOT NULL DEFAULT 0");
    if (!baseColumns.some(c=>c.name==="local_version")) {
      db.exec("ALTER TABLE device_sync_base ADD COLUMN local_version INTEGER NOT NULL DEFAULT 0");
    }
    if (!db.prepare("PRAGMA table_info(device_sync_checkpoint)").all().some(c=>c.name==="manuscripts")) {
      transaction(db,()=>{
        db.exec("ALTER TABLE device_sync_checkpoint ADD COLUMN manuscripts INTEGER NOT NULL DEFAULT 1; UPDATE device_sync_checkpoint SET cursor=NULL");
      });
    }
    if (!db.prepare("PRAGMA table_info(device_sync_checkpoint)").all().some(c=>c.name==="page_notes"))
      db.exec("ALTER TABLE device_sync_checkpoint ADD COLUMN page_notes INTEGER NOT NULL DEFAULT 0");
    if (!db.prepare("PRAGMA table_info(device_sync_reader_retry)").all().some(c=>c.name==="kind")) transaction(db,()=>{
      db.exec(`ALTER TABLE device_sync_reader_retry RENAME TO prior_note_retry;
        CREATE TABLE device_sync_reader_retry(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id));
        INSERT INTO device_sync_reader_retry SELECT 'page_note',id FROM prior_note_retry; DROP TABLE prior_note_retry;`);
    });
    // Before an offline user can accept an empty remote version, release legacy conflicts
    // for drafts that never reached Core. Real remote heads and tombstones start at 1.
    const unsent = "kind='manuscript' AND version=0 AND local_hash='conflict' AND conflict_json IS NOT NULL";
    if (db.prepare("SELECT 1 FROM device_sync_base WHERE "+unsent+" LIMIT 1").get())
      db.prepare("DELETE FROM device_sync_base WHERE "+unsent).run();
    return db;
  } catch(error) { db.close(); throw error; }
}

const entityId=(db,account,kind,id)=>kind==="collection_item"?collectionItemKey(db,account,id):kind==="reader_progress" ?
  db.prepare("SELECT source_id FROM workstation_progress_keys WHERE account_id=? AND wire_id=?").get(account,id)?.source_id ?? null : id;
const get = (db,account,kind,id) => collectionKind(kind)?collectionRow(db,account,kind,id):db.prepare(`SELECT * FROM ${tables[kind]} WHERE account_id=? AND ${kind==="reader_progress"?"source_id":"id"}=?`)
  .get(account,entityId(db,account,kind,id));
const baseRow = (db,kind,id) => db.prepare("SELECT * FROM device_sync_base WHERE kind=? AND id=?").get(kind,id);
function remember(db,account,kind,id,version,localHash,conflict=null) {
  const local=db.prepare("SELECT version FROM workstation_sync_versions WHERE account_id=? AND kind=? AND entity_id=?").get(account,kind,entityId(db,account,kind,id));
  const checked=local && fingerprint(get(db,account,kind,id))===localHash ? local.version : 0;
  db.prepare(`INSERT INTO device_sync_base(kind,id,version,local_hash,conflict_json,local_version) VALUES (?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET
    version=excluded.version,local_hash=excluded.local_hash,conflict_json=excluded.conflict_json,local_version=excluded.local_version,review_deferred=0`).run(kind,id,version,localHash,conflict,checked);
}

function validate(db,account,e) {
  if (!e || !Object.hasOwn(tables,e.kind) || !validId(e.id) || !validId(e.projectId) || !Number.isSafeInteger(e.version)
    || e.version<1 || (e.kind==="project" || readerKind(e.kind)) && e.id !== e.projectId) throw new Error("sync_response_invalid");
  const r=e.record;
  if(collectionKind(e.kind)){if(!validCollectionEntry(account,e))throw new Error("sync_response_invalid");return;}
  if (e.kind==="project_source" || e.kind==="evidence") {
    const prior=get(db,account,e.kind,e.id);
    if (prior && prior.project_id!==e.projectId) throw new Error("sync_identity_changed");
    if (e.kind==="evidence" && r && prior && (prior.project_source_id!==r.project_source_id ||
      prior.collection_image_json && prior.collection_image_json!==r.collection_image_json)) throw new Error("sync_identity_changed");
  }
  if (r === null) return;
  if (!r || typeof r !== "object" || r.account_id !== account || (e.kind==="reader_progress" ? progressId(account,r.source_id)!==e.id : r.id!==e.id) || (readerKind(e.kind) ? e.kind!=="translation" && (!validId(r.file_id) || !validId(r.source_id)) : e.kind!=="project" && r.project_id!==e.projectId)
    || e.kind==="evidence" && !syncableEvidence(r) || !Number.isSafeInteger(r.revision) || r.revision<1) throw new Error("sync_response_invalid");
  if (e.kind==="project_source") {
    const old=get(db,account,e.kind,e.id);
    const fields=["kind","library_id","file_id","source_id"];
    if (old && fields.some(key=>old[key]!==r[key] && !(key==="source_id" && old[key]===r.legacy_source_id))) throw new Error("sync_identity_changed");
    if (r.kind==="fileless_bibliography" ? (r.library_id!==null || r.file_id!==null || r.source_id!==null || typeof r.bibliography_json!=="string") :
        (r.kind!=="library_holding" || !validId(r.library_id) || !validId(r.file_id) || !validId(r.source_id) || r.bibliography_json!==null)) throw new Error("sync_response_invalid");
  }
  if (e.kind==="translation") {
    const source=[r.library_id,r.file_id,r.source_id];
    if (!(source.every(validId) || source.every(value=>value===null)) || (r.project_id!==null && !validId(r.project_id)) ||
      r.archived_at!==null || e.revokedTranslation || e.revokedTranslationSource) throw new Error("sync_response_invalid");
    const old=get(db,account,e.kind,e.id);
    if (old && translationIdentity.some(key=>old[key]!==r[key])) throw new Error("sync_identity_changed");
  } else if (readerKind(e.kind)) {
    const old=get(db,account,e.kind,e.id);
    if (!Number.isSafeInteger(r.physical_page) || r.physical_page<1 || r.physical_page>1_000_000 ||
        (old && (old.file_id!==r.file_id || old.source_id!==r.source_id || (e.kind!=="reader_progress" && old.physical_page!==r.physical_page) ||
          (e.kind==="highlight" && (old.selected_text!==r.selected_text || old.rectangles!==r.rectangles))))) throw new Error("sync_identity_changed");
  }
  const columns = db.prepare(`PRAGMA table_info(${tables[e.kind]})`).all();
  if (e.kind==="evidence" && !Object.hasOwn(r,"collection_image_json") && columns.some(c=>c.name==="collection_image_json")) r.collection_image_json=null;
  if (e.kind==="manuscript" && columns.some(c=>c.name==="authored_review_json")) {
    if (!Object.hasOwn(r,"authored_review_json")) r.authored_review_json=null;
    if (r.authored_review_json!==null && typeof r.authored_review_json!=="string") throw new Error("sync_response_invalid");
  }
  if (Object.keys(r).length!==columns.length || columns.some(c=>!Object.hasOwn(r,c.name))) throw new Error("sync_schema_incompatible");
}

function* privateNotes(doc) {
  for (const block of doc.blocks) for (const run of manuscriptBlockRuns(block)) {
    const link=run.sourceLink;
    if (run.type==="footnote" && link?.fileId && !link.libraryId && !link.projectSourceId) yield run;
  }
}

// Only the page reference accompanies a personal manuscript. Never upload a
// source-bound card, or turn a stale/mismatched card into an unverified link.
function projectPrivateNotes(db,account,row) {
  if (!row.content_json?.includes('"evidenceCardId"')) return true;
  const doc=JSON.parse(row.content_json);
  let lookup;
  for (const {sourceLink:link} of privateNotes(doc)) {
    if (!link.evidenceCardId) continue;
    lookup ??= db.prepare(`SELECT 1 FROM research_project_evidence WHERE account_id=? AND project_id=? AND id=?
      AND archived_at IS NULL AND library_id IS NULL AND project_source_id IS NULL
      AND file_id=? AND source_id=? AND physical_page=?`);
    if (!link.sourceId || !link.physicalPage ||
        !lookup.get(account,row.project_id,link.evidenceCardId,link.fileId,link.sourceId,link.physicalPage)) return false;
    link.evidenceCardId=null;
  }
  if (lookup) row.content_json=JSON.stringify(doc);
  return true;
}

// Keep exact device bindings on echo and remote edits. A second card on
// the same page, a new note or a replacement edition must never inherit one.
function restorePrivateNotes(old,row) {
  if (!old.content_json.includes('"evidenceCardId"') || !row.content_json.includes('"fileId"')) return;
  const prior=new Map();
  for (const note of privateNotes(JSON.parse(old.content_json))) {
    if (note.sourceLink.evidenceCardId) prior.set(note.id,note.sourceLink);
  }
  if (!prior.size) return;
  const doc=JSON.parse(row.content_json);
  for (const {id,sourceLink:link} of privateNotes(doc)) {
    const prev=prior.get(id);
    if (prev && !link.evidenceCardId && prev.fileId===link.fileId && prev.sourceId===link.sourceId &&
        prev.physicalPage===link.physicalPage && prev.locator===link.locator) link.evidenceCardId=prev.evidenceCardId;
  }
  row.content_json=JSON.stringify(doc);
}

function materialize(db,account,e) {
  if(collectionKind(e.kind)){
    writeCollection(db,account,e);
    remember(db,account,e.kind,e.id,e.version,fingerprint(get(db,account,e.kind,e.id)));
    return;
  }
  const old=get(db,account,e.kind,e.id), table=tables[e.kind], row=e.record;
  function snapshot(draft) {
    if (e.kind!=="manuscript" || !draft) return;
    const review=Object.hasOwn(draft,"authored_review_json");
    db.prepare(`INSERT INTO research_manuscript_revisions
      (id,manuscript_id,account_id,revision,title,content_json,word_count,footnote_count,change_summary,created_at${review?",authored_review_json":""})
      VALUES (?,?,?,?,?,?,?,?,?,?${review?",?":""}) ON CONFLICT(manuscript_id,revision) DO NOTHING`)
      .run(randomUUID(),draft.id,account,draft.revision,draft.title,draft.content_json,draft.word_count,draft.footnote_count,"Workstation sync",draft.updated_at,...(review?[draft.authored_review_json]:[]));
  }
  snapshot(old);
  if (!row) {
    if (old && (e.kind==="reader_progress" || e.kind==="highlight")) {
      db.prepare(`DELETE FROM ${table} WHERE account_id=? AND ${e.kind==="reader_progress"?"source_id":"id"}=?`).run(account,entityId(db,account,e.kind,e.id));
    } else if (old && e.kind==="project_source") {
      db.prepare(`UPDATE research_project_sources SET archived_at=COALESCE(archived_at,?),note='',
        legacy_source_id=NULL,bibliography_json=CASE WHEN kind='fileless_bibliography' THEN '{}' ELSE NULL END,revision=revision+1
        WHERE account_id=? AND id=? AND (archived_at IS NULL OR note<>'' OR legacy_source_id IS NOT NULL OR (bibliography_json IS NOT NULL AND bibliography_json<>'{}'))`)
        .run(new Date().toISOString(),account,e.id);
    } else if (old && e.kind==="page_note") {
      // The canonical schema retains note identities and requires a nonempty body. Erase the
      // private payload on this clean replica while leaving the original untouched on the server.
      db.prepare(`UPDATE personal_page_notes SET body='—', locator=NULL, deleted_at=COALESCE(deleted_at,?),revision=revision+1
        WHERE account_id=? AND id=? AND (body<>'—' OR locator IS NOT NULL OR deleted_at IS NULL)`).run(new Date().toISOString(),account,e.id);
    } else if (old && e.kind==="evidence") {
      // A source can become restricted after materialization. Retain only an identity tombstone.
      db.prepare(`UPDATE research_project_evidence SET archived_at=COALESCE(archived_at,?),original_text='',translation_text='',analysis_note='',
        ${Object.hasOwn(old,"collection_image_json") ? "collection_image_json=NULL," : ""}
        physical_page=NULL,locator=NULL,claim_ref=NULL,conflict_group_id=NULL,stance='neutral',revision=revision+1 WHERE account_id=? AND id=?`)
        .run(new Date().toISOString(),account,e.id);
    } else if (old && old.archived_at===null) db.prepare(`UPDATE ${table} SET archived_at=?,revision=revision+1 WHERE account_id=? AND id=?`)
      .run(new Date().toISOString(),account,e.id);
  } else if (!old) {
    const cols=Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(()=>"?").join(",")})`).run(...cols.map(c=>row[c]));
  } else {
    if (e.kind!=="project" && !readerKind(e.kind) && old.project_id!==e.projectId) throw new Error("sync_identity_changed");
    if (e.kind==="manuscript") restorePrivateNotes(old,row);
    const cols=Object.keys(row).filter(c=>!["id","account_id","project_id","created_at","revision"].includes(c));
    const changed=cols.filter(c=>old[c]!==row[c]);
    const substantive=changed.some(c=>c!=="updated_at");
    // The device is itself a CAS authority for its open editors. A remote replacement must invalidate any outstanding local revision.
    const revision=substantive ? Math.max(old.revision+1,row.revision) : Math.max(old.revision,row.revision);
    // An updated_at-only echo (e.g. pull after our own push) changes no content; skipping the no-op UPDATE
    // preserves local timestamps so concurrent research read revalidations do not fail with source_changed.
    if (substantive || revision!==old.revision) {
      const assignments=[...changed.map(c=>c+"=?"),"revision=?"];
      db.prepare(`UPDATE ${table} SET ${assignments.join(",")} WHERE account_id=? AND ${e.kind==="reader_progress"?"source_id":"id"}=?`)
        .run(...changed.map(c=>row[c]),revision,account,entityId(db,account,e.kind,e.id));
    }
  }
  const current=get(db,account,e.kind,e.id);
  snapshot(current);
  remember(db,account,e.kind,e.id,e.version,fingerprint(current));
}

function applyRemote(db,account,e) {
  validate(db,account,e);
  if(e.kind==="collection_item" && e.record)bindCollectionItem(db,account,e.projectId,e.record.file_id);
  const base=baseRow(db,e.kind,e.id), old=get(db,account,e.kind,e.id);
  if (base && e.version < base.version) return;
  if (e.kind==="translation" && e.revokedTranslation) {
    db.prepare("DELETE FROM device_sync_attempt WHERE kind=? AND id=?").run(e.kind,e.id);
    const pending=old && (!base || base.conflict_json || base.local_hash!==fingerprint(old));
    materialize(db,account,e);
    // An archived private draft stays hidden until a fresh authorized revision can be compared.
    if (pending) remember(db,account,e.kind,e.id,e.version,"revoked",JSON.stringify(e));
    return;
  }
  if(collectionKind(e.kind)){
    if(e.kind==="collection_item" && e.revokedCollectionItem && !e.record){
      db.prepare("DELETE FROM device_sync_attempt WHERE kind=? AND id=?").run(e.kind,e.id);
      materialize(db,account,e);return;
    }
    if(e.kind==="collection" && !possibleParent(db,account,e.id,e.record.parent_id)){
      remember(db,account,e.kind,e.id,e.version,base?.local_hash??fingerprint(null),JSON.stringify(e));return;
    }
    if(fingerprint(old)===fingerprint(e.record)){materialize(db,account,e);return;}
  }
  if (e.kind==="project_source") {
    // The only edit to an existing source is archiving it. Preserve that intent across
    // concurrent library or parent visibility changes, without retaining a restricted note.
    if (!base && old && e.record && !old.archived_at && old.note===e.record.note && old.bibliography_json===e.record.bibliography_json) {
      materialize(db,account,e);
      return;
    }
    const localArchive = old?.archived_at && (!base || base.local_hash!==fingerprint(old));
    if (!e.record || localArchive) {
      db.prepare("DELETE FROM device_sync_attempt WHERE kind=? AND id=?").run(e.kind,e.id);
      if (!e.record) materialize(db,account,e);
      if (localArchive && !e.archivedSource) remember(db,account,e.kind,e.id,e.version,"archive-pending");
      return;
    }
  }
  const hash=fingerprint(old);
  if (base?.version === e.version && !base.conflict_json) {
    // A receipt can precede materialization. Preserve edits made after it.
    if (base.local_hash===hash) materialize(db,account,e);
    return;
  }
  if ((base ? base.local_hash!==hash || base.conflict_json : !!old)) {
    remember(db,account,e.kind,e.id,e.version,base?.local_hash ?? fingerprint(null),JSON.stringify(e));
  } else materialize(db,account,e);
}

function applyImageSource(db,account,entry,source) {
  if (source?.kind!=="project_source" || source.projectId!==entry.projectId || source.id!==entry.record.project_source_id ||
    source.record?.kind!=="fileless_bibliography") throw new Error("sync_response_invalid");
  validate(db,account,source);
  const old=get(db,account,source.kind,source.id);
  if (source.record.archived_at) {
    if (source.record.bibliography_json!=="{}" || source.record.note!=="") throw new Error("sync_response_invalid");
    if (!old) materialize(db,account,source);
    else applyRemote(db,account,{...source,record:null,archivedSource:true});
    return;
  }
  if (old && !old.archived_at && old.bibliography_json!==source.record.bibliography_json) throw new Error("sync_identity_changed");
  applyRemote(db,account,source);
}

function* dirty(db,account) {
  const collections=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workstation_collection_keys'").get();
  const itemKeys=collections?"LEFT JOIN workstation_collection_keys c ON v.kind='collection_item' AND c.account_id=v.account_id AND c.entity_id=v.entity_id":"";
  const supportedKinds = Object.keys(tables).filter(kind=>kind!=="translation" || hasTranslations(db)).map(k => `'${k}'`).join(",");
  // Stream the small identity index; only a single research row is in memory at once.
  for (const h of db.prepare(`SELECT v.kind,v.entity_id,v.project_id FROM workstation_sync_versions v
      LEFT JOIN workstation_progress_keys k ON v.kind='reader_progress' AND k.account_id=v.account_id AND k.source_id=v.entity_id
      ${itemKeys}
      LEFT JOIN device_sync_base b ON b.kind=v.kind AND b.id=COALESCE(k.wire_id,${collections?"c.wire_id,":""}v.entity_id)
      WHERE v.account_id=? AND v.kind IN (${supportedKinds}) AND v.version<>COALESCE(b.local_version,0) AND b.conflict_json IS NULL
      ORDER BY CASE v.kind WHEN 'project' THEN 0 WHEN 'project_source' THEN 1 WHEN 'manuscript' THEN 3 ELSE 2 END,v.version`).iterate(account)) {
    if (!Object.hasOwn(tables, h.kind)) continue;
    if(h.kind==="collection_item")h.entity_id=bindCollectionItem(db,account,h.project_id,h.entity_id.slice(h.project_id.length+1));
    if (h.kind==="reader_progress") h.project_id=h.entity_id=bindProgress(db,account,h.entity_id);
    const base=baseRow(db,h.kind,h.entity_id), row=get(db,account,h.kind,h.entity_id);
    if (h.kind==="project_source" && !base && row?.archived_at) continue;
    if (base?.conflict_json || (!base && !row) || (row && h.kind==="evidence" && !syncableEvidence(row))) continue;
    if (h.kind!=="project" && !readerKind(h.kind) && !collectionKind(h.kind)) {
      const parent=get(db,account,"project",h.project_id);
      if (!parent || parent.archived_at!==null || parent.status==="archived" || baseRow(db,"project",h.project_id)?.conflict_json) continue;
    }
    const hash=fingerprint(row);
    if (base?.local_hash!==hash) yield {h,base,row:row ?? null,hash};
  }
}

// A membership invitation needs only the new parent and its explicitly selected Library source.
// These records use the existing private sync protocol. The published brief has its own projection.
function missingShareRecords(db,account,{projectId,material,manuscriptId}) {
  if (manuscriptId !== undefined) {
    if (!validId(manuscriptId) || material) return [];
    const draft=get(db,account,"manuscript",manuscriptId);
    if (!draft || draft.archived_at || baseRow(db,"manuscript",manuscriptId)) return [];
    projectId=draft.project_id;
  }
  const project=get(db,account,"project",projectId);
  if (!project || project.archived_at || project.status==="archived") return [];
  const ids=[{kind:"project",entity_id:projectId,project_id:projectId}];
  if (manuscriptId) ids.push({kind:"manuscript",entity_id:manuscriptId,project_id:projectId});
  if (material) {
    if (!validId(material.projectSourceId)) return [];
    const source=get(db,account,"project_source",material.projectSourceId);
    if (!source || source.project_id!==projectId || source.archived_at || source.kind!=="library_holding"
      || source.library_id!==material.libraryId || source.file_id!==material.fileId || source.source_id!==material.sourceId) return [];
    ids.push({kind:"project_source",entity_id:source.id,project_id:projectId});
  }
  return ids.filter(h=>!baseRow(db,h.kind,h.entity_id));
}

export class DesktopIncrementalSyncEngine {
  constructor({databasePath}) { this.databasePath=databasePath; }

  getSyncStatus(account,allowedReaderRecords=new Set()) {
    const db=openDevice(this.databasePath,account);
    try {
      const cp=db.prepare("SELECT * FROM device_sync_checkpoint WHERE id=1").get();
      const conflicts=db.prepare("SELECT kind,id,conflict_json FROM device_sync_base WHERE conflict_json IS NOT NULL ORDER BY kind,id").all().filter(row=>Object.hasOwn(tables,row.kind) && (!readerKind(row.kind) || allowedReaderRecords.has(row.kind+":"+row.id))).map(row=>{
        const remote=JSON.parse(row.conflict_json);
        const local=get(db,account,row.kind,row.id) ?? null;
        return {kind:row.kind,id:row.id,localHash:fingerprint(local),version:remote.version,
          canKeepLocal:canKeepDeviceVersion(row.kind,remote),
          local:conflictPreview(db,account,row.kind,local),remote:conflictPreview(db,account,row.kind,remote.record)};
      });
      const deferred=db.prepare("SELECT count(*) total,COUNT(CASE WHEN kind='page_note' THEN 1 END) notes FROM device_sync_reader_retry").get();
      let pendingCount=0,pendingSources=0,pendingCollections=0,pendingImages=0,pendingTranslations=0;
      // A skipped download can be locally clean. Remember it across restarts
      // without scanning or parsing every manuscript on each status refresh.
      const legacyReview=cp && cp.page_notes<authoredReviewMarker;
      const deferredReviews=new Set(legacyReview ? db.prepare(
        "SELECT id FROM device_sync_base WHERE kind='manuscript' AND review_deferred=1").all().map(row=>row.id) : []);
      if (legacyReview) for (const attempt of db.prepare("SELECT id,payload FROM device_sync_attempt WHERE kind='manuscript'").iterate()) {
        if (needsReviewSync(JSON.parse(attempt.payload).record)) deferredReviews.add(attempt.id);
      }
      for (const {h,row,base} of dirty(db,account)) {
        if (legacyReview && h.kind==="manuscript" && needsReviewSync(row,base)) deferredReviews.add(h.entity_id);
        pendingCount++;
        if (h.kind==="project_source") pendingSources++;
        if (h.kind==="translation") pendingTranslations++;
        if (h.kind==="evidence" && imageId(h.entity_id)) pendingImages++;
        if(collectionKind(h.kind)) pendingCollections++;
      }
      const deferredItems=db.prepare("SELECT COUNT(*) n FROM device_sync_collection_retry").get().n;
      const marker=(cp?.page_notes ?? 0)%authoredReviewMarker, legacy=marker%translationMarker;
      const scope=["collection","collection_item","project","memory","standalone_fileless_evidence","collection_images","project_source","manuscript","page_note","highlight","reader_progress"];
      if (marker>=translationMarker) scope.push("translation");
      return {accountId:account,deferredCollections:cp && ![5,6,9,10].includes(legacy)?pendingCollections:0,deferredCollectionItems:deferredItems,scope,pendingCount,
        deferredManuscriptReviews:deferredReviews.size,
        deferredTranslations:cp && marker<translationMarker ? pendingTranslations : 0,
        deferredProjectSources:cp && legacy<3 ? pendingSources : 0,deferredCollectionImages:cp && legacy<7 ? pendingImages : 0,deferredPageNotes:deferred.notes,deferredReaderRecords:deferred.total,conflictCount:conflicts.length,conflicts,
        cursor:cp?.cursor ?? null,lastSyncedAt:cp?.last_synced_at ?? null};
    } finally { db.close(); }
  }

  async readableReaderConflicts(account,authorize) {
    const allowed=new Set();
    if (!authorize) return allowed;
    const db=openDevice(this.databasePath,account);
    try {
      const notes=db.prepare("SELECT kind,id,conflict_json FROM device_sync_base WHERE kind IN ('page_note','highlight','reader_progress','translation') AND conflict_json IS NOT NULL").all();
      for (const {kind,id,conflict_json} of notes) {
        const local=get(db,account,kind,id);
        if (kind==="translation" && (!local || JSON.parse(conflict_json).revokedTranslation || !projectReadable(db,account,local))) continue;
        try { if (local && await authorizeReader(kind,local,authorize)) allowed.add(kind+":"+id); }
        catch { /* No current source authorization to disclose this conflict. */ }
      }
      return allowed;
    } finally { db.close(); }
  }
  resolveConflict(account,{accountId,kind,id,version,localHash,resolution},allowedReaderRecords=new Set()) {
    if (readerKind(kind) && !allowedReaderRecords.has(kind+":"+id)) throw new Error("sync_record_unavailable");
    if (!Object.hasOwn(tables,kind) || !validId(id) || !["keep_local","keep_remote"].includes(resolution)) throw new Error("sync_resolution_invalid");
    const db=openDevice(this.databasePath,account);
    try { return transaction(db,()=>{
      const b=baseRow(db,kind,id);
      if (accountId!==account || !b?.conflict_json || b.version!==version || fingerprint(get(db,account,kind,id))!==localHash) throw new Error("sync_conflict_changed");
      const e=JSON.parse(b.conflict_json);
      if (kind==="translation" && (e.revokedTranslation || !projectReadable(db,account,get(db,account,kind,id)))) throw new Error("sync_record_unavailable");
      if (resolution==="keep_remote") materialize(db,account,e);
      else {
        if (!canKeepDeviceVersion(kind,e)) throw new Error("sync_record_unavailable");
        if (kind==="translation" && b.local_hash==="revoked") db.prepare("UPDATE document_translations SET archived_at=NULL,revision=revision+1 WHERE account_id=? AND id=?").run(account,id);
        // Choosing a plain device draft over a reviewed cloud draft must
        // not reattach the rejected cloud threads on the next push.
        const replaceReview=kind==="manuscript" && needsReviewSync(e.record);
        remember(db,account,kind,id,b.version,replaceReview?"pending-review":"pending");
      }
      return {ok:true};
    }); } finally { db.close(); }
  }

  async sync(account,{origin,cookieHeader,isCurrentBinding,fetchImpl=globalThis.fetch,prepareReaderSource,retireReaderGeneration,prepareCollectionResource,sharing,signal}) {
    const base=new URL(origin);
    if (base.origin!==origin || base.username || base.password || (base.protocol!=="https:" &&
      !(base.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(base.hostname))) || !cookieHeader) throw new Error("sync_authority_required");
    const auth=async()=>{signal?.throwIfAborted();if (!await isCurrentBinding()) throw new Error("sync_session_changed");};
    const request=async(path,operation)=>{
      await auth();
      const res=await fetchImpl(base.origin+path,{method:operation?"POST":"GET",redirect:"error",signal,
        headers:{accept:"application/json",cookie:cookieHeader,...(operation?{origin:base.origin,"content-type":"application/json"}:{})},
        ...(operation?{body:operation}:{})});
      await auth(); const body=await readBoundedJson(res,18*1024*1024); await auth();
      if (res.status===400 && body.error==="sync_operation_invalid" && unversionedCore(res) &&
          /^\/api\/sync\/entry\?kind=manuscript&id=[A-Za-z0-9_-]{1,128}&include=authored_review$/u.test(path))
        throw new Error("sync_server_upgrade_required");
      if (!res.ok && !(res.status===400 && path.startsWith("/api/sync/pull?") && body.error==="sync_protocol_invalid") && !(res.status===409 && operation && body.error==="sync_conflict")
        && !(res.status===422 && path==="/api/sync/push" && ["sync_collection_resource_unavailable","sync_translation_source_unavailable"].includes(body.error))
        && !(res.status===422 && path==="/api/sync/push/manuscript" && body.error==="sync_citation_unavailable")) throw new Error("sync_http_"+res.status);
      return body;
    };
    const session=await request("/api/auth/session");
    if (session?.account?.id!==account) throw new Error("sync_session_changed");
    const db=openDevice(this.databasePath,account);
    try {
      const shareRecords=sharing ? missingShareRecords(db,account,sharing) : null;
      if (shareRecords?.length===0) return {pushedCount:0};
      let pushedCount=0,pulledCount=0,collectionsChanged=false,translationsChanged=false;
      const unavailableCitations = new Set();
      const readerEnabled=typeof prepareReaderSource==="function";
      // Negotiate before replaying frozen writes so an older server still syncs the scopes it supports.
      const priorScope=readerEnabled ? "manuscripts,page_notes,highlights,progress" : "manuscripts";
      const priorMarker=readerEnabled ? 2 : 0;
      const sourcesMarker=readerEnabled?4:3,sourcesScope=priorScope+",project_sources";
      const collectionCapable=typeof prepareCollectionResource==="function" &&
        !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workstation_collection_keys'").get();
      const imageCapable=!shareRecords && db.prepare("PRAGMA table_info(research_project_evidence)").all().some(c=>c.name==="collection_image_json");
      const previousMarker=collectionCapable?sourcesMarker+2:sourcesMarker;
      const previousScope=sourcesScope+(collectionCapable?",collections":"");
      const translationCapable=!shareRecords && readerEnabled && hasTranslations(db);
      const reviewCapable=db.prepare("PRAGMA table_info(research_manuscripts)").all().some(c=>c.name==="authored_review_json");
      let desired,include,firstPage,imagesEnabled=false,translationsEnabled=false,reviewEnabled=false;
      const checkpoint=db.prepare("SELECT cursor,page_notes FROM device_sync_checkpoint WHERE id=1").get();
      const readPage=cursor=>request("/api/sync/pull?protocol="+protocol+"&include="+include+(cursor?"&cursor="+encodeURIComponent(cursor):""));
      // Try the current projection once, then negotiate the independently released older scopes.
      const scopes=[[true,true,false],[true,false,false],[false,true,false],[false,false,false]];
      if (reviewCapable) scopes.unshift([translationCapable,imageCapable,true]);
      if (!shareRecords) for (const [translations,images,review] of scopes) {
        if ((translations && !translationCapable) || (images && !imageCapable)) continue;
        include=previousScope+(translations?",translations":"")+(images?",collection_images":"")+(review?",authored_review":"");
        desired=previousMarker+(translations?translationMarker:0)+(images?4:0)+(review?authoredReviewMarker:0);
        firstPage=await readPage(checkpoint?.page_notes===desired ? checkpoint.cursor : null);
        if (firstPage.error!=="sync_protocol_invalid") {
          reviewEnabled=review;
          translationsEnabled=translations;
          imagesEnabled=images;
          break;
        }
      }
      const collectionsEnabled=!shareRecords && collectionCapable && firstPage.error!=="sync_protocol_invalid";
      if(!shareRecords && collectionCapable && !collectionsEnabled){
        include=sourcesScope;desired=sourcesMarker;
        firstPage=await readPage(checkpoint?.page_notes===desired?checkpoint.cursor:null);
      }
      const sourcesEnabled=firstPage?.error!=="sync_protocol_invalid";
      if (!sourcesEnabled) {
        include=priorScope; desired=priorMarker;
        firstPage=await readPage(checkpoint?.page_notes===desired ? checkpoint.cursor : null);
      }
      if (firstPage?.error) throw new Error("sync_protocol_invalid");
      // Never persist a cloud body until the native Reader independently verifies its source.
      const grantReaderSource=async (kind,source)=>{
        try { return await authorizeReader(kind,source,prepareReaderSource); }
        catch { return false; }
      };
      let progressKeysChecked=false;
      const prepareReaderEntry=async e=>{
        validate(db,account,e);
        // A restored device can receive a tombstone before dirty() has assigned
        // the first wire ID. Recover only this account's unbound progress keys.
        if (e.kind==="reader_progress" && !e.record && !entityId(db,account,e.kind,e.id) && !progressKeysChecked) {
          transaction(db,()=>{
            const missing=db.prepare(`SELECT p.source_id FROM personal_reader_progress p
              WHERE p.account_id=? AND NOT EXISTS (SELECT 1 FROM workstation_progress_keys k
                WHERE k.account_id=p.account_id AND k.source_id=p.source_id)`);
            for (const row of missing.iterate(account)) bindProgress(db,account,row.source_id);
          });
          progressKeysChecked=true;
        }
        const source=e.record ?? get(db,account,e.kind,e.id);
        if (!source) return true;
        if (e.record) return grantReaderSource(e.kind,source);
        if (e.kind==="translation" && (!e.revokedTranslationSource || !source.file_id)) return true;
        // The server has removed this source from the authorized projection. Retire the existing
        // offline lease even if the connection drops immediately after receiving this page.
        if (retireReaderGeneration) await retireReaderGeneration(source.file_id,source.source_id);
        else await authorizeReader(e.kind,source,prepareReaderSource);
        return true;
      };
      const applyReaderEntry=(e,granted)=>{
        if (e.kind==="translation") {
          if (e.record && !projectReadable(db,account,e.record)) granted=false;
          if (granted) translationsChanged=true;
        }
        if (granted) {
          if (e.kind==="reader_progress" && e.record) bindProgress(db,account,e.record.source_id);
          applyRemote(db,account,e);
          db.prepare("DELETE FROM device_sync_reader_retry WHERE kind=? AND id=?").run(e.kind,e.id);
        } else db.prepare("INSERT OR IGNORE INTO device_sync_reader_retry(kind,id) VALUES(?,?)").run(e.kind,e.id);
      };
      const prepareItem=async e=>{
        validate(db,account,e);
        if(!e.record)return true;
        try{return await prepareCollectionResource(e.record.file_id)===true;}catch{return false;}
      };
      const applyItem=(e,ready)=>{
        if(ready){
          collectionsChanged=true;
          applyRemote(db,account,e);
          db.prepare("DELETE FROM device_sync_collection_retry WHERE id=?").run(e.id);
        }else if(db.prepare("INSERT OR IGNORE INTO device_sync_collection_retry(id) VALUES(?)").run(e.id).changes)collectionsChanged=true;
      };
      const requireFullReview=entry=>{
        if (reviewEnabled && entry?.kind==="manuscript" && entry.record && !Object.hasOwn(entry.record,"authored_review_json"))
          throw new Error("sync_response_invalid");
      };
      const probeReview=async id=>{
        const probe=await request("/api/sync/entry?kind=manuscript&id="+encodeURIComponent(id)+"&include=authored_review");
        if (probe.accountId!==account || probe.protocol!==protocol ||
            probe.entry!==null && (probe.entry?.kind!=="manuscript" || probe.entry.id!==id)) throw new Error("sync_response_invalid");
        reviewEnabled=true;
        requireFullReview(probe.entry);
      };
      const unavailableTranslations=new Set();
      const sendAttempt=async a=>{
        if (!Object.hasOwn(tables,a.kind) || (a.kind==="translation" && !translationsEnabled)) return;
        if(collectionKind(a.kind) && !collectionsEnabled)return;
        if (a.kind==="evidence" && imageId(a.id) && !imagesEnabled) return;

        if (a.kind==="project_source" && !sourcesEnabled) return;
        if (readerKind(a.kind)) {
          const note=JSON.parse(a.payload).record;
          if (!note || !readerEnabled || (a.kind==="translation" && !projectReadable(db,account,note)) || !await grantReaderSource(a.kind,note)) return;
          await auth();
        }
        if (a.kind==="manuscript" && !reviewEnabled && needsReviewSync(JSON.parse(a.payload).record)) {
          // Legacy Core silently ignores unknown fields. Keep the operation pending instead.
          if (!shareRecords) return;
          await probeReview(a.id);
        }
        const ack=await request(a.kind==="manuscript" ? "/api/sync/push/manuscript" : "/api/sync/push",a.payload);
        if (ack.error==="sync_translation_source_unavailable") {
          if (a.kind!=="translation") throw new Error("sync_response_invalid");
          // Drop the rejected snapshot so the next sync picks up any newer offline revision.
          db.prepare("DELETE FROM device_sync_attempt WHERE operation_id=?").run(a.operation_id);
          unavailableTranslations.add(a.id);
          return;
        }
        if(ack.error==="sync_collection_resource_unavailable"){
          if(a.kind!=="collection_item")throw new Error("sync_response_invalid");
          const op=JSON.parse(a.payload);
          transaction(db,()=>{
            materialize(db,account,{kind:a.kind,id:a.id,projectId:op.projectId,version:op.base,record:null});
            db.prepare("DELETE FROM device_sync_attempt WHERE operation_id=?").run(a.operation_id);
            db.prepare("DELETE FROM device_sync_collection_retry WHERE id=?").run(a.id);
          });
          collectionsChanged=true;return;
        }
        if (ack.error==="sync_citation_unavailable") {
          // The cloud rejected this exact draft before committing. Retain the local edits and allow
          // a corrected citation (or restored authority) to be submitted on the next sync.
          db.prepare("DELETE FROM device_sync_attempt WHERE operation_id=?").run(a.operation_id);
          unavailableCitations.add(a.id);
          return;
        }
        if (ack.error==="sync_conflict") {
          const entryScope=a.kind==="evidence" && imagesEnabled ? "&include=collection_images" :
            a.kind==="manuscript" && reviewEnabled ? "&include=authored_review" : "";
          const state=await request("/api/sync/entry?kind="+a.kind+"&id="+encodeURIComponent(a.id)+entryScope);
          if (state.accountId!==account || state.protocol!==protocol) throw new Error("sync_response_invalid");
          const e=state.entry;
          requireFullReview(e);
          if (e !== null) validate(db,account,e);
          if (e && (e.kind!==a.kind || e.id!==a.id)) throw new Error("sync_response_invalid");
          if (readerKind(a.kind) && e && !await prepareReaderEntry(e)) return;
          if(a.kind==="collection_item" && e && !await prepareItem(e))return;
          await auth();
          const original=JSON.parse(a.payload);
          // The parent may have been archived while the first upload was offline. With no
          // remote head, retry the latest local draft when its project is active again.
          if (a.kind==="manuscript" && original.base===0 && e===null) {
            db.prepare("DELETE FROM device_sync_attempt WHERE operation_id=?").run(a.operation_id);
            return;
          }
          const conflict=e ?? {kind:a.kind,id:a.id,projectId:original.projectId,version:original.base,record:null};
          transaction(db,()=>{
            if (a.kind==="translation" && conflict.revokedTranslation) applyReaderEntry(conflict,true);
            else if(a.kind==="collection_item" && conflict.revokedCollectionItem)materialize(db,account,conflict);
            else remember(db,account,a.kind,a.id,conflict.version,"conflict",JSON.stringify(conflict));
            db.prepare("DELETE FROM device_sync_attempt WHERE operation_id=?").run(a.operation_id);
          });
          return;
        }
        if (ack.protocol!==protocol || ack.accountId!==account || ack.operationId!==a.operation_id || !Number.isSafeInteger(ack.version) || ack.version<1) throw new Error("sync_response_invalid");
        transaction(db,()=>{
          remember(db,account,a.kind,a.id,ack.version,a.local_hash);
          db.prepare("DELETE FROM device_sync_attempt WHERE operation_id=?").run(a.operation_id);
        });
        pushedCount++;
      };
      const replay=shareRecords
        ? shareRecords.map(h=>db.prepare("SELECT * FROM device_sync_attempt WHERE kind=? AND id=?").get(h.kind,h.entity_id)).filter(Boolean)
        : db.prepare("SELECT * FROM device_sync_attempt ORDER BY rowid").all();
      for (const a of replay) await sendAttempt(a);
      if (readerEnabled) {
        for (const {kind,id} of db.prepare("SELECT kind,id FROM device_sync_reader_retry ORDER BY rowid").all()) {
          if (!readerKind(kind) || (kind==="translation" && !translationsEnabled)) continue;
          const result=await request("/api/sync/entry?kind="+kind+"&id="+encodeURIComponent(id));
          if (result.protocol!==protocol || result.accountId!==account || result.entry?.kind!==kind || result.entry.id!==id)
            throw new Error("sync_response_invalid");
          const granted=await prepareReaderEntry(result.entry);
          await auth();
          transaction(db,()=>applyReaderEntry(result.entry,granted));
        }
      }
      if(collectionsEnabled){
        for(const {id} of db.prepare("SELECT id FROM device_sync_collection_retry").all()){
          const result=await request("/api/sync/entry?kind=collection_item&id="+encodeURIComponent(id));
          if(result.protocol!==protocol || result.accountId!==account || result.entry?.kind!=="collection_item" || result.entry.id!==id)
            throw new Error("sync_response_invalid");
          const ready=await prepareItem(result.entry);await auth();
          transaction(db,()=>applyItem(result.entry,ready));
        }
      }
      const pull=async()=>{
        const checkpoint=db.prepare("SELECT cursor,page_notes FROM device_sync_checkpoint WHERE id=1").get();
        if (checkpoint && checkpoint.page_notes!==desired) db.prepare("UPDATE device_sync_checkpoint SET cursor=NULL,page_notes=? WHERE id=1").run(desired);
        let cursor=checkpoint?.page_notes===desired ? checkpoint.cursor : null;
        for (;;) {
          const page=firstPage ?? await readPage(cursor);
          firstPage=null;
          if (page.protocol!==protocol || page.accountId!==account || !Array.isArray(page.changes) || page.changes.length>64 ||
            typeof page.complete!=="boolean" || !cursorPattern.test(page.cursor) || !page.complete && (!page.changes.length || page.cursor===cursor)) throw new Error("sync_response_invalid");
          const grants=new Map();
          for (const change of page.changes) {
            if(collectionKind(change?.entry?.kind)){
              collectionsChanged=true;
              if(!collectionsEnabled || change.parent!==null || !Array.isArray(change.ancestors) || change.ancestors.length>200)throw new Error("sync_response_invalid");
              const e=change.entry;validate(db,account,e);
              let parentId=null;
              for(const ancestor of change.ancestors){
                validate(db,account,ancestor);
                if(ancestor.kind!=="collection" || ancestor.record.parent_id!==parentId)throw new Error("sync_response_invalid");
                parentId=ancestor.id;
              }
              if(parentId!==(e.kind==="collection"?e.record.parent_id:e.projectId))throw new Error("sync_response_invalid");
              if(e.kind==="collection_item")grants.set("collection_item:"+e.id,await prepareItem(e));
            }
            if (change?.entry?.kind==="project_source") {
              const e=change.entry;
              if (!sourcesEnabled) throw new Error("sync_response_invalid");
              validate(db,account,e);
              if (e.revokedHolding===true && e.record===null) {
                const old=get(db,account,e.kind,e.id);
                if (old?.kind==="library_holding" && retireReaderGeneration) await retireReaderGeneration(old.file_id,old.source_id);
              }
            }
            if (!readerKind(change?.entry?.kind)) continue;
            const translation=change.entry.kind==="translation";
            const project=translation && change.entry.record?.project_id;
            if (!readerEnabled || (translation && !translationsEnabled) || (project ? change.parent?.kind!=="project" || change.parent.id!==project : change.parent!==null)) throw new Error("sync_response_invalid");
            grants.set(change.entry.kind+":"+change.entry.id,await prepareReaderEntry(change.entry));
          }
          await auth();
          let last=Number((cursor ?? "0").split(".")[0]);
          transaction(db,()=>{
            for (const {entry,parent,ancestors,source} of page.changes) {
              if (!entry || entry.version<=last) throw new Error("sync_response_invalid");
              if (entry.kind!=="project" && !readerKind(entry.kind) && !collectionKind(entry.kind) && (!parent || parent.kind!=="project" || parent.id!==entry.projectId)) throw new Error("sync_response_invalid");
              if(collectionKind(entry.kind))for(const ancestor of ancestors)applyRemote(db,account,ancestor);
              if (parent) applyRemote(db,account,parent);
              if (entry.kind==="evidence" && imageId(entry.id)) {
                if (!imagesEnabled) {
                  if (entry.record!==null) throw new Error("sync_response_invalid");
                  last=entry.version;
                  continue;
                }
                if (entry.record) applyImageSource(db,account,entry,source);
              }
              requireFullReview(entry);
              // A temporarily downgraded Core cannot describe ownership. Retain the full local draft
              // until the next projection upgrade replays it. Archive tombstones still take effect.
              if (entry.kind==="manuscript" && entry.record && !reviewEnabled &&
                  needsReviewSync(get(db,account,entry.kind,entry.id),baseRow(db,entry.kind,entry.id))) {
                validate(db,account,entry);
                db.prepare("UPDATE device_sync_base SET review_deferred=1 WHERE kind='manuscript' AND id=?").run(entry.id);
                last=entry.version;
                continue;
              }
              if (readerKind(entry.kind)) applyReaderEntry(entry,grants.get(entry.kind+":"+entry.id));
              else if(entry.kind==="collection_item")applyItem(entry,grants.get("collection_item:"+entry.id));
              else applyRemote(db,account,entry);
              last=entry.version;
            }
            if (Number(page.cursor.split(".")[0])!==last) throw new Error("sync_cursor_invalid");
            db.prepare("INSERT INTO device_sync_checkpoint(id,cursor,last_synced_at,page_notes) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor,last_synced_at=excluded.last_synced_at")
              .run(page.cursor,new Date().toISOString(),desired);
          });
          pulledCount+=page.changes.length;
          cursor=page.cursor; if (page.complete) return;
        }
      };
      if (!shareRecords) await pull();
      // Freeze each operation before its first network attempt. A crash after a cloud commit replays precisely that receipt.
      const ids=shareRecords ?? sortCollectionChanges(db,account,Array.from(dirty(db,account),({h})=>h));
      for (const h of ids) {
        if(collectionKind(h.kind) && !collectionsEnabled)continue;
        if (h.kind==="translation" && (!translationsEnabled || unavailableTranslations.has(h.entity_id))) continue;
        if (h.kind==="evidence" && imageId(h.entity_id) && !imagesEnabled) continue;
        if (readerKind(h.kind) && !readerEnabled || h.kind==="project_source" && !sourcesEnabled) continue;
        if (h.kind==="manuscript" && unavailableCitations.has(h.entity_id)) continue;
        // First sharing skips pull. Probe before freezing an operation so a
        // declined projection never traps a stale, never-sent private draft.
        if (h.kind==="manuscript" && shareRecords && !reviewEnabled && needsReviewSync(get(db,account,h.kind,h.entity_id)))
          await probeReview(h.entity_id);
        const a=transaction(db,()=>{
          const prev=baseRow(db,h.kind,h.entity_id), row=get(db,account,h.kind,h.entity_id) ?? null, hash=fingerprint(row);
          // Do not freeze a never-sent draft while waiting for Core to support its review data.
          if (h.kind==="manuscript" && !shareRecords && !reviewEnabled && needsReviewSync(row,prev)) return null;
          let archivedImageSource;
          if (h.kind==="evidence" && row?.collection_image_json) {
            const source=baseRow(db,"project_source",row.project_source_id);
            if (source?.conflict_json) return null;
            if (!source) {
              const local=get(db,account,"project_source",row.project_source_id);
              if (prev || !local?.archived_at || local.project_id!==h.project_id || local.kind!=="fileless_bibliography") return null;
              archivedImageSource=true;
            }
          }
          if (db.prepare("SELECT 1 FROM device_sync_attempt WHERE kind=? AND id=?").get(h.kind,h.entity_id)) return null;
          const container=h.kind==="collection"?row?.parent_id:h.kind==="collection_item"?h.project_id:null;
          if(container && (!baseRow(db,"collection",container) || baseRow(db,"collection",container).conflict_json))return null;
          if (prev?.conflict_json || prev?.local_hash===hash || h.kind!=="project" && !readerKind(h.kind) && !collectionKind(h.kind) && baseRow(db,"project",h.project_id)?.conflict_json) return null;
          if (h.kind==="manuscript" && prev?.local_hash==="pending-review" && row && !needsReviewSync(row)) {
            row.content_json=JSON.stringify({...JSON.parse(row.content_json),wordReview:{comments:[],revisions:[]}});
          }
          if (h.kind==="manuscript" && row && !projectPrivateNotes(db,account,row)) {
            unavailableCitations.add(h.entity_id);
            return null;
          }
          const op=randomUUID(), payload=JSON.stringify({protocol,accountId:account,kind:h.kind,id:h.entity_id,projectId:h.project_id,
            operationId:op,base:prev?.version ?? 0,archivedImageSource,record:h.kind==="project_source" && row?.archived_at ? null : row});
          db.prepare("INSERT INTO device_sync_attempt VALUES(?,?,?,?,?)").run(h.kind,h.entity_id,op,payload,hash);
          return {kind:h.kind,id:h.entity_id,operation_id:op,payload,local_hash:hash};
        });
        if (a) await sendAttempt(a);
      }
      if (pushedCount && !shareRecords) await pull();
      await auth();
      if (shareRecords) return {pushedCount};
      return {pushedCount,pulledCount,...(collectionsChanged && {collectionsChanged:true}),...(translationsChanged && {translationsChanged:true}),unavailableCitationCount:unavailableCitations.size,...this.getSyncStatus(account,await this.readableReaderConflicts(account,prepareReaderSource))};
    } finally { db.close(); }
  }
}
