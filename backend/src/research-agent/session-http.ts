import {AttachmentTransfers,AttachmentTransferError,type AttachmentManifest,type AttachmentPart} from "./attachment-transfer.js";
import { INLINE_ATTACHMENT_BYTES, RESEARCH_ATTACHMENT_FORMATS } from "./contracts.js";
import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { researchPrincipal } from "./http-principal.js";
import type { AgentErrorCode, AgentRunState } from "./contracts.js";
import { RESEARCH_SESSION_LIMITS, type ResearchSessionService, type ResearchTurnResult } from "./session-service.js";
import { ResearchAgentStoreError } from "./store.js";
import { CATALOGUE_DISCOVERY_REGISTRY } from "./catalogue-contract.js";
import { MAX_AUTOMATIC_SELECTION } from "./automatic-scope.js";

/** The App Shell's durable session (AR1b). Account-private and no-store; the session cookie is the only principal. */
const ROOT = "/api/research-agent";
const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const turnParams = { ...params, required: ["id", "requestId"], properties: { id, requestId: id } } as const;
const empty = { type: "object", additionalProperties: false, properties: {} } as const;
const STATUS: Partial<Record<AgentErrorCode, number>> = { invalid_input: 400, unauthenticated: 401, not_found_or_forbidden: 404, budget_exhausted: 429 };
type Turn = Parameters<ResearchSessionService["startTurn"]>[2];

async function respond(reply: FastifyReply, work: () => unknown) {
  void reply.header("cache-control", "private, no-store");
  try { return await work(); } catch (error) {
    if (error instanceof AttachmentTransferError) return reply.code(error.status).send({error:error.message});
    if (!(error instanceof ResearchAgentStoreError)) throw error;
    return reply.code(STATUS[error.code] ?? 409).send({ error: error.code });
  }
}
/** What the client needs to follow a run; the lease epoch and stored envelope stay in Core. */
export function researchRunView(run: AgentRunState & { pauseRequested?: true; modelQueued?: true; modelRetry?: "busy" | "unreachable" }) {
  return { runId: run.envelope.runId, turnId: run.envelope.turnId, conversationId: run.envelope.conversationId, status: run.status, revision: run.revision,
    lastEventSequence: run.lastEventSequence, pendingApprovalIds: run.pendingApprovalIds, completedOperationReceiptIds: run.completedOperationReceiptIds,
    deadline: run.envelope.budget.deadline,
    ...(run.envelope.workspace.assistantMode && { assistantMode: run.envelope.workspace.assistantMode }),
    ...(run.pauseRequested && { pauseRequested: true }),
    ...(run.modelQueued && { modelQueued: true }),
    ...(run.modelRetry && { modelRetry: run.modelRetry }),
    ...(run.envelope.devicePageOcr ? { transient: true as const } : {}),
    ...((run.envelope.scope.kind === "reader_page" || run.envelope.scope.kind === "reader_selection") ? { readerPage: true as const } : {}),
    ...(run.envelope.registryVersion === CATALOGUE_DISCOVERY_REGISTRY && run.envelope.scope.kind === "library"
      ? { catalogueLibraryId: run.envelope.scope.libraryId }
      : (run.envelope.scope.kind === "auto" || run.envelope.scope.kind === "library") && run.envelope.workspace.navigation.libraryId
        ? { catalogueLibraryId: run.envelope.workspace.navigation.libraryId } : {}),
  };
}
function researchTurnView({ conversation, run, dropped }: ResearchTurnResult) {
  return { conversation, run: researchRunView(run), dropped };
}

