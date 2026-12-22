import type { AuthoredReview } from "../contracts/manuscripts.js";
import type { SharedMaterial } from "../contracts/shared-projects.js";
import { blockFootnotes } from "../manuscripts/bibliography.js";
import { readAuthorship, reviewAuthorship } from "../manuscripts/review-authorship.js";
import { editionReview, keepsWordReplyTargets, wordRevisionKey, wordThreadKey, wordThreads } from "./word-threads.js";
import { runSharedReview } from "../research-agent/shared-review.js";
import type { Json } from "../research-agent/contracts.js";
import { activeEditions } from "./active-editions.js";
import { createHash, randomUUID } from "node:crypto";
import { appendObjectDiscussionMessage, withdrawObjectDiscussionMessage } from "./member-discussions.js";
import { attachReadPositions, authorizedDiscussionActivity, withDiscussionActivity } from "./discussion-activity.js";
import type { DiscussionActivity } from "../contracts/member-discussions.js";
import { isDeepStrictEqual } from "node:util";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { ManuscriptError, normalizeManuscriptDocument } from "../manuscripts/validation.js";
import { SharedProjectError, type SharedProjects } from "./service.js";

import { bodyText, replaceInlineText, revertWordText, wordDecisionSummary } from "../manuscripts/review-text.js";
import { setWordThreadDone, wordMoveRejection, mapRejectedWordRange, wordParagraphPoint, decideWordFormatting, decideWordMove, decideWordParagraphBreak, decideWordRevision, type ManuscriptBlockNode, type WordReviewRevision, type WordReview, type WordReviewComment, type WordReviewAnchor, mapWordCommentAnchors, mapReviewRange, researchCellLocator, manuscriptReplacement, validResearchMetadata, researchTableEdit, MAX_MANUSCRIPT_BYTES, validManuscriptFigure } from "@academiccloud/compute-contracts/manuscript-types";
import { validSuggestedWording, sharedCommentSpan, sharedSpanReader, mergeManuscriptEdits, type ReviewRange, type SharedManuscriptBlock, type SharedManuscriptDocument, type SharedManuscriptSave } from "../contracts/shared-manuscript-edits.js";
export type { SharedManuscriptBlock, SharedManuscriptDocument, SharedManuscriptSave } from "../contracts/shared-manuscript-edits.js";

