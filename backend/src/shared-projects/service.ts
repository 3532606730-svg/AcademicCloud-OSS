import { knownPhysicalPageCount } from "./page-count.js";
import { withObjectMentions, authorizedDiscussionActivity, withDiscussionActivity } from "./discussion-activity.js";
import { activeEditions } from "./active-editions.js";
import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { StoredFileRepository } from "../drive/repositories.js";
import type { WorkspaceRepository } from "../workspace/model.js";

import type { SharedMaterial, SharedMaterialTarget, SharedPageTarget, SharedPagePeer, SharedPagePeers, SharedProjectDraft, SharedProjectView, SharedProjectListItem } from "../contracts/shared-projects.js";

type Row = { id:string; owner_account_id:string; owner_login:string; title:string; description:string; revision:number;
  project_id:string; project_source_id:string|null; library_id:string|null; file_id:string|null; source_id:string|null };
function materialReference(row:Row):SharedMaterial|null {
  return row.file_id && row.source_id && row.library_id ? {fileId:row.file_id,sourceId:row.source_id,libraryId:row.library_id} : null;
}
export class SharedProjectError extends Error {
  constructor(readonly status:400|404|409, readonly code:string) {super(code);}
}
const missing = ():never => {throw new SharedProjectError(404,"not_found");};
const conflict = ():never => {throw new SharedProjectError(409,"revision_conflict");};
const invalid = ():never => {throw new SharedProjectError(400,"invalid_input");};

const activeBrief = `FROM shared_project_briefs b
  JOIN research_projects p ON p.id=b.project_id AND p.account_id=b.owner_account_id AND p.archived_at IS NULL AND p.status!='archived'
  JOIN accounts o ON o.id=b.owner_account_id AND o.state='active' AND o.archived_at IS NULL`;
const memberBriefs = `SELECT m.shared_id FROM shared_project_members m JOIN accounts a ON a.id=m.member_account_id
  WHERE m.member_account_id=@actor AND m.revoked_at IS NULL AND a.state='active' AND a.archived_at IS NULL`;

export class SharedProjects {
  constructor(private readonly db:SqliteDatabase, private readonly workspace:Pick<WorkspaceRepository,"resolveResources">,
    private readonly files:Pick<StoredFileRepository,"findScholarlySourceIdentity">) {}

  private source(account:string, ref:SharedMaterial) {
    const r=this.workspace.resolveResources(account,[ref.fileId])[0];
    return r && r.resourceId===ref.fileId && r.sourceId===ref.sourceId && r.libraryId===ref.libraryId && r.mediaType==="application/pdf"
      ? {...ref,title:r.title} : null;
  }

  private linkedMaterial(owner:string,project:string,ref:SharedMaterial,selected:string|undefined) {
    const resource=this.workspace.resolveResources(owner,[ref.fileId])[0];
    if (!resource || resource.resourceId!==ref.fileId || resource.libraryId!==ref.libraryId || resource.mediaType!=="application/pdf") return null;
    const version=this.files.findScholarlySourceIdentity(ref.fileId);
    if (!version || version.sourceId!==resource.sourceId || (ref.sourceId!==version.sourceId && ref.sourceId!==version.legacyVersionId)) return null;
    const links=this.db.prepare<{owner:string;project:string;library:string;file:string;source:string;legacy:string|null;selected:string|null},{id:string;archived_at:string|null}>(
      `SELECT id,archived_at FROM research_project_sources WHERE account_id=@owner AND project_id=@project AND kind='library_holding'
        AND library_id=@library AND file_id=@file AND (source_id=@source OR source_id=@legacy)
        AND (@selected IS NULL OR id=@selected) LIMIT 2`
    ).all({owner,project,library:ref.libraryId,file:ref.fileId,source:version.sourceId,legacy:version.legacyVersionId,selected:selected ?? null});
    if (links.length!==1 || links[0]!.archived_at!==null) return null;
    return {id:links[0]!.id,material:{fileId:resource.resourceId,libraryId:resource.libraryId,sourceId:resource.sourceId,title:resource.title}};
  }

  private row(actor:string, sharedId:string) {
    const row=this.db.prepare<{sharedId:string;actor:string},Row>(`SELECT b.*,o.login_name AS owner_login ${activeBrief}
      WHERE b.id=@sharedId AND (b.owner_account_id=@actor OR EXISTS (${memberBriefs} AND m.shared_id=b.id))`).get({sharedId,actor});
    return row ?? missing();
  }

