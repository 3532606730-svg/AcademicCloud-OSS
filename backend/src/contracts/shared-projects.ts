export type SharedMaterial = { libraryId: string; fileId: string; sourceId: string };
import type { ManuscriptBlockNode, ManuscriptDocumentV1 } from "./manuscripts.js";
import type { DiscussionActivity } from "./member-discussions.js";
export type SharedMaterialTarget = { readerId:string; sourceId:string; revision:number };
export type SharedPageTarget = SharedMaterialTarget & {physicalPage:number};
export type SharedPagePeer = Pick<SharedMaterialTarget,"readerId"|"revision"> & {shareId:string;title:string;peerLogin:string};
export type SharedPagePeers = {items:SharedPagePeer[];after:string|null};
export function passageSourceSnapshot(title:string,manuscriptType:string,citationStyle:string,content:ManuscriptDocumentV1):string {
  return JSON.stringify([title,manuscriptType,citationStyle,content],(_key,value:unknown)=>
    value && typeof value==="object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0))
      : value);
}
export type PassageOrigin = { manuscriptId:string; sourceHash:string; blockId:string; text:string; requestId:string };
export type PassageEdit = { baseRevision:number; requestId:string; body?:string; restoreId?:string; mergeId?:string; suggest?:true };
export type PassageDecision = {baseRevision:number;requestId:string;decision:"accepted"|"rejected";resolution?:string};
export type SuggestionReview = {state:"pending"|"accepted"|"rejected";canReview:boolean;baseId:string;reviewer:string|null;reviewedAt:string|null};
export type PassageRevision = { baselineId?:string; suggestion?:SuggestionReview;proposedBy?:string; id:string; revision:number|null; baseRevision:number; author:string; createdAt:string; restoredId:string|null; mergedId:string|null; mergedAs:number|null };
export type PassageVersion = PassageRevision & {body:string};
export type PassageView = { pendingSuggestions?:{id:string;author:string;baseRevision:number}[]; id:string; head:PassageVersion; history:PassageRevision[]; before:string|null };
export type PassageDirectory = {items:{id:string;preview:string}[];next:string|null;passage:PassageView|null};
export function sharableParagraph(block:ManuscriptBlockNode):string|null {
  if(block.type!=="paragraph" || !block.children.every(run=>run.type==="text")) return null;
  const text=block.children.map(run=>run.text).join("");
  return text.trim() && text.length<=4000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text) ? text : null;
}
export type NamedDiscussion = SharedPageTarget & { shareId:string; noteId:string };
export type SharedPageLocator = {resourceId:string; sourceId:string; physicalPage:number; pageCount?:number|null};
export type EvidenceSelection = {projectId:string;projectSourceId:string;cardId:string;cardRevision:number;quotation:string;confirmed:true;requestId:string};
export type ConfirmedQuotation = Omit<EvidenceSelection,"cardId"|"cardRevision">;
export type SharedQuotation = {id:string;physicalPage:number;quotation:string;authorLogin:string;confirmedAt:string;mine:boolean};
export type NamedQuotation = SharedPageTarget & {shareId:string;entryId:string;resourceId:string};
export type LocatedQuotation = {resourceId:string;sourceId:string;entry:SharedQuotation};
export type SharedQuotations = {items:SharedQuotation[];before:string|null};
export type SharedPageAnnotation = { activity?:DiscussionActivity; mentions?:string[]; id:string; parentId:string|null; replyingTo:string|null; authorLogin:string; mine:boolean; body:string; createdAt:string };
export type SharedPageList = { items:SharedPageAnnotation[]; before:string|null; pageCount?:number|null };
export type NamedTaskSelection = SharedMaterialTarget & {shareId:string;taskId:string};
export type AssignmentStatus = "open"|"claimed"|"completed";
export type TaskStatusView = {status:AssignmentStatus;revision:number};
export type SharedTask = TaskStatusView & {id:string;title:string;physicalPage:number;author:string;assignee:string|null;mine:boolean};
export type CreateSharedTask = {title:string;physicalPage:number;assign:"open"|"me"|"peer";requestId:string};
export type SharedProjectDraft = { revision: number; title: string; description?: string; material?: (SharedMaterial & {projectSourceId?:string}) | null; recipient?: string };
export type SharedProjectPublication = SharedProjectDraft & { discussionRequestId?: string };
export type ObjectDiscussionTarget = SharedPageTarget & {entryId?:string; before?:string};
export type SharedProjectListItem = Pick<SharedProjectView,"id"|"ownerLogin"|"title"> & {
  activity?:DiscussionActivity;
  discussionInvited?:true;
  objectDiscussions?:(ObjectDiscussionTarget & {activity:DiscussionActivity})[];
  manuscriptReviews?:{id:string; title:string; activity:DiscussionActivity}[];
};
export type SharedProjectView = {
  id: string; title: string; description: string; revision: number; ownerLogin: string;
  material: (SharedMaterial & {title:string}) | null;
  visibleManuscriptIds?: string[];
  selectedProjectSourceId?: string;
  members?: {id:string;login:string}[];
};
