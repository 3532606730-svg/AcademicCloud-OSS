import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { ManuscriptCitationStyle } from "../contracts/manuscripts.js";
import type { ManuscriptsService } from "./manuscripts-service.js";
import type { CreateEvidenceInput, ResearchProjectsService } from "./projects-service.js";
import { exportSourcesToBibTex, exportSourcesToRis } from "../bibliography/export-files.js";
import { authoredReviewSchema } from "./review-authorship.js";
import { ManuscriptError } from "./validation.js";

const ID_PATTERN = "^[A-Za-z0-9_-]{1,128}$";
const idSchema = { type: "string", pattern: ID_PATTERN } as const;
const revisionSchema = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 } as const;

function actorOf(request: FastifyRequest): AuthenticatedAccount {
  if (!request.authAccount) throw new Error("manuscript routes require authentication");
  return request.authAccount;
}

function handle<T>(reply: FastifyReply, work: () => T) {
  try {
    return work();
  } catch (error: unknown) {
    if (!(error instanceof ManuscriptError)) throw error;
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "conflict"
          ? 409
          : error.code === "payload_too_large"
            ? 413
            : 400;
    return reply.code(status).send({ error: error.code, message: error.message });
  }
}

export async function registerManuscriptsHttp(
  app: FastifyInstance,
  projects: ResearchProjectsService,
  manuscripts: ManuscriptsService,
): Promise<void> {
  // --- Research Projects ---
  app.get<{ Querystring: { includeArchived?: boolean } }>(
    "/api/projects",
    {
      preHandler: app.authenticate,
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { includeArchived: { type: "boolean" } },
        },
      },
    },
    (req, reply) => handle(reply, () => ({ projects: projects.listProjects(actorOf(req), req.query.includeArchived === true) })),
  );

  app.get<{ Querystring: { expectedAccountId: string } }>("/api/projects/evidence-destinations", {
    preHandler: app.authenticate,
    schema: { querystring: { type: "object", additionalProperties: false, required: ["expectedAccountId"],
      properties: { expectedAccountId: idSchema } } },
  }, (req, reply) => handle(reply, () => ({ projects: projects.evidenceDestinations(actorOf(req), req.query.expectedAccountId) })));

  app.post<{ Body: { title: string; description?: string; researchQuestion?: string } }>(
    "/api/projects",
    {
      preHandler: app.authenticate,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["title"],
          properties: {
            title: { type: "string", minLength: 1, maxLength: 240 },
            description: { type: "string", maxLength: 4000 },
            researchQuestion: { type: "string", maxLength: 4000 },
          },
        },
      },
    },
    (req, reply) => handle(reply, () => reply.code(201).send({ project: projects.createProject(actorOf(req), req.body) })),
  );

  app.get<{ Params: { id: string } }>(
    "/api/projects/:id",
    {
      preHandler: app.authenticate,
      schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } } },
    },
    (req, reply) =>
      handle(reply, () => {
        const actor = actorOf(req);
        const project = projects.getProject(actor, req.params.id);
        const sources = projects.listSources(actor, req.params.id);
        const evidence = projects.listEvidence(actor, req.params.id);
        const items = manuscripts.listManuscripts(actor, { projectId: req.params.id });
        return { project, sources, evidence, manuscripts: items };
      }),
  );

  app.patch<{
    Params: { id: string };
    Body: {
      title?: string;
      description?: string;
      researchQuestion?: string;
      status?: string;
      archived?: boolean;
      revision: number;
    };
  }>(
    "/api/projects/:id",
    {
      preHandler: app.authenticate,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["revision"],
          properties: {
            title: { type: "string", minLength: 1, maxLength: 240 },
            description: { type: "string", maxLength: 4000 },
            researchQuestion: { type: "string", maxLength: 4000 },
            status: { enum: ["active", "drafting", "completed", "archived"] },
            archived: { type: "boolean" },
            revision: revisionSchema,
          },
        },
      },
    },
    (req, reply) => handle(reply, () => ({ project: projects.updateProject(actorOf(req), req.params.id, req.body) })),
  );

  // --- Project Sources (Library holdings + Fileless bibliography) ---
  app.get<{ Params: { id: string }; Querystring: { exportFormat?: "bibtex" | "ris" } }>(
    "/api/projects/:id/sources",
    {
      preHandler: app.authenticate,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        querystring: { type: "object", properties: { exportFormat: { enum: ["bibtex", "ris"] } } },
      },
    },
    (req, reply) => handle(reply, () => {
      const actor = actorOf(req);
      const sources = projects.listSources(actor, req.params.id);
      const format = req.query.exportFormat;
      if (!format) return { sources };
      return {
        title: projects.getProject(actor, req.params.id).title,
        count: sources.length,
        text: format === "bibtex" ? exportSourcesToBibTex(sources) : exportSourcesToRis(sources),
      };
    }),
  );

  app.post<{
    Params: { id: string };
    Body: {
      kind: "library_holding" | "fileless_bibliography";
      libraryId?: string;
      fileId?: string;
      expectedSourceId?: string;
      bibliography?: Record<string, unknown>;
      note?: string;
    };
  }>(
    "/api/projects/:id/sources",
    {
      preHandler: app.authenticate,
      bodyLimit: 128 * 1024,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["kind"],
          properties: {
            kind: { enum: ["library_holding", "fileless_bibliography"] },
            libraryId: idSchema,
            fileId: idSchema,
            expectedSourceId: idSchema,
            bibliography: { type: "object" },
            note: { type: "string", maxLength: 8000 },
          },
        },
      },
    },
    (req, reply) =>
      handle(reply, () => {
        const actor = actorOf(req);
        if (req.body.kind === "library_holding") {
          if (!req.body.libraryId || !req.body.fileId) {
            throw new ManuscriptError("invalid_input", "libraryId and fileId are required");
          }
          return reply.code(201).send({
            source: projects.addLibrarySource(actor, req.params.id, {
              libraryId: req.body.libraryId,
              fileId: req.body.fileId,
              note: req.body.note,
              reuse: !req.body.note,
              ...(req.body.expectedSourceId && { expectedSourceId: req.body.expectedSourceId }),
            }),
          });
        }
        return reply.code(201).send({
          source: projects.addFilelessSource(actor, req.params.id, {
            bibliography: req.body.bibliography,
            note: req.body.note,
          }),
        });
      }),
  );

  app.delete<{ Params: { id: string; sourceId: string } }>(
    "/api/projects/:id/sources/:sourceId",
    {
      preHandler: app.authenticate,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["id", "sourceId"],
          properties: { id: idSchema, sourceId: idSchema },
        },
      },
    },
    (req, reply) => handle(reply, () => projects.archiveSource(actorOf(req), req.params.id, req.params.sourceId)),
  );

  // --- Evidence Cards ---
  app.get<{Params:{id:string;card:string}}>("/api/projects/:id/evidence/:card/quotation",{
    preHandler:app.authenticate,schema:{params:{type:"object",additionalProperties:false,required:["id","card"],properties:{id:idSchema,card:idSchema}}}},
    (req,reply)=>handle(reply.header("cache-control","private, no-store"),()=>projects.selectedQuotation(actorOf(req),req.params.id,req.params.card)));
  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/evidence",
    {
      preHandler: app.authenticate,
      schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } } },
    },
    (req, reply) => handle(reply, () => ({ evidence: projects.listEvidence(actorOf(req), req.params.id) })),
  );

  app.post<{
    Params: { id: string };
    Body: CreateEvidenceInput;
  }>(
    "/api/projects/:id/evidence",
    {
      preHandler: app.authenticate,
      bodyLimit: 256 * 1024,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            projectSourceId: { type: ["string", "null"], maxLength: 128 },
            libraryId: { type: ["string", "null"], maxLength: 128 },
            fileId: { type: ["string", "null"], maxLength: 128 },
            sourceId: { type: ["string", "null"], maxLength: 128 },
            physicalPage: { type: ["integer", "null"], minimum: 1, maximum: 1_000_000 },
            locator: { type: ["string", "null"], maxLength: 200 },
            evidenceKind: { enum: ["primary_quote", "translation", "secondary_argument", "data_point", "note"] },
            originalText: { type: "string", maxLength: 40_000 },
            translationText: { type: "string", maxLength: 40_000 },
            analysisNote: { type: "string", maxLength: 40_000 },
            readerCapture: { type: "object", additionalProperties: false, required: ["expectedAccountId"], properties: {
              expectedAccountId: idSchema, requestId: { type: "string", pattern: "^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$" },
            } },
          },
        },
      },
    },
    (req, reply) =>
      handle(reply, () => reply.code(201).send({ evidence: projects.createEvidence(actorOf(req), req.params.id, req.body) })),
  );

  app.patch<{
    Params: { id: string };
    Body: {
      evidenceKind?: string;
      physicalPage?: number | null;
      locator?: string | null;
      originalText?: string;
      translationText?: string;
      analysisNote?: string;
      archived?: boolean;
      revision: number;
    };
  }>(
    "/api/evidence/:id",
    {
      preHandler: app.authenticate,
      bodyLimit: 256 * 1024,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["revision"],
          properties: {
            evidenceKind: { enum: ["primary_quote", "translation", "secondary_argument", "data_point", "note"] },
            physicalPage: { type: ["integer", "null"], minimum: 1, maximum: 1_000_000 },
            locator: { type: ["string", "null"], maxLength: 200 },
            originalText: { type: "string", maxLength: 40_000 },
            translationText: { type: "string", maxLength: 40_000 },
            analysisNote: { type: "string", maxLength: 40_000 },
            archived: { type: "boolean" },
            revision: revisionSchema,
          },
        },
      },
    },
    (req, reply) => handle(reply, () => ({ evidence: projects.updateEvidence(actorOf(req), req.params.id, req.body) })),
  );

  // --- Manuscripts ---
  app.get<{ Querystring: { projectId?: string; includeArchived?: boolean } }>(
    "/api/manuscripts",
    {
      preHandler: app.authenticate,
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            projectId: idSchema,
            includeArchived: { type: "boolean" },
          },
        },
      },
    },
    (req, reply) =>
      handle(reply, () => ({
        manuscripts: manuscripts.listManuscripts(actorOf(req), {
          ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
          includeArchived: req.query.includeArchived === true,
        }),
      })),
  );

  app.post<{
    Params: { id: string };
    Body: {
      title: string;
      manuscriptType?: string;
      citationStyle?: string;
      content?: unknown;
      changeSummary?: string;
      offlineCopy?: { sourceId: string; expectedAccountId: string; requestId: string };
    };
  }>(
    "/api/projects/:id/manuscripts",
    {
      preHandler: app.authenticate,
      bodyLimit: 9 * 1024 * 1024,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["title"],
          properties: {
            title: { type: "string", minLength: 1, maxLength: 240 },
            manuscriptType: { enum: ["article", "chapter", "report", "abstract", "outline", "notes"] },
            citationStyle: { enum: ["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"] },
            content: { type: "object" },
            changeSummary: { type: "string", maxLength: 500 },
            offlineCopy: {
              type: "object", additionalProperties: false, required: ["sourceId", "expectedAccountId", "requestId"],
              properties: { sourceId: idSchema, expectedAccountId: idSchema, requestId: idSchema },
            },
          },
        },
      },
    },
    (req, reply) =>
      handle(reply, () =>
        reply.code(201).send({ manuscript: manuscripts.createManuscript(actorOf(req), req.params.id, req.body) }),
      ),
  );

  app.post<{
    Params: { id: string };
    Body: {
      docxBase64: string;
      fallbackTitle?: string;
      title?: string;
      manuscriptType?: string;
      citationStyle?: string;
    };
  }>(
    "/api/projects/:id/manuscripts/import-docx",
    {
      preHandler: app.authenticate,
      bodyLimit: 24 * 1024 * 1024,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["docxBase64"],
          properties: {
            docxBase64: { type: "string", minLength: 4 },
            fallbackTitle: { type: "string", maxLength: 240 },
            title: { type: "string", maxLength: 240 },
            manuscriptType: { enum: ["article", "chapter", "report", "abstract", "outline", "notes"] },
            citationStyle: { enum: ["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"] },
          },
        },
      },
    },
    (req, reply) =>
      handle(reply, () => {
        const bytes = Buffer.from(req.body.docxBase64, "base64");
        if (bytes.length === 0 || bytes.length > 16 * 1024 * 1024) {
          throw new ManuscriptError("payload_too_large", "docx payload must be between 1 byte and 16 MiB");
        }
        const imported = manuscripts.importDocx(actorOf(req), req.params.id, {
          docxBytes: bytes,
          ...(req.body.fallbackTitle !== undefined ? { fallbackTitle:req.body.fallbackTitle } : {}),
          ...(req.body.title !== undefined ? { title: req.body.title } : {}),
          ...(req.body.manuscriptType !== undefined ? { manuscriptType: req.body.manuscriptType } : {}),
          ...(req.body.citationStyle !== undefined ? { citationStyle: req.body.citationStyle } : {}),
        });
        return reply.code(201).send(imported);
      }),
  );

  app.get<{ Params: { id: string } }>(
    "/api/manuscripts/:id",
    {
      preHandler: app.authenticate,
      schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } } },
    },
    (req, reply) => handle(reply, () => ({ manuscript: manuscripts.getManuscript(actorOf(req), req.params.id) })),
  );

  app.patch<{
    Params: { id: string };
    Body: {
      title?: string;
      manuscriptType?: string;
      citationStyle?: string;
      content?: unknown;
      archived?: boolean;
      changeSummary?: string;
      createRevisionSnapshot?: boolean;
      expectedAccountId?: string;
      authoredReview?: unknown;
      revision: number;
    };
  }>(
    "/api/manuscripts/:id",
    {
      preHandler: app.authenticate,
      bodyLimit: 9 * 1024 * 1024,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["revision"],
          properties: {
            title: { type: "string", minLength: 1, maxLength: 240 },
            manuscriptType: { enum: ["article", "chapter", "report", "abstract", "outline", "notes"] },
            citationStyle: { enum: ["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"] },
            content: { type: "object" },
            archived: { type: "boolean" },
            changeSummary: { type: "string", maxLength: 500 },
            createRevisionSnapshot: { type: "boolean" },
            expectedAccountId: idSchema,
            authoredReview: authoredReviewSchema,
            revision: revisionSchema,
          },
        },
      },
    },
    (req, reply) => handle(reply, () => ({ manuscript: manuscripts.updateManuscript(actorOf(req), req.params.id, { ...req.body, syncedAuthoredReview: undefined }) })),
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: number } }>(
    "/api/manuscripts/:id/revisions",
    {
      preHandler: app.authenticate,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { limit: { type: "integer", minimum: 1, maximum: 200 } },
        },
      },
    },
    (req, reply) => handle(reply, () => ({ revisions: manuscripts.listRevisions(actorOf(req), req.params.id, req.query.limit) })),
  );

  app.post<{ Params: { id: string; rev: number }; Body: { currentRevision: number } }>(
    "/api/manuscripts/:id/revisions/:rev/restore",
    {
      preHandler: app.authenticate,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["id", "rev"],
          properties: { id: idSchema, rev: revisionSchema },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["currentRevision"],
          properties: { currentRevision: revisionSchema },
        },
      },
    },
    (req, reply) =>
      handle(reply, () => ({
        manuscript: manuscripts.restoreRevision(actorOf(req), req.params.id, req.params.rev, req.body.currentRevision),
      })),
  );

  app.post<{ Params: { id: string }; Body: { style?: ManuscriptCitationStyle } }>(
    "/api/manuscripts/:id/bibliography",
    {
      preHandler: app.authenticate,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          properties: { style: { enum: ["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"] } },
        },
      },
    },
    (req, reply) => handle(reply, () => manuscripts.getBibliography(actorOf(req), req.params.id, req.body?.style)),
  );

  app.get<{ Params: { id: string } }>(
    "/api/manuscripts/:id/exports",
    {
      preHandler: app.authenticate,
      schema: { params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } } },
    },
    (req, reply) => handle(reply, () => ({ exports: manuscripts.listExports(actorOf(req), req.params.id) })),
  );

  app.post<{ Params: { id: string }; Body: { includeBibliography?: boolean; style?: ManuscriptCitationStyle } }>(
    "/api/manuscripts/:id/export/docx",
    {
      preHandler: app.authenticate,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            includeBibliography: { type: "boolean" },
            style: { enum: ["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"] },
          },
        },
      },
    },
    (req, reply) =>
      handle(reply, () => {
        const exported = manuscripts.exportDocx(actorOf(req), req.params.id, {
          ...(req.body?.includeBibliography !== undefined ? { includeBibliography: req.body.includeBibliography } : {}),
          ...(req.body?.style !== undefined ? { style: req.body.style } : {}),
        });
        const encoded = encodeURIComponent(exported.receipt.filename);
        return reply
          .header("content-type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
          .header("content-disposition", `attachment; filename="manuscript.docx"; filename*=UTF-8''${encoded}`)
          .header("x-academiccloud-export-id", exported.receipt.id)
          .header("x-academiccloud-export-sha256", exported.receipt.sha256)
          .send(exported.buffer);
      }),
  );

  app.post<{ Params: { id: string }; Body: { includeBibliography?: boolean; style?: ManuscriptCitationStyle } }>(
    "/api/manuscripts/:id/export/print-html",
    {
      preHandler: app.authenticate,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            includeBibliography: { type: "boolean" },
            style: { enum: ["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"] },
          },
        },
      },
    },
    (req, reply) =>
      handle(reply, () => {
        const exported = manuscripts.exportPrintHtml(actorOf(req), req.params.id, {
          ...(req.body?.includeBibliography !== undefined ? { includeBibliography: req.body.includeBibliography } : {}),
          ...(req.body?.style !== undefined ? { style: req.body.style } : {}),
        });
        return reply
          .header("content-type", "text/html; charset=utf-8")
          .header("x-academiccloud-export-id", exported.receipt.id)
          .header("x-academiccloud-export-sha256", exported.receipt.sha256)
          .send(exported.html);
      }),
  );
}
