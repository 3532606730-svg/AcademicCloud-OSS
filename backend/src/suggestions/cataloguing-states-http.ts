import type { FastifyInstance } from "fastify";
import { SuggestionError, type readCataloguingStates } from "./cataloguing-states.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";

type ReadStates = (actor: AuthenticatedAccount, libraryId: string, ids: string[], view?: "activity") => ReturnType<typeof readCataloguingStates>;

/** Shared catalogue status has no dispatch, provider or mutation routes. */
export async function registerCataloguingStatesHttp(app: FastifyInstance, read: ReadStates) {
  app.get<{Params:{libraryId:string};Querystring:{fileIds:string;view?:"activity"}}>("/api/libraries/:libraryId/metadata/suggestion-states", {
    preHandler: app.authenticate,
    schema: {
      params: {type:"object",required:["libraryId"],properties:{libraryId:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}},
      querystring: {type:"object",additionalProperties:false,required:["fileIds"],properties:{view:{type:"string",enum:["activity"]},fileIds:{type:"string",minLength:1,maxLength:13_000}}},
    },
  }, (request,reply) => {
    if (!request.authAccount) return reply.code(404).send({error:"not_found"});
    try { return {states:read(request.authAccount,request.params.libraryId,request.query.fileIds.split(","),request.query.view)}; }
    catch (error) {
      if (!(error instanceof SuggestionError)) throw error;
      return reply.code(error.code === "invalid_input" ? 400 : 404).send({error:error.code});
    }
  });
}
