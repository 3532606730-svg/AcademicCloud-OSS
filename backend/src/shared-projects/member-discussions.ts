import { withObjectMentions, authorizedDiscussionActivity, withDiscussionActivity } from "./discussion-activity.js";
import { randomUUID } from "node:crypto";
import type { SharedManuscriptsService } from "./shared-manuscripts.js";
import type { SharedPageAnnotations } from "./page-annotations.js";
import type { SharedQuotationsService } from "./quotations.js";
import type { DiscussionRead, DiscussionHoldingTarget, DiscussionInbox, DiscussionMessage, DiscussionPage, MemberDiscussion } from "../contracts/member-discussions.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { ProjectDiscussionGroups } from "./discussion-groups.js";
import type { WorkspaceRepository, WorkspaceResource } from "../workspace/model.js";
import { SharedProjectError } from "./service.js";
import { knownPhysicalPageCount } from "./page-count.js";

function missing(): never { throw new SharedProjectError(404, "not_found"); }
function conflict(): never { throw new SharedProjectError(409, "discussion_changed"); }

const visible = ` FROM member_discussions d
  JOIN direct_discussion_pairs p ON p.discussion_id=d.id
  JOIN discussion_members m ON m.discussion_id=d.id AND m.account_id=@actor AND m.left_at IS NULL
  JOIN accounts self ON self.id=m.account_id AND self.state='active' AND self.archived_at IS NULL
  JOIN accounts peer ON peer.id=CASE WHEN p.first_id=@actor THEN p.second_id ELSE p.first_id END
    AND peer.state='active' AND peer.archived_at IS NULL
  JOIN discussion_members other ON other.discussion_id=d.id AND other.account_id=peer.id AND other.left_at IS NULL
  WHERE d.closed_at IS NULL AND @actor IN (p.first_id,p.second_id)`;

type ReadServices = {
  pages:SharedPageAnnotations;
  quotations:SharedQuotationsService;
  manuscripts:SharedManuscriptsService;
};

type PinnedHolding = DiscussionHoldingTarget & {artifactId:string;artifactVersionId:string};
function sameHolding(a: Partial<PinnedHolding>, b: PinnedHolding) {
  return a.libraryId===b.libraryId && a.fileId===b.fileId && a.sourceId===b.sourceId &&
    a.artifactId===b.artifactId && a.artifactVersionId===b.artifactVersionId && (a.physicalPage??null)===(b.physicalPage??null);
}

type MessageRow = Partial<PinnedHolding> & {
  id: string; author: string; mine: number; body: string|null; sentAt: string; withdrawnAt: string|null; requestId: string; replyTo: string|null;
};

function message(row: MessageRow): DiscussionMessage {
  const {id, author, body, sentAt, withdrawnAt} = row;
  return {id, author, body, sentAt, withdrawnAt, mine: Boolean(row.mine), ...(row.replyTo && {replyTo:row.replyTo}), ...(row.mine && {sendId: row.requestId})};
}

// Call only inside an authorized discussion or edition transaction.
export function appendDiscussionMessage(db:SqliteDatabase, actor:string, discussion:string, id:string, requestId:string,
  body:string, now:string, replyTo?:string, allowAttachment=false) {
  if ((!body.trim() && !(allowAttachment && body===" ")) || body.length>2000 || !body.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(body))
    throw new SharedProjectError(400,"invalid_input");
  db.prepare("INSERT INTO discussion_messages(id,discussion_id,author_id,request_id,body,sent_at,reply_to) VALUES(?,?,?,?,?,?,?)")
    .run(id,discussion,actor,requestId,body,now,replyTo??null);
}

/** The caller holds an immediate transaction and has already authorized the
 * object. Authorship is not a second access grant, inbox or project group. */