export async function registerResearchAgentSessionHttp(app: FastifyInstance, session: () => Promise<ResearchSessionService>): Promise<void> {
  app.post<{ Body: { requestId: string } }>(`${ROOT}/conversations`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 4 * 1024,
    schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["requestId"], properties: { requestId: id } } } },
  (request, reply) => respond(reply, async () => ({ conversation: (await session()).createConversation(researchPrincipal(request), request.body.requestId) })));
  app.get<{ Params: { id: string }; Querystring: { scope?: "none" } }>(`${ROOT}/models/:id/thinking`,
    { preHandler: app.authenticate, schema: { params, querystring: { type: "object", additionalProperties: false, properties: { scope: { const: "none" } } } } },
    (request, reply) => respond(reply, async () => ({ modes: await (await session()).thinkingAvailability(researchPrincipal(request), request.params.id, request.query.scope === "none") })));
  app.get<{ Querystring: { cursor?: string } }>(`${ROOT}/conversations`, { preHandler: app.authenticate,
    schema: { querystring: { ...empty, properties: { cursor: { type: "string", minLength: 1, maxLength: 155 } } } } },
    (request, reply) => respond(reply, async () => (await session()).listConversations(researchPrincipal(request), request.query.cursor)));
  app.get<{ Params: { id: string } }>(`${ROOT}/conversations/:id`, { preHandler: app.authenticate, schema: { params, querystring: empty } },
    (request, reply) => respond(reply, async () => ({ conversation: (await session()).getConversation(researchPrincipal(request), request.params.id) })));
  app.get<{ Params: { id: string } }>(`${ROOT}/conversations/:id/evidence`, { preHandler: app.authenticate, schema: { params, querystring: empty } },
    (request, reply) => respond(reply, async () => ({ receipts: (await session()).historicalEvidence(researchPrincipal(request), request.params.id) })));
  app.get<{ Params: { id: string; requestId: string } }>(`${ROOT}/conversations/:id/turns/:requestId`,
    { preHandler: app.authenticate, schema: { params: turnParams, querystring: empty } },
    (request, reply) => respond(reply, async () => researchTurnView((await session()).getTurn(researchPrincipal(request), request.params.id, request.params.requestId))));
  const uploads=new AttachmentTransfers();
  app.addHook("onClose",async()=>uploads.clear());
  app.post<{Params:{id:string};Body:AttachmentPart}>(`${ROOT}/conversations/:id/attachment-parts`,{
    preHandler:app.authenticate,preValidation:requireJson,bodyLimit:1024*1024,
    schema:{params,querystring:empty,body:{type:"object",additionalProperties:false,required:["requestId","index","text"],
      properties:{requestId:id,index:{type:"integer",minimum:0},text:{type:"string",minLength:1,maxLength:128*1024}}}}},
    (request,reply)=>respond(reply,async()=>{
      const p=researchPrincipal(request);
      (await session()).requireConversation(p,request.params.id);
      uploads.append(p,request.params.id,request.body);
      return {received:true};
    }));
  type WireTurn=Omit<Turn,"attachment"> & {attachment?:Turn["attachment"]|AttachmentManifest};
  // Match the Workstation request envelope. A turn can include 100 edition references and a 120,000-character question.
  app.post<{ Params: { id: string }; Body: WireTurn }>(`${ROOT}/conversations/:id/turns`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 2 * INLINE_ATTACHMENT_BYTES + 1024 * 1024,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false,
      required: ["requestId", "expectedRevision", "message", "workspace", "scope", "profileId"], properties: {
        requestId: id, expectedRevision: { type: "integer", minimum: 1 }, message: { type: "string", minLength: 1, maxLength: RESEARCH_SESSION_LIMITS.messageChars * 2 },
        workspace: { type: "object" }, scope: { type: "object" }, profileId: id,
        automatic: { type: "object", additionalProperties: false, properties: { selectionText: { type: "string", minLength: 1, maxLength: MAX_AUTOMATIC_SELECTION } } },
        attachment: {type:"object",additionalProperties:false,required:["format","profileRevision","credentialRevision"],
          oneOf:[{required:["text"],not:{anyOf:[{required:["parts"]},{required:["digest"]}]}},{required:["parts","digest"],not:{required:["text"]}}],
          properties:{cataloguePreview:{type:"object",additionalProperties:false,required:["matched","flagged","notices"],
            properties:{matched:{type:"integer",minimum:0},flagged:{type:"integer",minimum:0},notices:{type:"integer",minimum:0},ready:{type:"integer",minimum:0}}},
            parts:{type:"integer",minimum:1},digest:{type:"string",pattern:"^[0-9a-f]{64}$"},format:{type:"string",enum:[...RESEARCH_ATTACHMENT_FORMATS]},text:{type:"string",minLength:1,maxLength:INLINE_ATTACHMENT_BYTES},
            profileRevision:{type:"integer",minimum:1},credentialRevision:{type:"integer",minimum:0}}},
        webEnabled: { type: "boolean" }, desktopOcr: { type: "object" },
        devicePageOcr: { type: "object", additionalProperties: false, required: ["sourceId", "physicalPage", "profileRevision", "text", "truncated"], properties: {
          sourceId: id, physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 }, profileRevision: { type: "integer", minimum: 1 },
          text: { type: "string", minLength: 1, maxLength: 12_000 }, truncated: { type: "boolean" }, correctionRevision:{type:"integer",minimum:2},
        } },
        submissionReview: {type:"object",additionalProperties:false,required:["profileRevision","credentialRevision"],
          properties:{profileRevision:{type:"integer",minimum:1},credentialRevision:{type:"integer",minimum:0}}},
        retainedDesktopOcr: { type: "object", additionalProperties: false, required: ["id", "profileRevision"],
          properties: { id, profileRevision: { type: "integer", minimum: 1 } } },
        // ADR-073: a per-question thinking mode; omitted means the profile’s saved shape.
        thinkingMode: { type: ["string", "null"], enum: ["off", "low", "high", "max", null] } } } } },
  (request, reply) => respond(reply, async () => {
    const p=researchPrincipal(request), {attachment,...body}=request.body;
    const file=attachment && "parts" in attachment ? uploads.assemble(p,request.params.id,body.requestId,attachment) : attachment;
    return researchTurnView((await session()).startTurn(p,request.params.id,file ? {...body,attachment:file} : body));
  }));
  app.get<{ Params: { id: string }; Querystring: { after?: number; temporary?: boolean } }>(`${ROOT}/runs/:id`, { preHandler: app.authenticate,
    schema: { params, querystring: { type: "object", additionalProperties: false, properties: {
      after: { type: "integer", minimum: 0 }, temporary: { type: "boolean" },
    } } } },
  (request, reply) => respond(reply, async () => {
    const snapshot = (await session()).runSnapshot(researchPrincipal(request), request.params.id, request.query.after ?? 0, request.query.temporary === true);
    return { run: { ...researchRunView(snapshot.run), ...(snapshot.savedSearch !== undefined && {savedSearch:snapshot.savedSearch}) },
      output: snapshot.output, draft: snapshot.draft, events: snapshot.events,
      ...(snapshot.modelReasoningSteps ? {modelReasoningSteps:snapshot.modelReasoningSteps} : {}),
      ...(snapshot.modelActivitySteps ? {modelActivitySteps:snapshot.modelActivitySteps} : {}),
      ...(snapshot.temporaryUntil ? { temporaryUntil: snapshot.temporaryUntil } : {}),
      ...(snapshot.readerAnswerIssue ? { readerAnswerIssue: snapshot.readerAnswerIssue } : {}),
      ...(snapshot.verifiedReaderPage ? { verifiedReaderPage: snapshot.verifiedReaderPage } : {}),
      ...(snapshot.failureDetail ? { failureDetail: snapshot.failureDetail } : {}) };
  }));
  app.get<{Params:{id:string};Querystring:{offset?:number;view?:"activity"}}>(`${ROOT}/runs/:id/reasoning`,
    {preHandler:app.authenticate,schema:{params,querystring:{type:"object",additionalProperties:false,properties:{offset:{type:"integer",minimum:0},view:{const:"activity"}}}}},
    (request,reply)=>respond(reply,async()=>(await session()).modelReasoning(researchPrincipal(request),request.params.id,request.query.offset??0,request.query.view)));
  app.get<{Params:{id:string}}>(`${ROOT}/runs/:id/shared-task-status`,
    {preHandler:app.authenticate,schema:{params}},(request,reply)=>respond(reply,async()=>({task:await (await session()).resolveSharedTask(researchPrincipal(request),request.params.id)})));
  app.get<{ Params: { id: string } }>(`${ROOT}/runs/:id/discussion-page`,
    {preHandler:app.authenticate,schema:{params,querystring:empty}},
    (request,reply)=>respond(reply,async()=>({page:await (await session()).resolveDiscussion(researchPrincipal(request),request.params.id)})));
  app.get<{ Params: { id: string }; Querystring: { resourceId: string; sourceId: string; physicalPage: number } }>(`${ROOT}/runs/:id/citation`,
    { preHandler: app.authenticate, schema: { params, querystring: { type: "object", additionalProperties: false,
      required: ["resourceId", "sourceId", "physicalPage"],
      properties: { resourceId: id, sourceId: id, physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 } } } } },
    (request, reply) => respond(reply, async () => ({ page: await (await session()).resolveCitation(researchPrincipal(request), request.params.id, request.query) })));
  app.get<{ Params: { id: string }; Querystring: { offset?: number } }>(`${ROOT}/runs/:id/read-pages`,
    { preHandler: app.authenticate, schema: { params, querystring: { type: "object", additionalProperties: false,
      properties: { offset: { type: "integer", minimum: 0 } } } } },
    (request, reply) => respond(reply, async () => (await session()).readPages(researchPrincipal(request), request.params.id, request.query.offset ?? 0)));
  app.get<{ Params: { id: string }; Querystring: { offset?:number } }>(`${ROOT}/runs/:id/external-results`,
    { preHandler: app.authenticate, schema: { params, querystring: { type:"object", additionalProperties:false,
      properties:{ offset:{ type:"integer", minimum:0 } } } } },
    (request, reply) => respond(reply, async () => (await session()).externalSearch(researchPrincipal(request), request.params.id, request.query.offset ?? 0)));
  for (const action of ["cancel", "pause", "resume"] as const) {
    app.post<{ Params: { id: string }; Body: { expectedRevision: number } }>(`${ROOT}/runs/:id/${action}`, { preHandler: app.authenticate, preValidation: requireJson,
      bodyLimit: 4 * 1024, schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["expectedRevision"],
        properties: { expectedRevision: { type: "integer", minimum: 1 } } } } },
    (request, reply) => respond(reply, async () => ({ run: researchRunView((await session())[action](researchPrincipal(request), request.params.id, request.body.expectedRevision)) })));
  }
}
