import { randomUUID } from "node:crypto";
import type { DiscussionGroup, DiscussionGroupTarget, GroupParticipant } from "../contracts/member-discussions.js";
import type { SharedProjectDraft } from "../contracts/shared-projects.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { SharedProjectError, type SharedProjects } from "./service.js";

function missing(): never { throw new SharedProjectError(404,"not_found"); }
function conflict(): never { throw new SharedProjectError(409,"discussion_changed"); }
const now=()=>new Date().toISOString();
type Membership = {shared:string;grant:string;after:number;owner:string};

export class ProjectDiscussionGroups {
  constructor(private readonly db:SqliteDatabase,private readonly projects:SharedProjects) {}

  private open(shared:string) {
    return this.db.prepare(`SELECT g.discussion_id id FROM project_discussion_groups g
      JOIN member_discussions d ON d.id=g.discussion_id WHERE g.shared_id=? AND d.closed_at IS NULL`)
      .get(shared) as {id:string}|undefined;
  }

  access(actor:string,discussion:string,grant:string) {
    const membership=this.db.prepare(`SELECT g.shared_id shared,g.owner_id owner,m.grant_id AS 'grant',m.visible_after_seq AS 'after'
      FROM project_discussion_groups g JOIN member_discussions d ON d.id=g.discussion_id
      JOIN discussion_members m ON m.discussion_id=d.id AND m.account_id=? AND m.grant_id=? AND m.left_at IS NULL
      WHERE g.discussion_id=? AND d.closed_at IS NULL`).get(actor,grant,discussion) as Membership|undefined;
    if(!membership)return missing();
    const project=this.projects.discussionProject(actor,membership.shared);
    return {...membership,title:project.title};
  }

  private scoped(actor:string,shared:string,target:DiscussionGroupTarget,ownerOnly=false) {
    const membership=this.access(actor,target.discussion,target.grant);
    if(membership.shared!==shared || (ownerOnly && membership.owner!==actor))return missing();
    return membership;
  }

  state(actor:string,shared:string):DiscussionGroup {
    return this.db.transaction(():DiscussionGroup=>{
      const project=this.projects.discussionProject(actor,shared),owner=project.owner===actor;
      const group=this.open(shared);
      if(!group)return {state:"none",canCreate:owner};
      const member=this.db.prepare("SELECT grant_id AS 'grant' FROM discussion_members WHERE discussion_id=? AND account_id=? AND left_at IS NULL")
        .get(group.id,actor) as {grant:string}|undefined;
      if(!member){
        const invitation=this.db.prepare("SELECT id FROM project_discussion_invitations WHERE discussion_id=? AND account_id=? AND accepted_at IS NULL AND ended_at IS NULL")
          .get(group.id,actor) as {id:string}|undefined;
        return invitation?{state:"invited",id:group.id,invitation:invitation.id}:{state:"none",canCreate:false};
      }
      const participants=this.db.prepare(`SELECT a.id,a.login_name login,i.id invitation,i.accepted_at IS NULL pending
        FROM project_discussion_invitations i JOIN accounts a ON a.id=i.account_id AND a.state='active' AND a.archived_at IS NULL
        WHERE i.discussion_id=? AND i.ended_at IS NULL AND (?=1 OR i.accepted_at IS NOT NULL) ORDER BY a.login_name`)
        .all(group.id,Number(owner)) as {id:string;login:string;invitation:string;pending:number}[];
      const members:GroupParticipant[]=participants.map(row=>({id:row.id,login:row.login,pending:Boolean(row.pending),
        ...(owner && {invitation:row.invitation})}));
      const manager=this.db.prepare("SELECT login_name login FROM accounts WHERE id=?").get(project.owner) as {login:string};
      members.unshift({id:project.owner,login:manager.login,pending:false});
      return {state:"joined",id:group.id,title:project.title,owner,grant:member.grant,members};
    })();
  }

  shareAndInvite(actor:string,project:string,draft:SharedProjectDraft,request:string) {
    return this.db.transaction(()=>{
      if(!draft.recipient)throw new SharedProjectError(400,"invalid_input");
      const prior=this.db.prepare<[string,string],{shared:string;recipient:string;ended:string|null}>(`
        SELECT g.shared_id shared,i.account_id recipient,i.ended_at ended FROM discussion_start_receipts r
        JOIN project_discussion_groups g ON g.discussion_id=r.discussion_id
        JOIN project_discussion_invitations i ON i.discussion_id=r.discussion_id AND i.request_id=r.request_id
        WHERE r.actor_id=? AND r.request_id=?`).get(actor,request);
      const recipient=this.projects.recipientId(draft.recipient);
      if(prior && (prior.ended || prior.recipient!==recipient))return conflict();
      // A lost response can be replayed only as a no-op against the same grant and content.
      const share=this.projects.publish(actor,project,prior ? {...draft,revision:draft.revision+1} : draft);
      if(share.revision!==draft.revision+1 || (prior && prior.shared!==share.id))return conflict();
      const discussion=this.create(actor,share.id,request,recipient);
      return {share,discussion};
    }).immediate();
  }

