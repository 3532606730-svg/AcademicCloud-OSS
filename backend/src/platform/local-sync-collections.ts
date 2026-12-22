import {createHash} from "node:crypto";
import type {SqliteDatabase} from "../persistence/sqlite/database.js";
import type {SqlitePersistence} from "../persistence/sqlite/persistence.js";
import {MAX_COLLECTIONS_OR_TAGS,type WorkspaceRepository} from "../workspace/model.js";
import {WorkspaceService} from "../workspace/service.js";
import type {Row} from "./local-sync-http.js";

export type CollectionKind="collection"|"collection_item";
export const collectionKind=(kind:string):kind is CollectionKind=>kind==="collection" || kind==="collection_item";
const valid=(id:unknown):id is string=>typeof id==="string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id);
const wireId=(account:string,collection:string,file:string)=>createHash("sha256").update(JSON.stringify([account,collection,file])).digest("hex");
type Head={entity_id:string;project_id:string;version:number};
const invalid=():never=>{throw new Error("sync_operation_invalid");};

export class CollectionSync {
  constructor(private readonly db:SqliteDatabase,private readonly persistence:SqlitePersistence,private readonly workspace:WorkspaceRepository){}
  private bind(account:string,collection:string,file:string){
    const entity=collection+":"+file,wire=wireId(account,collection,file);
    this.db.prepare("INSERT OR IGNORE INTO workstation_collection_keys(account_id,entity_id,wire_id) VALUES(?,?,?)").run(account,entity,wire);
    return wire;
  }
  private header(account:string,id:string) {
    return this.db.prepare(`SELECT c.id,c.account_id,c.name,p.parent_id,c.archived_at,c.created_at,c.updated_at,c.revision
      FROM personal_collections c LEFT JOIN personal_collection_parents p ON p.account_id=c.account_id AND p.collection_id=c.id
      WHERE c.account_id=? AND c.id=?`).get(account,id) as Row|undefined;
  }
  head(account:string,kind:CollectionKind,id:string) {
    const key=kind==="collection_item"?"(SELECT entity_id FROM workstation_collection_keys WHERE account_id=? AND wire_id=?)":"?";
    return this.db.prepare("SELECT kind,entity_id,project_id,version FROM workstation_sync_versions WHERE account_id=? AND kind=? AND entity_id="+key)
      .get(account,kind,...(kind==="collection_item"?[account,id]:[id])) as (Head & {kind:CollectionKind})|undefined;
  }
  private collection(account:string,id:string){
    const header=this.header(account,id),version=this.head(account,"collection",id)?.version;
    if(!header || !version)return invalid();
    return {kind:"collection" as const,id,projectId:id,version,record:header};
  }
  entry(account:string,kind:CollectionKind,h:Head){
    if(kind==="collection")return this.collection(account,h.entity_id);
    const collection=h.project_id,file=h.entity_id.slice(collection.length+1);
    if(h.entity_id!==collection+":"+file || !valid(file))return invalid();
    const id=this.bind(account,collection,file);
    const item=this.db.prepare("SELECT created_at FROM personal_collection_items WHERE account_id=? AND collection_id=? AND file_id=?")
      .get(account,collection,file) as {created_at:string}|undefined;
    const readable=item && this.workspace.resolveResources(account,[file]).length>0;
    return {kind,id,projectId:collection,version:h.version,record:readable ? {id,account_id:account,collection_id:collection,file_id:file,created_at:item.created_at} : null,
      ...(item && !readable && {revokedCollectionItem:true})};
  }
  change(account:string,kind:CollectionKind,h:Head){
    const entry=this.entry(account,kind,h), ancestors:ReturnType<CollectionSync["collection"]>[]=[];
    let parent:Row[string]|undefined=entry.kind==="collection_item"?h.project_id:entry.record?.parent_id;
    const seen=new Set<string>(kind==="collection"?[entry.id]:[]);
    while(parent!==null && parent!==undefined){
      if(!valid(parent) || seen.has(parent) || seen.size>=200)return invalid();
      seen.add(parent);const ancestor=this.collection(account,parent);ancestors.push(ancestor);parent=ancestor.record.parent_id;
    }
    return {entry,parent:null,ancestors:ancestors.reverse()};
  }

  push(account:string,kind:CollectionKind,id:string,project:string,base:number,row:Row|null,operation:string,hash:string){
    if(row && (row.account_id!==account || row.id!==id))return invalid();
    let file:string|undefined;
    if(kind==="collection"){
      if(project!==id || !row || typeof row.name!=="string" || (row.parent_id!==null && !valid(row.parent_id)) ||
        (row.archived_at!==null && typeof row.archived_at!=="string"))return invalid();
      if(this.db.prepare("SELECT 1 FROM personal_collections WHERE id=? AND account_id<>?").get(id,account))return null;
    } else if(row){
      if(row.collection_id!==project || !valid(row.file_id) || id!==wireId(account,project,row.file_id))return invalid();
      file=row.file_id;
      if(!this.workspace.resolveResources(account,[file]).length)throw new Error("sync_collection_resource_unavailable");
      this.bind(account,project,file);
    }
    const receipt=this.db.prepare("SELECT payload_hash,version FROM workstation_sync_receipts WHERE account_id=? AND operation_id=?")
      .get(account,operation) as {payload_hash:string;version:number}|undefined;
    if(receipt){if(receipt.payload_hash!==hash)throw new Error("sync_operation_reused");return {version:receipt.version};}
    const h=this.head(account,kind,id);
    if(base!==(h?.version??0) || h && h.project_id!==project)return null;
    const service=new WorkspaceService(this.persistence,this.workspace,undefined,()=>id);
    if(kind==="collection" && row){
      const prior=this.header(account,id),parent=row.parent_id as string|null;
      if(!prior && this.workspace.listCollections(account).length>=MAX_COLLECTIONS_OR_TAGS)return null;
      if(parent!==null && parent!==prior?.parent_id){
        const seen=new Set([id]);let ancestor:string|null=parent;
        while(ancestor!==null){
          if(seen.has(ancestor) || seen.size>=200)return null;
          seen.add(ancestor);
          const row=this.header(account,ancestor);
          if(!row || ancestor===parent && row.archived_at!==null)return null;
          ancestor=row.parent_id as string|null;
        }
      }
      if(!prior){
        const created=service.createCollection(account,String(row.name),parent);
        if(row.archived_at!==null)service.updateCollection(account,id,{name:created.name,revision:created.revision,archived:true});
      } else service.updateCollection(account,id,{name:String(row.name),revision:Number(prior.revision),archived:row.archived_at!==null,
        ...(prior.parent_id!==parent && {parentId:parent})});
    } else {
      const collection=this.header(account,project);
      file??=h?.entity_id.slice(project.length+1);
      if(!collection || !file || wireId(account,project,file)!==id)return null;
      if(!this.workspace.resolveResources(account,[file]).length)throw new Error("sync_collection_resource_unavailable");
      service.setCollectionItem(account,project,file,Boolean(row),Number(collection.revision));
    }
    const after=this.head(account,kind,id);
    if(!after)return invalid();
    this.db.prepare("INSERT INTO workstation_sync_receipts VALUES(?,?,?,?)").run(account,operation,hash,after.version);
    return {version:after.version};
  }
}
