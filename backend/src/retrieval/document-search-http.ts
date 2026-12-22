import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LibraryError } from "../library/library-service.js";
import { DocumentSearchError, TEXT_SEARCH_LIMITS, type DocumentSearchService } from "./document-search-service.js";
import { LIBRARY_PASSAGE_LIMITS, LIBRARY_TEXT_STATES, type LibraryTextState } from "./document-text-model.js";
import type { LibraryTextProcessing } from "./library-text-processing.js";
import type { SelectedHolding } from "../drive/document-source.js";
import { selectedHoldingsSchema, SELECTION_BODY_BYTES } from "../library/holding-selection.js";
import { RESEARCH_SEARCH_WINDOW, type SharedPassageRequest } from "./indexed-passage-window.js";

const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" } as const;
const params = { type:"object", required:["libraryId"], additionalProperties:false, properties:{libraryId:idSchema} };

function withLibrary<T>(request: FastifyRequest, reply: FastifyReply, read: (accountId: string) => T) {
  void reply.header("cache-control","private, no-store");
  if (!request.authAccount) return reply.code(404).send({error:"not_found"});
  try { return read(request.authAccount.id); } catch (error) {
    if (error instanceof DocumentSearchError) return reply.code(400).send({error:error.code});
    if (error instanceof LibraryError) return reply.code(error.code === "not_found" ? 404 : error.code === "invalid_state" || error.code === "conflict" ? 409 : 400).send({error:error.code});
    throw error;
  }
}

/** Member full-text search (ADR-059 §7); authority is the same Library membership as catalogue search. */
export async function registerDocumentSearchHttp(app: FastifyInstance, service: DocumentSearchService,processing?:LibraryTextProcessing): Promise<void> {
  if (processing) {
    const path = "/api/libraries/:libraryId/text-processing";
    app.post<{Params:{libraryId:string};Body:{fileId:string;sourceId:string;stage:"text_failed"}}>(path+"/retry",{
      preHandler:app.authenticate,preValidation:requireJson,bodyLimit:1024,
      schema:{params,body:{type:"object",required:["fileId","sourceId","stage"],additionalProperties:false,
        properties:{fileId:idSchema,sourceId:idSchema,stage:{const:"text_failed"}}}}},
      (request,reply) => withLibrary(request,reply,id=>processing.retry(id,request.params.libraryId,request.body)));
    for (const selected of [false,true]) app.post<{Params:{libraryId:string};Body:{requestId:string;selectedHoldings?:SelectedHolding[]}}>(
      selected ? path+"/selected" : path,{preHandler:app.authenticate,bodyLimit:SELECTION_BODY_BYTES,
        schema:{params,body:{type:"object",required:selected ? ["requestId","selectedHoldings"] : ["requestId"],additionalProperties:false,
          properties:{requestId:idSchema,selectedHoldings:selectedHoldingsSchema}}}},
      (request,reply) => withLibrary(request,reply,id=>processing.start(id,request.params.libraryId,request.body.requestId,request.body.selectedHoldings)));
    app.get<{Params:{libraryId:string};Querystring:{batchId?:string;cursor?:string;limit?:number}}>(path,{preHandler:app.authenticate,
      schema:{params,querystring:{type:"object",additionalProperties:false,properties:{batchId:idSchema,cursor:idSchema,limit:{type:"integer",minimum:1,maximum:100}}}}},
      (request,reply) => withLibrary(request,reply,id=>processing.status(id,request.params.libraryId,request.query)));
  }
  app.get<{Params:{libraryId:string};Querystring:{state:LibraryTextState;cursor?:string}}>("/api/libraries/:libraryId/search/text-states", {
    preHandler:app.authenticate,
    schema:{params,querystring:{type:"object",required:["state"],additionalProperties:false,
      properties:{state:{enum:[...LIBRARY_TEXT_STATES]},cursor:idSchema}}},
  }, (request,reply) => withLibrary(request,reply,id=>service.textStates(id,request.params.libraryId,request.query.state,request.query.cursor)));
  const searchWindow = {
    offset: {type:"integer", minimum:0, maximum:Number.MAX_SAFE_INTEGER},
    limit: {type:"integer", minimum:1, maximum:TEXT_SEARCH_LIMITS.documents},
  };
  type SearchWindow = { offset?: number; limit?: number };
  const windowOf = ({offset,limit}: SearchWindow) => ({ ...(offset != null && {offset}), ...(limit != null && {limit}) });
  app.get<{ Params: { libraryId: string }; Querystring: SearchWindow & { q: string; mode?: "exact"; superseded?: "0" | "1" } }>("/api/libraries/:libraryId/text-search", {
    preHandler: app.authenticate,
    schema: {
      params,
      querystring: { type: "object", required: ["q"], additionalProperties: false, properties: {
        ...searchWindow, q: { type: "string", minLength: 1, maxLength: TEXT_SEARCH_LIMITS.maxQueryChars }, mode:{const:"exact"}, superseded: { type: "string", enum: ["0", "1"] } } },
    },
  }, (request, reply) => withLibrary(request,reply,id=>service.search(id,request.params.libraryId,request.query.q,request.query.superseded === "1", {exact:request.query.mode === "exact", ...windowOf(request.query)})));

  // A local project can restrict shared search without sending its private project identity.
  app.post<{ Params: { libraryId: string }; Body: SearchWindow & { q: string; mode?: "exact"; resourceIds: string[] } }>("/api/libraries/:libraryId/text-search", {
    preHandler: app.authenticate,
    preValidation: requireJson,
    bodyLimit: 2 * 1024 * 1024,
    schema: { params, body: { type: "object", required: ["q", "resourceIds"], additionalProperties: false, properties: {
      ...searchWindow, q: { type: "string", minLength: 1, maxLength: TEXT_SEARCH_LIMITS.maxQueryChars },
      mode:{const:"exact"}, resourceIds: { type: "array", minItems: 1, maxItems: 10000, items: idSchema },
    } } },
  }, (request, reply) => withLibrary(request, reply, id => service.search(id, request.params.libraryId, request.body.q, false,
    { resourceIds: request.body.resourceIds, exact:request.body.mode === "exact", ...windowOf(request.body) })));

  // Retrieval for a Library question (ADR-059 §8); the ask route reloads these refs itself.
  app.post<{ Params: { libraryId: string }; Body: { question: string } | Omit<SharedPassageRequest,"libraryId"> }>("/api/libraries/:libraryId/passages", {
    preHandler: app.authenticate,
    preValidation: requireJson,
    bodyLimit: 8 * 1024,
    schema: {
      params,
      body: {type:"object",additionalProperties:false,properties:{
        question:{type:"string",minLength:1,maxLength:LIBRARY_PASSAGE_LIMITS.questionChars},query:{type:"string",minLength:1,maxLength:1000},
        offset:{type:"integer",minimum:0,maximum:Number.MAX_SAFE_INTEGER},limit:{type:"integer",minimum:1,maximum:RESEARCH_SEARCH_WINDOW.max},documentId:idSchema,
        source:{type:"object",additionalProperties:false,required:["resourceId","sourceId","artifactId","artifactVersionId"],
          properties:{resourceId:idSchema,sourceId:idSchema,artifactId:idSchema,artifactVersionId:idSchema}}},
        oneOf:[{required:["question"],maxProperties:1},{required:["query","offset","limit"],not:{required:["question"]}}]},
    },
  }, (request, reply) => withLibrary(request,reply,id=>"question" in request.body ? service.passages(id,request.params.libraryId,request.body.question)
    : service.sharedPassageWindow(id,{...request.body,libraryId:request.params.libraryId})));
}