export interface SharedManuscriptEditionView {
  readonly citationMaterial?: {fileId:string;sourceId:string;noteIds:string[]};
  readonly ownerReview?: AuthoredReview;
  readonly accessScope?: string;
  readonly activity?: DiscussionActivity;
  readonly id: string;
  readonly sharedId: string | null;
  readonly permission?: ManuscriptPermission;
  readonly invitation?: DiscussionActivity;
  readonly ownerLogin: string;
  readonly isOwner: boolean;
  readonly title: string;
  readonly document: SharedManuscriptDocument;
  readonly revision: number;
  readonly status: "active" | "archived" | "revoked";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SharedManuscriptRevisionView {
  readonly id: string;
  readonly editionId: string;
  readonly revision: number;
  readonly authorLogin: string;
  readonly summary: string;
  /** Who made the review decision, independently of who proposed the change. */
  readonly reviewOrigin?: "member" | "agent";
  readonly diffSummary: { readonly addedBlocks: number; readonly modifiedBlocks: number; readonly removedBlocks: number };
  readonly restoredFromRevision: number | null;
  readonly createdAt: string;
  readonly document?: SharedManuscriptDocument;
}

export interface SharedManuscriptSuggestionView {
  readonly parentId?: string;
  readonly anchor?: ReviewRange;
  readonly detached?: boolean;
  readonly origin?: "member" | "agent" | "document";
  readonly fileAuthor?: string;
  readonly paragraphBreak?: string;
  readonly moveFrom?: ReviewRange & {blockId:string};
  readonly formatChange?: WordReviewRevision["formatChange"];
  readonly resolvedOrigin?: "member" | "agent";
  readonly mentions?: string[];
  readonly id: string;
  readonly editionId: string;
  readonly authorLogin: string;
  readonly isOwn: boolean;
  readonly blockId: string;
  readonly kind: "comment" | "replace" | WordReviewRevision["kind"];
  readonly quoteText: string;
  readonly proposedText: string;
  readonly rationale: string;
  readonly status: "open" | "accepted" | "rejected" | "withdrawn";
  readonly resolvedByLogin: string | null;
  readonly resolvedAt: string | null;
  readonly baseRevision: number;
  readonly createdAt: string;
}

export interface ContributionLedgerEntry {
  readonly authorLogin: string;
  readonly revisionsAuthored: number;
  readonly suggestionsSubmitted: number;
  readonly suggestionsAccepted: number;
  readonly lastContributionAt: string;
}

export type ManuscriptPermission = "view" | "comment" | "edit";

export interface DirectManuscriptListItem {
  readonly activity?: DiscussionActivity;
  readonly invitation?: DiscussionActivity;
  readonly permission: ManuscriptPermission;
  readonly id: string;
  readonly title: string;
  readonly ownerLogin: string;
  readonly isOwner: boolean;
  readonly updatedAt: string;
}

export interface DirectManuscriptInvite {
  readonly requestId: string;
  readonly previousGrant?: string;
  readonly editionId?: string;
  readonly permission: ManuscriptPermission;
  readonly recipient: string;
  readonly snapshot?: { readonly title: string; readonly document: unknown; readonly authoredReview?: AuthoredReview };
}

export interface DirectManuscriptAccess {
  readonly edition: DirectManuscriptListItem | null;
  readonly members: readonly { readonly id: string; readonly login: string; readonly permission: ManuscriptPermission }[];
}

type PriorRange=[id:string,blockId:string,anchor:string|null];
type ReviewDecision={mark:WordReviewRevision;wordReview:WordReview};

type RevisionDiff = SharedManuscriptRevisionView["diffSummary"] &
  Pick<SharedManuscriptRevisionView,"reviewOrigin"> & {priorRanges?:PriorRange[]};

function publicRevisionData(raw:string) {
  const {addedBlocks,modifiedBlocks,removedBlocks,reviewOrigin}=safeJson<RevisionDiff>(raw,{addedBlocks:0,modifiedBlocks:0,removedBlocks:0});
  return {diffSummary:{addedBlocks,modifiedBlocks,removedBlocks},
    ...(reviewOrigin==="agent" || reviewOrigin==="member" ? {reviewOrigin} : {})};
}

function safeJson<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

type Inline = { type?: string; text: string; [key: string]: unknown };

function readInlines(value: unknown): Inline[] {
  if (!Array.isArray(value) || !value.every(n => n && typeof n.text === "string" &&
    (n.type === "text" || n.type === "footnote" || n.type === undefined))) throw new SharedProjectError(400, "invalid_input");
  return value as Inline[];
}

function blockText(b: SharedManuscriptBlock): string {
  if (b.type === "figure") return [b.caption, b.alt].filter(v => typeof v === "string" && v).join("\n");
  if (Array.isArray(b.children)) return bodyText(readInlines(b.children));
  if (Array.isArray(b.items)) return b.items.map(item => bodyText(readInlines(item))).join("\n");
  if (Array.isArray(b.rows)) {
    if (!b.rows.every(Array.isArray)) throw new SharedProjectError(400, "invalid_input");
    return [b.caption, ...b.rows.map(row => row.map((cell: unknown) => typeof cell === "string" ? cell : bodyText(readInlines(cell))).join("\t"))].filter(v => typeof v === "string").join("\n");
  }
  return typeof b.text === "string" ? b.text : Array.isArray(b.runs) ? bodyText(readInlines(b.runs)) : "";
}

function applySuggestedText(block: SharedManuscriptBlock, proposed: string, insert: boolean): SharedManuscriptBlock {
  const next = insert ? blockText(block) + proposed : proposed;
  if (Array.isArray(block.children)) {
    return { ...block, ...(typeof block.text === "string" && { text: next }), children: replaceInlineText(readInlines(block.children), next) };
  }
  if (Array.isArray(block.runs)) return { ...block, text: next, runs: replaceInlineText(readInlines(block.runs), next) };
  if (typeof block.text === "string") return { ...block, text: next };
  throw new SharedProjectError(400, "invalid_input");
}

function fieldAt(block:SharedManuscriptBlock, anchor:ReviewRange, allowCaret=false) {
  if (anchor.endBlockId!==undefined || anchor.endRow!==undefined || anchor.endColumn!==undefined || anchor.endCellId!==undefined) return;
  let {item,row,column,cellId}=anchor;
  const {start,end}=anchor;
  if (![start,end,item,row,column].every(n=>n===undefined || (Number.isSafeInteger(n) && n>=0)) ||
      !(start<end || (allowCaret && start===end)) || (item!==undefined && row!==undefined) || (row===undefined)!==(column===undefined)) return;
  if (Array.isArray(block.rows) && row!==undefined && column!==undefined) {
    const rows=block.rows;
    const research=validResearchMetadata(block.research,rows) ? block.research : undefined;
    if (cellId!==undefined) {
      if (!research) return;
      const r=research.cells.findIndex(cells=>cells.some(c=>c.id===cellId));
      if (r<0) return;
      row=r;
      column=research.cells[r]!.findIndex(c=>c.id===cellId);
    }
    const cell=rows[row]?.[column];
    if (cell===undefined) return;
    const identity=research?.cells[row]?.[column]?.id;
    const coordinate={row,column,...(identity && {cellId:identity})};
    return {content:cell as unknown, coordinate, replace:(value:unknown)=>{
      const changed=rows.map((cells,i)=>i!==row ? cells : cells.map((old:unknown,j:number)=>j===column ? value : old));
      if (!research) return {...block,rows:changed};
      const next=researchTableEdit({type:"table",id:block.id,headerRow:block.headerRow===true,rows:changed,research},
        {op:"cell",row:coordinate.row,column:coordinate.column,manual:true},"human",()=>randomUUID());
      return {...block,rows:changed,research:next.research};
    }};
  }
  if (row!==undefined || cellId!==undefined) return;
  if (item!==undefined) {
    const items=block.items;
    if (Array.isArray(items) && items[item]) return {content:items[item] as unknown,coordinate:{item},
      replace:(value:unknown)=>({...block,items:items.map((old,i)=>i===item ? value : old)})};
    return;
  }
  const key=Array.isArray(block.children) ? "children" : Array.isArray(block.runs) ? "runs" : "text";
  if (block[key]===undefined || block.rows || block.items) return;
  return {content:block[key],coordinate:{},replace:(value:unknown)=>({...block,[key]:value,
    ...(key!=="text" && typeof block.text==="string" && {text:bodyText(readInlines(value))})})};
}

function fieldText(content:unknown) {
  return typeof content==="string" ? content : bodyText(readInlines(content));
}

function checkedCaret(block:SharedManuscriptBlock, range:ReviewRange) {
  const field=fieldAt(block,range,true);
  const {start,end}=range;
  if (!field || !Number.isSafeInteger(start) || start!==end || range.item!==undefined)
    throw new SharedProjectError(400,"invalid_input");
  const text=fieldText(field.content);
  if (start>text.length || /[\udc00-\udfff]/u.test(text.charAt(start)) ||
      ("row" in field.coordinate && (range.row!==field.coordinate.row || range.column!==field.coordinate.column)))
    throw new SharedProjectError(409,"revision_conflict");
  return {field,text,anchor:{...field.coordinate,start,end}};
}

function insertAtCaret(block:SharedManuscriptBlock,range:ReviewRange,inserted:string) {
  const {field,text}=checkedCaret(block,range);
  const next=text.slice(0,range.start)+inserted+text.slice(range.start);
  // Offsets exclude footnotes. The exact run edit keeps notes at the
  // boundary before the inserted text, even between identical words.
  return field.replace(typeof field.content==="string" ? next : replaceInlineText(readInlines(field.content),next,range));
}

type AcceptedEdit={id:string;blockId:string;range:ReviewRange;text:string};

// The server knows which occurrence was edited. Use the same offsets when
// applying the decision and projecting a pending edit into a Word copy.
function afterEdit(a:number,b:number,{start,end}:ReviewRange,length:number,keepPoint=false) {
  const delta=length-(end-start);
  if (a>=end) return {start:a+delta,end:b+delta};
  if (b<=start) return {start:a,end:b};
  if (a<=start && b>=end && b+delta>a) return {start:a,end:b+delta};
  // A single-field discussion survives the exact deletion of its text.
  // Never transfer a competing proposal to the resulting point.
  if (keepPoint && !length && start<=a && b<=end) return {start,end:start};
  // The edit removed an endpoint. Don't reattach to an identical quotation.
}

function moveWordAnchor(a:WordReviewAnchor,blockId:string,range:ReviewRange,text:string,comment=false) {
  if (a.blockId!==blockId || a.row!==range.row || a.column!==range.column || range.item!==undefined) return a;
  const mapped=afterEdit(a.start,a.end,range,text.length,comment);
  if (!mapped) throw new SharedProjectError(409,"revision_conflict");
  return {...a,...mapped,context:a.context.slice(0,range.start)+text+a.context.slice(range.end)};
}

function shiftWordRevision(r:WordReviewRevision,blockId:string,range:ReviewRange,text:string) {
  const {start,end,row,column}=range;
  const a=r.anchor;
  if (r.kind==="move" && ((a.blockId===blockId && a.row===row && a.column===column && a.start<end && a.end>start) ||
      (r.moveFrom?.blockId===blockId && start===end && start===r.moveFrom.start)))
    throw new SharedProjectError(409,"review_overlapping_changes");
  return {...r,anchor:moveWordAnchor(a,blockId,range,text),
    ...(r.moveFrom && {moveFrom:moveWordAnchor(r.moveFrom,blockId,range,text)})};
}

function moveWordAfterEdit(review:WordReview,{blockId,range,text}:AcceptedEdit):WordReview {
  const move=(a:WordReviewAnchor)=>moveWordAnchor(a,blockId,range,text,true);
  return {comments:review.comments.map(c=>mapWordCommentAnchors(c,move)),
    revisions:review.revisions.map(r=>shiftWordRevision(r,blockId,range,text))};
}

function checkedSelection(block:SharedManuscriptBlock, range:ReviewRange, quote:string) {
  const field=fieldAt(block,range);
  if (!field || !quote || quote.length>4000 || !quote.isWellFormed()) throw new SharedProjectError(400,"invalid_input");
  const text=fieldText(field.content);
  if (range.end>text.length || text.slice(range.start,range.end)!==quote)
    throw new SharedProjectError(409,"revision_conflict");
  return {field,anchor:{...field.coordinate,start:range.start,end:range.end}};
}

// The workstation can validate its authorized snapshot without a live service.
export function reviewFieldText(block:SharedManuscriptBlock,range:ReviewRange,quote:string,insert:boolean):string {
  if (!insert) return fieldText(checkedSelection(block,range,quote).field.content);
  if (quote) throw new SharedProjectError(400,"invalid_input");
  return checkedCaret(block,range).text;
}

function replaceSelection(block:SharedManuscriptBlock, range:ReviewRange, quote:string, replacement:string) {
  const {field}=checkedSelection(block,range,quote);
  const {start,end}=range;
  if (typeof field.content==="string") return field.replace(field.content.slice(0,start)+replacement+field.content.slice(end));
  const nodes=readInlines(field.content);
  let offset=0;
  const parts=[];
  for (const [index,node] of nodes.entries()) {
    if (node.type==="footnote") continue;
    const from=Math.max(0,start-offset), to=Math.min(node.text.length,end-offset);
    if (from<to) parts.push({index,node,from,to,text:node.text.slice(from,to),href:typeof node.href==="string"?node.href:undefined});
    offset+=node.text.length;
  }
  if (parts.some(({node})=>node.captionReference)) throw new SharedProjectError(409,"revision_conflict");
  const pieces=manuscriptReplacement(parts,replacement);
  if (!pieces) throw new SharedProjectError(409,"revision_conflict");
  const updated=[...nodes];
  for (const [i,{index,node,from,to}] of parts.entries())
    updated[index]={...node,text:node.text.slice(0,from)+pieces[i]!+node.text.slice(to)};
  return field.replace(updated);
}

// Revert the precise Word edit. Rediffing identical neighbouring words could
// delete the wrong run, including its formatting or a footnote boundary.
function revertTrackedText(block:SharedManuscriptBlock, change:WordReviewRevision) {
  const field=fieldAt(block,change.anchor,true);
  if (!field) throw new SharedProjectError(409,"revision_conflict");
  const updated=revertWordText(typeof field.content==="string" ? field.content : readInlines(field.content),change);
  if (updated===undefined) throw new SharedProjectError(409,"revision_conflict");
  return field.replace(updated);
}

function computeBlockDiff(prev: SharedManuscriptDocument, next: SharedManuscriptDocument) {
  const prevMap = new Map((prev.blocks ?? []).map((b, i) => [b.id || `b-${i}`, b]));
  const nextMap = new Map((next.blocks ?? []).map((b, i) => [b.id || `b-${i}`, b]));
  let addedBlocks = 0, modifiedBlocks = 0, removedBlocks = 0;
  const changedBlocks: Array<{ blockId: string; change: "added" | "modified" | "removed"; beforeText: string; afterText: string }> = [];
  for (const [id, block] of nextMap) {
    const previous = prevMap.get(id);
    if (!previous) { addedBlocks += 1; changedBlocks.push({ blockId: id, change: "added", beforeText: "", afterText: blockText(block) }); }
    else if (!isDeepStrictEqual(previous, block)) { modifiedBlocks += 1; changedBlocks.push({ blockId: id, change: "modified", beforeText: blockText(previous), afterText: blockText(block) }); }
  }
  for (const [id, block] of prevMap) {
    if (!nextMap.has(id)) { removedBlocks += 1; changedBlocks.push({ blockId: id, change: "removed", beforeText: blockText(block), afterText: "" }); }
  }
  return { addedBlocks, modifiedBlocks, removedBlocks, changedBlocks };
}

const directPermission = `CASE WHEN e.owner_account_id = @actor THEN 'edit' ELSE (
  SELECT g.permission FROM shared_manuscript_members g
  WHERE g.edition_id = e.id AND g.member_account_id = @actor AND g.revoked_at IS NULL
) END`;
const directAccess = `e.shared_id IS NULL AND (e.owner_account_id = @actor OR EXISTS (
  SELECT 1 FROM shared_manuscript_members g JOIN accounts peer ON peer.id = g.member_account_id
  WHERE g.edition_id = e.id AND g.member_account_id = @actor AND g.revoked_at IS NULL
    AND peer.state = 'active' AND peer.archived_at IS NULL
    AND EXISTS (SELECT 1 FROM library_memberships own JOIN library_memberships other ON other.library_id = own.library_id
      WHERE own.account_id = e.owner_account_id AND other.account_id = @actor)
))`;
const invitationId = `(SELECT invite.id FROM shared_manuscript_members invite
  WHERE invite.edition_id = e.id AND invite.member_account_id = @actor AND invite.revoked_at IS NULL)`;
function invitationMarker(grant: unknown, db?:SqliteDatabase, actor?:string) {
  if (typeof grant !== "string") return {};
  const invitation={scope:createHash("sha256").update("manuscript-invitation/" + grant).digest("hex"),position:1};
  if (db && actor) attachReadPositions(db,actor,[invitation]);
  return {invitation};
}
const selectDirectSummary = `SELECT ${invitationId} AS grantId, e.id, e.title, a.login_name AS ownerLogin, ${directPermission} AS permission,
  (e.owner_account_id = @actor) AS isOwner, e.updated_at AS updatedAt`;
type DirectSummaryRow = Omit<DirectManuscriptListItem, "isOwner"> & { isOwner: number; grantId: string | null };
const directSummary = ({grantId, ...row}: DirectSummaryRow): DirectManuscriptListItem => ({ ...row, isOwner: Boolean(row.isOwner), ...invitationMarker(grantId) });

// Private identifiers never travel in editable editions, including older project snapshots.
function publicCitation(key:string, item:unknown) {
  if (key!=="sourceLink" || !item || typeof item!=="object") return item;
  const {physicalPage,locator,citationLabel}=item as Record<string,unknown>;
  return {physicalPage,locator,citationLabel};
}

// A published citation follows its native note through moves, references and undo.
// The first revision holds only digests. Never infer the binding from a title or
// accept new private identifiers supplied during collaborative editing.
function citationKeys(doc:SharedManuscriptDocument, material:SharedMaterial, publishing:boolean) {
  const keys=new Map<string,string>();
  if (doc.schemaVersion!==1) return keys;
  for (const block of doc.blocks) for (const note of blockFootnotes(block as unknown as ManuscriptBlockNode)) {
    const link=note.sourceLink;
    if (!link?.physicalPage || !Number.isSafeInteger(link.physicalPage) || link.physicalPage<1) continue;
    if (publishing && (link.fileId!==material.fileId || link.sourceId!==material.sourceId ||
        (link.libraryId && link.libraryId!==material.libraryId))) continue;
    keys.set(note.id,createHash("sha256").update(JSON.stringify([material.libraryId,material.fileId,material.sourceId,
      note.id,note.text,link.physicalPage,link.locator,link.citationLabel])).digest("hex"));
  }
  return keys;
}

export class SharedManuscriptsService {
  constructor(private readonly database: SqliteDatabase, private readonly shares: SharedProjects) {}

  reviewOperation(actor:string, endpoint:"check"|"apply"|"receipt", input:Json) {
    return runSharedReview(this.database,this,actor,endpoint,input);
  }

  private assertShareAccess(actor: string, sharedId: string) {
    try {
      return this.shares.discussionProject(actor, sharedId);
    } catch {
      throw new SharedProjectError(404, "not_found");
    }
  }

  private assertActiveEdition(actor: string, sharedId: string | null, editionId: string, required: ManuscriptPermission = "view") {
    const row = sharedId === null
      ? this.database.prepare<{ actor: string; editionId: string }, Record<string, unknown>>(
        `SELECT e.*, a.login_name AS owner_login, ${invitationId} AS grantId, ${directPermission} AS permission ${activeEditions} AND e.id = @editionId AND ${directAccess}`,
      ).get({ actor, editionId })
      : this.projectEdition(actor, sharedId, editionId);
    if (!row || (sharedId === null && required !== "view" && row.permission !== "edit" &&
        !(required === "comment" && row.permission === "comment"))) throw new SharedProjectError(404, "not_found");
    return row;
  }

  private projectEdition(actor: string, sharedId: string, editionId: string) {
    this.assertShareAccess(actor, sharedId);
    return this.database.prepare<[string, string], Record<string, unknown>>(
      `SELECT e.*, a.login_name AS owner_login ${activeEditions} AND e.id = ? AND e.shared_id = ?`,
    ).get(editionId, sharedId);
  }

