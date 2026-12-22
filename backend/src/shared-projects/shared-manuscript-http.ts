import { authoredReviewSchema } from "../manuscripts/review-authorship.js";
import type { Json } from "../research-agent/contracts.js";
import { readSharedReview } from "./review-view.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DirectManuscriptInvite, SharedManuscriptSave, SharedManuscriptsService } from "./shared-manuscripts.js";

const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" };
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, properties, required });
const msDocument = { type: "object", additionalProperties: true };
const title = { type: "string", minLength: 1, maxLength: 300 };
const snapshot = object({ title, document: msDocument, authoredReview: authoredReviewSchema },["title","document"]);
const bodyLimit = 9 * 1024 * 1024;

type Authorized = (request: FastifyRequest, reply: FastifyReply, work: (actor: string) => unknown) => unknown;
type EditionParams = { id?: string; edition: string };
const offset={type:"integer",minimum:0,maximum:8388608};
const cellId={type:"string",minLength:1,maxLength:256};
const anchor=object({start:offset,end:offset,endBlockId:{type:"string",minLength:1,maxLength:128},
  item:offset,row:offset,column:offset,cellId,endRow:offset,endColumn:offset,endCellId:cellId},["start","end"]);
// Early workstations display every non-insertion Word revision as deleted text.
function supportsMoveChanges(req:FastifyRequest) {
  return (req.query as {moveChanges?:string}).moveChanges==="1";
}
function supportsFormatChanges(req:FastifyRequest) {
  return (req.query as {formatChanges?:string}).formatChanges==="1";
}
type SuggestionDecision = "open" | "accepted" | "rejected" | "withdrawn";