  discussionProject(actor:string,sharedId:string) {
    const row=this.row(actor,sharedId);
    return {title:row.title,owner:row.owner_account_id};
  }

  private view(actor:string, row:Row):SharedProjectView {
    const owner=row.owner_account_id===actor;
    const ref=materialReference(row);
    const selected=ref && row.project_source_id && this.linkedMaterial(row.owner_account_id,row.project_id,ref,row.project_source_id);
    const material=selected ? selected.material : null;
    return {id:row.id,title:row.title,description:row.description,revision:row.revision,ownerLogin:row.owner_login,
      material:owner || !material ? material : this.source(actor,material),
      ...(owner && selected ? {selectedProjectSourceId:selected.id} : {}),
      ...(owner ? {members:this.db.prepare<[string],{id:string;login:string}>(`SELECT a.id,a.login_name AS login FROM shared_project_members m
        JOIN accounts a ON a.id=m.member_account_id WHERE m.shared_id=? AND m.revoked_at IS NULL ORDER BY a.login_name COLLATE NOCASE`).all(row.id)} : {})};
  }

  read(actor:string, sharedId:string) {
    return this.db.transaction(()=>this.view(actor,this.row(actor,sharedId)))();
  }

  pageAccess(actor:string,sharedId:string,target:SharedPageTarget) {
    return {...this.materialAccess(actor,sharedId,target),page:target.physicalPage};
  }

  pagePeers(actor:string,fileId:string,sourceId:string,after=""):SharedPagePeers {
    const [share="",reader=""]=after.split(".");
    return this.db.transaction(()=>{
      // Start with indexed file links, including legacy links whose source ID differs from the brief's.
      const candidates=this.db.prepare<{actor:string;fileId:string;sourceId:string;share:string;reader:string},SharedPagePeer>(`
        SELECT b.id AS shareId,b.title,b.revision,m.member_account_id AS readerId,a.login_name AS peerLogin
        FROM research_project_sources s
        CROSS JOIN shared_project_briefs b ON b.project_id=s.project_id AND b.project_source_id=s.id
        CROSS JOIN shared_project_members m ON m.shared_id=b.id AND m.revoked_at IS NULL
        JOIN accounts a ON a.id=CASE WHEN b.owner_account_id=@actor THEN m.member_account_id ELSE b.owner_account_id END
        WHERE s.file_id=@fileId AND b.file_id=@fileId AND b.source_id=@sourceId
          AND (b.owner_account_id=@actor OR m.member_account_id=@actor)
          AND (b.id,m.member_account_id)>(@share,@reader)
        ORDER BY b.id,m.member_account_id`).iterate({actor,fileId,sourceId,share,reader});
      const items:SharedPagePeer[]=[];
      for (const peer of candidates) {
        try {
          this.materialAccess(actor,peer.shareId,{readerId:peer.readerId,revision:peer.revision,sourceId});
        } catch (error) {
          if (error instanceof SharedProjectError && error.status===404) continue;
          throw error;
        }
        if (items.length===50) {
          const last=items.at(-1)!;
          return {items,after:last.shareId+"."+last.readerId};
        }
        items.push(peer);
      }
      return {items,after:null};
    })();
  }

  materialAccess(actor:string,sharedId:string,target:SharedMaterialTarget) {
    const row=this.row(actor,sharedId), owner=row.owner_account_id;
    if (actor!==owner && actor!==target.readerId) return missing();
    const member=this.db.prepare("SELECT 1 FROM shared_project_members m JOIN accounts a ON a.id=m.member_account_id AND a.state='active' AND a.archived_at IS NULL WHERE m.shared_id=? AND m.member_account_id=? AND m.revoked_at IS NULL").get(sharedId,target.readerId);
    const ref=materialReference(row);
    if (!member || !row.project_source_id || !ref || ref.sourceId!==target.sourceId) return missing();
    if (!this.linkedMaterial(owner,row.project_id,ref,row.project_source_id) || !this.source(target.readerId,ref)) return missing();
    if (row.revision!==target.revision) return conflict();
    return {shared:sharedId,owner,reader:target.readerId,link:row.project_source_id,file:ref.fileId,source:ref.sourceId,project:row.project_id,library:ref.libraryId};
  }

