import { withObjectMentions } from "./discussion-activity.js";
import { knownPhysicalPageCount } from "./page-count.js";
import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SharedPageList, SharedPageTarget } from "../contracts/shared-projects.js";
import { SharedProjectError, type SharedProjects } from "./service.js";
import { appendObjectDiscussionMessage, withdrawObjectDiscussionMessage } from "./member-discussions.js";

// A root and its replies share one object discussion. A grant change closes
// the annotations via schema 087, so a new root always gets a new thread.
// Preserve the page body for clients using schema 087. A linked discussion
// owns the text and its withdrawal always suppresses the compatibility copy.
const thread=(root:string)=>"page:"+root;
const fromPage=`FROM shared_project_page_annotations n
  LEFT JOIN shared_project_page_annotations p ON p.id=n.parent_id
  LEFT JOIN member_discussions d ON d.id='page:'||COALESCE(n.parent_id,n.id)
  LEFT JOIN discussion_messages m ON m.id=n.id AND m.discussion_id=d.id AND m.author_id=n.author_account_id
  LEFT JOIN discussion_messages root ON root.id=p.id AND root.discussion_id=d.id AND root.author_id=p.author_account_id`;
const scope=`n.shared_id=@shared AND n.reader_account_id=@reader AND n.project_source_id=@link AND n.file_id=@file
  AND n.source_id=@source AND n.physical_page=@page AND n.closed_at IS NULL`;
const visible=`${scope} AND n.withdrawn_at IS NULL AND d.closed_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM discussion_members s WHERE s.discussion_id=d.id AND s.account_id=@actor AND s.left_at IS NOT NULL)
  AND (m.id IS NULL OR (m.withdrawn_at IS NULL AND m.body IS NOT NULL))
  AND (n.parent_id IS NULL OR (p.id IS NOT NULL AND p.withdrawn_at IS NULL AND p.closed_at IS NULL AND (root.id IS NULL OR (root.withdrawn_at IS NULL AND root.body IS NOT NULL))))`;
const missing=():never=>{throw new SharedProjectError(404,"not_found");};
export class SharedPageAnnotations {
  constructor(private readonly db:SqliteDatabase,private readonly projects:SharedProjects) {}

  list(actor:string,id:string,target:SharedPageTarget,before?:string):SharedPageList {
    return this.db.transaction(()=>{
      const access=this.projects.pageAccess(actor,id,target);
      const sql=`SELECT n.id,n.parent_id AS parentId,substr(COALESCE(root.body,p.body),1,120) AS replyingTo,
        a.login_name AS authorLogin,n.author_account_id=@actor AS mine,COALESCE(m.body,n.body) AS body,n.created_at AS createdAt,
        (SELECT json_group_array(peer.login_name) FROM discussion_message_mentions t JOIN accounts peer ON peer.id=t.account_id
          WHERE t.message_id=m.id) AS mentions
        ${fromPage} JOIN accounts a ON a.id=n.author_account_id WHERE ${visible}
        AND (@before IS NULL OR n.rowid<(SELECT b.rowid FROM shared_project_page_annotations b WHERE b.id=@before
          AND b.shared_id=@shared AND b.reader_account_id=@reader AND b.project_source_id=@link AND b.physical_page=@page))
        ORDER BY n.rowid DESC LIMIT 21`;
      const rows=this.db.prepare(sql).all({...access,actor,before:before ?? null}) as {id:string;parentId:string|null;replyingTo:string|null;authorLogin:string;mine:number;body:string;createdAt:string;mentions:string}[];
      const items=rows.slice(0,20).map(({mentions,...r})=>({...r,mine:!!r.mine,...(mentions!=="[]" && {mentions:JSON.parse(mentions) as string[]})}));
      return {items:withObjectMentions(this.db,actor,items),before:rows.length>20 ? items.at(-1)!.id : null,pageCount:knownPhysicalPageCount(this.db,access)};
    })();
  }