export function registerSharedManuscriptHttp(app: FastifyInstance, service: SharedManuscriptsService, authorize: Authorized) {
  const project = "/api/shared-projects/:id/manuscripts";
  const direct = "/api/shared-manuscripts";
  const owned = `${direct}/owned/:manuscript`;
  const preHandler = app.authenticate;
  const ownerParams = object({ manuscript: id });

  // Validate the original payload before any schema coercion or stripping.
  for (const endpoint of ["check","apply","receipt"] as const) {
    app.post<{Body:Json}>(direct+"/review/"+endpoint,{preHandler,bodyLimit:128*1024},
      (req,res)=>authorize(req,res,actor=>service.reviewOperation(actor,endpoint,req.body)));
  }

  // The workstation Core has no local replica of membership or shared editions.
  // Project one authorized page, without transferring the full manuscript or figures.
  app.post<{Body:Record<string,unknown>}>(direct+"/review/page",{
    preHandler, schema:{body:object({sharedId:id,editionId:id,after:id,startBlock:offset,startReview:offset,startWordReview:offset},[])},
  },(req,res)=>authorize(req,res,actor=>readSharedReview(service,actor,req.body)));

  app.get<{ Params: { id: string } }>(project, { preHandler, schema: { params: object({ id }) } },
    (req, res) => authorize(req, res, actor => ({ editions: service.listEditions(actor, req.params.id) })));
  app.post<{ Params: { id: string }; Body: { sourceManuscriptId: string; title?: string; snapshot?: DirectManuscriptInvite["snapshot"]; requestId?: string } }>(project, {
    preHandler, bodyLimit, schema: { params: object({ id }), body: object({ sourceManuscriptId: id, title, requestId: id, snapshot }, ["sourceManuscriptId"]) },
  }, (req, res) => authorize(req, res, actor => ({ edition: service.publishEdition(actor, req.params.id, req.body) })));

  app.get<{ Querystring: { after?: string } }>(direct, { preHandler, schema: { querystring: object({ after: id }, []) } },
    (req, res) => authorize(req, res, actor => service.listDirectManuscripts(actor, req.query.after ?? "")));
  app.get<{ Params: { manuscript: string } }>(owned, { preHandler, schema: { params: ownerParams } },
    (req, res) => authorize(req, res, actor => service.directManuscriptAccess(actor, req.params.manuscript)));
  app.post<{ Params: { manuscript: string }; Body: DirectManuscriptInvite }>(`${owned}/invite`, {
    preHandler, bodyLimit, schema: { params: ownerParams, body: object({
      recipient: { type: "string", minLength: 1, maxLength: 254, pattern: "^\\S+$" },
      requestId: id, previousGrant: id, editionId: id,
      permission: { type: "string", enum: ["view", "comment", "edit"] },
      snapshot,
    }, ["recipient", "permission", "requestId"]) },
  }, (req, res) => authorize(req, res, actor => service.inviteDirect(actor, req.params.manuscript, req.body)));
  app.post<{ Params: { manuscript: string; member: string } }>(`${owned}/members/:member/revoke`, {
    preHandler, schema: { params: object({ manuscript: id, member: id }), body: object({}) },
  }, (req, res) => authorize(req, res, actor => service.revokeDirectMember(actor, req.params.manuscript, req.params.member)));

  for (const root of [project, direct]) {
    const edition = `${root}/:edition`;
    const params = root === project ? object({ id, edition: id }) : object({ edition: id });
    const suggestionParams = root === project ? object({ id, edition: id, suggestion: id }) : object({ edition: id, suggestion: id });

    app.get<{ Params: EditionParams }>(`${edition}/access`, { preHandler, schema: { params } },
      (req, res) => authorize(req, res, actor => service.editionAccess(actor, req.params.id ?? null, req.params.edition)));
    app.get<{ Params: EditionParams }>(edition, { preHandler, schema: { params } },
      (req, res) => authorize(req, res, actor => ({ edition: service.getEdition(actor, req.params.id ?? null, req.params.edition) })));
    app.post<{ Params: EditionParams; Body: SharedManuscriptSave }>(
      `${edition}/save`, { preHandler, bodyLimit, schema: { params, body: object({
        expectedRevision: revision, accessScope:id, title, document: msDocument, summary: { type: "string", maxLength: 500 },
        changes: { type: "array", minItems: 1, items: msDocument },
      }, ["expectedRevision"]) } },
      (req, res) => authorize(req, res, actor => service.saveRevision(actor, req.params.id ?? null, req.params.edition, req.body)));
    app.get<{ Params: EditionParams }>(`${edition}/revisions`, { preHandler, schema: { params } },
      (req, res) => authorize(req, res, actor => ({ revisions: service.listRevisions(actor, req.params.id ?? null, req.params.edition) })));
    app.get<{ Params: EditionParams; Querystring: { from: number; to: number } }>(`${edition}/diff`, {
      preHandler, schema: { params, querystring: object({ from: revision, to: revision }) },
    }, (req, res) => authorize(req, res, actor => service.diffRevisions(actor, req.params.id ?? null, req.params.edition, req.query.from, req.query.to)));
    app.post<{ Params: EditionParams; Body: { targetRevision: number; expectedRevision: number; accessScope?:string } }>(`${edition}/restore`, {
      preHandler, schema: { params, body: object({ targetRevision: revision, expectedRevision: revision, accessScope:id },["targetRevision","expectedRevision"]) },
    }, (req, res) => authorize(req, res, actor => ({ edition: service.restoreRevision(actor, req.params.id ?? null, req.params.edition, req.body) })));
    app.get<{ Params: EditionParams }>(`${edition}/contributions`, { preHandler, schema: { params } },
      (req, res) => authorize(req, res, actor => ({ contributions: service.contributionLedger(actor, req.params.id ?? null, req.params.edition) })));
    app.post<{ Params:EditionParams; Body:{accessScope:string;expectedRevision:number} }>(`${edition}/review-copy`, {
      preHandler,schema:{params,body:object({accessScope:id,expectedRevision:revision})},
    },(req,res)=>authorize(req,res,actor=>service.reviewCopy(actor,req.params.id??null,req.params.edition,req.body,supportsFormatChanges(req),supportsMoveChanges(req))));
    app.get<{ Params: EditionParams }>(`${edition}/suggestions`, { preHandler, schema: { params } },
      (req, res) => authorize(req, res, actor => {
        const all=service.listReviewThreads(actor,req.params.id ?? null,req.params.edition);
        const formats=supportsFormatChanges(req), moves=supportsMoveChanges(req);
        const unsupportedFormatChanges=formats ? 0 : all.filter(row=>row.kind==="format").length;
        const unsupportedMoveChanges=moves ? 0 : all.filter(row=>row.kind==="move").length;
        const suggestions=all.filter(row=>(formats || row.kind!=="format") && (moves || row.kind!=="move"));
        return {suggestions,...(unsupportedFormatChanges && {unsupportedFormatChanges}),...(unsupportedMoveChanges && {unsupportedMoveChanges})};
      }));
    app.post<{ Params: EditionParams; Body: Parameters<SharedManuscriptsService["addSuggestion"]>[3] }>(
      `${edition}/suggestions`, { preHandler, schema: { params, body: object({
        expectedRevision: revision, anchor, parentId:id, accessScope:id, blockId: { type: "string", minLength: 1, maxLength: 128 }, kind: { type: "string", enum: ["comment", "replace", "insert", "delete"] },
        quoteText: { type: "string", maxLength: 4000 }, proposedText: { type: "string", maxLength: 8000 }, rationale: { type: "string", maxLength: 2000 },
      }, ["blockId", "kind"]) } },
      (req, res) => authorize(req, res, actor => ({ suggestion: service.addSuggestion(actor, req.params.id ?? null, req.params.edition, req.body) })));
    app.post<{ Params: EditionParams & { suggestion: string }; Body: { decision: SuggestionDecision; accessScope?:string; expectedRevision?:number } }>(
      `${edition}/suggestions/:suggestion/resolve`, { preHandler, schema: { params: suggestionParams,
        body: object({ accessScope:id, expectedRevision:revision, decision: { type: "string", enum: ["accepted", "rejected", "withdrawn","open"] } },["decision"]),
      } }, (req, res) => authorize(req, res, actor => service.resolveSuggestion(actor, req.params.id ?? null, req.params.edition, req.params.suggestion, req.body.decision,"member",req.body.accessScope,req.body.expectedRevision,supportsFormatChanges(req),supportsMoveChanges(req))));
    app.post<{ Params: EditionParams }>(`${edition}/revoke`, { preHandler, schema: { params } },
      (req, res) => authorize(req, res, actor => { service.revokeEdition(actor, req.params.id ?? null, req.params.edition); return { ok: true }; }));
  }
}
