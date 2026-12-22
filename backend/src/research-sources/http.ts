import { requireJson } from "../platform/http-request.js";
import { handbookJournals, type JournalIssn } from "../directory/crossref-journal-links.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ResearchSourceError } from "./model.js";
import { federatedDefaults } from "./federated-defaults.js";
import type { ResearchSourceAccountCreateInput, ResearchSourceAccountUpdateInput, ResearchSourceCredentialReplaceInput,
  ResearchSourceCredentialRevisionInput, ResearchSourceDefinitionCreateInput, ResearchSourceDefinitionUpdateInput,
  ResearchSourceRevisionInput, ResearchSourceSearchInput, ResearchSourceTestInput } from "./public-contracts.js";
import type { PublicWebSearchInput } from "./public-web.js";
import type { ResearchSourcesService } from "./service.js";

const id = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
const empty = { type: "object", additionalProperties: false, properties: {} } as const;
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 } as const;
const credentialRevision = { ...revision, minimum: 0 } as const;
const revisionBody = { type: "object", additionalProperties: false, required: ["revision"], properties: { revision } } as const;
const label = { type: "string", minLength: 1, maxLength: 80 } as const;
const bodyLimit = 64 * 1024;

function account(request: FastifyRequest): string {
  if (!request.authAccount) throw new ResearchSourceError("not_found");
  return request.authAccount.id;
}
function result(reply: FastifyReply, work: () => unknown): unknown {
  try { return work(); }
  catch (error) { return failure(reply, error); }
}
function failure(reply: FastifyReply, error: unknown): unknown {
  if (!(error instanceof ResearchSourceError)) throw error;
  const status = error.code === "not_found" ? 404 : error.code === "invalid_input" || error.code === "invalid_manifest" ? 400
    : error.code === "vault_unavailable" ? 503 : error.code === "connection_busy" ? 429 : 409;
  return reply.code(status).send({ error: error.code, ...(error.path === undefined ? {} : { path: error.path }) });
}