  contributorLink(actor:string, project:string, link:string, ref:SharedMaterial) {
    this.ownedId(actor,project);
    if (!this.linkedMaterial(actor,project,ref,link)) return missing();
  }

  private ownedId(actor:string, project:string) {
    const owned=this.db.prepare<[string,string],{id:string|null}>(`SELECT b.id FROM research_projects p JOIN accounts a ON a.id=p.account_id
      LEFT JOIN shared_project_briefs b ON b.project_id=p.id AND b.owner_account_id=p.account_id
      WHERE p.id=? AND p.account_id=? AND p.archived_at IS NULL AND p.status!='archived' AND a.state='active' AND a.archived_at IS NULL`).get(project,actor);
    if (!owned) return missing();
    return owned.id;
  }

  owned(actor:string, project:string) {
    return this.db.transaction(()=>{const id=this.ownedId(actor,project);return id ? this.view(actor,this.row(actor,id)) : null;})();
  }

  private addReviewActivity(actor:string, items: SharedProjectListItem[]) {
    if (!items.length) return;
    // The project page is already authorized in this transaction. Group membership
    // is independent of the right to read an active project manuscript.
    const byProject = new Map(items.map(item => [item.id, item]));
    const editions = this.db.prepare<[string], {sharedId:string; id:string; title:string}>(
      `SELECT e.shared_id AS sharedId,e.id,e.title ${activeEditions}
       AND e.shared_id IN (SELECT value FROM json_each(?)) ORDER BY e.updated_at DESC,e.id`
    ).all(JSON.stringify([...byProject.keys()]));
    const activityById = authorizedDiscussionActivity(this.db, actor, editions.map(e => e.id), "manuscript");
    for (const {sharedId,id,title} of editions) {
      const activity = activityById.get(id);
      const project = byProject.get(sharedId);
      if (project && activity) (project.manuscriptReviews ??= []).push({id,title,activity});
    }
  }

  private addObjectMentions(actor:string,items:SharedProjectListItem[]) {
    if (!items.length) return;
    const byProject=new Map(items.map(item=>[item.id,item]));
    // An object does not grant access via the project group. Locate the latest
    // live tag in each thread, then check this exact pair and material version.
    const candidates=this.db.prepare(`WITH tagged AS (
      SELECT m.id,m.discussion_id,m.seq,m.author_id FROM discussion_message_mentions t
      JOIN discussion_messages m ON m.id=t.message_id AND m.author_id<>@actor AND m.withdrawn_at IS NULL
      JOIN member_discussions d ON d.id=m.discussion_id AND d.closed_at IS NULL
      WHERE t.account_id=@actor AND NOT EXISTS (SELECT 1 FROM discussion_members s
        WHERE s.discussion_id=d.id AND s.account_id=@actor AND s.left_at IS NOT NULL)
    ), objects AS (
      SELECT m.*,n.shared_id,n.reader_account_id,n.project_source_id,n.file_id,n.source_id,n.physical_page,NULL entryId,n.rowid note
      FROM tagged m JOIN shared_project_page_annotations n ON n.id=m.id AND n.author_account_id=m.author_id
      JOIN shared_project_page_annotations r ON r.id=COALESCE(n.parent_id,n.id) AND m.discussion_id='page:'||r.id
      JOIN discussion_messages root ON root.id=r.id AND root.discussion_id=m.discussion_id AND root.withdrawn_at IS NULL
      WHERE n.closed_at IS NULL AND n.withdrawn_at IS NULL AND r.closed_at IS NULL AND r.withdrawn_at IS NULL
      UNION ALL
      SELECT m.*,q.shared_id,q.reader_account_id,q.project_source_id,q.file_id,q.source_id,q.physical_page,q.id,NULL
      FROM tagged m JOIN shared_project_quotations q ON q.id=substr(m.discussion_id,length('quotation:')+1)
        AND m.discussion_id='quotation:'||q.id AND q.closed_at IS NULL
    ), ranked AS (
      SELECT o.*,b.revision,ROW_NUMBER() OVER(PARTITION BY o.discussion_id ORDER BY o.seq DESC) latest
      FROM objects o JOIN shared_project_briefs b ON b.id=o.shared_id AND b.project_source_id=o.project_source_id
        AND b.file_id=o.file_id AND b.source_id=o.source_id
      WHERE b.id IN (SELECT value FROM json_each(@ids)) AND (b.owner_account_id=@actor OR o.reader_account_id=@actor)
    ) SELECT id,shared_id sharedId,revision,reader_account_id readerId,source_id sourceId,physical_page physicalPage,entryId,
      CASE WHEN entryId IS NULL THEN
        (SELECT x.id FROM shared_project_page_annotations x WHERE x.shared_id=o.shared_id AND x.reader_account_id=o.reader_account_id
          AND x.project_source_id=o.project_source_id AND x.file_id=o.file_id AND x.source_id=o.source_id AND x.physical_page=o.physical_page
          AND x.rowid>o.note AND x.closed_at IS NULL AND x.withdrawn_at IS NULL ORDER BY x.rowid LIMIT 1)
      ELSE (SELECT x.id FROM discussion_messages x WHERE x.discussion_id=o.discussion_id AND x.seq>o.seq
          AND x.withdrawn_at IS NULL ORDER BY x.seq LIMIT 1) END cursor
    FROM ranked o WHERE latest=1`).all({actor,ids:JSON.stringify([...byProject.keys()])}) as {
      id:string;sharedId:string;revision:number;readerId:string;sourceId:string;physicalPage:number;entryId:string|null;cursor:string|null;
    }[];
    const checks=new Map<string,number|null>();
    const allowed=candidates.filter(row=>{
      const key=JSON.stringify([row.sharedId,row.readerId]);
      if (!checks.has(key)) {
        try { checks.set(key,knownPhysicalPageCount(this.db,this.materialAccess(actor,row.sharedId,row))); }
        catch (error) {
          if (!(error instanceof SharedProjectError && error.status===404)) throw error;
          checks.set(key,0);
        }
      }
      const count=checks.get(key);
      return count==null || row.physicalPage<=count;
    });
    for (const {sharedId,readerId,sourceId,revision,physicalPage,entryId,cursor,activity} of withObjectMentions(this.db,actor,allowed)) {
      const project=byProject.get(sharedId);
      if (activity && project) (project.objectDiscussions ??= []).push({readerId,sourceId,revision,physicalPage,activity,
        ...(entryId && {entryId}),...(cursor && {before:cursor})});
    }
  }