  private accessScope(actor: string, sharedId: string | null, editionId: string, grantId: unknown) {
    const grant = sharedId === null ? grantId : this.database.prepare<[string,string],{granted_at:string}>(
      "SELECT granted_at FROM shared_project_members WHERE shared_id=? AND member_account_id=? AND revoked_at IS NULL"
    ).get(sharedId, actor)?.granted_at;
    return createHash("sha256").update(JSON.stringify([actor,sharedId,editionId,grant ?? "owner"])).digest("hex");
  }

  private checkScope(actor:string, sharedId:string|null, row:Record<string,unknown>, scope?:string) {
    if (scope !== undefined && scope !== this.accessScope(actor, sharedId, String(row.id), row.grantId))
      throw new SharedProjectError(409, "revision_conflict");
  }

  // The edition owner remains the author of entries carried over from a
  // private draft. A collaborator saving this version never becomes that author.
  private ownerReview(editionId:string, revision:number) {
    const row=this.database.prepare<[string,number],{authored_review_json:string|null}>(
      "SELECT authored_review_json FROM shared_manuscript_revisions WHERE edition_id=? AND revision=?"
    ).get(editionId,revision);
    return readAuthorship(row?.authored_review_json);
  }

  // Only a server-computed paragraph decision may carry a file thread to
  // another block. Keep that correspondence with the version, outside the
  // editable document. Messages always point to the original discussion.
  private threadOrigins(editionId:string,revision:number) {
    const row=this.database.prepare<[string,number],{diff_summary_json:string}>(
      "SELECT diff_summary_json FROM shared_manuscript_revisions WHERE edition_id=? AND revision=?"
    ).get(editionId,revision);
    const data=row && safeJson<{threadOrigins?:[string,string][]}>(row.diff_summary_json,{});
    return new Map(data?.threadOrigins);
  }

