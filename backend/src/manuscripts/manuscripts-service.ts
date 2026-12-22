import { createHash, randomUUID } from "node:crypto";

import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type {
  DocxImportFidelityReport,
  ManuscriptBibliographyResponse,
  ManuscriptCitationStyle,
  ManuscriptDetailView,
  ManuscriptExportReceiptView,
} from "../contracts/manuscripts.js";
import { renderManuscriptBibliography } from "./bibliography.js";
import { exportManuscriptToPrintHtml, HTML_PRINT_ENGINE_VERSION } from "./html-print-export.js";
import { exportManuscriptToDocx, OOXML_EXPORT_ENGINE_VERSION } from "./ooxml-export.js";
import { DocxImportError, UnsupportedNoteStructure, importDocxToManuscript } from "./ooxml-import.js";
import { ManuscriptError, normalizeCitationStyle } from "./validation.js";
import { ManuscriptDraftService } from "./manuscript-draft-service.js";

interface ExportRow {
  id: string;
  manuscript_id: string;
  account_id: string;
  manuscript_revision: number;
  format: "docx" | "html_print" | "csl_json";
  engine_version: string;
  sha256: string;
  size_bytes: number;
  filename: string;
  created_at: string;
}

function safeDocxFilename(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 120);
  return `${cleaned || "manuscript"}.docx`;
}

export class ManuscriptsService extends ManuscriptDraftService {
  getBibliography(
    actor: AuthenticatedAccount,
    manuscriptId: string,
    overrideStyle?: ManuscriptCitationStyle,
  ): ManuscriptBibliographyResponse {
    const ms = this.getManuscript(actor, manuscriptId);
    const style = overrideStyle ? normalizeCitationStyle(overrideStyle) : ms.citationStyle;
    const projectSources = this.projects.listProjectSourceRows(actor, ms.projectId);
    return renderManuscriptBibliography({
      style,
      document: ms.content,
      projectSources,
      resolveHolding: (library,file,source) => this.projects.resolveHolding(actor,library,file,source,true),
    });
  }