export function appendObjectDiscussionMessage(db:SqliteDatabase,actor:string,discussion:string,id:string,body:string|null,now:string,
  assertMember:((accountId:string)=>unknown)|"historical",replyTo?:string) {
  db.prepare("INSERT INTO member_discussions(id,created_by,created_at) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING")
    .run(discussion,actor,now);
  const available=db.prepare('SELECT 1 FROM member_discussions d WHERE d.id=? AND d.closed_at IS NULL '+
    'AND NOT EXISTS (SELECT 1 FROM direct_discussion_pairs WHERE discussion_id=d.id) '+
    'AND NOT EXISTS (SELECT 1 FROM project_discussion_groups WHERE discussion_id=d.id)').get(discussion);
  if (!available) return missing();
  db.prepare("INSERT INTO discussion_members(discussion_id,account_id,joined_at) VALUES(?,?,?) ON CONFLICT(discussion_id,account_id) DO NOTHING")
    .run(discussion,actor,now);
  if (!db.prepare("SELECT 1 FROM discussion_members WHERE discussion_id=? AND account_id=? AND left_at IS NULL")
    .get(discussion,actor)) return missing();
  if (replyTo && !db.prepare("SELECT 1 FROM discussion_messages WHERE id=? AND discussion_id=? AND withdrawn_at IS NULL")
    .get(replyTo,discussion)) return missing();
  // Attachment-only posts (such as a proposed edit with no reason) use
  // the existing holding-message convention. Never parse quoted edits as @s.
  appendDiscussionMessage(db,actor,discussion,id,id,body??" ",now,replyTo,body===null);
  if (body===null) return;
  // Old page text was never an invitation to notify the names it contained.
  if (assertMember==="historical") return;
  recordMentions(db,id,body,assertMember);
}

function recordMentions(db:SqliteDatabase,id:string,body:string,assertMember:(accountId:string)=>unknown,strict=true) {
  const names=new Set([...body.matchAll(/(?:^|\s)@([^\s，。！？、；：,!?;:]+)/gu)].map(m=>m[1]!));
  const invalid=()=>new SharedProjectError(400,"invalid_input");
  if (names.size>20) { if (strict) throw invalid(); return; }
  for (const name of names) {
    const account=db.prepare<[string],{id:string}>(
      "SELECT id FROM accounts WHERE login_name=? COLLATE NOCASE AND state='active' AND archived_at IS NULL"
    ).get(name);
    if (!account) { if (strict) throw invalid(); continue; }
    try { assertMember(account.id); } catch (error) {
      if (error instanceof SharedProjectError) { if (strict) throw invalid(); continue; }
      throw error;
    }
    db.prepare("INSERT OR IGNORE INTO discussion_message_mentions(message_id,account_id) VALUES(?,?)").run(id,account.id);
  }
}

export function withdrawObjectDiscussionMessage(db:SqliteDatabase,actor:string,discussion:string,id:string,now:string) {
  const result=db.prepare("UPDATE discussion_messages SET body=NULL,withdrawn_at=COALESCE(withdrawn_at,?) WHERE id=? AND discussion_id=? AND author_id=?")
    .run(now,id,discussion,actor);
  if (!result.changes) return missing();
}

export class MemberDiscussions {
  constructor(private readonly db: SqliteDatabase,private readonly groups?:ProjectDiscussionGroups,
    private readonly workspace?:Pick<WorkspaceRepository,"resolveResources">) {}

  private current(actor: string, id: string): MemberDiscussion {
    const row = this.db.prepare("SELECT d.id, peer.login_name peer" + visible + " AND d.id=@id")
      .get({actor, id}) as MemberDiscussion|undefined;
    return row ?? missing();
  }

  list(actor: string, before?: string): DiscussionInbox {
    // A cursor from another account's inbox cannot select a position in this one.
    const query = "SELECT d.id, peer.login_name peer" + visible +
      " AND (@before IS NULL OR d.seq < (SELECT d.seq" + visible + " AND d.id=@before)) ORDER BY d.seq DESC LIMIT 31";
    return this.db.transaction(() => {
      const rows = this.db.prepare(query).all({actor, before: before ?? null}) as MemberDiscussion[];
      return {activityAvailable:true as const, items: withDiscussionActivity(this.db, actor, rows.slice(0,30), "thread"), before: rows.length>30 ? rows[29]!.id : null};
    })();
  }

  private recipient(login: string) {
    return this.db.prepare<[string],{id:string}>("SELECT id FROM accounts WHERE login_name=? COLLATE NOCASE AND state='active' AND archived_at IS NULL")
      .get(login) ?? missing();
  }

  start(actor: string, login: string, requestId: string): MemberDiscussion {
    return this.db.transaction(() => this.startWith(actor, this.recipient(login).id, requestId)).immediate();
  }