  create(actor:string,shared:string,request:string,recipient?:string) {
    return this.db.transaction(()=>{
      if(this.projects.discussionProject(actor,shared).owner!==actor)return missing();
      const saved=this.db.prepare(`SELECT r.discussion_id id,g.shared_id shared FROM discussion_start_receipts r
        LEFT JOIN project_discussion_groups g ON g.discussion_id=r.discussion_id WHERE r.actor_id=? AND r.request_id=?`)
        .get(actor,request) as {id:string;shared:string|null}|undefined;
      const current=this.open(shared);
      if(saved && (saved.shared!==shared || saved.id!==current?.id))return conflict();
      const id=current?.id??randomUUID();
      if(!current){
        const time=now();
        this.db.prepare("INSERT INTO member_discussions(id,created_by,created_at) VALUES(?,?,?)").run(id,actor,time);
        this.db.prepare("INSERT INTO project_discussion_groups(discussion_id,shared_id,owner_id) VALUES(?,?,?)").run(id,shared,actor);
        this.db.prepare("INSERT INTO discussion_members(discussion_id,account_id,joined_at,grant_id) VALUES(?,?,?,?)").run(id,actor,time,randomUUID());
      }
      if(!saved)this.db.prepare("INSERT INTO discussion_start_receipts(actor_id,request_id,discussion_id) VALUES(?,?,?)").run(actor,request,id);
      const state=this.state(actor,shared);
      if(!recipient)return state;
      if(state.state!=="joined" || !state.owner)return missing();
      return this.invite(actor,shared,{discussion:state.id,grant:state.grant},recipient,request);
    }).immediate();
  }

  invite(actor:string,shared:string,target:DiscussionGroupTarget,recipient:string,request:string) {
    return this.db.transaction(()=>{
      this.scoped(actor,shared,target,true);
      if(actor===recipient)return missing();
      this.projects.discussionProject(recipient,shared);
      const prior=this.db.prepare("SELECT account_id,ended_at FROM project_discussion_invitations WHERE discussion_id=? AND request_id=?")
        .get(target.discussion,request) as {account_id:string;ended_at:string|null}|undefined;
      if(prior){
        if(prior.account_id!==recipient || prior.ended_at)return conflict();
      } else {
        const existing=this.db.prepare("SELECT id FROM project_discussion_invitations WHERE discussion_id=? AND account_id=? AND ended_at IS NULL")
          .get(target.discussion,recipient);
        if(existing)return conflict();
        this.db.prepare("INSERT INTO project_discussion_invitations(id,discussion_id,account_id,request_id,invited_at) VALUES(?,?,?,?,?)")
          .run(randomUUID(),target.discussion,recipient,request,now());
      }
      return this.state(actor,shared);
    }).immediate();
  }

  decline(actor:string,shared:string,discussion:string,invitation:string) {
    return this.db.transaction(()=>{
      this.projects.discussionProject(actor,shared);
      if(this.open(shared)?.id!==discussion)return missing();
      const changed=this.db.prepare("UPDATE project_discussion_invitations SET ended_at=? WHERE id=? AND discussion_id=? AND account_id=? AND accepted_at IS NULL AND ended_at IS NULL")
        .run(now(),invitation,discussion,actor);
      if(!changed.changes)return missing();
      return this.state(actor,shared);
    }).immediate();
  }

  accept(actor:string,shared:string,discussion:string,invitation:string) {
    return this.db.transaction(()=>{
      this.projects.discussionProject(actor,shared);
      if(this.open(shared)?.id!==discussion)return missing();
      const row=this.db.prepare("SELECT accepted_at FROM project_discussion_invitations WHERE id=? AND discussion_id=? AND account_id=? AND ended_at IS NULL")
        .get(invitation,discussion,actor) as {accepted_at:string|null}|undefined;
      if(!row)return missing();
      if(!row.accepted_at){
        const time=now();
        this.db.prepare("UPDATE project_discussion_invitations SET accepted_at=? WHERE id=?").run(time,invitation);
        this.db.prepare(`INSERT INTO discussion_members(discussion_id,account_id,joined_at,grant_id,visible_after_seq)
          VALUES(@discussion,@actor,@time,@invitation,(SELECT coalesce(max(seq),0) FROM discussion_messages WHERE discussion_id=@discussion))
          ON CONFLICT(discussion_id,account_id) DO UPDATE SET joined_at=excluded.joined_at,left_at=NULL,grant_id=excluded.grant_id,visible_after_seq=excluded.visible_after_seq`)
          .run({actor,discussion,time,invitation});
      }
      return this.state(actor,shared);
    }).immediate();
  }

  close(actor:string,shared:string,target:DiscussionGroupTarget) {
    return this.db.transaction(()=>{
      this.scoped(actor,shared,target,true);
      this.db.prepare("UPDATE member_discussions SET closed_at=?,closed_by=? WHERE id=? AND closed_at IS NULL").run(now(),actor,target.discussion);
      return this.state(actor,shared);
    }).immediate();
  }

  remove(actor:string,shared:string,target:DiscussionGroupTarget,invitation:string) {
    return this.db.transaction(()=>{
      const membership=this.scoped(actor,shared,target);
      if(membership.owner!==actor && invitation!==target.grant)return missing();
      const changed=this.db.prepare("UPDATE project_discussion_invitations SET ended_at=? WHERE id=? AND discussion_id=? AND ended_at IS NULL")
        .run(now(),invitation,target.discussion);
      if(!changed.changes)return missing();
      return this.state(actor,shared);
    }).immediate();
  }
}