export async function registerResearchSourcesHttp(app: FastifyInstance, service: ResearchSourcesService): Promise<void> {
  const root = "/api/research-sources";
  app.get(root, { preHandler: app.authenticate, schema: { querystring: empty } },
    (request, reply) => result(reply, () => service.settings(account(request))));
  app.post<{ Body: ResearchSourceDefinitionCreateInput }>(`${root}/definitions`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    // Manifest validation owns all nested shape errors, including their exact RFC 6901 paths.
    schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["manifest"], properties: {
      manifest: {}, templateKey: { enum: ["crossref_works", "openalex_works"] } } } } },
  (request, reply) => result(reply, () => ({ definition: service.createDefinition(account(request), request.body) })));
  app.put<{ Params: { id: string }; Body: ResearchSourceDefinitionUpdateInput }>(`${root}/definitions/:id`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["manifest", "revision"], properties: { manifest: {}, revision } } } },
  (request, reply) => result(reply, () => ({ definition: service.updateDefinition(account(request), request.params.id, request.body) })));
  for (const action of ["archive", "restore"] as const) {
    app.post<{ Params: { id: string }; Body: ResearchSourceRevisionInput }>(`${root}/definitions/:id/${action}`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
      schema: { params, querystring: empty, body: revisionBody } }, (request, reply) => result(reply, () => action === "archive"
      ? service.archiveDefinition(account(request), request.params.id, request.body) : service.restoreDefinition(account(request), request.params.id, request.body)));
  }
  app.get<{ Params: { id: string } }>(`${root}/definitions/:id/export`, { preHandler: app.authenticate, schema: { params, querystring: empty } },
    (request, reply) => result(reply, () => {
      const manifest = service.exportDefinition(account(request), request.params.id);
      return reply.header("content-type", "application/json; charset=utf-8")
        .header("content-disposition", `attachment; filename="research-source-${request.params.id}.json"`).send(manifest);
    }));
  app.post<{ Body: ResearchSourceAccountCreateInput }>(`${root}/accounts`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["definitionId", "label"], properties: { definitionId: id, label } } } },
  (request, reply) => result(reply, () => ({ account: service.createAccount(account(request), request.body) })));
  app.put<{ Params: { id: string }; Body: ResearchSourceAccountUpdateInput }>(`${root}/accounts/:id`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["label", "enabled", "revision"],
      properties: { label, enabled: { type: "boolean" }, revision } } } },
  (request, reply) => result(reply, () => ({ account: service.updateAccount(account(request), request.params.id, request.body) })));
  app.put<{ Params: { id: string }; Body: ResearchSourceCredentialReplaceInput }>(`${root}/accounts/:id/credential`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["secret", "revision", "credentialRevision"],
      properties: { secret: { type: "string", minLength: 1, maxLength: 8192 }, revision, credentialRevision } } } },
  (request, reply) => result(reply, () => ({ account: service.replaceCredential(account(request), request.params.id, request.body) })));
  app.post<{ Params: { id: string }; Body: ResearchSourceCredentialRevisionInput }>(`${root}/accounts/:id/credential/revoke`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["revision", "credentialRevision"],
      properties: { revision, credentialRevision } } } },
  (request, reply) => result(reply, () => ({ account: service.revokeCredential(account(request), request.params.id, request.body) })));
  for (const action of ["archive", "restore"] as const) {
    app.post<{ Params: { id: string }; Body: ResearchSourceRevisionInput }>(`${root}/accounts/:id/${action}`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
      schema: { params, querystring: empty, body: revisionBody } }, (request, reply) => result(reply, () => action === "archive"
      ? service.archiveAccount(account(request), request.params.id, request.body) : service.restoreAccount(account(request), request.params.id, request.body)));
  }
  const search = async (request: FastifyRequest, reply: FastifyReply, work: (accountId: string, signal: AbortSignal) => Promise<unknown>) => {
    const controller = new AbortController(), abort = () => controller.abort();
    const closed = () => { if (!reply.raw.writableEnded) abort(); };
    request.raw.once("aborted", abort); reply.raw.once("close", closed);
    if (request.raw.aborted || reply.raw.destroyed) abort();
    try { return await work(account(request), controller.signal); }
    catch (error) { return failure(reply, error); }
    finally { request.raw.removeListener("aborted", abort); reply.raw.removeListener("close", closed); }
  };
  const query = { type: "string", minLength: 1, maxLength: 300 } as const;
  app.post<{ Body: ResearchSourceSearchInput }>(`${root}/search`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["query"], properties: { query,
      accountIds: { type: "array", maxItems: 8, uniqueItems: true, items: id } } } } },
  (request, reply) => search(request, reply, (accountId, signal) => service.search(accountId, request.body, signal)));
  app.post<{ Params: { id: string }; Body: ResearchSourceTestInput }>(`${root}/accounts/:id/test`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["query"], properties: { query } } } },
  (request, reply) => search(request, reply, (accountId, signal) => service.test(accountId, request.params.id, request.body, signal)));
  app.get(`${root}/catalog`, { preHandler: app.authenticate },
    (request, reply) => result(reply, () => {
      account(request);
      const q = request.query as { region?: string; authModel?: string; query?: string; federated?: string } | undefined;
      const catalog = service.catalog({
        ...(q?.region && ["global", "chinese", "classical_chinese", "public_web"].includes(q.region) ? { region: q.region as "global" | "chinese" | "classical_chinese" | "public_web" } : {}),
        ...(q?.authModel ? { authModel: q.authModel } : {}),
        ...(q?.query ? { query: q.query } : {}),
      });
      if (q?.federated !== "1") return { catalog };
      // Keep the default submission bounded. Choosing a different database only needs its identity.
      const choices = catalog.filter(entry => entry.provenanceTier === "academic_database")
        .map(({ key, name, nativeName }) => ({ key, name, nativeName }));
      return { catalog: federatedDefaults(catalog), choices };
    }));
  app.post<{ Params: { key: string } }>(`${root}/catalog/:key/activate`, { preHandler: app.authenticate,
    schema: { params: { type: "object", additionalProperties: false, required: ["key"], properties: { key: id } }, querystring: empty } },
  (request, reply) => result(reply, () => service.activateCatalogEntry(account(request), request.params.key)));
  app.post<{ Body: { query: string; journalIssn?: JournalIssn; cbetaSearchMode?: "catalog" | "fulltext"; databaseKeys?: string[]; includeConfiguredSources?: boolean; includePublicWeb?: boolean; maxResultsPerSource?: number } }>(
    `${root}/federated-search`,
    { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
      schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["query"], properties: {
        query,
        databaseKeys: { type: "array", minItems: 1, maxItems: 8, uniqueItems: true, items: id },
        journalIssn: { type:"string", enum:Object.values(handbookJournals) },
        cbetaSearchMode: { type: "string", enum: ["catalog", "fulltext"] },
        includeConfiguredSources: { type: "boolean" },
        includePublicWeb: { type: "boolean" },
        maxResultsPerSource: { type: "integer", minimum: 1, maximum: 20 },
      } } } },
    (request, reply) => search(request, reply, (accountId, signal) => service.federatedSearch(accountId, request.body, signal)),
  );
  app.post<{ Body: { url: string; startCharacter?: number; maxCharacters?: number; expectedTextSha256?: string } }>(
    `${root}/web/read`,
    { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
      schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["url"], properties: {
        url: { type: "string", minLength: 10, maxLength: 2048 },
        startCharacter: { type: "integer", minimum: 0, maximum: 10_000_000 },
        maxCharacters: { type: "integer", minimum: 1, maximum: 1_000_000 },
        expectedTextSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
      } } } },
    (request, reply) => search(request, reply, (accountId, signal) => service.readPublicWebpage(accountId, request.body, signal)),
  );
  app.post<{ Body: PublicWebSearchInput }>(
    `${root}/public-web/search`,
    { preHandler: app.authenticate, preValidation: requireJson, bodyLimit,
      schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["query"], properties: {
        query,
        maxResults: { type: "integer", minimum: 1, maximum: 10 },
        language: { type: "string", enum: ["zh", "en", "auto"] },
        provider: { type: "string", enum: ["auto", "wikimedia", "duckduckgo", "searxng", "brave", "tavily", "serper"] },
        includeWikisource: { type: "boolean" },
        includeInstantAnswer: { type: "boolean" },
      } } } },
    (request, reply) => search(request, reply, (accountId, signal) => service.searchPublicWeb(accountId, request.body, signal)),
  );
}