  private startWith(actor: string, recipientId: string, requestId: string) {
    const active = this.db.prepare("SELECT 1 FROM accounts WHERE id=? AND state='active' AND archived_at IS NULL").get(actor);
    if (recipientId===actor || !active) return missing();
    const [first, second] = [actor,recipientId].sort();

    const receipt = this.db.prepare(`SELECT r.discussion_id id,p.first_id,p.second_id FROM discussion_start_receipts r
      LEFT JOIN direct_discussion_pairs p USING(discussion_id) WHERE r.actor_id=? AND r.request_id=?`)
      .get(actor,requestId) as {id: string; first_id: string; second_id: string}|undefined;
    if (receipt) {
      if (receipt.first_id!==first || receipt.second_id!==second) return conflict();
      return this.current(actor, receipt.id);
    }

    const prior = this.db.prepare(`SELECT d.id,d.closed_by FROM direct_discussion_pairs p JOIN member_discussions d ON d.id=p.discussion_id
      WHERE p.first_id=? AND p.second_id=? ORDER BY d.seq DESC LIMIT 1`)
      .get(first,second) as {id: string; closed_by: string|null}|undefined;
    if (prior?.closed_by && prior.closed_by!==actor) return missing();

    let id: string;
    if (prior && !prior.closed_by) {
      id = prior.id;
    } else {
      id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare("INSERT INTO member_discussions(id,created_by,created_at) VALUES(?,?,?)").run(id,actor,now);
      this.db.prepare("INSERT INTO discussion_members(discussion_id,account_id,joined_at) VALUES(?,?,?),(?,?,?)")
        .run(id,actor,now,id,recipientId,now);
      this.db.prepare("INSERT INTO direct_discussion_pairs(discussion_id,first_id,second_id) VALUES(?,?,?)").run(id,first,second);
    }
    this.db.prepare("INSERT INTO discussion_start_receipts(actor_id,request_id,discussion_id) VALUES(?,?,?)").run(actor,requestId,id);
    return this.current(actor, id);
  }

  private scope(actor:string,id:string,grant?:string) {
    if(!grant)return {discussion:this.current(actor,id),after:0};
    const current=this.groups?.access(actor,id,grant)??missing();
    return {discussion:{id,title:current.title},after:current.after};
  }

  // IDs locate a candidate only. Re-open the underlying object with its own
  // access rules before accepting the caller's account-bound cursor.
  private readActivity(actor:string,{kind,id}:DiscussionRead,services:ReadServices) {
    if (kind==="manuscript" || kind==="invitation") {
      const row=this.db.prepare<[string],{shared_id:string|null}>(
        "SELECT shared_id FROM shared_manuscript_editions WHERE id=?"
      ).get(id) ?? missing();
      const access=services.manuscripts.editionAccess(actor,row.shared_id,id);
      return kind==="invitation" ? access.invitation : access.activity;
    }
    if (kind==="page" || kind==="quotation") {
      const source=kind==="page" ? "shared_project_page_annotations o ON o.id=m.id" :
        "shared_project_quotations o ON o.id=substr(m.discussion_id,length('quotation:')+1) AND m.discussion_id='quotation:'||o.id";
      const row=this.db.prepare<[string],{share:string;entry:string;readerId:string;sourceId:string;physicalPage:number;revision:number}>(`
        SELECT o.shared_id AS share,o.id AS entry,o.reader_account_id AS readerId,o.source_id AS sourceId,
          o.physical_page AS physicalPage,b.revision
        FROM discussion_messages m JOIN ${source} JOIN shared_project_briefs b ON b.id=o.shared_id
        WHERE m.id=?`).get(id) ?? missing();
      if (kind==="page") services.pages.locate(actor,row.share,row,id);
      else services.quotations.requireConversation(actor,row.share,row,row.entry);
      return withObjectMentions(this.db,actor,[{id}])[0]?.activity;
    }
    const member=this.db.prepare<[string,string],{grant_id:string|null}>(
      "SELECT grant_id FROM discussion_members WHERE discussion_id=? AND account_id=? AND left_at IS NULL"
    ).get(id,actor);
    this.scope(actor,id,member?.grant_id ?? undefined);
    return authorizedDiscussionActivity(this.db,actor,[id],"thread").get(id);
  }

  markRead(actor:string,read:DiscussionRead,services:ReadServices) {
    return this.db.transaction(()=>{
      const current=this.readActivity(actor,read,services);
      if (!current || current.scope!==read.scope) return missing();
      // An older device may acknowledge a previously displayed page, but can
      // never clear a later notification or move the cursor backwards.
      if (!Number.isSafeInteger(read.position) || read.position<1 || read.position>current.position ||
          ((read.kind==="page" || read.kind==="quotation") && read.position!==current.position)) return conflict();
      this.db.prepare(`INSERT INTO discussion_read_positions(account_id,scope,position) VALUES(?,?,?)
        ON CONFLICT(account_id,scope) DO UPDATE SET position=excluded.position
        WHERE excluded.position>discussion_read_positions.position`).run(actor,current.scope,read.position);
      return {read:true};
    }).immediate();
  }

