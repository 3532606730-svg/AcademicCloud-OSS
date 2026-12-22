import { createHash } from "node:crypto";
import type { DiscussionActivity } from "../contracts/member-discussions.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";

function discussionScope(actor:string,membership:string) {
  return createHash("sha256").update(JSON.stringify([actor,membership])).digest("hex");
}

// Attach private cursors only after projecting the authorized inbox or object.
// A missing row means this device can acknowledge the first visible message.
export function attachReadPositions(db:SqliteDatabase,actor:string,items:DiscussionActivity[]) {
  if (!items.length) return;
  const rows=db.prepare<[string,string],{scope:string;position:number}>(`
    SELECT scope,position FROM discussion_read_positions
    WHERE account_id=? AND scope IN (SELECT value FROM json_each(?))`)
    .all(actor,JSON.stringify(items.map(item=>item.scope)));
  const positions=new Map(rows.map(row=>[row.scope,row.position]));
  for (const item of items) item.readPosition=positions.get(item.scope) ?? 0;
}

// A first reply creates an authorship row but must not reset this fixed pair's cursor.
export function withObjectMentions<T extends {id:string}>(db:SqliteDatabase,actor:string,items:T[]):(T & {activity?:DiscussionActivity})[] {
  if (!items.length) return items;
  const rows=db.prepare(`SELECT m.id,m.discussion_id thread,
    (SELECT COUNT(*) FROM discussion_messages h WHERE h.discussion_id=m.discussion_id AND h.seq<=m.seq) position
    FROM discussion_messages m JOIN discussion_message_mentions t ON t.message_id=m.id
    WHERE m.id IN (SELECT value FROM json_each(@ids)) AND t.account_id=@actor AND m.author_id<>@actor AND m.withdrawn_at IS NULL`)
    .all({actor,ids:JSON.stringify(items.map(item=>item.id))}) as {id:string;thread:string;position:number}[];
  const tagged=new Map(rows.map(row=>[row.id,row]));
  const result:(T & {activity?:DiscussionActivity})[]=items.map(item=>{
    const tag=tagged.get(item.id);
    return tag ? {...item,activity:{scope:discussionScope(actor,tag.thread),position:tag.position,mentionPosition:tag.position}} : item;
  });
  attachReadPositions(db,actor,result.flatMap(row=>row.activity ? [row.activity] : []));
  return result;
}

// Call after the direct inbox, project inbox or message reader has authorized these items.
// Each read cursor counts only this membership's visible message history.
export function authorizedDiscussionActivity(db: SqliteDatabase, actor: string, ids: string[], kind: "thread" | "project" | "manuscript") {
  const byId = new Map<string, DiscussionActivity>();
  if (!ids.length) return byId;
  // For manuscripts the caller has checked the edition ACL. A reader need
  // not have posted a message (and therefore may have no authorship row).
  const manuscript = kind === "manuscript";
  const target = kind === "project" ? "g.shared_id" : "d.id";
  const first = manuscript ? "0" : "m.visible_after_seq";
  // A fresh edition grant must not inherit a previous invitation's cursor.
  const membership = manuscript ? `json_array(d.id, COALESCE(direct.id, project.granted_at))` : "COALESCE(m.grant_id,d.id)";
  const projectJoin = manuscript ? `
    JOIN shared_manuscript_editions e ON e.id=d.id
    LEFT JOIN shared_manuscript_members direct ON direct.edition_id=e.id AND direct.member_account_id=@actor AND direct.revoked_at IS NULL
    LEFT JOIN shared_project_members project ON project.shared_id=e.shared_id AND project.member_account_id=@actor AND project.revoked_at IS NULL` : kind === "project" ? "JOIN project_discussion_groups g ON g.discussion_id=d.id" : "";
  const rows = db.prepare(`WITH current AS MATERIALIZED (
    SELECT ${target} id, d.id thread, ${membership} membership, ${first} first,
      (SELECT msg.seq FROM discussion_messages msg WHERE msg.discussion_id=d.id AND msg.seq>${first}
       AND msg.author_id<>@actor AND msg.withdrawn_at IS NULL ORDER BY msg.seq DESC LIMIT 1) latest,
      (SELECT MAX(msg.seq) FROM discussion_messages msg JOIN discussion_message_mentions tag ON tag.message_id=msg.id
       WHERE msg.discussion_id=d.id AND msg.seq>${first} AND msg.author_id<>@actor AND msg.withdrawn_at IS NULL AND tag.account_id=@actor) mentioned
    FROM member_discussions d ${projectJoin}
    ${manuscript ? "LEFT" : ""} JOIN discussion_members m ON m.discussion_id=d.id AND m.account_id=@actor AND m.left_at IS NULL
    WHERE ${target} IN (SELECT value FROM json_each(@ids)) AND d.closed_at IS NULL
  ) SELECT id, membership, (SELECT COUNT(*) FROM discussion_messages history
      WHERE history.discussion_id=current.thread AND history.seq>current.first AND history.seq<=current.latest) position,
      CASE WHEN mentioned IS NOT NULL THEN (SELECT COUNT(*) FROM discussion_messages history
      WHERE history.discussion_id=current.thread AND history.seq>current.first AND history.seq<=current.mentioned) END mentionPosition,
      (SELECT msg.id FROM discussion_messages msg WHERE msg.seq=current.mentioned) mentionId,
      (SELECT a.login_name FROM discussion_messages msg JOIN accounts a ON a.id=msg.author_id
       WHERE msg.seq=current.mentioned AND a.state='active' AND a.archived_at IS NULL) mentionLogin
    FROM current WHERE latest IS NOT NULL`).all({actor, ids: JSON.stringify(ids)}) as {id:string; membership:string; position:number; mentionPosition:number|null;mentionId:string|null;mentionLogin:string|null}[];
  for (const row of rows) {
    const scope = discussionScope(actor,row.membership);
    byId.set(row.id, {scope, position:row.position,...(row.mentionPosition!==null && {mentionPosition:row.mentionPosition}),
      ...(!manuscript && row.mentionId && {mentionId:row.mentionId}),
      ...(manuscript && row.mentionLogin && {mentionLogin:row.mentionLogin})});
  }
  attachReadPositions(db,actor,[...byId.values()]);
  return byId;
}

export function withDiscussionActivity<T extends {id:string}>(db: SqliteDatabase, actor: string, items: T[], kind: "thread" | "project" | "manuscript"): (T & {activity?:DiscussionActivity})[] {
  const byId = authorizedDiscussionActivity(db, actor, items.map(row => row.id), kind);
  return items.map(row => {
    const activity = byId.get(row.id);
    return activity ? {...row, activity} : row;
  });
}
