import type { OcrContributions, Decision, Listing, Submission, Policy, ReviewResult, ReviewBinding } from "./contributions.js";
import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LOCAL_OCR_ROOT, OCR_REVIEW_CHECKS } from "@academiccloud/compute-contracts";

import { DESKTOP_RETENTION_LIMITS, type DesktopOcrRetention, type DesktopRetentionInput, type DesktopRetentionPage } from "./desktop-retention.js";
import { LocalOcrError } from "./model.js";

const path = LOCAL_OCR_ROOT + "/retention";
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", additionalProperties: false, properties, required });
const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" };
const params = object({ id }, ["id"]);
const physicalPage = { type: "integer", minimum: 1, maximum: 1_000_000 };
const resource = { resourceId: id, sourceId: id };
const empty = object({});
const rate = (max: number) => ({ rateLimit: { max, timeWindow: "1 minute" } });
const pageArray = (items: unknown) => ({ type: "array", minItems: 1, maxItems: DESKTOP_RETENTION_LIMITS.pagesPerRequest, items });
type SourceQuery = { resourceId: string; sourceId: string };
const principal = (request: FastifyRequest) => request.authAccount!.id;
const status = { not_found: 404, invalid_request: 400, consent_required: 400, limit_exceeded: 429 } as const;

async function response(reply: FastifyReply, work: () => unknown) {
  reply.header("cache-control", "private, no-store");
  try { return await work(); }
  catch (error) {
    if (!(error instanceof LocalOcrError)) throw error;
    return reply.code(status[error.code as keyof typeof status] ?? 409).send({ error: error.code });
  }
}

export async function registerDesktopRetentionHttp(app: FastifyInstance, service: DesktopOcrRetention) {
  app.post<{ Body: DesktopRetentionInput }>(path + "/requests", {
    preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 4096, config: rate(20),
    schema: { body: object({ ...resource, clientRequestId: id,
      engineVersion: { type: "string", pattern: "^[0-9]+(?:\\.[0-9]+){2,3}$", maxLength: 32 },
      language: { type: "string", pattern: "^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,5}$", maxLength: 48 },
      physicalPages: { ...pageArray(physicalPage), uniqueItems: true }, consent: { const: true },
      engine: { type: "string", maxLength: 64 }, correctedPages: { ...pageArray(physicalPage), minItems: 0, uniqueItems: true },
    }, ["resourceId", "sourceId", "clientRequestId", "engineVersion", "language", "physicalPages", "consent"]) },
  }, (request, reply) => response(reply, () => service.submit(principal(request), request.body)));

  app.get<{ Querystring: SourceQuery & { after?: string } }>(path + "/requests", {
    preHandler: app.authenticate, schema: { querystring: object({ ...resource, after: id }, ["resourceId", "sourceId"]) },
  }, (request, reply) => response(reply, () => service.listOwn(principal(request), request.query.resourceId, request.query.sourceId, request.query.after ?? "")));

  app.get<{ Params: { id: string } }>(path + "/requests/:id", {
    preHandler: app.authenticate, schema: { params, querystring: empty },
  }, (request, reply) => response(reply, () => service.own(principal(request), request.params.id)));

  app.post<{ Params: { id: string } }>(path + "/requests/:id/withdraw", {
    preHandler: app.authenticate, preValidation: requireJson, config: rate(20), schema: { params, body: empty },
  }, (request, reply) => response(reply, () => service.withdraw(principal(request), request.params.id)));

  app.post<{ Params: { id: string }; Body: { consent: true } }>(path + "/requests/:id/confirm", {
    preHandler: app.authenticate, preValidation: requireJson, config: rate(20),
    schema: { params, body: object({ consent: { const: true } }, ["consent"]) },
  }, (request, reply) => response(reply, () => service.confirm(principal(request), request.params.id, request.body.consent)));

  app.post<{ Params: { id: string }; Body: { pages: DesktopRetentionPage[] } }>(path + "/requests/:id/upload", {
    // Refuse unauthorised/expired uploads before the JSON body is decoded. Commit rechecks the same authority.
    onRequest: [app.authenticate, async (request, reply) => {
      await response(reply, () => {
        const plan = service.own(principal(request), request.params.id);
        if (plan.state !== "approved" && plan.state !== "stored") throw new LocalOcrError("concurrent_change");
      });
    }],
    preValidation: requireJson, bodyLimit: 768 * 1024, config: rate(8),
    schema: { params, body: object({ pages: pageArray(object({ physicalPage,
      text: { type: "string", minLength: 1, maxLength: DESKTOP_RETENTION_LIMITS.pageChars }, truncated: { type: "boolean" },
    }, ["physicalPage", "text", "truncated"])) }, ["pages"]) },
  }, (request, reply) => response(reply, () => service.upload(principal(request), request.params.id, request.body.pages)));

  app.get<{ Querystring: SourceQuery & { physicalPage: number } }>(path + "/page", {
    preHandler: app.authenticate, schema: { querystring: object({ ...resource, physicalPage }, ["resourceId", "sourceId", "physicalPage"]) },
  }, (request, reply) => response(reply, () => ({ result: service.readPage(principal(request), request.query.resourceId, request.query.sourceId, request.query.physicalPage) })));
}