  locate(actor:string,id:string,target:SharedPageTarget,note:string) {
    return this.db.transaction(()=>{
      const access=this.projects.pageAccess(actor,id,target);
      const row=this.db.prepare(`SELECT 1 ${fromPage} WHERE n.id=@note AND ${visible}`).get({...access,actor,note});
      if (!row) return missing();
      const pageCount=knownPhysicalPageCount(this.db,access);
      if (pageCount!==null && access.page>pageCount) return missing();
      return {resourceId:access.file,sourceId:access.source,physicalPage:access.page,pageCount};
    })();
  }

  publish(actor:string,id:string,target:SharedPageTarget,input:{requestId:string;body:string;parentId?:string}) {
    return this.db.transaction(()=>{
      const access=this.projects.pageAccess(actor,id,target), body=input.body.trim(),parent=input.parentId ?? null;
      const pageCount=knownPhysicalPageCount(this.db,access);
      if (pageCount!==null && access.page>pageCount) throw new SharedProjectError(400,"page_out_of_range");
      if (!body || body.length>2000) throw new SharedProjectError(400,"invalid_input");
      const root=parent && this.db.prepare(`SELECT n.body,m.id linked,n.author_account_id author,n.created_at createdAt
        ${fromPage} WHERE n.id=@parent AND n.parent_id IS NULL AND ${visible}`)
        .get({...access,actor,parent}) as {body:string;linked:string|null;author:string;createdAt:string}|undefined;
      if (parent!==null && !root) return missing();
      const request={actor,request:input.requestId};
      const old=this.db.prepare("SELECT id FROM shared_project_page_annotations WHERE author_account_id=@actor AND request_id=@request")
        .get(request) as {id:string}|undefined;
      if (old) {
        if (!this.db.prepare(`SELECT 1 ${fromPage} WHERE n.id=@note AND ${visible}
          AND n.parent_id IS @parent AND COALESCE(m.body,n.body)=@body`).get({...access,actor,note:old.id,parent,body}))
          throw new SharedProjectError(409,"request_conflict");
        return {id:old.id};
      }
      const note=randomUUID(), now=new Date().toISOString(),discussion=thread(parent ?? note);
      // Bind a pre-discussion root on its first new reply, keeping its original
      // author, timestamp and request receipt. No retroactive mentions.
      if (parent && root && !root.linked) {
        appendObjectDiscussionMessage(this.db,root.author,discussion,parent,root.body,root.createdAt,"historical");
      }
      appendObjectDiscussionMessage(this.db,actor,discussion,note,body,now,member=>{
        if (member!==access.owner && member!==access.reader) return missing();
      },parent ?? undefined);
      this.db.prepare(`INSERT INTO shared_project_page_annotations(id,shared_id,owner_account_id,reader_account_id,project_source_id,file_id,source_id,
        physical_page,author_account_id,request_id,parent_id,body,created_at) VALUES (@note,@shared,@owner,@reader,@link,@file,@source,@page,@actor,@request,@parent,@body,@now)`)
        .run({...access,...request,note,parent,body,now});
      return {id:note};
    }).immediate();
  }

  withdraw(actor:string,id:string,target:SharedPageTarget,note:string) {
    return this.db.transaction(()=>{
      const access=this.projects.pageAccess(actor,id,target);
      const row=this.db.prepare(`SELECT n.body,n.parent_id parent,m.id linked ${fromPage}
        WHERE n.id=@note AND ${scope} AND n.author_account_id=@actor`).get({...access,note,actor}) as {body:string|null;parent:string|null;linked:string|null}|undefined;
      if (!row) return missing();
      if (row.body!==null || row.linked) {
        const now=new Date().toISOString();
        if (row.linked) withdrawObjectDiscussionMessage(this.db,actor,thread(row.parent ?? note),note,now);
        this.db.prepare("UPDATE shared_project_page_annotations SET body=NULL,withdrawn_at=COALESCE(withdrawn_at,?) WHERE id=?").run(now,note);
      }
      return {withdrawn:true};
    }).immediate();
  }
}
