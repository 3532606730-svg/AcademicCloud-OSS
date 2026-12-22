import type { ApiRequest } from "./api-request.ts";
import type {DiscussionRead,DiscussionInbox,DiscussionHolding,DiscussionHoldingTarget,DiscussionPage,MemberDiscussion,DiscussionGroup,DiscussionGroupTarget} from "../../backend/src/contracts/member-discussions.ts";
import type { SharedPagePeer, SharedPagePeers, SharedProjectListItem, SharedProjectPublication } from "../../backend/src/contracts/shared-projects.ts";
import type { SharedTask, CreateSharedTask, NamedTaskSelection, TaskStatusView, NamedQuotation, LocatedQuotation, EvidenceSelection, SharedQuotations, PassageDirectory, PassageDecision, PassageEdit, PassageOrigin, PassageVersion, PassageView, SharedMaterialTarget, SharedPageList, SharedPageTarget, SharedProjectDraft, SharedProjectView } from "../../backend/src/contracts/shared-projects.ts";
export type { SharedPageList, SharedPagePeer, SharedPageTarget, SharedProjectDraft, SharedProjectView };
export type SharedCollaborator = NonNullable<SharedProjectView["members"]>[number];
export type SharedItem = SharedProjectListItem;
export function createSharedProjectsApi(request:ApiRequest) {
  const root="/api/shared-projects", id=encodeURIComponent;
  function call<T>(account:string,path:string,method="GET",body?:unknown,signal?:AbortSignal,base=root) {
    return request<T>(base+path,{method,cache:"no-store",...(signal && {signal}),
      headers:{"x-ac-workspace-account":account,...(body!==undefined && {"content-type":"application/json"})},
      ...(body!==undefined && {body:JSON.stringify(body)})});
  }
  const query=(t:SharedMaterialTarget)=>new URLSearchParams({readerId:t.readerId,sourceId:t.sourceId,revision:String(t.revision)}).toString();
  const discuss=<T,>(account:string,path:string,method="GET",body?:unknown,signal?:AbortSignal)=>call<T>(account,path,method,body,signal,"/api/member-discussions");
  const cursor=(before?:string)=>before?"?before="+id(before):"";
  const groupPath=(shared:string)=>"/"+id(shared)+"/discussion";
  const quotationThread=(shared:string,entry:string)=>"/"+id(shared)+"/quotations/"+id(entry)+"/messages";
  const passage=(shared:string)=>"/"+id(shared)+"/passage";
  return {
    async pagePeers(account:string,fileId:string,sourceId:string,signal?:AbortSignal) {
      const items:SharedPagePeer[]=[];
      const params=new URLSearchParams({fileId,sourceId});
      for (;;) {
        const page=await call<SharedPagePeers>(account,"/page-peers?"+params,"GET",undefined,signal);
        items.push(...page.items);
        if (!page.after) return {items};
        if (page.after===params.get("after")) throw new Error("invalid_cursor");
        params.set("after",page.after);
      }
    },
    recipients:(account:string,query:string,signal?:AbortSignal)=>call<{items:{login:string}[]}>(account,"/recipients?"+new URLSearchParams({query}),"GET",undefined,signal),
    discussions:{
      read:(account:string,receipt:DiscussionRead)=>discuss<{read:true}>(account,"/read","POST",receipt),
      inbox:(account:string,before?:string,signal?:AbortSignal)=>discuss<DiscussionInbox>(account,cursor(before),"GET",undefined,signal),
      start:(account:string,recipient:string,requestId:string)=>discuss<MemberDiscussion>(account,"","POST",{recipient,requestId}),
      shareHolding:(account:string,recipient:string,requestId:string,target:DiscussionHoldingTarget,note:string,thread?:string)=>
        discuss<{discussion:MemberDiscussion;messageId:string}>(account,"/library-holdings","POST",{recipient,requestId,target,...(note && {note}),...(thread && {thread})}),
      openHolding:(account:string,thread:string,message:string,signal?:AbortSignal)=>
        discuss<Extract<DiscussionHolding,{state:"available"}>>(account,"/"+id(thread)+"/messages/"+id(message)+"/holding","GET",undefined,signal),
      messages:(account:string,thread:string,before?:string,signal?:AbortSignal,grant?:string)=>discuss<DiscussionPage>(account,"/"+id(thread)+"/messages"+
        (grant?"?membership="+id(grant)+(before?"&before="+id(before):""):cursor(before)),"GET",undefined,signal),
      send:(account:string,thread:string,body:string,requestId:string,grant?:string,replyTo?:string)=>discuss<{id:string}>(account,"/"+id(thread)+"/messages","POST",{body,requestId,...(grant && {membership:grant}),...(replyTo && {replyTo})}),
      withdraw:(account:string,thread:string,entry:string,grant?:string)=>discuss<{withdrawn:true}>(account,"/"+id(thread)+"/messages/"+id(entry)+"/withdraw","POST",grant?{membership:grant}:{}),
      close:(account:string,thread:string)=>discuss<{closed:true}>(account,"/"+id(thread)+"/close","POST",{})
    },
    groups:{
      state:(account:string,shared:string,signal?:AbortSignal)=>call<DiscussionGroup>(account,groupPath(shared),"GET",undefined,signal),
      create:(account:string,shared:string,requestId:string,recipient?:string)=>call<DiscussionGroup>(account,groupPath(shared),"POST",{requestId,...(recipient && {recipient})}),
      invite:(account:string,shared:string,target:DiscussionGroupTarget,recipient:string,requestId:string)=>call<DiscussionGroup>(account,groupPath(shared)+"/invite","POST",{...target,recipient,requestId}),
      respond:(account:string,shared:string,discussion:string,invitation:string,action:"accept"|"decline")=>call<DiscussionGroup>(account,groupPath(shared)+"/"+action,"POST",{discussion,invitation}),
      close:(account:string,shared:string,target:DiscussionGroupTarget)=>call<DiscussionGroup>(account,groupPath(shared)+"/close","POST",target),
      remove:(account:string,shared:string,target:DiscussionGroupTarget,invitation:string)=>call<DiscussionGroup>(account,groupPath(shared)+"/remove","POST",{...target,invitation}),
      reference:(account:string,thread:string,entry:string,grant:string,signal?:AbortSignal)=>discuss<{id:string;author:string;body:string}>(account,"/"+id(thread)+"/messages/"+id(entry)+"?membership="+id(grant),"GET",undefined,signal)
    },
    tasks:(account:string,shared:string,t:SharedMaterialTarget,before?:string,signal?:AbortSignal)=>
      call<{items:SharedTask[];before:string|null}>(account,"/"+id(shared)+"/tasks?"+query(t)+(before?"&before="+id(before):""),"GET",undefined,signal),
    taskStatus:(account:string,t:NamedTaskSelection,signal?:AbortSignal)=>
      call<TaskStatusView>(account,"/"+id(t.shareId)+"/tasks/"+id(t.taskId)+"/status?"+query(t),"GET",undefined,signal),
    createTask:(account:string,shared:string,t:SharedMaterialTarget,entry:CreateSharedTask)=>call<SharedTask>(account,"/"+id(shared)+"/tasks","POST",{...t,...entry}),
    advanceTask:(account:string,shared:string,t:SharedMaterialTarget,task:string,taskRevision:number,action:"claim"|"complete")=>
      call<SharedTask>(account,"/"+id(shared)+"/tasks/"+id(task)+"/"+action,"POST",{...t,taskRevision}),
    quotation:(account:string,shared:string,target:SharedMaterialTarget,entry:string,signal?:AbortSignal)=>call<LocatedQuotation>(account,"/"+id(shared)+"/quotations/"+id(entry)+"?"+query(target),"GET",undefined,signal),
    quotations:(account:string,shared:string,t:SharedMaterialTarget,before?:string,signal?:AbortSignal)=>call<SharedQuotations>(account,"/"+id(shared)+"/quotations?"+query(t)+(before?"&before="+id(before):""),"GET",undefined,signal),
    quotationMessages:(account:string,shared:string,t:SharedMaterialTarget,entry:string,before?:string,signal?:AbortSignal)=>
      call<SharedPageList>(account,quotationThread(shared,entry)+"?"+query(t)+(before?"&before="+id(before):""),"GET",undefined,signal),
    sendQuotationMessage:(account:string,shared:string,{readerId,sourceId,revision}:SharedMaterialTarget,entry:string,
      {body,requestId,parentId}:{body:string;requestId:string;parentId?:string})=>
      call<{id:string}>(account,quotationThread(shared,entry),"POST",{readerId,sourceId,revision,body,requestId,parentId}),
    withdrawQuotationMessage:(account:string,shared:string,{readerId,sourceId,revision}:SharedMaterialTarget,entry:string,message:string)=>
      call<{withdrawn:boolean}>(account,quotationThread(shared,entry)+"/"+id(message)+"/withdraw","POST",{readerId,sourceId,revision}),
    confirmQuotation:(account:string,shared:string,t:SharedPageTarget,entry:EvidenceSelection)=>call<{id:string}>(account,"/"+id(shared)+"/quotations","POST",{...t,...entry}),
    withdrawQuotation:(account:string,shared:string,t:SharedMaterialTarget,entry:string)=>call<{withdrawn:boolean}>(account,"/"+id(shared)+"/quotations/"+id(entry)+"/withdraw","POST",t),
    passage:(account:string,shared:string,t:SharedMaterialTarget,before?:string,signal?:AbortSignal)=>call<{passage:PassageView|null}>(account,passage(shared)+"?"+query(t)+(before?"&before="+id(before):""),"GET",undefined,signal),
    passageDirectory:(account:string,shared:string,t:SharedMaterialTarget,options:{selected?:string|undefined;after?:string|undefined;before?:string|undefined},signal?:AbortSignal)=>
      call<PassageDirectory>(account,"/"+id(shared)+"/passages?"+query(t)+(options.selected?"&selected="+id(options.selected):"")+
        (options.after?"&after="+id(options.after):"")+(options.before?"&before="+id(options.before):""),"GET",undefined,signal),
    passageVersion:(account:string,shared:string,t:SharedMaterialTarget,p:string,v:string)=>call<PassageVersion>(account,passage(shared)+"/"+id(p)+"/versions/"+id(v)+"?"+query(t)),
    publishPassage:(account:string,shared:string,t:SharedMaterialTarget,origin:PassageOrigin)=>call<{id:string}>(account,passage(shared),"POST",{...t,...origin}),
    editPassage:(account:string,shared:string,t:SharedMaterialTarget,p:string,input:PassageEdit)=>{
      const {suggest,...draft}=input;
      // A server predating suggestions must reject this operation, never interpret it as an immediate edit.
      return call<{id:string;revision:number|null}>(account,passage(shared)+"/"+id(p)+(suggest?"/suggestions":draft.restoreId?"/restore":"/edit"),"POST",{...t,...draft});
    },
    reviewSuggestion:(account:string,shared:string,t:SharedMaterialTarget,p:string,proposal:string,input:PassageDecision)=>
      call<{id:string;revision:number|null}>(account,passage(shared)+"/"+id(p)+"/suggestions/"+id(proposal)+"/review","POST",{...t,...input}),
    withdrawPassage:(account:string,shared:string,t:SharedMaterialTarget,p:string)=>call<{withdrawn:boolean}>(account,passage(shared)+"/"+id(p)+"/withdraw","POST",t),
    locate:(account:string,s:import("../../backend/src/contracts/shared-projects.ts").NamedDiscussion,signal?:AbortSignal)=>{
      const query=new URLSearchParams({readerId:s.readerId,sourceId:s.sourceId,revision:String(s.revision),physicalPage:String(s.physicalPage)});
      return call<import("../../backend/src/contracts/shared-projects.ts").SharedPageLocator>(account,"/"+id(s.shareId)+"/annotations/"+id(s.noteId)+"/locator?"+query,"GET",undefined,signal);
    },
    annotations:(account:string,sharedId:string,target:SharedPageTarget,before:string,signal?:AbortSignal)=>{
      const query=new URLSearchParams({readerId:target.readerId,sourceId:target.sourceId,revision:String(target.revision),physicalPage:String(target.physicalPage)});
      if (before) query.set("before",before);
      return call<SharedPageList>(account,"/"+id(sharedId)+"/annotations?"+query,"GET",undefined,signal);
    },
    annotate:(account:string,sharedId:string,target:SharedPageTarget,entry:{body:string;requestId:string;parentId?:string})=>
      call<{id:string}>(account,"/"+id(sharedId)+"/annotations","POST",{...target,...entry}),
    withdraw:(account:string,sharedId:string,target:SharedPageTarget,note:string)=>
      call<{withdrawn:boolean}>(account,"/"+id(sharedId)+"/annotations/"+id(note)+"/withdraw","POST",target),
    inbox:(account:string,after?:string,signal?:AbortSignal,scope?:"participating")=>{
      const query=new URLSearchParams();
      if(scope)query.set("scope",scope);
      if(after)query.set("after",after);
      return call<{items:SharedItem[];after:string|null;activityAvailable?:true}>(account,query.size?"?"+query:"","GET",undefined,signal);
    },
    read:(account:string,sharedId:string,signal?:AbortSignal)=>call<{share:SharedProjectView}>(account,"/"+id(sharedId),"GET",undefined,signal),
    owned:(account:string,project:string,signal?:AbortSignal)=>call<{share:SharedProjectView|null}>(account,"/owned/"+id(project),"GET",undefined,signal),
    publish:(account:string,project:string,draft:SharedProjectPublication)=>call<{share:SharedProjectView;discussion?:DiscussionGroup}>(account,"/owned/"+id(project),"PUT",draft),
    revoke:(account:string,sharedId:string,member:string,revision:number)=>call<{share:SharedProjectView}>(account,"/"+id(sharedId)+"/revoke","POST",{member,revision}),
  };
}
export type SharedProjectsApi=ReturnType<typeof createSharedProjectsApi>;

export async function readSelectedQuotation(api:SharedProjectsApi,account:string,selection:NamedQuotation,signal?:AbortSignal) {
  const result=await api.quotation(account,selection.shareId,selection,selection.entryId,signal);
  if(result.resourceId!==selection.resourceId || result.sourceId!==selection.sourceId ||
    result.entry.id!==selection.entryId || result.entry.physicalPage!==selection.physicalPage)throw new Error("quotation_unavailable");
  return result.entry;
}
