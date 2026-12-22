import { createHash, randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { ManuscriptDocumentV1 } from "../contracts/manuscripts.js";
import { passageSourceSnapshot, sharableParagraph, type PassageDirectory, type PassageDecision, type SuggestionReview, type PassageOrigin, type PassageEdit, type PassageRevision, type PassageVersion, type PassageView, type SharedMaterialTarget } from "../contracts/shared-projects.js";
import { SharedProjectError, type SharedProjects } from "./service.js";

const gone=():never=>{throw new SharedProjectError(404,"not_found");};
const conflict=():never=>{throw new SharedProjectError(409,"revision_conflict");};
const invalid=():never=>{throw new SharedProjectError(400,"invalid_input");};
const meta="v.id,v.revision,v.base_revision AS baseRevision,a.login_name AS author,v.created_at AS createdAt,v.restored_id AS restoredId,v.merged_id AS mergedId,(SELECT r.revision FROM shared_passage_versions r WHERE r.passage_id=v.passage_id AND r.merged_id=v.id AND r.revision IS NOT NULL) AS mergedAs";
const reviewFields=`,v.author_id authorId,s.version_id suggestionId,s.decision reviewState,reviewer.login_name reviewer,s.reviewed_at reviewedAt,
  base.id baseId,proposer.login_name proposedBy`;
const versions=` FROM shared_passage_versions v JOIN accounts a ON a.id=v.author_id
  LEFT JOIN shared_passage_suggestions s ON s.version_id=v.id LEFT JOIN accounts reviewer ON reviewer.id=s.reviewer_id
  LEFT JOIN shared_passage_versions base ON base.passage_id=v.passage_id AND base.revision=v.base_revision
  LEFT JOIN shared_passage_suggestions accepted ON accepted.applied_id=v.id
  LEFT JOIN shared_passage_versions submitted ON submitted.id=accepted.version_id LEFT JOIN accounts proposer ON proposer.id=submitted.author_id `;
type ReviewFields={authorId:string;suggestionId:string|null;reviewState:"accepted"|"rejected"|null;reviewer:string|null;reviewedAt:string|null;baseId:string|null;proposedBy:string|null};
function attributed<T extends PassageRevision>(actor:string,row:T & ReviewFields) {
  const {authorId,suggestionId,reviewState,reviewer,reviewedAt,baseId,proposedBy,...record}=row;
  const suggestion:SuggestionReview|undefined=suggestionId && baseId ? {
    state:reviewState??"pending",canReview:!reviewState && authorId!==actor,baseId,reviewer,reviewedAt
  } : undefined;
  return {...record,...(baseId && {baselineId:baseId}),...(suggestion && {suggestion}),...(proposedBy && {proposedBy})};
}
const validText=(body:unknown):body is string=>typeof body==="string" && !!body.trim() && body.length<=4000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(body);

const activeScope="p.shared_id=@shared AND p.reader_account_id=@reader AND p.project_source_id=@link AND p.source_id=@source AND p.closed_at IS NULL";
type Access=ReturnType<SharedProjects["materialAccess"]>;
export class ManuscriptPassages {
  constructor(private readonly db:SqliteDatabase,private readonly shares:SharedProjects) {}

  private active(access:Access,id?:string) {
    const condition=id===undefined ? "" : "AND p.id=@id";
    return this.db.prepare(`SELECT p.id FROM shared_manuscript_passages p
      WHERE ${activeScope} ${condition} ORDER BY p.rowid LIMIT 1`).get({...access,id:id??null}) as {id:string}|undefined;
  }
  private assertActive(actor:string,shared:string,target:SharedMaterialTarget,id:string) {
    const access=this.shares.materialAccess(actor,shared,target);
    if (!this.active(access,id)) return gone();
    return access;
  }
  private versionById(actor:string,id:string,version:string):PassageVersion {
    const result=this.db.prepare("SELECT "+meta+reviewFields+",v.body"+versions+"WHERE v.passage_id=? AND v.id=?").get(id,version) as (PassageVersion & ReviewFields)|undefined;
    return result ? attributed<PassageVersion>(actor,result) : gone();
  }
  read(actor:string,shared:string,target:SharedMaterialTarget,before?:string):PassageView|null {
    return this.db.transaction(()=>{
      const item=this.active(this.shares.materialAccess(actor,shared,target));
      return item ? this.readActive(actor,item.id,before) : null;
    })();
  }
  directory(actor:string,shared:string,target:SharedMaterialTarget,options:{selected?:string;after?:string;before?:string}):PassageDirectory {
    return this.db.transaction(()=>{
      const access=this.shares.materialAccess(actor,shared,target);
      const rows=this.db.prepare(`SELECT p.id,substr(v.body,1,70) preview FROM shared_manuscript_passages p
        JOIN shared_passage_versions v ON v.passage_id=p.id AND v.revision=1 WHERE ${activeScope}
        AND (@after IS NULL OR p.rowid>(SELECT c.rowid FROM shared_manuscript_passages c
          WHERE c.id=@after AND c.shared_id=p.shared_id AND c.reader_account_id=p.reader_account_id AND c.project_source_id=p.project_source_id AND c.source_id=p.source_id))
        ORDER BY p.rowid LIMIT 21`).all({...access,after:options.after??null}) as {id:string;preview:string}[];
      const items=rows.slice(0,20);
      const selected=options.selected ? this.active(access,options.selected) : items[0];
      return {items,next:rows.length>20?items[19]!.id:null,passage:selected?this.readActive(actor,selected.id,options.before):null};
    })();
  }
  private readActive(actor:string,id:string,before?:string):PassageView {
      const head=this.db.prepare("SELECT "+meta+reviewFields+",v.body"+versions+"WHERE v.passage_id=? AND v.revision IS NOT NULL ORDER BY v.revision DESC LIMIT 1").get(id) as PassageVersion & ReviewFields;
      const rows=this.db.prepare("SELECT "+meta+reviewFields+versions+"WHERE v.passage_id=@id AND (@before IS NULL OR v.seq<(SELECT c.seq FROM shared_passage_versions c WHERE c.passage_id=@id AND c.id=@before)) ORDER BY v.seq DESC LIMIT 21").all({id,before:before??null}) as (PassageRevision & ReviewFields)[];
      const pendingSuggestions=this.db.prepare(`SELECT v.id,v.base_revision baseRevision,a.login_name author FROM shared_passage_suggestions s
        JOIN shared_passage_versions v ON v.id=s.version_id JOIN accounts a ON a.id=v.author_id
        WHERE s.passage_id=? AND s.decision IS NULL ORDER BY v.seq LIMIT 20`).all(id) as {id:string;author:string;baseRevision:number}[];
      return {id,pendingSuggestions,head:attributed<PassageVersion>(actor,head),history:rows.slice(0,20).map(row=>attributed<PassageRevision>(actor,row)),before:rows.length>20?rows[19]!.id:null};
  }
  version(actor:string,shared:string,target:SharedMaterialTarget,id:string,version:string) {
    return this.db.transaction(()=>{this.assertActive(actor,shared,target,id);return this.versionById(actor,id,version);})();
  }
  publish(actor:string,shared:string,target:SharedMaterialTarget,input:PassageOrigin) {
    return this.db.transaction(()=>{
      const access=this.shares.materialAccess(actor,shared,target);
      if (access.owner!==actor) return gone();
      const old=this.db.prepare("SELECT p.*,v.body FROM shared_manuscript_passages p JOIN shared_passage_versions v ON v.passage_id=p.id AND v.revision=1 WHERE p.owner_account_id=? AND p.publish_request=?").get(actor,input.requestId) as Record<string,unknown>|undefined;
      if (old) {
        if (!this.active(access,String(old.id)) || old.manuscript_id!==input.manuscriptId || old.source_hash!==input.sourceHash || old.block_id!==input.blockId || old.body!==input.text) return conflict();
        return {id:old.id as string};
      }
      if (this.db.prepare(`SELECT 1 FROM shared_manuscript_passages p WHERE ${activeScope} AND p.manuscript_id=@manuscriptId AND p.block_id=@blockId`).get({...access,manuscriptId:input.manuscriptId,blockId:input.blockId})) return conflict();
      const ms=this.db.prepare("SELECT title,manuscript_type,citation_style,revision,content_json FROM research_manuscripts WHERE account_id=? AND project_id=? AND id=? AND archived_at IS NULL").get(actor,access.project,input.manuscriptId) as {title:string;manuscript_type:string;citation_style:string;revision:number;content_json:string}|undefined;
      if (!ms) return gone();
      const content=JSON.parse(ms.content_json) as ManuscriptDocumentV1;
      const hash=createHash("sha256").update(passageSourceSnapshot(ms.title,ms.manuscript_type,ms.citation_style,content)).digest("hex");
      if(hash!==input.sourceHash) return conflict();
      const blocks=content.blocks.filter(b=>b.id===input.blockId);
      if (blocks.length!==1) return gone();
      const body=sharableParagraph(blocks[0]!);
      if (body===null || body!==input.text) return conflict();
      const id=randomUUID(),now=new Date().toISOString();
      this.db.prepare(`INSERT INTO shared_manuscript_passages(id,shared_id,owner_account_id,reader_account_id,project_source_id,file_id,source_id,manuscript_id,manuscript_revision,block_id,source_hash,publish_request,created_at)
        VALUES(@id,@shared,@owner,@reader,@link,@file,@source,@manuscriptId,@manuscriptRevision,@blockId,@sourceHash,@requestId,@now)`).run({...input,...access,manuscriptRevision:ms.revision,id,now});
      this.db.prepare("INSERT INTO shared_passage_versions(id,passage_id,author_id,request_id,base_revision,revision,body,created_at) VALUES(?,?,?,?,0,1,?,?)").run(randomUUID(),id,actor,randomUUID(),body,now);
      return {id};
    }).immediate();
  }
  edit(actor:string,shared:string,target:SharedMaterialTarget,id:string,input:PassageEdit) {
    return this.db.transaction(()=>{
      this.assertActive(actor,shared,target,id);
      const restore=input.restoreId ? this.versionById(actor,id,input.restoreId) : null;
      if(input.suggest && (input.mergeId || input.restoreId))return invalid();
      if (restore && (restore.revision===null || input.body!==undefined || input.mergeId)) return invalid();
      const body=restore?.body ?? input.body;
      if (!validText(body)) return invalid();
      const merge=input.mergeId?this.versionById(actor,id,input.mergeId):null;
      if (merge?.suggestion) return conflict();
      if (merge && merge.revision!==null) return invalid();
      const old=this.db.prepare("SELECT * FROM shared_passage_versions WHERE author_id=? AND request_id=?").get(actor,input.requestId) as Record<string,unknown>|undefined;
      if (old) {
        const suggested=!!this.db.prepare("SELECT 1 FROM shared_passage_suggestions WHERE version_id=?").get(old.id);
        if(suggested!==!!input.suggest || old.passage_id!==id || old.base_revision!==input.baseRevision || old.body!==body || old.restored_id!==(restore?.id??null) || old.merged_id!==(merge?.id??null)) return conflict();
        return {id:old.id as string,revision:old.revision as number|null};
      }
      const current=(this.db.prepare("SELECT max(revision) AS revision FROM shared_passage_versions WHERE passage_id=?").get(id) as {revision:number}).revision;
      if (restore && (input.baseRevision!==current || restore.revision===current))return conflict();
      if (input.baseRevision>current || (merge && this.db.prepare("SELECT 1 FROM shared_passage_versions WHERE passage_id=? AND merged_id=? AND revision IS NOT NULL").get(id,merge.id))) return conflict();
      if(input.suggest) {
        const base=this.db.prepare("SELECT body FROM shared_passage_versions WHERE passage_id=? AND revision=?").get(id,input.baseRevision) as {body:string}|undefined;
        if(!base || base.body===body)return invalid();
      }
      const revision=!input.suggest && current===input.baseRevision ? current+1 : null, entry=randomUUID();
      this.db.prepare("INSERT INTO shared_passage_versions(id,passage_id,author_id,request_id,base_revision,revision,body,created_at,restored_id,merged_id) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(entry,id,actor,input.requestId,input.baseRevision,revision,body,new Date().toISOString(),restore?.id??null,merge?.id??null);
      if(input.suggest)this.db.prepare("INSERT INTO shared_passage_suggestions(version_id,passage_id) VALUES(?,?)").run(entry,id);
      return {id:entry,revision};
    }).immediate();
  }
  review(actor:string,shared:string,target:SharedMaterialTarget,id:string,proposal:string,input:PassageDecision) {
    return this.db.transaction(()=>{
      this.assertActive(actor,shared,target,id);
      const row=this.db.prepare(`SELECT s.*,v.author_id,v.body,v.base_revision,r.body AS applied_body,r.revision AS applied_revision
        FROM shared_passage_suggestions s JOIN shared_passage_versions v ON v.id=s.version_id
        LEFT JOIN shared_passage_versions r ON r.id=s.applied_id WHERE s.passage_id=? AND s.version_id=?`).get(id,proposal) as
        {reviewer_id:string|null;decision_request:string|null;decision:string|null;reviewed_revision:number|null;applied_revision:number|null;
          applied_id:string|null;applied_body:string|null;author_id:string;body:string;base_revision:number}|undefined;
      if(!row || row.author_id===actor)return gone();
      const stale=row.base_revision!==input.baseRevision;
      if(input.resolution!==undefined && (input.decision!=="accepted" || !stale || !validText(input.resolution)))return invalid();
      if(input.decision==="accepted" && stale && input.resolution===undefined)return conflict();
      const body=input.resolution??row.body;
      if(row.decision){
        if(row.reviewer_id!==actor || row.decision_request!==input.requestId || row.decision!==input.decision ||
          row.reviewed_revision!==input.baseRevision || (input.decision==="accepted" && row.applied_body!==body))return conflict();
        return {id:row.applied_id??proposal,revision:row.applied_revision};
      }
      const head=(this.db.prepare("SELECT max(revision) head FROM shared_passage_versions WHERE passage_id=?").get(id) as {head:number}).head;
      if(head!==input.baseRevision || this.db.prepare("SELECT 1 FROM shared_passage_suggestions WHERE reviewer_id=? AND decision_request=?").get(actor,input.requestId))return conflict();
      const timestamp=new Date().toISOString(),accepted=input.decision==="accepted",applied=accepted?randomUUID():null;
      this.db.prepare(`UPDATE shared_passage_suggestions SET decision=?,reviewer_id=?,decision_request=?,reviewed_revision=?,reviewed_at=?,applied_id=?
        WHERE version_id=? AND decision IS NULL`).run(input.decision,actor,input.requestId,head,timestamp,applied,proposal);
      if(accepted)this.db.prepare(`INSERT INTO shared_passage_versions(id,passage_id,author_id,request_id,base_revision,revision,body,created_at,merged_id)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(applied,id,actor,randomUUID(),head,head+1,body,timestamp,proposal);
      return {id:applied??proposal,revision:accepted?head+1:null};
    }).immediate();
  }

  withdraw(actor:string,shared:string,target:SharedMaterialTarget,id:string) {
    return this.db.transaction(()=>{
      if (this.assertActive(actor,shared,target,id).owner!==actor) return gone();
      this.db.prepare("UPDATE shared_manuscript_passages SET closed_at=? WHERE id=? AND closed_at IS NULL").run(new Date().toISOString(),id);
      return {withdrawn:true};
    }).immediate();
  }
}