  inbox(actor:string, after:string, includeOwned=false) {
    return this.db.transaction(() => {
      const rows=this.db.prepare<{actor:string;after:string;includeOwned:number},{id:string;title:string;ownerLogin:string;pending:number}>(`SELECT b.id,b.title,o.login_name AS ownerLogin,
        EXISTS (SELECT 1 FROM project_discussion_groups g JOIN project_discussion_invitations i ON i.discussion_id=g.discussion_id
          JOIN member_discussions d ON d.id=g.discussion_id AND d.closed_at IS NULL
          WHERE g.shared_id=b.id AND i.account_id=@actor AND i.accepted_at IS NULL AND i.ended_at IS NULL) AS pending ${activeBrief}
        WHERE b.id IN (${memberBriefs} AND m.shared_id>@after UNION ALL
          SELECT owned.id FROM research_projects mine JOIN shared_project_briefs owned ON owned.project_id=mine.id
          WHERE @includeOwned=1 AND mine.account_id=@actor AND owned.owner_account_id=@actor AND owned.id>@after)
        ORDER BY b.id LIMIT 51`).all({actor,after,includeOwned:Number(includeOwned)});
      const items: SharedProjectListItem[] = rows.slice(0,50).map(({pending,...item})=>pending ? {...item,discussionInvited:true} : item);
      if (includeOwned) { this.addReviewActivity(actor,items); this.addObjectMentions(actor,items); }
      return {...(includeOwned && {activityAvailable:true as const}), items:includeOwned ? withDiscussionActivity(this.db, actor, items, "project") : items, after:rows.length>50 ? rows[49]!.id : null};
    })();
  }

  recipients(actor:string, query:string) {
    const items=this.db.prepare<{actor:string;prefix:string},{login:string}>(`SELECT a.login_name AS login FROM accounts a
      WHERE a.id<>@actor AND a.state='active' AND a.archived_at IS NULL
        AND substr(a.login_name,1,length(@prefix))=@prefix COLLATE NOCASE
        AND EXISTS(SELECT 1 FROM library_memberships own JOIN library_memberships other ON other.library_id=own.library_id
          WHERE own.account_id=@actor AND other.account_id=a.id)
      ORDER BY a.login_name COLLATE NOCASE, a.id LIMIT 30`).all({actor,prefix:query.trim()});
    return {items};
  }

