import { randomUUID } from "node:crypto";
import type { CreateSharedTask, NamedTaskSelection, SharedMaterialTarget, SharedTask, TaskStatusView } from "../contracts/shared-projects.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { knownPhysicalPageCount } from "./page-count.js";
import { SharedProjectError, type SharedProjects } from "./service.js";

const missing=():never=>{throw new SharedProjectError(404,"not_found");};
const conflict=():never=>{throw new SharedProjectError(409,"revision_conflict");};
const visible="t.shared_id=@shared AND t.reader_account_id=@reader AND t.project_source_id=@link AND t.source_id=@source AND t.file_id=@file AND t.closed_at IS NULL";
const projection=`SELECT t.id,t.title,t.physical_page physicalPage,t.revision,author.login_name author,assignee.login_name assignee,
  t.assignee_id=@actor mine,CASE WHEN t.completed_at IS NOT NULL THEN 'completed' WHEN t.assignee_id IS NOT NULL THEN 'claimed' ELSE 'open' END status
  FROM shared_project_tasks t JOIN accounts author ON author.id=t.author_id LEFT JOIN accounts assignee ON assignee.id=t.assignee_id WHERE `+visible;
type Access=ReturnType<SharedProjects["materialAccess"]>;
type Row=Omit<SharedTask,"mine">&{mine:number|null};
const view=(row:Row):SharedTask=>({...row,mine:!!row.mine});

export class SharedProjectTasks {
  constructor(private readonly db:SqliteDatabase,private readonly shares:SharedProjects) {}
  private one(access:Access,actor:string,id:string):SharedTask {
    const row=this.db.prepare(projection+" AND t.id=@id").get({...access,actor,id}) as Row|undefined;
    return row?view(row):missing();
  }
  list(actor:string,shared:string,target:SharedMaterialTarget,before?:string) {
    return this.db.transaction(()=>{
      const access=this.shares.materialAccess(actor,shared,target);
      const rows=this.db.prepare(projection+` AND (@before IS NULL OR t.rowid<(SELECT t.rowid FROM shared_project_tasks t WHERE `+visible+` AND t.id=@before))
        ORDER BY t.rowid DESC LIMIT 31`).all({...access,actor,before:before??null}) as Row[];
      return {items:rows.slice(0,30).map(view),before:rows.length>30?rows[29]!.id:null};
    })();
  }
  status(actor:string,selection:NamedTaskSelection):TaskStatusView {
    return this.db.transaction(()=>{
      const task=this.one(this.shares.materialAccess(actor,selection.shareId,selection),actor,selection.taskId);
      return {status:task.status,revision:task.revision};
    })();
  }
  create(actor:string,shared:string,target:SharedMaterialTarget,input:CreateSharedTask) {
    return this.db.transaction(()=>{
      const access=this.shares.materialAccess(actor,shared,target),title=input.title.trim();
      const extent=knownPhysicalPageCount(this.db,access);
      if(!title || title.length>240 || /[\x00-\x1f\x7f]/u.test(title) || !Number.isSafeInteger(input.physicalPage) ||
        input.physicalPage<1 || input.physicalPage>Math.min(extent??1_000_000,1_000_000) || !["open","me","peer"].includes(input.assign))throw new SharedProjectError(400,"invalid_input");
      const assignee=input.assign==="open"?null:input.assign==="me"?actor:actor===access.owner?access.reader:access.owner;
      const old=this.db.prepare("SELECT id,closed_at,initial_assignee FROM shared_project_tasks WHERE author_id=? AND request_id=?").get(actor,input.requestId) as
        {id:string;closed_at:string|null;initial_assignee:string|null}|undefined;
      if(old){
        if(old.closed_at)return conflict();
        const prior=this.one(access,actor,old.id);
        if(prior.title!==title || prior.physicalPage!==input.physicalPage || old.initial_assignee!==assignee)return conflict();
        return prior;
      }
      const id=randomUUID();
      this.db.prepare(`INSERT INTO shared_project_tasks(id,shared_id,owner_account_id,reader_account_id,project_source_id,file_id,source_id,physical_page,title,
        author_id,request_id,initial_assignee,assignee_id,revision,created_at) VALUES(@id,@shared,@owner,@reader,@link,@file,@source,@page,@title,@actor,@request,@assignee,@assignee,1,@now)`)
        .run({...access,id,title,actor,page:input.physicalPage,request:input.requestId,assignee,now:new Date().toISOString()});
      return this.one(access,actor,id);
    }).immediate();
  }
  advance(actor:string,shared:string,target:SharedMaterialTarget,id:string,action:"claim"|"complete",expected:number) {
    return this.db.transaction(()=>{
      const access=this.shares.materialAccess(actor,shared,target),task=this.one(access,actor,id);
      if(task.revision===expected+1 && task.mine && task.status===(action==="claim"?"claimed":"completed"))return task;
      if(task.revision!==expected || (action==="claim"?task.status!=="open":task.status!=="claimed" || !task.mine))return conflict();
      this.db.prepare(action==="claim"?"UPDATE shared_project_tasks SET assignee_id=?,revision=revision+1 WHERE id=?":
        "UPDATE shared_project_tasks SET completed_at=?,revision=revision+1 WHERE id=?").run(action==="claim"?actor:new Date().toISOString(),id);
      return this.one(access,actor,id);
    }).immediate();
  }
}
