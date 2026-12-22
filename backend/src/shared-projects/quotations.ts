import { withObjectMentions } from "./discussion-activity.js";
import { selectedPrivateQuotation } from "../manuscripts/private-quotation.js";
import { knownPhysicalPageCount } from "./page-count.js";
import { appendObjectDiscussionMessage, withdrawObjectDiscussionMessage } from "./member-discussions.js";
import { createHash, randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SharedPageList, LocatedQuotation, ConfirmedQuotation, EvidenceSelection, SharedMaterialTarget, SharedPageTarget, SharedQuotation, SharedQuotations } from "../contracts/shared-projects.js";
import { SharedProjectError, type SharedProjects } from "./service.js";

const visible = `q.shared_id=@shared AND q.reader_account_id=@reader AND q.project_source_id=@link
  AND q.file_id=@file AND q.source_id=@source AND q.closed_at IS NULL`;
const projected = `SELECT q.id,q.quotation,q.physical_page AS physicalPage,a.login_name AS authorLogin,
  q.confirmed_at AS confirmedAt,q.author_account_id=@actor AS mine FROM shared_project_quotations q
  JOIN accounts a ON a.id=q.author_account_id WHERE ${visible} AND (@pageCount IS NULL OR q.physical_page<=@pageCount)`;
type QuoteRow = Omit<SharedQuotation,"mine">&{mine:number};
const view = (row:QuoteRow):SharedQuotation=>({...row,mine:!!row.mine});
const conflict = ():never=>{throw new SharedProjectError(409,"confirmation_changed");};

export class SharedQuotationsService {
  constructor(private readonly db:SqliteDatabase, private readonly projects:SharedProjects) {}

  list(actor:string,id:string,target:SharedMaterialTarget,before?:string):SharedQuotations {
    return this.db.transaction(()=>{
      const scope=this.projects.materialAccess(actor,id,target);
      const rows=this.db.prepare(`${projected} AND (@before IS NULL OR q.rowid<(SELECT q.rowid FROM shared_project_quotations q WHERE q.id=@before AND ${visible}))
        ORDER BY q.rowid DESC LIMIT 21`).all({...scope,pageCount:knownPhysicalPageCount(this.db,scope),actor,before:before??null}) as QuoteRow[];
      const items=rows.slice(0,20).map(view);
      return {items,before:rows.length>20?items.at(-1)!.id:null};
    })();
  }

  private selected(actor:string,id:string,target:SharedMaterialTarget,entry:string) {
    const scope=this.projects.materialAccess(actor,id,target);
    const row=this.db.prepare(`${projected} AND q.id=@entry`).get({...scope,actor,entry,pageCount:knownPhysicalPageCount(this.db,scope)}) as QuoteRow|undefined;
    if(!row)throw new SharedProjectError(404,"not_found");
    return {scope,row};
  }

  locate(actor:string,id:string,target:SharedMaterialTarget,entry:string):LocatedQuotation {
    return this.db.transaction(()=>{
      const {scope,row}=this.selected(actor,id,target,entry);
      return {resourceId:scope.file,sourceId:scope.source,entry:view(row)};
    })();
  }

  // The confirmed excerpt alone grants this conversation. A different
  // quotation on the same page, or a project group, cannot grant access.
  requireConversation(actor:string,id:string,target:SharedMaterialTarget,entry:string) {
    const {scope}=this.selected(actor,id,target,entry);
    const discussion="quotation:"+entry;
    if (this.db.prepare(`SELECT 1 FROM member_discussions d LEFT JOIN discussion_members m
        ON m.discussion_id=d.id AND m.account_id=? WHERE d.id=? AND (d.closed_at IS NOT NULL OR m.left_at IS NOT NULL)`)
      .get(actor,discussion)) throw new SharedProjectError(404,"not_found");
    return {discussion,scope};
  }

  messages(actor:string,id:string,target:SharedMaterialTarget,entry:string,before?:string):SharedPageList {
    return this.db.transaction(()=>{
      const {discussion}=this.requireConversation(actor,id,target,entry);
      const rows=this.db.prepare(`SELECT m.id,m.reply_to parentId,substr(p.body,1,120) replyingTo,
        a.login_name authorLogin,m.author_id=@actor mine,m.body,m.sent_at createdAt,
        (SELECT json_group_array(peer.login_name) FROM discussion_message_mentions t
          JOIN accounts peer ON peer.id=t.account_id WHERE t.message_id=m.id) mentions
        FROM discussion_messages m JOIN accounts a ON a.id=m.author_id
        LEFT JOIN discussion_messages p ON p.id=m.reply_to AND p.discussion_id=m.discussion_id AND p.withdrawn_at IS NULL
        WHERE m.discussion_id=@discussion AND m.withdrawn_at IS NULL
          AND (@before IS NULL OR m.seq<(SELECT seq FROM discussion_messages WHERE discussion_id=@discussion AND id=@before))
        ORDER BY m.seq DESC LIMIT 21`).all({actor,discussion,before:before??null}) as
          (Omit<SharedPageList["items"][number],"mine"|"mentions">&{mine:number;mentions:string})[];
      const items=rows.slice(0,20).map(({mentions,...row})=>({...row,mine:!!row.mine,mentions:JSON.parse(mentions) as string[]}));
      return {items:withObjectMentions(this.db,actor,items),before:rows.length>20 ? items.at(-1)!.id : null};
    })();
  }