  listExports(actor: AuthenticatedAccount, manuscriptId: string, limit = 30): ManuscriptExportReceiptView[] {
    this.getManuscript(actor, manuscriptId);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare<[string, string, number], ExportRow>(
        `SELECT * FROM research_manuscript_exports
         WHERE manuscript_id = ? AND account_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(manuscriptId, actor.id, safeLimit);
    return rows.map((r) => ({
      id: r.id,
      manuscriptId: r.manuscript_id,
      manuscriptRevision: r.manuscript_revision,
      format: r.format,
      engineVersion: r.engine_version,
      sha256: r.sha256,
      sizeBytes: r.size_bytes,
      filename: r.filename,
      createdAt: r.created_at,
    }));
  }

  exportDocx(
    actor: AuthenticatedAccount,
    manuscriptId: string,
    options: { includeBibliography?: boolean; style?: ManuscriptCitationStyle } = {},
  ): { buffer: Buffer; receipt: ManuscriptExportReceiptView } {
    const ms = this.getManuscript(actor, manuscriptId);
    const style = options.style ? normalizeCitationStyle(options.style) : ms.citationStyle;
    const bib = this.getBibliography(actor, manuscriptId, style);

    const bibEntries =
      options.includeBibliography !== false && bib.bibliographyEntries.length > 0
        ? bib.bibliographyEntries.map((e) => e.rendered)
        : undefined;

    const now = new Date();
    const { buffer } = exportManuscriptToDocx({
      title: ms.title,
      author: actor.loginName,
      document: ms.content,
      ...(bibEntries
        ? {
            bibliographyHeading: style === "chicago" ? "Bibliography" : "参考文献",
            bibliographyEntries: bibEntries,
          }
        : {}),
      exportedAt: now,
    });

    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const filename = safeDocxFilename(ms.title);
    const id = randomUUID();
    const createdAt = now.toISOString();

    this.db
      .prepare(
        `INSERT INTO research_manuscript_exports
          (id, manuscript_id, account_id, manuscript_revision, format, engine_version, sha256, size_bytes, filename, created_at)
         VALUES (?, ?, ?, ?, 'docx', ?, ?, ?, ?, ?)`,
      )
      .run(id, ms.id, actor.id, ms.revision, OOXML_EXPORT_ENGINE_VERSION, sha256, buffer.length, filename, createdAt);

    return {
      buffer,
      receipt: {
        id,
        manuscriptId: ms.id,
        manuscriptRevision: ms.revision,
        format: "docx",
        engineVersion: OOXML_EXPORT_ENGINE_VERSION,
        sha256,
        sizeBytes: buffer.length,
        filename,
        createdAt,
      },
    };
  }

  exportPrintHtml(
    actor: AuthenticatedAccount,
    manuscriptId: string,
    options: { includeBibliography?: boolean; style?: ManuscriptCitationStyle } = {},
  ): { html: string; receipt: ManuscriptExportReceiptView } {
    const ms = this.getManuscript(actor, manuscriptId);
    const style = options.style ? normalizeCitationStyle(options.style) : ms.citationStyle;
    const bib = this.getBibliography(actor, manuscriptId, style);
    const bibEntries =
      options.includeBibliography !== false && bib.bibliographyEntries.length > 0
        ? bib.bibliographyEntries.map((e) => e.rendered)
        : undefined;

    const html = exportManuscriptToPrintHtml({
      title: ms.title,
      author: actor.loginName,
      document: ms.content,
      ...(bibEntries
        ? {
            bibliographyHeading: style === "chicago" ? "Bibliography" : "参考文献",
            bibliographyEntries: bibEntries,
          }
        : {}),
    });
    const bytes = Buffer.from(html, "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const filename = safeDocxFilename(ms.title).replace(/\.docx$/u, ".html");
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO research_manuscript_exports
          (id, manuscript_id, account_id, manuscript_revision, format, engine_version, sha256, size_bytes, filename, created_at)
         VALUES (?, ?, ?, ?, 'html_print', ?, ?, ?, ?, ?)`,
      )
      .run(id, ms.id, actor.id, ms.revision, HTML_PRINT_ENGINE_VERSION, sha256, bytes.length, filename, createdAt);

    return {
      html,
      receipt: {
        id,
        manuscriptId: ms.id,
        manuscriptRevision: ms.revision,
        format: "html_print",
        engineVersion: HTML_PRINT_ENGINE_VERSION,
        sha256,
        sizeBytes: bytes.length,
        filename,
        createdAt,
      },
    };
  }

  importDocx(
    actor: AuthenticatedAccount,
    projectId: string,
    input: {
      docxBytes: Buffer;
      fallbackTitle?: string;
      title?: string;
      manuscriptType?: unknown;
      citationStyle?: unknown;
    },
  ): { manuscript: ManuscriptDetailView; fidelityReport: DocxImportFidelityReport } {
    this.projects.getProject(actor, projectId);
    let parsed;
    try {
      parsed = importDocxToManuscript(input.docxBytes);
    } catch (error: unknown) {
      if (error instanceof UnsupportedNoteStructure) throw new ManuscriptError("unsupported_note_layout", error.message);
      if (error instanceof DocxImportError) {
        throw new ManuscriptError("docx_import_failed", error.message, { cause: error });
      }
      throw new ManuscriptError("docx_import_failed", "unable to parse docx archive", { cause: error });
    }
    // A leading Title paragraph is stored in manuscript.title, not in blocks.
    // Replacing it with a file name changes the visible text and every Word offset.
    const visibleTitle = parsed.inferredTitle && (parsed.document.pageSettings?.includeTitleParagraph !== false ||
      parsed.document.blocks.some(block => block.type === "paragraph" && block.styleRole === "title" &&
        block.children.map(node => node.type === "text" ? node.text : "").join("").trim().slice(0, 200) === parsed.inferredTitle))
      ? parsed.inferredTitle : null;
    const manuscript = this.createManuscript(actor, projectId, {
      title: input.title?.trim() || visibleTitle || input.fallbackTitle?.trim() || parsed.inferredTitle || "Imported Manuscript",
      manuscriptType: input.manuscriptType,
      citationStyle: input.citationStyle,
      content: parsed.document,
      changeSummary: `Imported from .docx (${parsed.fidelityReport.preserved.paragraphs} paragraphs, ${parsed.fidelityReport.preserved.footnotes} footnotes)`,
    });
    return { manuscript, fidelityReport: parsed.fidelityReport };
  }
}