  private publicationMaterial(actor:string,project:string,old:Row|null,material:SharedProjectDraft["material"]) {
    if (material===undefined && old) {
      return {libraryId:old.library_id,fileId:old.file_id,sourceId:old.source_id,linkId:old.project_source_id};
    }
    if (!material) return {libraryId:null,fileId:null,sourceId:null,linkId:null};
    const samePrior=old && old.library_id===material.libraryId && old.file_id===material.fileId;
    // Older clients can keep a bound version but cannot silently rebind an unlinked brief.
    if (samePrior && !old.project_source_id && !material.projectSourceId) return missing();
    const selected=this.linkedMaterial(actor,project,material,material.projectSourceId ?? (samePrior ? old.project_source_id ?? undefined : undefined));
    if (!selected) return missing();
    return {...selected.material,linkId:selected.id};
  }

  recipientId(login:string) {
    const account=this.db.prepare<[string],{id:string}>(`SELECT id FROM accounts WHERE login_name=? COLLATE NOCASE
      AND state='active' AND archived_at IS NULL`).get(login);
    return account?.id ?? missing();
  }

  publish(actor:string, project:string, input:SharedProjectDraft) {
    return this.db.transaction(()=>{
      const prior=this.ownedId(actor,project);
      const old=prior ? this.row(actor,prior) : null;
      if ((old?.revision ?? 0)!==input.revision) return conflict();
      const title=input.title.trim(),description=input.description?.trim() ?? old?.description ?? "";
      if (!title || (!old && !input.recipient)) return invalid();
      const {libraryId,fileId,sourceId,linkId}=this.publicationMaterial(actor,project,old,input.material);
      const member=input.recipient ? this.recipientId(input.recipient) : null;
      if (member===actor) return missing();
      if (old) {
        const members=member ? this.db.prepare<[string],{id:string}>("SELECT member_account_id AS id FROM shared_project_members WHERE shared_id=? AND revoked_at IS NULL").all(old.id) : [];
        const addingMember=member && !members.some(m=>m.id===member);
        if (addingMember && members.length>=128) throw new SharedProjectError(409,"member_limit");
        if (!addingMember && title===old.title && description===old.description && linkId===old.project_source_id
          && libraryId===old.library_id && fileId===old.file_id && sourceId===old.source_id) return this.view(actor,old);
      }
      const id=old?.id ?? randomUUID(),now=new Date().toISOString();
      if (old) this.db.prepare(`UPDATE shared_project_briefs SET title=?,description=?,library_id=?,file_id=?,source_id=?,project_source_id=?,revision=revision+1,updated_at=?
        WHERE id=? AND owner_account_id=?`).run(title,description,libraryId,fileId,sourceId,linkId,now,id,actor);
      else this.db.prepare(`INSERT INTO shared_project_briefs(id,project_id,owner_account_id,title,description,library_id,file_id,source_id,project_source_id,revision,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,1,?)`).run(id,project,actor,title,description,libraryId,fileId,sourceId,linkId,now);
      if (member) this.db.prepare(`INSERT INTO shared_project_members(shared_id,owner_account_id,member_account_id,granted_at)
        VALUES(?,?,?,?) ON CONFLICT(shared_id,member_account_id) DO UPDATE SET granted_at=excluded.granted_at,revoked_at=NULL
        WHERE shared_project_members.revoked_at IS NOT NULL`).run(id,actor,member,now);
      return this.view(actor,this.row(actor,id));
    }).immediate();
  }

  revoke(actor:string, sharedId:string, member:string, revision:number) {
    return this.db.transaction(()=>{
      const row=this.row(actor,sharedId);
      if (row.owner_account_id!==actor) return missing();
      if (revision!==row.revision) return conflict();
      const now=new Date().toISOString();
      const changed=this.db.prepare(`UPDATE shared_project_members SET revoked_at=? WHERE shared_id=? AND member_account_id=? AND revoked_at IS NULL`).run(now,sharedId,member);
      if (!changed.changes) return missing();
      this.db.prepare("UPDATE shared_project_briefs SET revision=revision+1,updated_at=? WHERE id=?").run(now,sharedId);
      return this.view(actor,this.row(actor,sharedId));
    }).immediate();
  }
}
