export type DiscussionActivity = {scope:string;position:number;mentionPosition?:number;mentionId?:string;mentionLogin?:string;readPosition?:number};
export type DiscussionRead = {kind:"thread"|"manuscript"|"invitation"|"page"|"quotation";id:string;scope:string;position:number};
export type MemberDiscussion = {id:string;peer:string;activity?:DiscussionActivity};
export type DiscussionHoldingTarget = {libraryId:string;fileId:string;sourceId:string;physicalPage?:number;artifactVersionId?:string};
export type DiscussionHolding = ({state:"available";title:string;artifactId:string;artifactVersionId:string} & DiscussionHoldingTarget) | {state:"unavailable"};
export type DiscussionMessage = {holding?:DiscussionHolding;id:string;author:string;mine:boolean;body:string|null;sentAt:string;withdrawnAt:string|null;sendId?:string;replyTo?:string};
export type DiscussionPage = {manuscripts?:{id:string;title:string}[];activity?:DiscussionActivity;discussion:MemberDiscussion|{id:string;title:string};items:DiscussionMessage[];before:string|null};
export type GroupParticipant = {id:string;login:string;invitation?:string;pending:boolean};
export type DiscussionGroup =
  | {state:"none";canCreate:boolean}
  | {state:"invited";id:string;invitation:string}
  | {state:"joined";id:string;title:string;grant:string;owner:boolean;members:GroupParticipant[]};
export type DiscussionGroupTarget = {discussion:string;grant:string};
export type DiscussionInbox = {activityAvailable?:true;items:MemberDiscussion[];before:string|null};