  send(actor:string,id:string,target:SharedMaterialTarget,entry:string,input:{requestId:string;body:string;parentId?:string}) {
    return this.db.transaction(()=>{
      const {discussion,scope}=this.requireConversation(actor,id,target,entry);
      const body=input.body.trim(),parent=input.parentId??null;
      // Give the shared message ledger a stable id without exposing the caller's request id.
      const message="qm_"+createHash("sha256").update(JSON.stringify([actor,input.requestId])).digest("hex");
      const prior=this.db.prepare<[string,string],{body:string|null;reply_to:string|null;discussion_id:string}>(
        "SELECT body,reply_to,discussion_id FROM discussion_messages WHERE author_id=? AND request_id=?").get(actor,message);
      if (prior) {
        if (prior.body!==body || prior.reply_to!==parent || prior.discussion_id!==discussion)
          throw new SharedProjectError(409,"request_conflict");
        return {id:message};
      }
      if (parent && !this.db.prepare(`SELECT 1 FROM discussion_messages WHERE id=? AND discussion_id=?
          AND reply_to IS NULL AND withdrawn_at IS NULL`).get(parent,discussion))
        throw new SharedProjectError(404,"not_found");
      appendObjectDiscussionMessage(this.db,actor,discussion,message,body,new Date().toISOString(),member=>{
        if (member!==scope.owner && member!==scope.reader) throw new SharedProjectError(404,"not_found");
      },input.parentId);
      return {id:message};
    }).immediate();
  }

  withdrawMessage(actor:string,id:string,target:SharedMaterialTarget,entry:string,message:string) {
    return this.db.transaction(()=>{
      const {discussion}=this.requireConversation(actor,id,target,entry);
      withdrawObjectDiscussionMessage(this.db,actor,discussion,message,new Date().toISOString());
      return {withdrawn:true};
    }).immediate();
  }

  confirm(actor:string,id:string,target:SharedPageTarget,input:ConfirmedQuotation|EvidenceSelection) {
    return this.db.transaction(()=>{
      const scope=this.projects.pageAccess(actor,id,target);
      const pageCount=knownPhysicalPageCount(this.db,scope);
      if(pageCount!==null && scope.page>pageCount)throw new SharedProjectError(400,"page_out_of_range");
      if(input.confirmed!==true || !input.quotation.trim() || input.quotation.length>4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(input.quotation))
        throw new SharedProjectError(400,"invalid_input");
      this.projects.contributorLink(actor,input.projectId,input.projectSourceId,{libraryId:scope.library,fileId:scope.file,sourceId:scope.source});
      // In the combined application, the private card lives here. A device confirms it in its own account Core.
      if("cardId" in input) {
        const card=selectedPrivateQuotation(this.db,actor,input.projectId,input.cardId);
        if(!card || card.projectSourceId!==input.projectSourceId || card.fileId!==scope.file || card.sourceId!==scope.source ||
          card.libraryId!==scope.library || card.cardRevision!==input.cardRevision || card.physicalPage!==scope.page || card.quotation!==input.quotation) return conflict();
      }
      const prior=this.db.prepare("SELECT * FROM shared_project_quotations WHERE author_account_id=? AND request_id=?")
        .get(actor,input.requestId) as Record<string,unknown>|undefined;
      if(prior) {
        if(prior.closed_at || prior.shared_id!==id || prior.reader_account_id!==scope.reader || prior.project_source_id!==scope.link ||
          prior.contributor_source_id!==input.projectSourceId || prior.source_id!==scope.source || prior.physical_page!==scope.page || prior.quotation!==input.quotation) return conflict();
        return {id:prior.id as string};
      }
      const entry=randomUUID();
      this.db.prepare(`INSERT INTO shared_project_quotations(id,shared_id,owner_account_id,reader_account_id,project_source_id,contributor_source_id,
        file_id,source_id,physical_page,author_account_id,request_id,quotation,confirmed_at)
        VALUES (@entry,@shared,@owner,@reader,@link,@contributorLink,@file,@source,@page,@actor,@request,@quote,@now)`)
        .run({...scope,entry,actor,contributorLink:input.projectSourceId,request:input.requestId,quote:input.quotation,now:new Date().toISOString()});
      return {id:entry};
    }).immediate();
  }

  withdraw(actor:string,id:string,target:SharedMaterialTarget,entry:string) {
    return this.db.transaction(()=>{
      const scope=this.projects.materialAccess(actor,id,target);
      const result=this.db.prepare(`UPDATE shared_project_quotations AS q SET quotation=NULL,closed_at=@now
        WHERE q.id=@entry AND q.author_account_id=@actor AND ${visible}`).run({...scope,actor,entry,now:new Date().toISOString()});
      if(!result.changes) throw new SharedProjectError(404,"not_found");
      return {withdrawn:true};
    }).immediate();
  }
}