  private resolveHolding(actor: string, target: DiscussionHoldingTarget) {
    const resource = this.workspace?.resolveResources(actor,[target.fileId])[0];
    return this.matchHolding(target,resource) ?? missing();
  }

  private matchHolding(target: DiscussionHoldingTarget & {artifactId?:string}, resource?: WorkspaceResource) {
    if (!resource || resource.resourceId !== target.fileId || resource.libraryId !== target.libraryId ||
        resource.mediaType !== "application/pdf" || resource.sourceId !== target.sourceId ||
        !resource.artifactId || !resource.artifactVersionId ||
        (target.artifactId && resource.artifactId !== target.artifactId) ||
        (target.artifactVersionId && resource.artifactVersionId !== target.artifactVersionId)) return null;
    return {
      state:"available" as const, title:resource.title, libraryId:resource.libraryId, fileId:resource.resourceId,
      sourceId:resource.sourceId, artifactId:resource.artifactId, artifactVersionId:resource.artifactVersionId,
      ...(target.physicalPage && {physicalPage:target.physicalPage})
    };
  }

  shareHolding(actor: string, recipient: string, requestId: string, target: DiscussionHoldingTarget, note?: string, thread?: string) {
    return this.db.transaction(() => {
      const holding = this.resolveHolding(actor,target);
      const receiver = this.recipient(recipient);
      this.resolveHolding(receiver.id,holding);
      const knownPages = target.physicalPage ? knownPhysicalPageCount(this.db,{file:target.fileId,source:target.sourceId}) : null;
      if (knownPages !== null && target.physicalPage && target.physicalPage > knownPages) throw new SharedProjectError(400,"invalid_input");
      const discussion = thread ? this.current(actor,thread) : this.startWith(actor,receiver.id,requestId);
      if (thread && discussion.peer !== recipient) return missing();
      // Schema 092 requires a nonempty body for every live message. Only an attachment may omit its caption.
      const {id} = this.send(actor,discussion.id,note?.trim() || " ",requestId,undefined,undefined,holding);
      return {discussion,messageId:id};
    }).immediate();
  }

  openHolding(actor: string, thread: string, entry: string) {
    return this.db.transaction(() => {
      this.current(actor,thread);
      const row = this.db.prepare<[string,string],PinnedHolding>(`
        SELECT h.library_id libraryId,h.file_id fileId,h.source_id sourceId,h.artifact_id artifactId,
          h.artifact_version_id artifactVersionId,h.physical_page physicalPage
        FROM direct_discussion_holdings h JOIN discussion_messages t ON t.id=h.message_id
        WHERE t.discussion_id=? AND t.id=? AND t.withdrawn_at IS NULL
      `).get(thread,entry);
      return row ? this.resolveHolding(actor,row) : missing();
    })();
  }

  messages(actor: string, id: string, before?: string,grant?:string): DiscussionPage {
    return this.db.transaction(() => {
      const {discussion,after}=this.scope(actor,id,grant);
      const rows = this.db.prepare(`SELECT t.id,a.login_name author,t.author_id=@actor mine,t.body,
        t.sent_at sentAt,t.withdrawn_at withdrawnAt,t.request_id requestId,ref.id replyTo,
        h.library_id libraryId,h.file_id fileId,h.source_id sourceId,h.artifact_id artifactId,h.artifact_version_id artifactVersionId,h.physical_page physicalPage
        FROM discussion_messages t JOIN accounts a ON a.id=t.author_id
        LEFT JOIN direct_discussion_holdings h ON h.message_id=t.id
        LEFT JOIN discussion_messages ref ON ref.id=t.reply_to AND ref.discussion_id=t.discussion_id AND ref.seq>@after AND ref.withdrawn_at IS NULL AND t.withdrawn_at IS NULL
        WHERE t.discussion_id=@id AND t.seq>@after AND (@before IS NULL OR t.seq < (SELECT seq FROM discussion_messages WHERE discussion_id=@id AND seq>@after AND id=@before))
        ORDER BY t.seq DESC LIMIT 26`).all({actor,id,after,before:before??null}) as MessageRow[];
      const page = rows.slice(0,25).reverse();
      const files = page.flatMap(row => row.fileId && !row.withdrawnAt ? [row.fileId] : []);
      const resources = files.length ? this.workspace?.resolveResources(actor,files) : [];
      const byId = new Map(resources?.map(resource => [resource.resourceId,resource]));
      const activity = !before && authorizedDiscussionActivity(this.db, actor, [id], "thread").get(id);
      return {discussion, ...(activity && {activity}), items: page.map(row => {
        const item = message(row);
        if (!row.fileId || row.withdrawnAt) return item;
        return {...item,body:item.body === " " ? null : item.body,
          holding:this.matchHolding(row as PinnedHolding,byId.get(row.fileId)) ?? {state:"unavailable" as const}};
      }), before: rows.length>25 ? rows[24]!.id : null};
    })();
  }

