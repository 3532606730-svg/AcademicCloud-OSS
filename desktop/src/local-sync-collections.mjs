import {createHash} from "node:crypto";

const valid=id=>typeof id==="string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id);
const wireId=(account,collection,file)=>createHash("sha256").update(JSON.stringify([account,collection,file])).digest("hex");
export const collectionKind=kind=>kind==="collection" || kind==="collection_item";
export function bindCollectionItem(db,account,collection,file) {
  const wire=wireId(account,collection,file);
  db.prepare("INSERT OR IGNORE INTO workstation_collection_keys(account_id,entity_id,wire_id) VALUES(?,?,?)").run(account,collection+":"+file,wire);
  return wire;
}
export function collectionItemKey(db,account,id) {
  return db.prepare("SELECT entity_id FROM workstation_collection_keys WHERE account_id=? AND wire_id=?").get(account,id)?.entity_id??null;
}
export function collectionRow(db,account,kind,id){
  if(kind==="collection")return db.prepare(`SELECT c.id,c.account_id,c.name,p.parent_id,c.archived_at,c.created_at,c.updated_at,c.revision
    FROM personal_collections c LEFT JOIN personal_collection_parents p ON p.account_id=c.account_id AND p.collection_id=c.id
    WHERE c.account_id=? AND c.id=?`).get(account,id);
  const key=collectionItemKey(db,account,id);
  if(!key)return;
  const [collection,file]=key.split(":");
  return db.prepare("SELECT ? AS id,account_id,collection_id,file_id,created_at FROM personal_collection_items WHERE account_id=? AND collection_id=? AND file_id=?")
    .get(id,account,collection,file);
}
export function collectionContent(row){
  // A member edit advances the UI revision of its container, without renaming or moving it.
  if(row && Object.hasOwn(row,"parent_id") && Object.hasOwn(row,"name"))return [row.id,row.account_id,row.name,row.parent_id,row.archived_at!==null];
  if(row && Object.hasOwn(row,"collection_id") && Object.hasOwn(row,"file_id"))return [row.id,row.account_id,row.collection_id,row.file_id];
  return row??null;
}
export function validCollectionEntry(account,e){
  const r=e.record;
  if(e.kind==="collection"){
    return e.projectId===e.id && r && r.id===e.id && r.account_id===account && typeof r.name==="string" && !!r.name.trim() && r.name.length<=120
      && (r.parent_id===null || valid(r.parent_id) && r.parent_id!==e.id) && (r.archived_at===null || typeof r.archived_at==="string")
      && typeof r.created_at==="string" && typeof r.updated_at==="string" && Number.isSafeInteger(r.revision) && r.revision>=1;
  }
  return r===null || r && r.account_id===account && r.collection_id===e.projectId && valid(r.file_id) && r.id===e.id &&
    wireId(account,e.projectId,r.file_id)===e.id && typeof r.created_at==="string";
}
export function possibleParent(db,account,id,parent) {
  const seen=new Set([id]);
  while(parent!==null){
    if(seen.has(parent) || seen.size>=200)return false;
    const row=collectionRow(db,account,"collection",parent);
    if(!row)return false;
    seen.add(parent);parent=row.parent_id;
  }
  return true;
}
export function writeCollection(db,account,e){
  const r=e.record;
  if(e.kind==="collection"){
    if(!r){
      // A rejected local-only identity has no remote header. Preserve it, recoverably archived.
      const now=new Date().toISOString();
      db.prepare("UPDATE personal_collections SET archived_at=?,updated_at=?,revision=revision+1 WHERE account_id=? AND id=? AND archived_at IS NULL").run(now,now,account,e.id);
      return;
    }
    if(!possibleParent(db,account,e.id,r.parent_id))throw new Error("sync_collection_parent_conflict");
    const old=collectionRow(db,account,e.kind,e.id);
    if(!old)db.prepare("INSERT INTO personal_collections(id,account_id,name,revision,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,?,?)")
      .run(e.id,account,r.name,r.revision,r.created_at,r.updated_at,r.archived_at);
    else if(old.name!==r.name || old.parent_id!==r.parent_id || Boolean(old.archived_at)!==Boolean(r.archived_at))db.prepare(
      "UPDATE personal_collections SET name=?,archived_at=?,updated_at=?,revision=? WHERE account_id=? AND id=?")
      .run(r.name,r.archived_at,r.updated_at,Math.max(old.revision+1,r.revision),account,e.id);
    if(r.parent_id!==null)db.prepare(`INSERT INTO personal_collection_parents(account_id,collection_id,parent_id) VALUES(?,?,?)
      ON CONFLICT(account_id,collection_id) DO UPDATE SET parent_id=excluded.parent_id WHERE parent_id<>excluded.parent_id`).run(account,e.id,r.parent_id);
    else db.prepare("DELETE FROM personal_collection_parents WHERE account_id=? AND collection_id=?").run(account,e.id);
    return;
  }
  let changed=0;
  if(r){
    bindCollectionItem(db,account,e.projectId,r.file_id);
    changed=db.prepare("INSERT OR IGNORE INTO personal_collection_items(account_id,collection_id,file_id,created_at) VALUES(?,?,?,?)")
      .run(account,e.projectId,r.file_id,r.created_at).changes;
  }else{
    const key=collectionItemKey(db,account,e.id);
    if(key){
      const [collection,file]=key.split(":");
      if(collection!==e.projectId)throw new Error("sync_identity_changed");
      changed=db.prepare("DELETE FROM personal_collection_items WHERE account_id=? AND collection_id=? AND file_id=?").run(account,collection,file).changes;
    }
  }
  if(changed)db.prepare("UPDATE personal_collections SET revision=revision+1,updated_at=? WHERE account_id=? AND id=?").run(new Date().toISOString(),account,e.projectId);
}

export function sortCollectionChanges(db,account,ids){
  const depth=new Map(), visited=new Set();
  function level(id){
    if(depth.has(id))return depth.get(id);
    if(visited.has(id) || visited.size>=200)throw new Error("sync_collection_parent_conflict");
    visited.add(id);
    const row=collectionRow(db,account,"collection",id);
    const n=row?.parent_id?level(row.parent_id)+1:0;
    visited.delete(id);depth.set(id,n);return n;
  }
  const rank=h=>h.kind==="collection"?level(h.entity_id):h.kind==="collection_item"?201:202;
  return ids.sort((a,b)=>rank(a)-rank(b));
}