export async function registerOcrContributions(app:FastifyInstance, service:OcrContributions) {
  const root=LOCAL_OCR_ROOT+"/contributions";
  app.post<{Body:Submission}>(root, {preHandler:app.authenticate, preValidation:requireJson, config:rate(20), bodyLimit:1_300_000,
    schema:{body:object({...resource,physicalPage,clientRequestId:id,text:{type:"string",minLength:1,maxLength:200000},consent:{const:true}},
      ["resourceId","sourceId","physicalPage","clientRequestId","text","consent"])}},
    (req,reply)=>response(reply,()=>service.submit(principal(req),req.body)));
  app.get<{Querystring:Listing}>(root,{preHandler:app.authenticate,
    schema:{querystring:object({...resource,physicalPage,view:{enum:["mine","history","review","pending"]},after:id},["view"])}},
    (req,reply)=>response(reply,()=>service.list(principal(req),req.query)));
  const policy = {enabled:{type:"boolean"},autoApprove:{type:"boolean"},profileId:{type:"string",maxLength:128},modelId:{type:"string",maxLength:256},
    revision:{type:"integer",minimum:0},maxCalls:{type:'integer',minimum:1,maximum:10000},budgetMicros:{type:'integer',minimum:0,maximum:1000000000},maxChanges:{type:"integer",minimum:1,maximum:10}};
  const digest={type:"string",pattern:"^[a-f0-9]{64}$"};
  const binding={sourceId:id,physicalPage,digest,imageDigest:digest,revision:policy.revision};
  app.get<{Params:{id:string}}>(root+"/:id/delegation",{preHandler:app.authenticate,schema:{params}},
    (req,reply)=>response(reply,()=>service.policy(principal(req),req.params.id)));
  app.post<{Params:{id:string};Body:Policy}>(root+"/:id/delegation",{preHandler:app.authenticate,preValidation:requireJson,
    bodyLimit:2048,config:rate(20),schema:{params,body:object(policy,Object.keys(policy))}},
    (req,reply)=>response(reply,()=>service.policy(principal(req),req.params.id,req.body)));
  app.post<{Params:{id:string};Body:ReviewBinding}>(root+"/:id/review-input",{preHandler:app.authenticate,preValidation:requireJson,
    bodyLimit:2048,config:rate(60),schema:{params,body:object({...binding,reviewId:id},Object.keys(binding))}},
    (req,reply)=>response(reply,()=>service.reviewInput(principal(req),req.params.id,req.body)));
  const review={...binding,reviewId:id,model:{type:"string",minLength:1,maxLength:256},profileId:id,reason:{type:"string",minLength:1,maxLength:400},
    risks:{type:"array",maxItems:10,items:{type:"string",maxLength:64}},verdict:{enum:["match","mismatch","uncertain"]},
    originalDigest:digest};
  app.post<{Params:{id:string};Body:ReviewResult}>(root+"/:id/review-result",{preHandler:app.authenticate,preValidation:requireJson,
    bodyLimit:8192,config:rate(20),schema:{params,body:object({...review,verified:{type:"array",maxItems:OCR_REVIEW_CHECKS.length,uniqueItems:true,items:{enum:OCR_REVIEW_CHECKS}}},Object.keys(review))}},
    (req,reply)=>response(reply,()=>service.review(principal(req),req.params.id,req.body)));
  app.post<{Params:{id:string};Body:Decision}>(root+"/:id/decision",{preHandler:app.authenticate,preValidation:requireJson,config:rate(40),
    schema:{params,body:object({sourceId:id,physicalPage,digest:{type:"string",pattern:"^[a-f0-9]{64}$"},compared:{type:"boolean"},
      expectedCurrent:{anyOf:[id,{type:"null"}]},decision:{enum:["approve","reject","revoke","withdraw","restore"]}},["sourceId","physicalPage","digest","compared","decision"])}},
    (req,reply)=>response(reply,()=>service.decide(principal(req),req.params.id,req.body)));
}