  reference(actor:string,id:string,entry:string,grant:string) {
    return this.db.transaction(()=>{
      const {after}=this.scope(actor,id,grant);
      const row=this.db.prepare(`SELECT t.id,a.login_name author,t.body FROM discussion_messages t JOIN accounts a ON a.id=t.author_id
        WHERE t.discussion_id=? AND t.id=? AND t.seq>? AND t.withdrawn_at IS NULL`).get(id,entry,after) as {id:string;author:string;body:string}|undefined;
      return row??missing();
    })();
  }

  send(actor: string, id: string, body: string, requestId: string,grant?:string,replyTo?:string,holding?:PinnedHolding) {
    return this.db.transaction(() => {
      const {after}=this.scope(actor,id,grant);
      const prior = this.db.prepare(`SELECT t.id,t.discussion_id,t.body,t.seq,t.reply_to,
        h.library_id libraryId,h.file_id fileId,h.source_id sourceId,h.artifact_id artifactId,h.artifact_version_id artifactVersionId,h.physical_page physicalPage
        FROM discussion_messages t LEFT JOIN direct_discussion_holdings h ON h.message_id=t.id WHERE t.author_id=? AND t.request_id=?`)
        .get(actor,requestId) as ({id:string;discussion_id:string;body:string|null;seq:number;reply_to:string|null} & Partial<PinnedHolding>)|undefined;
      if (prior) {
        if (prior.discussion_id!==id || prior.body!==body || prior.seq<=after || prior.reply_to!==(replyTo??null) ||
            (holding ? !sameHolding(prior,holding) : !!prior.fileId)) return conflict();
        return {id: prior.id};
      }
      if(replyTo){
        if(!grant)return missing();
        const reference=this.db.prepare("SELECT 1 FROM discussion_messages WHERE discussion_id=? AND id=? AND seq>? AND withdrawn_at IS NULL")
          .get(id,replyTo,after);
        if(!reference)throw new SharedProjectError(409,"reference_unavailable");
      }
      const messageId = randomUUID();
      appendDiscussionMessage(this.db,actor,id,messageId,requestId,body,new Date().toISOString(),replyTo,!!holding);
      // Freeform group posts may contain literal @text. Only active members
      // of this group can receive an alert, without changing the message.
      if (grant && body.includes("@")) recordMentions(this.db,messageId,body,member=>{
        const current=this.db.prepare<[string,string],{grantId:string}>(
          "SELECT grant_id grantId FROM discussion_members WHERE discussion_id=? AND account_id=? AND left_at IS NULL"
        ).get(id,member);
        if (!current || !this.groups) return missing();
        this.groups.access(member,id,current.grantId);
      },false);
      if (holding) this.db.prepare(`INSERT INTO direct_discussion_holdings
        (message_id,library_id,file_id,source_id,artifact_id,artifact_version_id,physical_page) VALUES (?,?,?,?,?,?,?)`)
        .run(messageId,holding.libraryId,holding.fileId,holding.sourceId,holding.artifactId,holding.artifactVersionId,holding.physicalPage??null);
      return {id: messageId};
    }).immediate();
  }

  withdraw(actor: string, id: string, entry: string,grant?:string) {
    return this.db.transaction(() => {
      const {after}=this.scope(actor,id,grant);
      const row = this.db.prepare("SELECT withdrawn_at FROM discussion_messages WHERE id=? AND discussion_id=? AND author_id=? AND seq>?")
        .get(entry,id,actor,after) as {withdrawn_at: string|null}|undefined;
      if (!row) return missing();
      if (!row.withdrawn_at) {
        this.db.prepare("DELETE FROM direct_discussion_holdings WHERE message_id=?").run(entry);
        this.db.prepare("UPDATE discussion_messages SET body=NULL,withdrawn_at=? WHERE id=?").run(new Date().toISOString(), entry);
      }
      return {withdrawn: true};
    }).immediate();
  }

  close(actor: string, id: string) {
    return this.db.transaction(() => {
      this.current(actor, id);
      this.db.prepare("UPDATE member_discussions SET closed_at=?,closed_by=? WHERE id=? AND closed_at IS NULL")
        .run(new Date().toISOString(), actor, id);
      return {closed: true};
    }).immediate();
  }
}
