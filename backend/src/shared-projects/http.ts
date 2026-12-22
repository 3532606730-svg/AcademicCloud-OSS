import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { WorkspaceRepository } from "../workspace/model.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { SharedQuotationsService } from "./quotations.js";
import { ProjectDiscussionGroups } from "./discussion-groups.js";
import type { DiscussionRead, DiscussionGroupTarget, DiscussionHoldingTarget } from "../contracts/member-discussions.js";
import { MemberDiscussions } from "./member-discussions.js";
import { SharedProjectTasks } from "./tasks.js";
import type { CreateSharedTask } from "../contracts/shared-projects.js";
import type { EvidenceSelection, ConfirmedQuotation } from "../contracts/shared-projects.js";
import { ManuscriptPassages } from "./manuscript-passages.js";
import { SharedPageAnnotations } from "./page-annotations.js";
import { SharedManuscriptsService } from "./shared-manuscripts.js";
import { registerSharedManuscriptHttp } from "./shared-manuscript-http.js";
import type { SharedMaterialTarget, PassageOrigin, PassageEdit, PassageDecision, SharedPageTarget, SharedProjectPublication } from "../contracts/shared-projects.js";
import { SharedProjectError, type SharedProjects } from "./service.js";

const id = {type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"};
const revision = {type:"integer",minimum:0,maximum:Number.MAX_SAFE_INTEGER-1};
const object = (properties:Record<string,unknown>, required=Object.keys(properties)) => ({type:"object",additionalProperties:false,properties,required});
const params = object({id});
const body = object({revision,discussionRequestId:id,title:{type:"string",minLength:1,maxLength:240},description:{type:"string",maxLength:4000},
  material:{anyOf:[{type:"null"},object({libraryId:id,fileId:id,sourceId:id,projectSourceId:id},["libraryId","fileId","sourceId"])]},recipient:{type:"string",minLength:1,maxLength:254,pattern:"^\\S+$"}},
  ["revision","title"]);

export function registerSharedProjectHttp(app:FastifyInstance, service:SharedProjects, database:SqliteDatabase, workspace:Pick<WorkspaceRepository,"resolveResources">) {
  const pages=new SharedPageAnnotations(database,service);
  const sharedManuscripts = new SharedManuscriptsService(database, service);
  const root="/api/shared-projects";
  function authorized(req:FastifyRequest, res:FastifyReply, work:(actor:string)=>unknown) {
    res.header("cache-control","private, no-store");
    if (!req.authAccount) return res.code(401).send({error:"unauthenticated"});
    if (req.headers["x-ac-workspace-account"] !== req.authAccount.id) return res.code(404).send({error:"not_found"});
    try {return work(req.authAccount.id);}
    catch (error) {
      if (!(error instanceof SharedProjectError)) throw error;
      return res.code(error.status).send({error:error.code});
    }
  }
  const groups=new ProjectDiscussionGroups(database,service);
  const discussions=new MemberDiscussions(database,groups,workspace),threads="/api/member-discussions",cursor=object({before:id},[]);
  const quotations=new SharedQuotationsService(database,service);
  app.post<{Body:DiscussionRead}>(threads+"/read",{preHandler:app.authenticate,schema:{body:object({
    kind:{enum:["thread","page","quotation","manuscript","invitation"]},id,
    scope:{type:"string",pattern:"^[a-f0-9]{64}$"},position:{...revision,minimum:1}
  })}},(req,res)=>authorized(req,res,actor=>discussions.markRead(actor,req.body,{pages,quotations,manuscripts:sharedManuscripts})));
  app.get<{Querystring:{before?:string}}>(threads,{preHandler:app.authenticate,schema:{querystring:cursor}},
    (req,res)=>authorized(req,res,actor=>discussions.list(actor,req.query.before)));
  app.post<{Body:{recipient:string;requestId:string}}>(threads,{preHandler:app.authenticate,schema:{body:object({
    recipient:{type:"string",minLength:1,maxLength:254,pattern:"^\\S+$"},requestId:id})}},
    (req,res)=>authorized(req,res,actor=>discussions.start(actor,req.body.recipient,req.body.requestId)));
  app.post<{Body:{recipient:string;requestId:string;target:DiscussionHoldingTarget;note?:string;thread?:string}}>(threads+"/library-holdings", {
    preHandler:app.authenticate, schema:{body:object({
      recipient:{type:"string",minLength:1,maxLength:254,pattern:"^\\S+$"},requestId:id,
      target:object({libraryId:id,fileId:id,sourceId:id,artifactVersionId:id,physicalPage:{type:"integer",minimum:1,maximum:1_000_000}},
        ["libraryId","fileId","sourceId"]),note:{type:"string",maxLength:2000},thread:id
    },["recipient","requestId","target"])}},
    (req,res)=>authorized(req,res,actor=>discussions.shareHolding(actor,req.body.recipient,req.body.requestId,req.body.target,req.body.note,req.body.thread)));
  app.get<{Params:{id:string;entry:string}}>(threads+"/:id/messages/:entry/holding", {
    preHandler:app.authenticate,schema:{params:object({id,entry:id}),querystring:object({})}},
    (req,res)=>authorized(req,res,actor=>discussions.openHolding(actor,req.params.id,req.params.entry)));
  app.get<{Params:{id:string};Querystring:{before?:string;membership?:string}}>(threads+"/:id/messages",{preHandler:app.authenticate,schema:{params,querystring:object({before:id,membership:id},[])}},
    (req,res)=>authorized(req,res,actor=>{
      const page = discussions.messages(actor,req.params.id,req.query.before,req.query.membership);
      if (!req.query.before && "peer" in page.discussion) {
        const items = sharedManuscripts.listBetween(actor,page.discussion.peer);
        if (items.length) page.manuscripts = items.map(({ id, title }) => ({ id, title }));
      }
      return page;
    }));
  app.post<{Params:{id:string};Body:{body:string;requestId:string;membership?:string;replyTo?:string}}>(threads+"/:id/messages",{
    preHandler:app.authenticate,schema:{params,body:object({body:{type:"string",minLength:1,maxLength:2000},requestId:id,membership:id,replyTo:id},["body","requestId"])}},
    (req,res)=>authorized(req,res,actor=>discussions.send(actor,req.params.id,req.body.body,req.body.requestId,req.body.membership,req.body.replyTo)));
  app.post<{Params:{id:string;entry:string};Body:{membership?:string}}>(threads+"/:id/messages/:entry/withdraw",{preHandler:app.authenticate,schema:{params:object({id,entry:id}),body:object({membership:id},[])}},
    (req,res)=>authorized(req,res,actor=>discussions.withdraw(actor,req.params.id,req.params.entry,req.body.membership)));
  app.post<{Params:{id:string}}>(threads+"/:id/close",{preHandler:app.authenticate,schema:{params,body:object({})}},
    (req,res)=>authorized(req,res,actor=>discussions.close(actor,req.params.id)));
  app.get<{Params:{id:string;entry:string};Querystring:{membership:string}}>(threads+"/:id/messages/:entry",
    {preHandler:app.authenticate,schema:{params:object({id,entry:id}),querystring:object({membership:id})}},
    (req,res)=>authorized(req,res,actor=>discussions.reference(actor,req.params.id,req.params.entry,req.query.membership)));

  const group=root+"/:id/discussion", groupTarget={discussion:id,grant:id};
  app.get<{Params:{id:string}}>(group,{preHandler:app.authenticate,schema:{params}},
    (req,res)=>authorized(req,res,actor=>groups.state(actor,req.params.id)));
  app.post<{Params:{id:string};Body:{requestId:string;recipient?:string}}>(group,{preHandler:app.authenticate,schema:{params,body:object({requestId:id,recipient:id},["requestId"])}},
    (req,res)=>authorized(req,res,actor=>groups.create(actor,req.params.id,req.body.requestId,req.body.recipient)));
  app.post<{Params:{id:string};Body:DiscussionGroupTarget & {recipient:string;requestId:string}}>(group+"/invite",
    {preHandler:app.authenticate,schema:{params,body:object({...groupTarget,recipient:id,requestId:id})}},
    (req,res)=>authorized(req,res,actor=>groups.invite(actor,req.params.id,req.body,req.body.recipient,req.body.requestId)));
  app.post<{Params:{id:string};Body:DiscussionGroupTarget}>(group+"/close",{preHandler:app.authenticate,schema:{params,body:object(groupTarget)}},
    (req,res)=>authorized(req,res,actor=>groups.close(actor,req.params.id,req.body)));
  for(const action of ["accept","decline"] as const)
    app.post<{Params:{id:string};Body:{discussion:string;invitation:string}}>(group+"/"+action,
      {preHandler:app.authenticate,schema:{params,body:object({discussion:id,invitation:id})}},
      (req,res)=>authorized(req,res,actor=>groups[action](actor,req.params.id,req.body.discussion,req.body.invitation)));
  app.post<{Params:{id:string};Body:DiscussionGroupTarget & {invitation:string}}>(group+"/remove",
    {preHandler:app.authenticate,schema:{params,body:object({...groupTarget,invitation:id})}},
    (req,res)=>authorized(req,res,actor=>groups.remove(actor,req.params.id,req.body,req.body.invitation)));
  app.get<{Querystring:{after?:string;scope?:"participating"}}>(root, {preHandler:app.authenticate,schema:{querystring:object({after:id,scope:{enum:["participating"]}},[])}},
    (req,res)=>authorized(req,res,actor=>service.inbox(actor,req.query.after ?? "",req.query.scope==="participating")));
  app.get<{Querystring:{query?:string}}>(root+"/recipients",{preHandler:app.authenticate,schema:{querystring:object({query:{type:"string",maxLength:254}},[])}},
    (req,res)=>authorized(req,res,actor=>service.recipients(actor,req.query.query ?? "")));
  app.get<{Querystring:{fileId:string;sourceId:string;after?:string}}>(root+"/page-peers",{
    preHandler:app.authenticate,schema:{querystring:object({fileId:id,sourceId:id,
      after:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}\\.[A-Za-z0-9_-]{1,128}$"}},["fileId","sourceId"]) }},
    (req,res)=>authorized(req,res,actor=>service.pagePeers(actor,req.query.fileId,req.query.sourceId,req.query.after)));
  app.get<{Params:{id:string}}>(root+"/:id",{preHandler:app.authenticate,schema:{params}},
    (req,res)=>authorized(req,res,actor=>({share:{...service.read(actor,req.params.id),
      visibleManuscriptIds:sharedManuscripts.listEditionIds(actor,req.params.id)}})));
  function withEditions(actor:string,share:ReturnType<SharedProjects["owned"]>) {
    return {share: share && {...share,visibleManuscriptIds:sharedManuscripts.listEditionIds(actor,share.id)}};
  }
  app.get<{Params:{id:string}}>(root+"/owned/:id",{preHandler:app.authenticate,schema:{params}},
    (req,res)=>authorized(req,res,actor=>withEditions(actor,service.owned(actor,req.params.id))));
  app.put<{Params:{id:string};Body:SharedProjectPublication}>(root+"/owned/:id",{preHandler:app.authenticate,schema:{params,body}},
    (req,res)=>authorized(req,res,actor=>{
      const {discussionRequestId,...draft}=req.body;
      if(!discussionRequestId)return withEditions(actor,service.publish(actor,req.params.id,draft));
      const {share,discussion}=groups.shareAndInvite(actor,req.params.id,draft,discussionRequestId);
      return {...withEditions(actor,share),discussion};
    }));
  const passages=new ManuscriptPassages(database,service), passage=root+"/:id/passage";
  const positive={...revision,minimum:1}, text={type:"string",minLength:1,maxLength:4000};
  const scope={readerId:id,sourceId:id,revision:positive}, passageParams=object({id,passage:id});
  const tasks=new SharedProjectTasks(database,service), taskRoot=root+"/:id/tasks", taskParams=object({id,task:id});
  app.get<{Params:{id:string};Querystring:SharedMaterialTarget & {before?:string}}>(taskRoot,{
    preHandler:app.authenticate,schema:{params,querystring:object({...scope,before:id},Object.keys(scope))}},
    (req,res)=>authorized(req,res,actor=>tasks.list(actor,req.params.id,req.query,req.query.before)));
  app.get<{Params:{id:string;task:string};Querystring:SharedMaterialTarget}>(taskRoot+"/:task/status",{
    preHandler:app.authenticate,schema:{params:taskParams,querystring:object(scope)}},
    (req,res)=>authorized(req,res,actor=>tasks.status(actor,{...req.query,shareId:req.params.id,taskId:req.params.task})));
  app.post<{Params:{id:string};Body:SharedMaterialTarget & CreateSharedTask}>(taskRoot,{
    preHandler:app.authenticate,schema:{params,body:object({...scope,title:{type:"string",minLength:1,maxLength:240},requestId:id,
      physicalPage:{...positive,maximum:1000000},assign:{enum:["open","me","peer"]}})}},
    (req,res)=>authorized(req,res,actor=>tasks.create(actor,req.params.id,req.body,req.body)));
  for(const action of ["claim","complete"] as const)app.post<{Params:{id:string;task:string};Body:SharedMaterialTarget & {taskRevision:number}}>(
    taskRoot+"/:task/"+action,{preHandler:app.authenticate,schema:{params:taskParams,body:object({...scope,taskRevision:positive})}},
    (req,res)=>authorized(req,res,actor=>tasks.advance(actor,req.params.id,req.body,req.params.task,action,req.body.taskRevision)));
  app.get<{Params:{id:string};Querystring:SharedMaterialTarget & {before?:string}}>(passage,{
    preHandler:app.authenticate,schema:{params,querystring:object({...scope,before:id},Object.keys(scope))}},
    (req,res)=>authorized(req,res,actor=>({passage:passages.read(actor,req.params.id,req.query,req.query.before)})));
  app.get<{Params:{id:string};Querystring:SharedMaterialTarget & {selected?:string;after?:string;before?:string}}>(root+"/:id/passages",{
    preHandler:app.authenticate,schema:{params,querystring:object({...scope,selected:id,after:id,before:id},Object.keys(scope))}},
    (req,res)=>authorized(req,res,actor=>passages.directory(actor,req.params.id,req.query,req.query)));
  app.get<{Params:{id:string;passage:string;version:string};Querystring:SharedMaterialTarget}>(passage+"/:passage/versions/:version",{
    preHandler:app.authenticate,schema:{params:object({id,passage:id,version:id}),querystring:object(scope)}},
    (req,res)=>authorized(req,res,actor=>passages.version(actor,req.params.id,req.query,req.params.passage,req.params.version)));
  app.post<{Params:{id:string};Body:SharedMaterialTarget & PassageOrigin}>(passage,{
    preHandler:app.authenticate,schema:{params,body:object({...scope,requestId:id,manuscriptId:id,sourceHash:{type:"string",pattern:"^[0-9a-f]{64}$"},blockId:{type:"string",minLength:1,maxLength:64},text})}},
    (req,res)=>authorized(req,res,actor=>passages.publish(actor,req.params.id,req.body,req.body)));
  app.post<{Params:{id:string;passage:string};Body:SharedMaterialTarget & PassageEdit}>(passage+"/:passage/edit",{
    preHandler:app.authenticate,schema:{params:passageParams,body:object({...scope,baseRevision:positive,requestId:id,body:text,mergeId:id,restoreId:id,suggest:{type:"boolean",const:false}},[...Object.keys(scope),"requestId","baseRevision"])}},
    (req,res)=>authorized(req,res,actor=>passages.edit(actor,req.params.id,req.body,req.params.passage,req.body)));
  app.post<{Params:{id:string;passage:string};Body:SharedMaterialTarget & {baseRevision:number;requestId:string;restoreId:string}}>(passage+"/:passage/restore",{
    preHandler:app.authenticate,schema:{params:passageParams,body:object({...scope,baseRevision:positive,requestId:id,restoreId:id})}},
    (req,res)=>authorized(req,res,actor=>passages.edit(actor,req.params.id,req.body,req.params.passage,
      {baseRevision:req.body.baseRevision,requestId:req.body.requestId,restoreId:req.body.restoreId})));
  app.post<{Params:{id:string;passage:string};Body:SharedMaterialTarget & {baseRevision:number;requestId:string;body:string}}>(passage+"/:passage/suggestions",{
    preHandler:app.authenticate,schema:{params:passageParams,body:object({...scope,baseRevision:positive,requestId:id,body:text})}},
    (req,res)=>authorized(req,res,actor=>passages.edit(actor,req.params.id,req.body,req.params.passage,{...req.body,suggest:true})));
  app.post<{Params:{id:string;passage:string;proposal:string};Body:SharedMaterialTarget & PassageDecision}>(passage+"/:passage/suggestions/:proposal/review",{
    preHandler:app.authenticate,schema:{params:object({id,passage:id,proposal:id}),body:object({...scope,baseRevision:positive,requestId:id,
      decision:{enum:["accepted","rejected"]},resolution:text},[...Object.keys(scope),"baseRevision","requestId","decision"])}},
    (req,res)=>authorized(req,res,actor=>passages.review(actor,req.params.id,req.body,req.params.passage,req.params.proposal,req.body)));
  app.post<{Params:{id:string;passage:string};Body:SharedMaterialTarget}>(passage+"/:passage/withdraw",{
    preHandler:app.authenticate,schema:{params:passageParams,body:object(scope)}},
    (req,res)=>authorized(req,res,actor=>passages.withdraw(actor,req.params.id,req.body,req.params.passage)));
  const annotations=root+"/:id/annotations";
  const target={readerId:id,sourceId:id,revision:{...revision,minimum:1},physicalPage:{type:"integer",minimum:1,maximum:1000000}};
  const required=Object.keys(target);
  const quotes=root+"/:id/quotations";
  const quoteMessages=quotes+"/:entry/messages",quoteParams=object({id,entry:id});
  app.get<{Params:{id:string;entry:string};Querystring:SharedMaterialTarget & {before?:string}}>(quoteMessages,{
    preHandler:app.authenticate,schema:{params:quoteParams,querystring:object({...scope,before:id},Object.keys(scope))}},
    (req,res)=>authorized(req,res,actor=>quotations.messages(actor,req.params.id,req.query,req.params.entry,req.query.before)));
  app.post<{Params:{id:string;entry:string};Body:SharedMaterialTarget & {requestId:string;body:string;parentId?:string}}>(quoteMessages,{
    preHandler:app.authenticate,schema:{params:quoteParams,body:object({...scope,requestId:id,body:{type:"string",minLength:1,maxLength:2000},
      parentId:id},[...Object.keys(scope),"requestId","body"])}},
    (req,res)=>authorized(req,res,actor=>quotations.send(actor,req.params.id,req.body,req.params.entry,req.body)));
  app.post<{Params:{id:string;entry:string;message:string};Body:SharedMaterialTarget}>(quoteMessages+"/:message/withdraw",{
    preHandler:app.authenticate,schema:{params:object({id,entry:id,message:id}),body:object(scope)}},
    (req,res)=>authorized(req,res,actor=>quotations.withdrawMessage(actor,req.params.id,req.body,req.params.entry,req.params.message)));
  const confirmation={...target,projectId:id,projectSourceId:id,quotation:text,requestId:id,confirmed:{type:"boolean",const:true}};
  app.get<{Params:{id:string};Querystring:SharedMaterialTarget & {before?:string}}>(quotes,{
    preHandler:app.authenticate,schema:{params,querystring:object({...scope,before:id},Object.keys(scope))}},
    (req,res)=>authorized(req,res,actor=>quotations.list(actor,req.params.id,req.query,req.query.before)));
  app.get<{Params:{id:string;entry:string};Querystring:SharedMaterialTarget}>(quotes+"/:entry",{
    preHandler:app.authenticate,schema:{params:object({id,entry:id}),querystring:object(scope)}},
    (req,res)=>authorized(req,res,actor=>quotations.locate(actor,req.params.id,req.query,req.params.entry)));
  app.post<{Params:{id:string};Body:SharedPageTarget & EvidenceSelection}>(quotes,{
    preHandler:app.authenticate,schema:{params,body:object({...confirmation,cardId:id,cardRevision:positive})}},
    (req,res)=>authorized(req,res,actor=>quotations.confirm(actor,req.params.id,req.body,req.body)));
  app.post<{Params:{id:string};Body:SharedPageTarget & ConfirmedQuotation}>(quotes+"/confirmation",{
    preHandler:app.authenticate,schema:{params,body:object(confirmation)}},
    (req,res)=>authorized(req,res,actor=>quotations.confirm(actor,req.params.id,req.body,req.body)));
  app.post<{Params:{id:string;entry:string};Body:SharedMaterialTarget}>(quotes+"/:entry/withdraw",{
    preHandler:app.authenticate,schema:{params:object({id,entry:id}),body:object(scope)}},
    (req,res)=>authorized(req,res,actor=>quotations.withdraw(actor,req.params.id,req.body,req.params.entry)));

  app.get<{Params:{id:string};Querystring:SharedPageTarget & {before?:string}}>(annotations,{
    preHandler:app.authenticate,schema:{params,querystring:object({...target,before:id},required)}},
    (req,res)=>authorized(req,res,actor=>pages.list(actor,req.params.id,req.query,req.query.before)));
  app.post<{Params:{id:string};Body:SharedPageTarget & {requestId:string;body:string;parentId?:string}}>(annotations,{
    preHandler:app.authenticate,schema:{params,body:object({...target,requestId:id,body:{type:"string",minLength:1,maxLength:2000},parentId:id},[...required,"requestId","body"])}},
    (req,res)=>authorized(req,res,actor=>pages.publish(actor,req.params.id,req.body,req.body)));
  app.post<{Params:{id:string;note:string};Body:SharedPageTarget}>(annotations+"/:note/withdraw",{
    preHandler:app.authenticate,schema:{params:object({id,note:id}),body:object(target)}},
    (req,res)=>authorized(req,res,actor=>pages.withdraw(actor,req.params.id,req.body,req.params.note)));
  app.get<{Params:{id:string;note:string};Querystring:SharedPageTarget}>(annotations+"/:note/locator",{
    preHandler:app.authenticate,schema:{params:object({id,note:id}),querystring:object(target)}},
    (req,res)=>authorized(req,res,actor=>pages.locate(actor,req.params.id,req.query,req.params.note)));
  app.post<{Params:{id:string};Body:{member:string;revision:number}}>(root+"/:id/revoke",{
    preHandler:app.authenticate,schema:{params,body:object({member:id,revision})}},
    (req,res)=>authorized(req,res,actor=>({share:service.revoke(actor,req.params.id,req.body.member,req.body.revision)})));

  // Whole-manuscript collaborative editing (ADR-014 & ADR-083)
  registerSharedManuscriptHttp(app, sharedManuscripts, authorized);
}