  private appendRevision(editionId:string, revision:number, actor:string, summary:string, document:string,
    diff:RevisionDiff & {citationKeys?:string[]}, now:string, owned?:AuthoredReview, restored?:number, origins?:Map<string,string>) {
    const links=origins ?? (revision>1 ? this.threadOrigins(editionId,restored ?? revision-1) : undefined);
    const {addedBlocks,modifiedBlocks,removedBlocks}=diff;
    this.database.prepare(`
      INSERT INTO shared_manuscript_revisions (id, edition_id, revision, author_account_id, summary, document_json,
        diff_summary_json, restored_from_revision, created_at, authored_review_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("smr_"+randomUUID().replaceAll("-",""),editionId,revision,actor,summary,document,
      JSON.stringify({addedBlocks,modifiedBlocks,removedBlocks,reviewOrigin:diff.reviewOrigin,priorRanges:diff.priorRanges,
        citationKeys:diff.citationKeys,...(links?.size && {threadOrigins:[...links]})}),restored ?? null,now,owned ? JSON.stringify(owned) : null);
  }

  private citationMaterial(id:string, document:SharedManuscriptDocument, readMaterial:()=>SharedMaterial|null) {
    const row=this.database.prepare<[string],{keys:string|null}>(
      "SELECT json_extract(diff_summary_json,'$.citationKeys') AS keys FROM shared_manuscript_revisions WHERE edition_id=? AND revision=1"
    ).get(id);
    if (!row?.keys) return;
    const material=readMaterial();
    if (!material) return;
    const published=new Set<string>(JSON.parse(row.keys));
    const noteIds=[...citationKeys(document,material,false)].filter(([,key])=>published.has(key)).map(([id])=>id);
    if (noteIds.length) return {fileId:material.fileId,sourceId:material.sourceId,noteIds};
  }

  private mapEdition(actor: string, r: Record<string, unknown>, readMaterial?:()=>SharedMaterial|null): SharedManuscriptEditionView {
    const ownerReview=this.ownerReview(String(r.id),Number(r.revision));
    const document=JSON.parse(String(r.document_json),publicCitation) as SharedManuscriptDocument;
    const citationMaterial=typeof r.shared_id==="string" && this.citationMaterial(String(r.id),document,
      readMaterial ?? (()=>this.shares.read(actor,String(r.shared_id)).material));
    return {
      ...(citationMaterial && {citationMaterial}),
      ...(ownerReview && {ownerReview}),
      accessScope: this.accessScope(actor, r.shared_id === null ? null : String(r.shared_id), String(r.id), r.grantId),
      ...withDiscussionActivity(this.database, actor, [{id:String(r.id)}], "manuscript")[0]!,
      sharedId: r.shared_id === null ? null : String(r.shared_id), ownerLogin: String(r.owner_login),
      isOwner: String(r.owner_account_id) === actor, title: String(r.title),
      ...(r.shared_id === null && { permission: r.permission as ManuscriptPermission, ...invitationMarker(r.grantId,this.database,actor) }),
      document,
      revision: Number(r.revision), status: String(r.status) as SharedManuscriptEditionView["status"],
      createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    };
  }

  private ownedSource(actor: string, manuscriptId: string) {
    const source = this.database.prepare<[string, string], { id: string }>(`
      SELECT m.id FROM research_manuscripts m
      JOIN accounts a ON a.id = m.account_id AND a.state = 'active' AND a.archived_at IS NULL
      JOIN research_projects p ON p.id = m.project_id AND p.account_id = m.account_id
        AND p.status != 'archived' AND p.archived_at IS NULL
      WHERE m.id = ? AND m.account_id = ? AND m.archived_at IS NULL
    `).get(manuscriptId, actor);
    if (!source) throw new SharedProjectError(404, "not_found");
    return source;
  }

  private ownedDirectEdition(actor: string, manuscriptId: string) {
    return this.database.prepare<{ actor: string; manuscriptId: string }, DirectSummaryRow>(
      `${selectDirectSummary} ${activeEditions} AND e.shared_id IS NULL
       AND e.owner_account_id = @actor AND e.source_manuscript_id = @manuscriptId`,
    ).get({ actor, manuscriptId });
  }

  private directMembers(editionId: string) {
    return this.database.prepare<[string], { id: string; login: string; permission: ManuscriptPermission }>(`
      SELECT g.id, a.login_name AS login, g.permission FROM shared_manuscript_members g JOIN accounts a ON a.id = g.member_account_id
      WHERE g.edition_id = ? AND g.revoked_at IS NULL ORDER BY a.login_name COLLATE NOCASE, a.id
    `).all(editionId);
  }

  directManuscriptAccess(actor: string, manuscriptId: string): DirectManuscriptAccess {
    return this.database.transaction(() => {
      this.ownedSource(actor, manuscriptId);
      const edition = this.ownedDirectEdition(actor, manuscriptId);
      return { edition: edition ? directSummary(edition) : null, members: edition ? this.directMembers(edition.id) : [] };
    })();
  }

  listBetween(actor: string, peerLogin: string): DirectManuscriptListItem[] {
    const rows = this.database.prepare<{ actor: string; peerLogin: string }, DirectSummaryRow>(
      `${selectDirectSummary} ${activeEditions} AND ${directAccess}
       AND EXISTS (SELECT 1 FROM accounts peer
         WHERE peer.login_name = @peerLogin COLLATE NOCASE AND peer.id != @actor
           AND peer.state = 'active' AND peer.archived_at IS NULL AND (
             e.owner_account_id = peer.id OR (e.owner_account_id = @actor AND EXISTS (
               SELECT 1 FROM shared_manuscript_members g
               JOIN library_memberships theirs ON theirs.account_id = g.member_account_id
               JOIN library_memberships mine ON mine.library_id = theirs.library_id AND mine.account_id = @actor
               WHERE g.edition_id = e.id AND g.member_account_id = peer.id AND g.revoked_at IS NULL
             ))
           ))
       ORDER BY e.updated_at DESC, e.id DESC LIMIT 5`,
    ).all({actor,peerLogin});
    return this.directSummaries(actor,rows);
  }

  private directSummaries(actor:string,rows:DirectSummaryRow[]) {
    const items=rows.map(directSummary);
    attachReadPositions(this.database,actor,items.flatMap(row=>row.invitation ? [row.invitation] : []));
    return items;
  }

  editionAccess(actor: string, sharedId: string | null, editionId: string) {
    if (sharedId !== null) this.assertShareAccess(actor, sharedId);
    const scope = sharedId === null ? directAccess : "e.shared_id = @sharedId";
    const row = this.database.prepare<{ actor: string; editionId: string; sharedId?: string }, DirectSummaryRow & {
      revision: number; reviews: number; openReviews: number; reviewVersion:number;
    }>(
      `SELECT e.id, e.title, a.login_name AS ownerLogin, (e.owner_account_id = @actor) AS isOwner, e.updated_at AS updatedAt,
         ${sharedId === null ? directPermission : "'edit'"} AS permission, e.revision, e.review_version AS reviewVersion,
         ${sharedId === null ? invitationId : "NULL"} AS grantId,
         (SELECT COUNT(*) FROM shared_manuscript_suggestions s WHERE s.edition_id = e.id) AS reviews,
         (SELECT COUNT(*) FROM shared_manuscript_suggestions s WHERE s.edition_id = e.id AND s.status = 'open') AS openReviews
       ${activeEditions} AND e.id = @editionId AND ${scope}`,
    ).get({ actor, editionId, ...(sharedId !== null && { sharedId }) });
    if (!row) throw new SharedProjectError(404, "not_found");
    const {grantId, ...summary} = row;
    const activity = authorizedDiscussionActivity(this.database,actor,[editionId],"manuscript").get(editionId);
    return { ...summary, isOwner: Boolean(row.isOwner), ...invitationMarker(grantId,this.database,actor), ...(activity && {activity}),
      accessScope:this.accessScope(actor,sharedId,editionId,grantId) };
  }

  listDirectManuscripts(actor: string, after: string) {
    const rows = this.database.prepare<{ actor: string; after: string }, DirectSummaryRow>(
      `${selectDirectSummary} ${activeEditions} AND ${directAccess} AND e.id > @after ORDER BY e.id LIMIT 51`,
    ).all({ actor, after });
    return { items: withDiscussionActivity(this.database, actor, this.directSummaries(actor,rows.slice(0,50)), 'manuscript'), after: rows[50] ? rows[49]!.id : null };
  }

  inviteDirect(actor: string, manuscriptId: string, input: DirectManuscriptInvite): DirectManuscriptAccess {
    return this.database.transaction(() => {
      this.ownedSource(actor, manuscriptId);
      const recipient = this.database.prepare<{ actor: string; login: string }, { id: string }>(`
        SELECT a.id FROM accounts a
        WHERE a.login_name = @login COLLATE NOCASE AND a.id <> @actor AND a.state = 'active' AND a.archived_at IS NULL
          AND EXISTS (SELECT 1 FROM library_memberships mine JOIN library_memberships other ON other.library_id = mine.library_id
            WHERE mine.account_id = @actor AND other.account_id = a.id)
      `).get({ actor, login: input.recipient });
      if (!recipient) throw new SharedProjectError(404, "not_found");
      const current = this.ownedDirectEdition(actor, manuscriptId);
      const prior = this.database.prepare<[string], { edition_id: string; member_account_id: string; permission: string; revoked_at: string | null }>(
        "SELECT edition_id, member_account_id, permission, revoked_at FROM shared_manuscript_members WHERE id = ?",
      ).get(input.requestId);
      if (prior) {
        if (prior.revoked_at || prior.edition_id !== current?.id || prior.member_account_id !== recipient.id ||
            prior.permission !== input.permission) throw new SharedProjectError(409, "grant_changed");
        return this.directManuscriptAccess(actor, manuscriptId);
      }
      if (input.editionId !== current?.id) throw new SharedProjectError(409, "grant_changed");
      const now = new Date().toISOString();
      const editionId = current?.id ?? this.createEdition(actor, null, manuscriptId, input.snapshot, now);
      const active = this.database.prepare<[string, string], { id: string }>(`
        SELECT id FROM shared_manuscript_members WHERE edition_id = ? AND member_account_id = ? AND revoked_at IS NULL
      `).get(editionId, recipient.id);
      if (active?.id !== input.previousGrant) throw new SharedProjectError(409, "grant_changed");
      if (active) {
        this.database.prepare("UPDATE shared_manuscript_members SET revoked_at = ? WHERE id = ?").run(now, active.id);
      } else if (this.directMembers(editionId).length >= 128) throw new SharedProjectError(409, "member_limit");
      this.database.prepare(`INSERT INTO shared_manuscript_members(id, edition_id, member_account_id, permission, granted_at)
        VALUES(?, ?, ?, ?, ?)`).run(input.requestId, editionId, recipient.id, input.permission, now);
      return this.directManuscriptAccess(actor, manuscriptId);
    }).immediate();
  }

  revokeDirectMember(actor: string, manuscriptId: string, memberId: string): DirectManuscriptAccess {
    return this.database.transaction(() => {
      this.ownedSource(actor, manuscriptId);
      const edition = this.ownedDirectEdition(actor, manuscriptId);
      if (!edition) throw new SharedProjectError(404, "not_found");
      this.database.prepare(`UPDATE shared_manuscript_members SET revoked_at = ?
        WHERE edition_id = ? AND id = ? AND revoked_at IS NULL`).run(new Date().toISOString(), edition.id, memberId);
      return this.directManuscriptAccess(actor, manuscriptId);
    }).immediate();
  }

  private createEdition(actor: string, sharedId: string | null, manuscriptId: string, snapshot: DirectManuscriptInvite["snapshot"], now: string, requestId?: string) {
    if (!snapshot || !snapshot.title.trim()) throw new SharedProjectError(400, "invalid_input");
    let document: string;
    try { document = JSON.stringify(normalizeManuscriptDocument(snapshot.document)); }
    catch { throw new SharedProjectError(400, "invalid_input"); }
    if (Buffer.byteLength(document) > MAX_MANUSCRIPT_BYTES) throw new SharedProjectError(400, "invalid_input");
    if (requestId) {
      const existing = this.database.prepare<[string], { id: string; shared_id: string; source_manuscript_id: string; owner_account_id: string; status: string }>(
        "SELECT id, shared_id, source_manuscript_id, owner_account_id, status FROM shared_manuscript_editions WHERE id = ?",
      ).get(requestId);
      if (existing) {
        if (existing.owner_account_id !== actor || existing.shared_id !== sharedId || existing.source_manuscript_id !== manuscriptId ||
            existing.status !== "active") throw new SharedProjectError(409, "revision_conflict");
        return existing.id;
      }
    }
    return this.insertInitialEdition(actor, sharedId, manuscriptId, snapshot.title.trim(), document, now, requestId, snapshot.authoredReview);
  }

  private insertInitialEdition(actor: string, sharedId: string | null, manuscriptId: string, title: string, document: string, now: string, requestId?: string, authoredReview?:AuthoredReview) {
    const initial=JSON.parse(document) as SharedManuscriptDocument;
    const review=editionReview(initial);
    const material=sharedId && initial.schemaVersion===1 ? this.shares.read(actor,sharedId).material : null;
    const keys=material ? [...citationKeys(initial,material,true).values()] : [];
    document=JSON.stringify(initial,publicCitation);
    let verified:AuthoredReview|undefined;
    if (review || authoredReview) {
      const source=this.database.prepare<[string,string],{content_json:string;authored_review_json?:string|null;login_name:string}>(
        "SELECT m.*,a.login_name FROM research_manuscripts m JOIN accounts a ON a.id=m.account_id WHERE m.id=? AND m.account_id=?"
      ).get(manuscriptId,actor);
      if (!source) throw new SharedProjectError(404,"not_found");
      try {
        verified=reviewAuthorship(review,JSON.parse(source.content_json).wordReview,readAuthorship(source.authored_review_json),
          authoredReview && {login:source.login_name,ids:authoredReview});
      } catch (error) {
        if (error instanceof ManuscriptError) throw new SharedProjectError(400,"invalid_input");
        throw error;
      }
    }
    const editionId = requestId ?? `sme_${randomUUID().replaceAll("-", "")}`;
    this.database.prepare(`
      INSERT INTO shared_manuscript_editions (id, shared_id, owner_account_id, source_manuscript_id, title, document_json, revision, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)
    `).run(editionId, sharedId, actor, manuscriptId, title.slice(0, 300), document, now, now);
    this.appendRevision(editionId,1,actor,"首次明确共享整篇协作稿",document,
      {addedBlocks:0,modifiedBlocks:0,removedBlocks:0,...(keys.length && {citationKeys:keys})},now,verified);
    return editionId;
  }

  publishEdition(actor: string, sharedId: string, input: { sourceManuscriptId: string; title?: string; snapshot?: DirectManuscriptInvite["snapshot"]; requestId?: string }): SharedManuscriptEditionView {
    return this.database.transaction(() => {
      const share = this.assertShareAccess(actor, sharedId);
      if (share.owner !== actor) throw new SharedProjectError(404, "not_found");
      const ms = this.database.prepare<[string, string, string], { id: string; title: string; content_json: string }>(
        `SELECT m.id, m.title, m.content_json FROM research_manuscripts m
         JOIN shared_project_briefs b ON b.project_id = m.project_id AND b.owner_account_id = m.account_id
         WHERE b.id = ? AND m.id = ? AND m.account_id = ? AND m.archived_at IS NULL`,
      ).get(sharedId, input.sourceManuscriptId, actor);
      if (!ms) throw new SharedProjectError(404, "not_found");
      const now = new Date().toISOString();
      const editionId = input.snapshot
        ? this.createEdition(actor, sharedId, ms.id, input.snapshot, now, input.requestId)
        : this.insertInitialEdition(actor, sharedId, ms.id, input.title?.trim() || ms.title, ms.content_json, now);
      return this.getEdition(actor, sharedId, editionId);
    }).immediate();
  }

  listEditionIds(actor: string, sharedId: string): string[] {
    this.assertShareAccess(actor, sharedId);
    return this.database.prepare<[string], {id:string}>(`SELECT e.id ${activeEditions}
      AND e.shared_id = ? ORDER BY e.id`).all(sharedId).map(row => row.id);
  }

  listEditions(actor: string, sharedId: string): SharedManuscriptEditionView[] {
    this.assertShareAccess(actor, sharedId);
    const rows = this.database.prepare<[string], Record<string, unknown>>(
      `SELECT e.*, a.login_name AS owner_login ${activeEditions} AND e.shared_id = ? ORDER BY e.updated_at DESC LIMIT 50`,
    ).all(sharedId);
    let material:SharedMaterial|null|undefined;
    const readMaterial=()=>material===undefined ? (material=this.shares.read(actor,sharedId).material) : material;
    return rows.map((r) => this.mapEdition(actor, r,readMaterial));
  }

  getEdition(actor: string, sharedId: string | null, editionId: string): SharedManuscriptEditionView {
    return this.mapEdition(actor, this.assertActiveEdition(actor, sharedId, editionId));
  }

  // Keep only previous coordinates that actually changed, alongside the
  // revision diff. Restoring content must not roll back messages or decisions.
  private priorRanges(editionId:string,target:number) {
    const first=new Map<string,PriorRange>();
    const changes=this.database.prepare<[string,number],{revision:number;ranges:string|null}>(`
      SELECT revision,json_extract(diff_summary_json,'$.priorRanges') AS ranges
      FROM shared_manuscript_revisions WHERE edition_id=? AND revision>? ORDER BY revision DESC
    `).iterate(editionId,target);
    for (const {revision,ranges} of changes) {
      if (ranges===null) {
        // Roll back the recorded suffix first. Earlier versions only have
        // original anchors and text snapshots, not a log of range moves.
        const row=this.database.prepare<[string,number],{document_json:string}>(
          "SELECT document_json FROM shared_manuscript_revisions WHERE edition_id=? AND revision=?"
        ).get(editionId,revision)!;
        return {first,legacy:JSON.parse(row.document_json) as SharedManuscriptDocument,revision};
      }
      for (const row of JSON.parse(ranges) as PriorRange[]) first.set(row[0],row);
    }
    return {first,revision:target};
  }

  private moveRanges(editionId:string, previous:SharedManuscriptDocument, next:SharedManuscriptDocument,
    restored?:number, mark?:WordReviewRevision, edit?:AcceptedEdit) {
    const rows=this.database.prepare<[string],{id:string;kind:string;status:string;block_id:string;anchor_json:string;live_anchor_json:string|null;base_revision:number}>(
      "SELECT id,kind,status,block_id,anchor_json,live_anchor_json,base_revision FROM shared_manuscript_suggestions WHERE edition_id=? AND anchor_json IS NOT NULL"
    ).all(editionId);
    const priorRanges:PriorRange[]=[];
    if (!rows.length) return priorRanges;
    const history=restored===undefined ? undefined : this.priorRanges(editionId,restored);
    const index=(doc:SharedManuscriptDocument)=>{
      const map=new Map<string,SharedManuscriptBlock|undefined>();
      for (const b of doc.blocks) map.set(b.id,map.has(b.id) ? undefined : b);
      return map;
    };
    const before=index(previous), after=index(next);
    const move=mark && wordMoveRejection(mark);
    const legacy=history?.legacy && index(history.legacy);
    let oldSpans:ReturnType<typeof sharedSpanReader>|undefined;
    let nextSpans:ReturnType<typeof sharedSpanReader>|undefined;
    let legacySpans:ReturnType<typeof sharedSpanReader>|undefined;
    function mapRange(blockId:string,from:string,to:string,start:number,end:number,field?:ReviewRange,keepPoint=false) {
      if (edit && edit.blockId===blockId && field?.row===edit.range.row &&
          field?.column===edit.range.column && field?.item===edit.range.item)
        return afterEdit(start,end,edit.range,edit.text.length,keepPoint);
      if (mark && !mark.paragraphBreak && blockId===mark.anchor.blockId &&
          field?.row===mark.anchor.row && field?.column===mark.anchor.column && field?.item===undefined)
        return mapRejectedWordRange(mark,start,end,false,keepPoint);
      return mapReviewRange(from,to,start,end);
    }
    const locate=researchCellLocator();
    function moveSpan(blockId:string,range:ReviewRange,useLegacy:boolean) {
      const reader=useLegacy ? legacySpans??=sharedSpanReader(history!.legacy!.blocks) : oldSpans??=sharedSpanReader(previous.blocks);
      const from=reader.endpoints(blockId,range);
      if (!from) return null;
      let target=range;
      if (from.coordinates) {
        const {row,column,endRow,endColumn,cellId,endCellId}=from.coordinates;
        const old=(useLegacy ? legacy! : before).get(blockId);
        const current=after.get(blockId);
        if (!old || current?.type!=="table") return null;
        const table=current as SharedManuscriptBlock & Extract<ManuscriptBlockNode,{type:"table"}>;
        if (cellId && endCellId) {
          const head=locate(table,cellId),tail=locate(table,endCellId);
          if (!head || !tail) return null;
          target={...range,...head,endRow:tail.row,endColumn:tail.column,cellId,endCellId};
        } else {
          // Physical coordinates cannot prove identity after a structural edit.
          if (!Array.isArray(old.rows) || old.rows.length!==table.rows.length ||
              old.rows.some((line,i)=>line.length!==table.rows[i]?.length)) return null;
          target={...range,row,column,endRow,endColumn};
        }
      }
      const to=(nextSpans??=sharedSpanReader(next.blocks)).endpoints(blockId,target);
      if (!to) return null;
      const first=mapRange(blockId,from.firstText,to.firstText,range.start,from.firstText.length,range);
      const last=mapRange(range.endBlockId!,from.lastText,to.lastText,0,range.end,
        from.coordinates && {start:0,end:range.end,row:from.coordinates.endRow,column:from.coordinates.endColumn});
      if (!first || !last || first.start>=to.firstText.length || !last.end) return null;
      return JSON.stringify({...target,...to.coordinates,start:first.start,end:last.end});
    }
    const update=this.database.prepare("UPDATE shared_manuscript_suggestions SET block_id=?,live_anchor_json=? WHERE id=? AND edition_id=?");
    const replies=this.database.prepare("UPDATE shared_manuscript_suggestions SET block_id=? WHERE parent_id=? AND edition_id=?");
    function save(row:typeof rows[number],blockId:string,json:string|null) {
      if (blockId===row.block_id && json===row.live_anchor_json) return;
      priorRanges.push([row.id,row.block_id,row.live_anchor_json]);
      update.run(blockId,json,row.id,editionId);
      if (blockId!==row.block_id) replies.run(blockId,row.id,editionId);
    }
    for (const row of rows) {
      const replay=history && row.base_revision<=history.revision;
      const prior=replay ? history.first.get(row.id) : undefined;
      const blockId=prior ? prior[1] : row.block_id;
      const live=prior ? prior[2] : row.live_anchor_json;
      if (replay && !legacy) {
        save(row,blockId,live);
        continue;
      }
      if (restored===row.base_revision) {
        save(row,blockId,row.anchor_json);
        continue;
      }
      if (!live) {
        save(row,blockId,null);
        continue;
      }
      const range=JSON.parse(live) as ReviewRange;
      const discussion=row.kind==="comment" || row.status!=="open";
      const point=discussion && !range.endBlockId && range.start===range.end;
      if (mark?.kind==="move" && move) {
        // A trusted rejection relocates a specific occurrence. Repeated
        // passages cannot be located reliably with a text diff.
        const source=mark.moveFrom!;
        const context=(id?:string)=>id===mark.anchor.blockId ? mark.anchor.context : id===source.blockId ? source.context : undefined;
        const head=context(blockId), tail=context(range.endBlockId);
        if (head===undefined && tail===undefined) continue;
        if (row.status==="withdrawn") {
          save(row,blockId,null);
          continue;
        }
        let target=blockId, {start,end}=range;
        if (head!==undefined) {
          const first=move.map({blockId,context:head,start,end:range.endBlockId ? head.length : end},range.endBlockId ? "head" : undefined);
          if (!first)
            throw new SharedProjectError(409,"revision_conflict");
          target=first.blockId;
          start=first.start;
          if (!range.endBlockId) end=first.end;
        }
        if (tail!==undefined && range.endBlockId) {
          const last=move.map({blockId:range.endBlockId,context:tail,start:0,end},"tail");
          if (!last)
            throw new SharedProjectError(409,"revision_conflict");
          end=last.end;
        }
        save(row,target,JSON.stringify({...range,start,end}));
        continue;
      }
      if (row.kind==="insert" && (!discussion || row.id===edit?.id) && range.start===range.end) {
        const old=(replay ? legacy! : before).get(blockId), current=after.get(blockId);
        const from=old && fieldAt(old,range,true), to=current && fieldAt(current,range,true);
        // A caret has no quotation to search for. Keep it in an unchanged
        // field or map an exact server edit. A competing insertion at this
        // same point needs a fresh decision about relative order.
        let mapped:ReviewRange|undefined;
        if (edit && edit.blockId===blockId && edit.range.row===range.row && edit.range.column===range.column && edit.range.item===undefined) {
          if (row.id===edit.id) mapped={start:range.start,end:range.start+edit.text.length};
          else if (edit.range.start!==edit.range.end || range.start!==edit.range.start)
            mapped=afterEdit(range.start,range.end,edit.range,edit.text.length);
        } else if (from && to && isDeepStrictEqual(from.content,to.content) &&
            (range.row===undefined || range.cellId!==undefined || (Array.isArray(old?.rows) && Array.isArray(current?.rows) &&
              old.rows.length===current.rows.length && old.rows[range.row]?.length===current.rows[range.row]?.length))) {
          mapped={start:range.start,end:range.end};
        }
        save(row,blockId,mapped && to ? JSON.stringify({...to.coordinate,...mapped}) : null);
        continue;
      }
      if (mark?.paragraphBreak) {
        // A trusted review decision only changes one boundary. In particular
        // it cannot relocate a repeated phrase in an unrelated paragraph.
        const left=mark.anchor.blockId,right=mark.paragraphBreak;
        const split=mark.kind==="delete";
        const touches=(id?:string)=>id===left || id===right;
        if (!touches(row.block_id) && !touches(range.endBlockId)) continue;
        const from=wordParagraphPoint(left,right,mark.anchor.start,split,row.block_id,range.start,false);
        const to=point ? from : wordParagraphPoint(left,right,mark.anchor.start,split,range.endBlockId ?? row.block_id,range.end,true);
        const spanning=from.blockId!==to.blockId;
        // A pending replacement must stay inside a single paragraph. Once
        // decided, only its discussion remains anchored to the selection.
        if (spanning && row.kind!=="comment" && row.status==="open")
          throw new SharedProjectError(409,"revision_conflict");
        const target:ReviewRange={start:from.at,end:to.at,...(spanning && {endBlockId:to.blockId})};
        if (spanning) {
          const span=(nextSpans??=sharedSpanReader(next.blocks)).endpoints(from.blockId,target);
          if (!span || from.at>=span.firstText.length || to.at<=0 || to.at>span.lastText.length)
            throw new SharedProjectError(409,"revision_conflict");
        } else if ((!point && from.at>=to.at) || !after.has(from.blockId)) throw new SharedProjectError(409,"revision_conflict");
        save(row,from.blockId,JSON.stringify(target));
        continue;
      }
      if (range.endBlockId!==undefined) {
        save(row,blockId,moveSpan(blockId,range,!!replay));
        continue;
      }
      const old=(replay ? legacy! : before).get(blockId), current=after.get(blockId);
      const from=old && fieldAt(old,range,point), to=current && fieldAt(current,range,point);
      const mapped=from && to && mapRange(blockId,fieldText(from.content),fieldText(to.content),range.start,range.end,range,discussion);
      save(row,blockId,mapped && to ? JSON.stringify({...to.coordinate,...mapped}) : null);
    }
    return priorRanges;
  }

  saveRevision(actor: string, sharedId: string | null, editionId: string, input: SharedManuscriptSave, origin?:"agent") {
    return this.persistRevision(actor,sharedId,editionId,input,origin);
  }

  private persistRevision(actor:string,sharedId:string|null,editionId:string,input:SharedManuscriptSave,
    reviewOrigin?: "agent" | "member", projected?:ReviewDecision) {
    const invalid = () => new SharedProjectError(400, "invalid_input");
    const conflict = () => new SharedProjectError(409, "revision_conflict");
    if (input.changes !== undefined) {
      if (!Array.isArray(input.changes) || !input.changes.length || input.document !== undefined || input.title !== undefined ||
          input.changes.some(block => !block || typeof block.id !== "string" || !block.id) ||
          new Set(input.changes.map(block => block.id)).size !== input.changes.length) throw invalid();
    } else if (!Array.isArray(input.document?.blocks)) throw invalid();

    return this.database.transaction(() => {
      const cur = this.assertActiveEdition(actor, sharedId, editionId, "edit");
      this.checkScope(actor, sharedId, cur, input.accessScope);
      const curRev = Number(cur.revision);
      const prevDoc = JSON.parse(String(cur.document_json)) as SharedManuscriptDocument;
      let document: SharedManuscriptDocument;
      if (input.changes) {
        let base = prevDoc;
        if (input.expectedRevision !== curRev) {
          const source = this.database.prepare<[string, number], { document_json: string }>(
            "SELECT document_json FROM shared_manuscript_revisions WHERE edition_id = ? AND revision = ?",
          ).get(editionId, input.expectedRevision);
          if (!source || input.expectedRevision > curRev) throw conflict();
          base = JSON.parse(source.document_json) as SharedManuscriptDocument;
        }
        const merged = mergeManuscriptEdits(base, prevDoc, input.changes, isDeepStrictEqual);
        if (merged.conflicts.length) throw conflict();
        document = merged.document;
      } else {
        if (curRev !== input.expectedRevision) throw conflict();
        document = input.document;
      }
      try {
        if (sharedId === null || prevDoc.schemaVersion === 1) {
          document = JSON.parse(JSON.stringify(normalizeManuscriptDocument(document,normalizeManuscriptDocument(prevDoc)),publicCitation));
        } else if (document.blocks.some(block => block.type === "figure" && !validManuscriptFigure(block))) {
          throw invalid();
        }
      } catch (error) {
        if (error instanceof ManuscriptError && error.code === "conflict") throw conflict();
        throw invalid();
      }
      const ownerReview=reviewAuthorship(editionReview(document),editionReview(prevDoc),this.ownerReview(editionId,curRev));
      const origins=this.threadOrigins(editionId,curRev);
      if (projected) {
        if (!isDeepStrictEqual(editionReview(document),projected.wordReview)) throw conflict();
        const previous=new Map(editionReview(prevDoc)!.comments.map(c=>[c.id,c]));
        for (const thread of projected.wordReview.comments) {
          if (thread.parentId) continue;
          const key=wordThreadKey(editionId,thread);
          const old=wordThreadKey(editionId,previous.get(thread.id)!);
          if (old===key) continue;
          const origin=origins.get(old) ?? old;
          origins.delete(old);
          if (key!==origin) origins.set(key,origin);
        }
      } else if (input.document?.wordReview && (ownerReview || editionReview(document)?.comments.length)) {
        const links=this.database.prepare<[string],{key:string}>(
          "SELECT DISTINCT word_parent_key AS key FROM shared_manuscript_suggestions WHERE edition_id=? AND word_parent_key IS NOT NULL AND status!='withdrawn'"
        ).all(editionId);
        const keys=new Set(links.map(r=>r.key));
        for (const [current,origin] of origins) if (keys.has(origin)) keys.add(current);
        if (!keepsWordReplyTargets(editionId,prevDoc,document,keys,ownerReview)) throw conflict();
      }
      const docJson = JSON.stringify(document);
      if (Buffer.byteLength(docJson) > MAX_MANUSCRIPT_BYTES) throw invalid();
      if (input.changes && isDeepStrictEqual(prevDoc, document)) {
        return { edition: this.mapEdition(actor, cur), revision: this.readRevisionHeaders(editionId, 1)[0]! };
      }
      const now = new Date().toISOString();
      const priorRanges=this.moveRanges(editionId,prevDoc,document,undefined,projected?.mark);
      const diff={...computeBlockDiff(prevDoc,document),priorRanges,...(reviewOrigin && {reviewOrigin})};
      const nextRev = curRev + 1;
      const nextTitle = (input.title?.trim() || String(cur.title)).slice(0, 300);
      this.database.prepare(
        "UPDATE shared_manuscript_editions SET title = ?, document_json = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ?",
      ).run(nextTitle, docJson, nextRev, now, editionId, curRev);
      this.appendRevision(editionId,nextRev,actor,(input.summary ?? "协同修订").trim().slice(0,500),docJson,diff,now,ownerReview,undefined,origins);
      const edition = this.mapEdition(actor, { ...cur, title: nextTitle, document_json: docJson, revision: nextRev, updated_at: now });
      return { edition, revision: this.readRevisionHeaders(editionId, 1)[0]! };
    }).immediate();
  }

  listRevisions(actor: string, sharedId: string | null, editionId: string): SharedManuscriptRevisionView[] {
    this.assertActiveEdition(actor, sharedId, editionId);
    return this.readRevisionHeaders(editionId, 200);
  }

  private readRevisionHeaders(editionId: string, limit: number) {
    const rows = this.database.prepare<[string, number], Record<string, unknown>>(
      `SELECT r.id, r.edition_id, r.revision, r.summary, r.diff_summary_json, r.restored_from_revision,
         r.created_at, a.login_name AS author_login FROM shared_manuscript_revisions r
       JOIN accounts a ON a.id = r.author_account_id
       WHERE r.edition_id = ? ORDER BY r.revision DESC LIMIT ?`,
    ).all(editionId, limit);
    const headers:SharedManuscriptRevisionView[]=rows.map((r) => ({
      id: String(r.id), editionId: String(r.edition_id), revision: Number(r.revision),
      authorLogin: String(r.author_login), summary: String(r.summary),
      ...publicRevisionData(String(r.diff_summary_json)),
      restoredFromRevision: r.restored_from_revision !== null ? Number(r.restored_from_revision) : null,
      createdAt: String(r.created_at),
    }));
    // Earlier accepted suggestions kept the decision only on the suggestion.
    // Match the transaction, never a user-supplied summary or the proposal author.
    if (!headers.some(h=>!h.reviewOrigin && h.summary.startsWith("采纳修改建议 ("))) return headers;
    const legacy=this.database.prepare<[string,number,number],{revision:number;origin:"member"|"agent"}>(`
      SELECT r.revision, json_extract(s.decisions_json,'$[#-1].origin') AS origin
      FROM shared_manuscript_suggestions s JOIN shared_manuscript_revisions r
        ON r.edition_id=s.edition_id AND r.revision=json_extract(s.decisions_json,'$[#-1].revision')+1
       AND r.author_account_id=s.resolved_by_account_id AND r.created_at=s.resolved_at
      WHERE s.edition_id=? AND s.status='accepted' AND s.kind!='comment'
        AND r.revision BETWEEN ? AND ?
        AND json_extract(s.decisions_json,'$[#-1].decision')='accepted'
        AND json_extract(s.decisions_json,'$[#-1].actor')=r.author_account_id
        AND json_extract(s.decisions_json,'$[#-1].at')=r.created_at
        AND r.summary='采纳修改建议 (' || s.kind || ' on ' || s.block_id || ')'
      GROUP BY r.revision HAVING COUNT(*)=1 AND json_extract(s.decisions_json,'$[#-1].origin') IN ('member','agent')
    `).all(editionId,headers.at(-1)!.revision,headers[0]!.revision);
    const history=new Map(legacy.map(item=>[item.revision,item.origin]));
    return headers.map(h=>{
      const reviewOrigin=history.get(h.revision);
      return reviewOrigin && !h.reviewOrigin ? {...h,reviewOrigin} : h;
    });
  }

  diffRevisions(actor: string, sharedId: string | null, editionId: string, fromRev: number, toRev: number) {
    this.assertActiveEdition(actor, sharedId, editionId);
    const a = this.database.prepare<[string, number], { document_json: string }>(
      "SELECT document_json FROM shared_manuscript_revisions WHERE edition_id = ? AND revision = ?",
    ).get(editionId, fromRev);
    const b = this.database.prepare<[string, number], { document_json: string }>(
      "SELECT document_json FROM shared_manuscript_revisions WHERE edition_id = ? AND revision = ?",
    ).get(editionId, toRev);
    if (!a || !b) throw new SharedProjectError(404, "not_found");
    return {
      fromRevision: fromRev, toRevision: toRev,
      ...computeBlockDiff(safeJson(a.document_json, { version: 1, blocks: [] }), safeJson(b.document_json, { version: 1, blocks: [] })),
    };
  }

  restoreRevision(actor: string, sharedId: string | null, editionId: string, input: { targetRevision: number; expectedRevision: number; accessScope?:string }): SharedManuscriptEditionView {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const cur = this.assertActiveEdition(actor, sharedId, editionId, "edit");
      this.checkScope(actor,sharedId,cur,input.accessScope);
      const curRev = Number(cur.revision);
      if (curRev !== input.expectedRevision) throw new SharedProjectError(409, "revision_conflict");
      const target = this.database.prepare<[string, number], { document_json: string }>(
        "SELECT document_json FROM shared_manuscript_revisions WHERE edition_id = ? AND revision = ?",
      ).get(editionId, input.targetRevision);
      if (!target) throw new SharedProjectError(404, "not_found");
      const previous = JSON.parse(String(cur.document_json)) as SharedManuscriptDocument;
      const next = JSON.parse(target.document_json) as SharedManuscriptDocument;
      const priorRanges=this.moveRanges(editionId,previous,next,input.targetRevision);
      const diff={...computeBlockDiff(previous,next),priorRanges};
      const nextRev = curRev + 1;
      this.database.prepare(
        "UPDATE shared_manuscript_editions SET document_json = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ?",
      ).run(target.document_json, nextRev, now, editionId, curRev);
      this.appendRevision(editionId,nextRev,actor,"恢复至修订版 v"+input.targetRevision,target.document_json,diff,now,
        this.ownerReview(editionId,input.targetRevision),input.targetRevision);
    }).immediate();
    return this.getEdition(actor, sharedId, editionId);
  }

  addSuggestion(actor:string, sharedId:string|null, editionId:string, input:{
    expectedRevision?:number; accessScope?:string; blockId?:string; kind:"comment"|"replace"|"insert"|"delete";
    quoteText?:string; proposedText?:string; rationale?:string; anchor?:ReviewRange; parentId?:string;
  }, origin:"member"|"agent"="member"):SharedManuscriptSuggestionView {
    return this.database.transaction(() => {
      const cur=this.assertActiveEdition(actor,sharedId,editionId,"comment");
      this.checkScope(actor,sharedId,cur,input.accessScope);
      const conflict=()=>new SharedProjectError(409,"revision_conflict");
      const invalid=()=>new SharedProjectError(400,"invalid_input");
      if (input.expectedRevision!==undefined && input.expectedRevision!==cur.revision) throw conflict();
      const kind=input.kind, proposed=input.proposedText??"", rationale=input.rationale??"";
      const doc=JSON.parse(String(cur.document_json)) as SharedManuscriptDocument;
      let blockId=input.blockId?.trim(), replyTo:string|undefined, wordParent:string|undefined;
      if (input.parentId!==undefined) {
        if (kind!=="comment" || input.anchor) throw invalid();
        if (input.parentId.startsWith("word_")) {
          if (input.expectedRevision===undefined) throw invalid();
          const root=editionReview(doc)?.comments.find(c=>!c.parentId && wordThreadKey(editionId,c)===input.parentId);
          if (!root || root.done || (blockId!==undefined && blockId!==root.anchor.blockId)) throw conflict();
          blockId=root.anchor.blockId;
          wordParent=this.threadOrigins(editionId,Number(cur.revision)).get(input.parentId) ?? input.parentId;
        } else {
          const parent=this.database.prepare<[string,string],{message_id:string|null;block_id:string}>(
            "SELECT message_id,block_id FROM shared_manuscript_suggestions WHERE id=? AND edition_id=? AND status='open' AND parent_id IS NULL AND word_parent_key IS NULL"
          ).get(input.parentId,editionId);
          if (!parent || (blockId!==undefined && blockId!==parent.block_id)) throw conflict();
          blockId=parent.block_id;
          replyTo=parent.message_id??undefined;
        }
      }
      if (!blockId || blockId.length>128 || !["comment","replace","insert","delete"].includes(kind) ||
          ((kind==="insert" || kind==="replace") && !validSuggestedWording(proposed,input.anchor)) ||
          proposed.length>8000 || rationale.length>2000 || !proposed.isWellFormed() || !rationale.isWellFormed()) throw invalid();
      const targets=doc.blocks.filter(b=>b.id===blockId);
      if (targets.length>1 || (!targets.length && kind!=="insert" && !input.parentId)) throw conflict();
      const target=targets[0];
      let range:ReviewRange|undefined;
      if (input.anchor) {
        const {endBlockId,endRow,endColumn,endCellId}=input.anchor;
        if (input.parentId || !target || input.expectedRevision===undefined ||
            ((endRow!==undefined || endColumn!==undefined || endCellId!==undefined) &&
              (endBlockId!==blockId || endRow===undefined || endColumn===undefined)) ||
            (endBlockId===blockId && endRow===undefined)) throw invalid();
        if (kind==="insert") {
          if (input.quoteText!==undefined && input.quoteText!=="") throw invalid();
          range=checkedCaret(target,input.anchor).anchor;
        } else if (endBlockId!==undefined) {
          if (kind!=="comment" || doc.schemaVersion!==1 || !input.quoteText || input.quoteText.length>4000) throw invalid();
          const span=sharedCommentSpan(doc.blocks,blockId,input.anchor);
          if (!span || span.quote!==input.quoteText) throw conflict();
          const {start,end}=input.anchor;
          range={start,end,endBlockId,...span.coordinates};
        } else range=checkedSelection(target,input.anchor,input.quoteText??"").anchor;
      } else if (target && (kind==="replace" || kind==="insert") && !Array.isArray(target.children) &&
        !Array.isArray(target.runs) && (doc.schemaVersion===1 || typeof target.text!=="string")) throw invalid();
      const id="sms_"+randomUUID().replaceAll("-","");
      const now=new Date().toISOString();
      // Discussion membership records authorship only. No direct pair or group
      // grant is created. All reads and replies recheck the live manuscript.
      const body=kind==="comment" ? proposed||rationale : rationale;
      if (kind==="comment" && !body) throw invalid();
      appendObjectDiscussionMessage(this.database,actor,editionId,id,body||null,now,
        member=>this.assertActiveEdition(member,sharedId,editionId),replyTo);
      const anchor=range ? JSON.stringify(range) : null;
      this.database.prepare(`
        INSERT INTO shared_manuscript_suggestions (id,edition_id,author_account_id,block_id,kind,quote_text,proposed_text,rationale,
          status,base_revision,created_at,parent_id,origin,anchor_json,live_anchor_json,message_id,word_parent_key)
        VALUES (?,?,?,?,?,?,?,?,'open',?,?,?,?,?,?,?,?)
      `).run(id,editionId,actor,blockId,kind,(input.quoteText??"").slice(0,4000),kind==="comment" ? "" : proposed,
        kind==="comment" && proposed ? rationale : "",Number(cur.revision),now,wordParent ? null : input.parentId??null,origin,anchor,anchor,id,wordParent??null);
      return this.listSuggestions(actor,sharedId,editionId,id)[0]!;
    }).immediate();
  }

  listSuggestions(actor:string,sharedId:string|null,editionId:string,onlyId?:string):SharedManuscriptSuggestionView[] {
    return this.listReviewThreads(actor,sharedId,editionId,{membersOnly:true,...(onlyId && {onlyId})});
  }

  listReviewThreads(actor:string,sharedId:string|null,editionId:string,options:{onlyId?:string;membersOnly?:boolean}={}):SharedManuscriptSuggestionView[] {
    const {onlyId,membersOnly}=options;
    const current=this.assertActiveEdition(actor,sharedId,editionId);
    const rows=this.database.prepare<[string,string|null,string|null],Record<string,unknown>>(
      `SELECT s.*, a.login_name AS author_login, r.login_name AS resolved_by_login, m.body,
         (SELECT json_group_array(peer.login_name) FROM discussion_message_mentions t
          JOIN accounts peer ON peer.id=t.account_id WHERE t.message_id=m.id) AS mentions
       FROM shared_manuscript_suggestions s
       JOIN accounts a ON a.id=s.author_account_id
       LEFT JOIN discussion_messages m ON m.id=s.message_id AND m.discussion_id=s.edition_id
       LEFT JOIN accounts r ON r.id=s.resolved_by_account_id
       WHERE s.edition_id=? AND (? IS NULL OR s.id=?) ORDER BY s.created_at DESC,s.rowid DESC`
    ).all(editionId,onlyId??null,onlyId??null);
    const review=membersOnly && !rows.some(s=>s.word_parent_key) ? undefined : editionReview(JSON.parse(String(current.document_json)));
    const file=review ? wordThreads(editionId,Number(current.revision),review,{ownerLogin:String(current.owner_login),ownerReview:this.ownerReview(editionId,Number(current.revision))}) : [];
    const origins=rows.some(s=>s.word_parent_key) ? this.threadOrigins(editionId,Number(current.revision)) : new Map<string,string>();
    const roots=new Map(file.filter(s=>s.kind==="comment" && !s.parentId).map(s=>[origins.get(s.id) ?? s.id,s]));
    const parent=(key:string)=>{
      const root=roots.get(key);
      return root ? {parentId:root.id,blockId:root.blockId} : {parentId:key,detached:true};
    };
    const member=rows.map<SharedManuscriptSuggestionView>(s=>({
      id:String(s.id),editionId:String(s.edition_id),authorLogin:String(s.author_login),
      isOwn:String(s.author_account_id)===actor,blockId:String(s.block_id),
      origin:s.origin as "member"|"agent", ...(s.parent_id ? {parentId:String(s.parent_id)} : {}),
      ...(s.live_anchor_json ? {anchor:JSON.parse(String(s.live_anchor_json)) as ReviewRange} : s.anchor_json ? {detached:true} : {}),
      ...(s.word_parent_key ? parent(String(s.word_parent_key)) : {}),
      mentions:s.status==="withdrawn" ? [] : JSON.parse(String(s.mentions)) as string[],
      kind:s.kind as SharedManuscriptSuggestionView["kind"],
      quoteText:s.status==="withdrawn" ? "" : String(s.quote_text),
      proposedText:s.status==="withdrawn" ? "" : String(s.kind==="comment" ? s.body??s.proposed_text : s.proposed_text),
      rationale:s.status==="withdrawn" ? "" : String(s.kind==="comment" || s.body===" " ? s.rationale : s.body??s.rationale),
      status:s.status as SharedManuscriptSuggestionView["status"],
      resolvedByLogin:s.resolved_by_login ? String(s.resolved_by_login) : null,
      resolvedAt:s.resolved_at ? String(s.resolved_at) : null,
      ...(s.resolved_at ? {resolvedOrigin:JSON.parse(String(s.decisions_json)).at(-1)?.origin??"member"} : {}),
      baseRevision:Number(s.base_revision),createdAt:String(s.created_at),
    }));
    // Member rows are newest-first. The client reverses replies for display.
    return membersOnly ? member : member.concat(onlyId ? file.filter(s=>s.id===onlyId) : file.reverse());
  }

  resolveSuggestion(actor: string, sharedId: string | null, editionId: string, suggestionId: string, decision: "accepted" | "rejected" | "withdrawn" | "open", origin:"agent"|"member"="member", accessScope?:string, expectedRevision?:number, supportsFormatChanges=true, supportsMoveChanges=true): {
    suggestion: SharedManuscriptSuggestionView; edition: SharedManuscriptEditionView;
  } {
    const now = new Date().toISOString();
    let decided:SharedManuscriptSuggestionView|undefined;
    this.database.transaction(() => {
      const cur = this.assertActiveEdition(actor, sharedId, editionId, decision === "withdrawn" ? "comment" : "edit");
      this.checkScope(actor,sharedId,cur,accessScope);
      if (suggestionId.startsWith("word_change_")) {
        if (decision!=="accepted" && decision!=="rejected") throw new SharedProjectError(400,"invalid_input");
        if (!expectedRevision || expectedRevision!==cur.revision || !accessScope) throw new SharedProjectError(409,"revision_conflict");
        const doc=JSON.parse(String(cur.document_json)) as SharedManuscriptDocument;
        const review=editionReview(doc);
        const change=review?.revisions.find(r=>wordRevisionKey(editionId,expectedRevision,r)===suggestionId);
        if (!review || !change || (change.kind==="format" && !supportsFormatChanges) ||
            (change.kind==="move" && !supportsMoveChanges)) throw new SharedProjectError(409,"revision_conflict");
        const accepted=decision==="accepted";
        let blocks=doc.blocks, wordReview;
        let members:SharedManuscriptSuggestionView[]|undefined;
        if (change.kind==="move" || change.kind==="format" || change.paragraphBreak!==undefined) {
          const decide=change.kind==="move" ? decideWordMove : change.kind==="format" ? decideWordFormatting : decideWordParagraphBreak;
          const result=decide(doc.blocks as readonly ManuscriptBlockNode[],review,change.id,accepted);
          if (!result) throw new SharedProjectError(409,"revision_conflict");
          ({blocks,wordReview}=result);
          if (!accepted && change.paragraphBreak) members=this.listSuggestions(actor,sharedId,editionId);
        } else {
          wordReview=decideWordRevision(review,change.id,accepted);
          if (!wordReview) throw new SharedProjectError(409,"revision_conflict");
          if (!accepted) blocks=doc.blocks.map(b=>b.id===change.anchor.blockId ? revertTrackedText(b,change) : b);
        }
        const original=this.listReviewThreads(actor,sharedId,editionId,{onlyId:suggestionId})[0]!;
        const {revision}=this.persistRevision(actor,sharedId,editionId,{
          expectedRevision,accessScope,document:{...doc,blocks,wordReview},
          summary:wordDecisionSummary(change,accepted)+(origin==="agent" ? " · AI" : ""),
        },origin,accepted || change.kind==="format" ? undefined : {wordReview,mark:change});
        // Check the actual remapped member ranges and thread keys before the
        // transaction commits. Repeated words can defeat a text-only remap.
        if (members?.length) {
          const current=new Map(this.listSuggestions(actor,sharedId,editionId).map(s=>[s.id,s]));
          for (const item of members) {
            if (item.status==="withdrawn" || item.detached) continue;
            const next=current.get(item.id);
            if (!next || next.detached) throw new SharedProjectError(409,"revision_conflict");
            if (item.parentId || item.anchor) continue;
            if (item.blockId===change.paragraphBreak) throw new SharedProjectError(409,"revision_conflict");
          }
        }
        decided={...original,status:decision,resolvedOrigin:origin,resolvedByLogin:revision.authorLogin,resolvedAt:revision.createdAt};
        return;
      }
      if (suggestionId.startsWith("word_")) {
        if (decision!=="open" && decision!=="accepted") throw new SharedProjectError(404,"not_found");
        const doc=JSON.parse(String(cur.document_json)) as SharedManuscriptDocument;
        const review=editionReview(doc);
        const root=review?.comments.find(c=>!c.parentId && wordThreadKey(editionId,c)===suggestionId);
        const done=decision==="accepted";
        if (!review || !root || root.done===done || expectedRevision===undefined || expectedRevision!==cur.revision)
          throw new SharedProjectError(409,"revision_conflict");
        const wordReview=setWordThreadDone(review,root.id,done);
        if (!wordReview) throw new SharedProjectError(409,"revision_conflict");
        this.persistRevision(actor,sharedId,editionId,{
          expectedRevision,...(accessScope && {accessScope}),document:{...doc,wordReview},
          summary:(done ? "解决 Word 批注" : "重新打开 Word 批注")+(origin==="agent" ? " · AI" : ""),
        },origin);
        return;
      }
      const sug = this.database.prepare<[string, string], Record<string, unknown>>(
        "SELECT * FROM shared_manuscript_suggestions WHERE id=? AND edition_id=?"
      ).get(suggestionId,editionId);
      const reopen=decision==="open";
      if (sug?.kind==="insert" && sug.anchor_json && expectedRevision!==undefined && expectedRevision!==cur.revision)
        throw new SharedProjectError(409,"revision_conflict");
      if (!sug || (reopen ? sug.kind!=="comment" || sug.status!=="accepted" : sug.status!=="open") ||
          ((sug.parent_id || sug.word_parent_key) && decision!=="withdrawn") ||
          (decision==="withdrawn" && String(sug.author_account_id)!==actor)) throw new SharedProjectError(404,"not_found");
      const event=JSON.stringify({decision,actor,origin,at:now,revision:cur.revision});
      this.database.prepare(
        "UPDATE shared_manuscript_suggestions SET status=?,resolved_by_account_id=?,resolved_at=?,decisions_json=json_insert(decisions_json,'$[#]',json(?)) WHERE id=?"
      ).run(decision,reopen ? null : actor,reopen ? null : now,event,suggestionId);
      if (decision==="withdrawn" && sug.message_id) {
        withdrawObjectDiscussionMessage(this.database,actor,editionId,String(sug.message_id),now);
      }

      if (decision === "accepted" && String(sug.kind) !== "comment") {
        const doc = safeJson<SharedManuscriptDocument>(String(cur.document_json), { version: 1, blocks: [] });
        const blocks = [...(doc.blocks ?? [])];
        const blockId = String(sug.block_id);
        const targets = blocks.filter(b => b.id === blockId);
        if (targets.length > 1 || (!targets.length && (sug.kind !== "insert" || sug.anchor_json))) throw new SharedProjectError(409, "revision_conflict");
        if (sug.anchor_json && !sug.live_anchor_json) throw new SharedProjectError(409,"revision_conflict");
        if (!sug.anchor_json && sug.base_revision !== cur.revision) {
          const base = this.database.prepare<[string, number], { document_json: string }>(
            "SELECT document_json FROM shared_manuscript_revisions WHERE edition_id = ? AND revision = ?",
          ).get(editionId, Number(sug.base_revision));
          const original = base && (JSON.parse(base.document_json) as SharedManuscriptDocument).blocks.filter(b => b.id === blockId);
          if (!isDeepStrictEqual(original, targets)) throw new SharedProjectError(409, "revision_conflict");
        }
        const idx = blocks.findIndex(b => b.id === blockId);
        let edit:AcceptedEdit|undefined;
        if (idx >= 0) {
          const b = blocks[idx]!;
          if (sug.live_anchor_json) {
            edit={id:suggestionId,blockId,range:JSON.parse(String(sug.live_anchor_json)),
              text:sug.kind==="delete" ? "" : String(sug.proposed_text)};
            blocks[idx]=sug.kind==="insert" ? insertAtCaret(b,edit.range,edit.text)
              : replaceSelection(b,edit.range,String(sug.quote_text),edit.text);
          } else if (String(sug.kind) === "delete") blocks.splice(idx, 1);
          else blocks[idx] = applySuggestedText(b, String(sug.proposed_text), sug.kind === "insert");
        } else if (String(sug.kind) === "insert") {
          blocks.push(doc.schemaVersion === 1
            ? { id: blockId, type: "paragraph", children: [{ type: "text", text: String(sug.proposed_text) }] }
            : { id: blockId, type: "paragraph", text: String(sug.proposed_text) });
        }
        let nextDoc: SharedManuscriptDocument = { ...doc, blocks };
        if (doc.schemaVersion === 1) {
          try {
            const review=editionReview(doc);
            if (edit && review) nextDoc={...nextDoc,wordReview:moveWordAfterEdit(review,edit)};
            const normalized=normalizeManuscriptDocument(nextDoc,normalizeManuscriptDocument(doc));
            if (doc.wordReview) nextDoc={...nextDoc,wordReview:normalized.wordReview};
          }
          catch { throw new SharedProjectError(409, "revision_conflict"); }
        }
        const nextJson = JSON.stringify(nextDoc);
        if (Buffer.byteLength(nextJson) > MAX_MANUSCRIPT_BYTES) throw new SharedProjectError(400, "invalid_input");
        const curRev = Number(cur.revision);
        const nextRev = curRev + 1;
        const priorRanges=this.moveRanges(editionId,doc,nextDoc,undefined,undefined,edit);
        const diff={...computeBlockDiff(doc,nextDoc),priorRanges,reviewOrigin:origin};
        this.database.prepare(
          "UPDATE shared_manuscript_editions SET document_json = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ?",
        ).run(nextJson, nextRev, now, editionId, curRev);
        this.appendRevision(editionId,nextRev,actor,"采纳修改建议",nextJson,diff,now,
          reviewAuthorship(editionReview(nextDoc),editionReview(doc),this.ownerReview(editionId,curRev)));
      }
    }).immediate();
    return {
      suggestion: decided ?? this.listReviewThreads(actor,sharedId,editionId,{onlyId:suggestionId})[0]!,
      edition: this.getEdition(actor, sharedId, editionId),
    };
  }

  // Project the current pending edits into a separate Word final-reading
  // copy. It must never advance the shared edition or decide a suggestion.
  reviewCopy(actor:string, sharedId:string|null, editionId:string, input:{accessScope:string;expectedRevision:number}, supportsFormatChanges=true, supportsMoveChanges=true) {
    return this.database.transaction(()=>{
      const current=this.assertActiveEdition(actor,sharedId,editionId);
      this.checkScope(actor,sharedId,current,input.accessScope);
      const conflict=()=>new SharedProjectError(409,"revision_conflict");
      if (input.expectedRevision!==current.revision) throw conflict();
      const original=normalizeManuscriptDocument(JSON.parse(String(current.document_json),publicCitation));
      const blocks:SharedManuscriptBlock[]=original.blocks.map(b=>({...b}));
      const indices=new Map(blocks.map((b,i)=>[b.id,i]));
      const comments=[...(original.wordReview?.comments??[])];
      const revisions=[...(original.wordReview?.revisions??[])];
      if ((!supportsFormatChanges && revisions.some(r=>r.kind==="format")) ||
          (!supportsMoveChanges && revisions.some(r=>r.kind==="move"))) throw conflict();
      const suggestions=this.listSuggestions(actor,sharedId,editionId).reverse();
      const roots=new Map<string,WordReviewComment>();
      for (const c of comments) if (!c.parentId) roots.set(wordThreadKey(editionId,c),c);
      let spans:ReturnType<typeof sharedSpanReader>|undefined;
      const discussed=new Set(suggestions.filter(s=>s.status!=="withdrawn" && s.parentId).map(s=>s.parentId));
      const withdrawn=new Set(suggestions.filter(s=>s.status==="withdrawn").map(s=>s.id));
      const changes:{s:SharedManuscriptSuggestionView;index:number;range:ReviewRange}[]=[];
      const metadata=(s:SharedManuscriptSuggestionView)=>({
        author:s.authorLogin+(s.origin==="agent" ? " · AI" : ""),dateUtc:s.createdAt,
      });
      for (const s of suggestions) {
        if (s.status==="withdrawn" || (s.parentId && withdrawn.has(s.parentId))) continue;
        const index=indices.get(s.blockId);
        if (s.kind!=="comment" && s.status!=="open" && !discussed.has(s.id)) continue;
        if (index===undefined || s.detached || s.anchor?.item!==undefined) throw conflict();
        const block=blocks[index]!;
        if (s.parentId) {
          const parent=roots.get(s.parentId);
          if (!parent) throw conflict();
          comments.push({...metadata(s),id:s.id,text:s.proposedText,anchor:parent.anchor,
            ...(parent.endAnchor && {endAnchor:parent.endAnchor}),parentId:parent.id,done:parent.done});
          continue;
        }
        const range=s.anchor??{start:0,end:blockText(block).length};
        const {start,end,row,column,endBlockId}=range;
        const span=endBlockId===undefined ? undefined : (spans??=sharedSpanReader(blocks)).endpoints(block.id,range);
        let context:string;
        if (endBlockId!==undefined) {
          if (!span || s.kind!=="comment") throw conflict();
          context=span.firstText;
        } else {
          const field=fieldAt(block,range,s.kind==="insert" || s.kind==="comment" || s.status!=="open");
          if (!field) throw conflict();
          context=fieldText(field.content);
        }
        if (s.kind!=="comment" && s.status==="open") {
          if (s.baseRevision!==current.revision && !s.anchor) throw new SharedProjectError(409,"review_stale_change");
          if (s.anchor && context.slice(start,end)!==s.quoteText) throw conflict();
          changes.push({s,index,range:s.kind==="insert" && !s.anchor ? {start:context.length,end:context.length} : range});
        }
        // Word threads need a parent comment. Quote the actual edit if no
        // rationale was supplied. Never invent an explanation in the author's name.
        const text=s.kind==="comment" ? [s.proposedText,s.rationale].filter(Boolean).join("\n") :
          s.rationale || (discussed.has(s.id) ? (s.kind==="delete" ? s.quoteText : s.proposedText) : "");
        if (text) {
          const anchor={blockId:block.id,context,start,end:span ? context.length : end,
            ...(row!==undefined && column!==undefined && {row,column}),...(range.cellId && {cellId:range.cellId})};
          const tail=span?.coordinates;
          const comment={...metadata(s),id:s.id,text,anchor,done:s.status!=="open",
            ...(span && {endAnchor:{blockId:blocks[span.lastIndex]!.id,context:span.lastText,start:0,end,
              ...(tail && {row:tail.endRow,column:tail.endColumn}),...(tail?.endCellId && {cellId:tail.endCellId})}})};
          roots.set(s.id,comment);
          comments.push(comment);
        }
      }
      // Later ranges first. Intersecting pending alternatives have no single
      // valid Word reading. Ask the author to resolve those instead.
      const occupied=new Map<string,number>();
      const points=new Set<string>();
      for (const {s,index,range} of changes.sort((a,b)=>b.range.start-a.range.start || b.range.end-a.range.end)) {
        const block=blocks[index]!;
        const field=fieldAt(block,range,s.kind==="insert");
        if (!field) throw conflict();
        const before=fieldText(field.content);
        const {row,column,start,end}=range;
        const key=JSON.stringify([block.id,row,column]);
        if (end>(occupied.get(key)??before.length)) throw new SharedProjectError(409,"review_overlapping_changes");
        if (start===end) {
          const point=JSON.stringify([key,start]);
          if (points.has(point)) throw new SharedProjectError(409,"review_overlapping_changes");
          points.add(point);
        }
        occupied.set(key,start);
        const inserted=s.kind==="delete" ? "" : s.proposedText;
        const removed=before.slice(start,end);
        if (!inserted && !removed) throw conflict();
        const context=before.slice(0,start)+inserted+before.slice(end);
        const move=(a:WordReviewAnchor)=>moveWordAnchor(a,block.id,range,inserted,true);
        for (const [i,c] of comments.entries()) {
          // Only the insertion's own thread expands to cover the inserted
          // text. Other point comments still move with the current reading.
          if (s.kind==="insert" && start===end && (c.parentId??c.id)===s.id) {
            comments[i]={...c,anchor:{...c.anchor,context,start,end:start+inserted.length}};
            continue;
          }
          const mapped=mapWordCommentAnchors(c,move);
          if (mapped.endAnchor && (mapped.anchor.start>=mapped.anchor.end || mapped.endAnchor.start>=mapped.endAnchor.end)) throw conflict();
          comments[i]=mapped;
        }
        for (const [i,r] of revisions.entries()) {
          const a=r.anchor;
          if (r.kind==="format" && a.blockId===block.id && a.row===row && a.column===column && a.start<end && a.end>start)
            throw new SharedProjectError(409,"review_overlapping_changes");
          revisions[i]=shiftWordRevision(r,block.id,range,inserted);
        }
        const anchor={blockId:block.id,context,start,end:start,...(row!==undefined && column!==undefined && {row,column})};
        if (removed) revisions.push({...metadata(s),id:s.id+"-d",kind:"delete",text:removed,anchor});
        if (inserted) revisions.push({...metadata(s),id:s.id+"-i",kind:"insert",text:inserted,anchor:{...anchor,end:start+inserted.length}});
        blocks[index]=s.kind==="insert" ? (s.anchor ? insertAtCaret(block,range,inserted) : applySuggestedText(block,inserted,true))
          : replaceSelection(block,range,removed,inserted);
      }
      try {
        const document=normalizeManuscriptDocument({...original,blocks,wordReview:{comments,revisions}});
        return {title:String(current.title),document,manuscriptRevision:Number(current.revision),reviewVersion:Number(current.review_version)};
      } catch (error) {
        // A projected reading may split a native revision or leave a
        // discussion without any surviving text to mark in Word.
        if (error instanceof ManuscriptError) throw conflict();
        throw error;
      }
    })();
  }

  contributionLedger(actor: string, sharedId: string | null, editionId: string): ContributionLedgerEntry[] {
    this.assertActiveEdition(actor, sharedId, editionId);
    const revs = this.database.prepare<[string], { author_login: string; cnt: number; last_at: string }>(
      `SELECT a.login_name AS author_login, COUNT(*) AS cnt, MAX(r.created_at) AS last_at
       FROM shared_manuscript_revisions r JOIN accounts a ON a.id = r.author_account_id
       WHERE r.edition_id = ? GROUP BY a.login_name`,
    ).all(editionId);
    const sugs = this.database.prepare<[string], { author_login: string; total: number; accepted: number; last_at: string }>(
      `SELECT a.login_name AS author_login, COUNT(*) AS total, SUM(CASE WHEN s.status = 'accepted' THEN 1 ELSE 0 END) AS accepted, MAX(s.created_at) AS last_at
       FROM shared_manuscript_suggestions s JOIN accounts a ON a.id = s.author_account_id
       WHERE s.edition_id = ? GROUP BY a.login_name`,
    ).all(editionId);
    const map = new Map<string, ContributionLedgerEntry>();
    for (const r of revs) {
      map.set(r.author_login, { authorLogin: r.author_login, revisionsAuthored: r.cnt, suggestionsSubmitted: 0, suggestionsAccepted: 0, lastContributionAt: r.last_at });
    }
    for (const s of sugs) {
      const cur = map.get(s.author_login);
      map.set(s.author_login, {
        authorLogin: s.author_login,
        revisionsAuthored: cur?.revisionsAuthored ?? 0,
        suggestionsSubmitted: s.total,
        suggestionsAccepted: s.accepted,
        lastContributionAt: cur && cur.lastContributionAt > s.last_at ? cur.lastContributionAt : s.last_at,
      });
    }
    return [...map.values()].sort((a, b) => b.revisionsAuthored - a.revisionsAuthored);
  }

  revokeEdition(actor: string, sharedId: string | null, editionId: string): void {
    const cur = this.assertActiveEdition(actor, sharedId, editionId);
    if (String(cur.owner_account_id) !== actor) throw new SharedProjectError(404, "not_found");
    this.database.prepare("UPDATE shared_manuscript_editions SET status = 'revoked', updated_at = ? WHERE id = ?").run(new Date().toISOString(), editionId);
  }
}
