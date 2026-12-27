import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import {
  INTELLIGENT_BIBLIOGRAPHIC_FIELD_NAMES,
  INTELLIGENT_BIBLIOGRAPHY_PIPELINE_VERSION,
  INTELLIGENT_BIBLIOGRAPHY_PROMPT_VERSION,
  INTELLIGENT_CONTRIBUTOR_ROLES,
  INTELLIGENT_EDITION_TYPES,
  INTELLIGENT_MATERIAL_CLASSES,
  parseIntelligentCanonicalBibliography,
  parseIntelligentBibliographyResult,
  type IntelligentCanonicalBibliography,
  type IntelligentBibliographyResult,
} from "@academiccloud/compute-contracts";

import { articleHeader, bibliographicPage, classifySuggestionPage, proceedingsDate } from "./extractor.js";
import { isUsableBibliographicEvidence, usableEmbeddedMetadata } from "./evidence-usability.js";
import type { PageClass, PdfTextInspection, PdfTextPage } from "./suggestion.js";

export const INTELLIGENT_RULESET_VERSION = INTELLIGENT_BIBLIOGRAPHY_PIPELINE_VERSION;
export const INTELLIGENT_PROMPT_VERSION = INTELLIGENT_BIBLIOGRAPHY_PROMPT_VERSION;
export const PADDLE_OCR_PACKAGE_VERSION = "3.7.0" as const;
export const PADDLE_RUNTIME_VERSION = "3.3.1" as const;
export const PADDLE_DETECTION_MODEL = Object.freeze({
  name: "PP-OCRv6_small_det" as const,
  revision: "106c97591b235f607453300d9fc8c1cad1b25488",
  sha256: "5043d4ccc8d63402ccea8feefcee4db57077431a873e78d2191836a178a492da",
});
export const PADDLE_RECOGNITION_MODEL = Object.freeze({
  name: "PP-OCRv6_small_rec" as const,
  revision: "bd619643acac4b9650c040234da8d944476ee3f1",
  sha256: "406e1e689c9a7fbb04178007a3fe10cf852afe7bf8bb3bc6dbb9d532b13bd907",
});
export const NUEXTRACT_REASONING_MODEL = Object.freeze({
  family: "NuExtract3" as const,
  name: "NuExtract3-4B-GGUF" as const,
  repository: "numind/NuExtract3-GGUF" as const,
  revision: "28a1aae6288c5d50bdf999ca2e572240966d669b",
  filename: "NuExtract3-Q5_K_M.gguf" as const,
  sha256: "1e6792f3402347785eb54e965255329e96204233b4bbf717c67a99f267736383",
  byteSize: 3_161_424_864,
  quantization: "Q5_K_M" as const,
  architecture: "qwen35" as const,
});
export const NUEXTRACT_SHARED_MODEL_PATH = "/srv/academiccloud-compute/models/numind/NuExtract3-GGUF/28a1aae6288c5d50bdf999ca2e572240966d669b/NuExtract3-Q5_K_M.gguf" as const;
export const LLAMA_RUNTIME = Object.freeze({
  family: "llama.cpp" as const,
  version: "b10218",
  revision: "de69995",
  sha256: "78ec7a1964710918030e85c132a0995b10b07e4f43001bdf54fe0fd48d1eb85b",
});

const PAGE_SOURCES = ["title_page", "copyright_page", "cip_page", "colophon", "series_page"] as const;
const MODEL_WARNING_CODES = [
  "uncertain_title",
  "uncertain_material_class",
  "uncertain_contributor",
  "uncertain_publication",
  "uncertain_edition",
  "conflicting_evidence",
] as const;
const CONTRIBUTOR_FIELD_NAMES = ["contributor.label", "contributor.role", "contributor.roleLabel"] as const;
const NON_CONTRIBUTOR_FIELD_NAMES = INTELLIGENT_BIBLIOGRAPHIC_FIELD_NAMES.filter(
  (fieldName) => !CONTRIBUTOR_FIELD_NAMES.includes(fieldName as (typeof CONTRIBUTOR_FIELD_NAMES)[number]),
);
const MODEL_FACT_FIELD_NAMES = NON_CONTRIBUTOR_FIELD_NAMES.filter((fieldName) => fieldName !== "materialClass");
const MATERIAL_CLASS_SUPPORT_SIGNALS = [
  "scholarly_analysis",
  "edited_collection",
  "serial_article",
  "chapter_container",
  "thesis",
  "conference",
  "review",
  "reference_work",
  "dictionary_lexicon",
  "historical_primary_work",
  "edition_mediation",
  "traditional_artifact",
  "archival_document",
  "inscription_epigraphy",
  "rubbing",
  "manuscript",
  "collected_documents",
  "catalogue_bibliography",
  "other_material",
] as const;
type MaterialClassSupportSignal = (typeof MATERIAL_CLASS_SUPPORT_SIGNALS)[number];
const AUTO_APPLY_CONFIDENCE = 85;
// Keep the evidence payload well below the pinned context even for scripts
// that tokenize close to one token per character. The previous 64 KiB budget
// could consume (or exceed) the complete 16K context before generation and
// make llama.cpp context-shift away the system/contract prefix. Spread the
// bounded payload across the selected pages so title/edition/class evidence
// is not monopolized by one long page.
export const NUEXTRACT_REASONING_INPUT_CHARACTERS = 8 * 1024;
export const NUEXTRACT_REASONING_PAGE_CHARACTERS = 1_024;
const MAX_CLASS_EVIDENCE_CHUNK_CHARACTERS = 320;
const MAX_REASONING_OUTPUT_BYTES = 384 * 1024;
export const NUEXTRACT_CONTEXT_TOKENS = 32_768;
export const NUEXTRACT_MAX_COMPLETION_TOKENS = 8_192;
export const NUEXTRACT_REASONING_MODE = "off" as const;
export const NUEXTRACT_TEMPERATURE = 0.2 as const;
const NUEXTRACT_CLASS_MAX_COMPLETION_TOKENS = 2_048;
const PAGE_REVIEW_CHARACTERS = 400;
const OPENING_PAGES = 4;
const PAGE_REVIEW_CLASSES: readonly PageClass[] = ["cover", "half_title", "title_page", "copyright_page", "cip_page",
  "colophon", "series_page", "contents_preface", "ordinary_body", "unknown"];
// llama.cpp's grammar compiler rejects the deeply nested JSON Schema form used
// by the hosted API. Send the shape of the native template instead (see
// responseSchema) and retain the exact schema/authority validation in
// deriveIntelligentBibliography.
export const LLAMA_RESPONSE_FORMAT = Object.freeze({ type: "json_object" as const });
const NUEXTRACT_SYSTEM_INSTRUCTION = [
  "You extract bibliographic facts from bounded front/back matter.",
  "Return exactly one schema-valid JSON result object; never return instructions, markdown, or schema text.",
  `canonical.materialClass must be exactly one of: ${INTELLIGENT_MATERIAL_CLASSES.join(", ")}.`,
  `A classSupport signal (${MATERIAL_CLASS_SUPPORT_SIGNALS.join(", ")}) is never a materialClass value.`,
  "For every evidence object, sourcePageIndex must be copied from the pageIndex property of the exact supplied page whose text literally contains evidenceText; it is never the pages-array position.",
  "Omit an unsupported optional fact instead of inventing a value or page identity.",
  "Never guess, never promote filenames, and keep physical carrier edition separate from historical source edition. /no_think",
].join(" ");
const NUEXTRACT_CLASS_SYSTEM_INSTRUCTION = [
  "Classify the intellectual work, not its PDF carrier.",
  "Return exactly one schema-valid JSON object.",
  "Select only exact supplied evidenceCandidateIds that positively support the proposed class.",
  "Use unknown when positive evidence is absent or conflicting. /no_think",
].join(" ");
const SERVER_START_TIMEOUT_MILLISECONDS = 120_000;
// Two GitHub-hosted CPU cores can require more than three minutes to emit the
// complete strict bibliography object. Keep this below the worker's bounded
// twelve-minute claim step while allowing the pinned local model to finish.
const SERVER_INFERENCE_TIMEOUT_MILLISECONDS = 420_000;

export class BibliographicIntelligenceError extends Error {
  constructor(
    readonly code: "invalid_result" | "reasoner_unavailable" | "reasoner_timeout",
    readonly diagnostic:
      | "unspecified"
      | "server_start_failed"
      | "server_exited"
      | "request_failed"
      | "http_non_ok"
      | "response_too_large"
      | "response_json_invalid"
      | "content_missing"
      | "content_truncated"
      | "content_json_invalid"
      | "canonical_schema_invalid"
      | "field_evidence_invalid"
      | "result_schema_invalid" = "unspecified",
    readonly repairFieldKeys: readonly string[] = [],
  ) {
    super(code);
    this.name = "BibliographicIntelligenceError";
  }
}

export interface BibliographicReasoner {
  infer(prompt: string, signal?: AbortSignal): Promise<unknown>;
  /** Names the type of each inspected page, so that wording rules need not guess where the title page is. */
  classifyPages?(prompt: string, signal?: AbortSignal): Promise<unknown>;
  classifyMaterial?(prompt: string, signal?: AbortSignal): Promise<unknown>;
  /** Starts the model without giving it work. */
  prepare?(signal?: AbortSignal): Promise<void>;
  close?(): Promise<void> | void;
}

export interface LlamaReasonerConfig {
  executablePath: string;
  modelPath: string;
  gpuLayers: number;
  /** Explicit per-host capacity, independent of PDF pipeline concurrency. */
  parallel?: number;
}

export function parseLlamaChatCompletionResponse(bytes: Uint8Array): unknown {
  if (bytes.byteLength > MAX_REASONING_OUTPUT_BYTES) {
    throw new BibliographicIntelligenceError("invalid_result", "response_too_large");
  }
  let payload: { choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }> };
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes)) as typeof payload;
  } catch {
    throw new BibliographicIntelligenceError("invalid_result", "response_json_invalid");
  }
  const choice = payload.choices?.[0];
  if (choice?.finish_reason === "length") {
    throw new BibliographicIntelligenceError("invalid_result", "content_truncated");
  }
  const content = choice?.message?.content;
  if (typeof content !== "string" || content.length > MAX_REASONING_OUTPUT_BYTES) {
    throw new BibliographicIntelligenceError("invalid_result", "content_missing");
  }
  const normalized = content.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
  try {
    return JSON.parse(normalized);
  } catch {
    throw new BibliographicIntelligenceError("invalid_result", "content_json_invalid");
  }
}

function boundedPath(label: string, value: string | undefined, fallback: string): string {
  const result = value?.trim() || fallback;
  if (result.length < 1 || result.length > 1_024 || /[\u0000\r\n]/u.test(result)) throw new Error(`${label} is invalid`);
  return result;
}

function boundedGpuLayers(value: string | undefined): number {
  const normalized = value?.trim() || "0";
  if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(normalized)) throw new Error("BIBLIOGRAPHY_LLAMA_GPU_LAYERS is invalid");
  const result = Number(normalized);
  if (result > 999) throw new Error("BIBLIOGRAPHY_LLAMA_GPU_LAYERS is invalid");
  return result;
}

function boundedParallel(value: string): number {
  if (!/^[1-8]$/u.test(value)) throw new Error("BIBLIOGRAPHY_LLAMA_PARALLEL is invalid");
  return Number(value);
}

export function loadLlamaReasonerConfig(environment: NodeJS.ProcessEnv = process.env): LlamaReasonerConfig {
  const production = environment.NODE_ENV === "production";
  const releaseExecutable = fileURLToPath(new URL("../../runtime/llama/bin/llama-server", import.meta.url));
  if (production && (
    environment.BIBLIOGRAPHY_LLAMA_SERVER_PATH !== undefined
    || environment.BIBLIOGRAPHY_NUEXTRACT_MODEL_PATH !== undefined
    || environment.BIBLIOGRAPHY_QWEN_MODEL_PATH !== undefined
  )) {
    throw new Error("production reasoning runtime and shared model paths cannot be overridden");
  }
  return {
    executablePath: boundedPath("BIBLIOGRAPHY_LLAMA_SERVER_PATH", production ? releaseExecutable : environment.BIBLIOGRAPHY_LLAMA_SERVER_PATH, "llama-server"),
    modelPath: boundedPath("BIBLIOGRAPHY_NUEXTRACT_MODEL_PATH", production ? NUEXTRACT_SHARED_MODEL_PATH : environment.BIBLIOGRAPHY_NUEXTRACT_MODEL_PATH, NUEXTRACT_REASONING_MODEL.filename),
    gpuLayers: boundedGpuLayers(environment.BIBLIOGRAPHY_LLAMA_GPU_LAYERS),
    parallel: boundedParallel(environment.BIBLIOGRAPHY_LLAMA_PARALLEL?.trim() || "1"),
  };
}

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function boundedAbort(timeoutMilliseconds: number, parent?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMilliseconds);
  const onAbort = (): void => controller.abort();
  if (parent?.aborted) onAbort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

async function waitForServer(origin: string, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const response = await fetch(`${origin}/health`, { signal });
      if (response.ok) return;
    } catch (error: unknown) {
      if (signal.aborted) throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  throw new BibliographicIntelligenceError("reasoner_timeout");
}

// Keep model guidance intentionally compact and sparse. The full nested JSON
// Schema remains enforced by normalizeSparseCanonical and the trusted contract
// parser below, but presenting it to the small model made every optional path
// look like a checklist and caused placeholder facts/evidence to exhaust the
// completion budget. These strings describe shape, not values to populate.
const MODEL_OUTPUT_CONTRACT = Object.freeze({
  topLevel: "exactly status, overallConfidence, canonical, classSupport, fields, warnings",
  status: "auto_apply | ambiguous | no_bibliography",
  overallConfidence: "integer 0..100",
  canonical: "null for no_bibliography; otherwise a SPARSE object requiring only materialClass and canonicalTitle. Optional keys, only when directly supported: subtitle, alternativeTitles, dateStatement, identifiers[{scheme,value}], contributors[{label,role,roleLabel}], publication{publisher,place,publicationDate,editionNumber,printing}, series, volume, language, carrierEdition{editionType,editionStatement,facsimileStatement}, sourceEdition{dynasty,reignTitle,reignYear,absoluteYear,printer,imprint,bookshop,institution,printingPlace,editionType,editionStatement,holdingInformation}. Omit unsupported keys, empty nested objects, empty arrays, null placeholders, and invented values.",
  classSupport: "SPARSE array; only positive support needed by the proposed non-unknown class. Each row has exactly signal, confidence, sourcePageIndex, evidenceOrigin, evidenceText. Emit [] for unknown. Never emit placeholders.",
  fields: "SPARSE array; exactly one row only for each actually populated non-materialClass fact. Each row has exactly fieldName, scopeKey, confidence, sourcePageIndex, evidenceOrigin, evidenceText. Allowed field names are vocabulary, not a checklist. Never emit rows for absent, empty, null, unsupported, or merely possible facts.",
  warnings: "sparse array using only controlledWarnings",
});

// NuExtract's native structured-extraction template is a model adapter only.
// The authoritative v11 parser and value-bound evidence validator below stay
// unchanged and still fail closed on malformed known fields or evidence rows.
export const NUEXTRACT_BIBLIOGRAPHY_TEMPLATE = Object.freeze({
  canonical: {
    canonicalTitle: "verbatim-string",
    subtitle: "verbatim-string",
    alternativeTitles: ["verbatim-string"],
    dateStatement: "verbatim-string",
    identifiers: [{ scheme: "string", value: "verbatim-string" }],
    contributors: [{
      label: "verbatim-string",
      role: INTELLIGENT_CONTRIBUTOR_ROLES,
      roleLabel: "verbatim-string",
    }],
    publication: {
      publisher: "verbatim-string",
      place: "verbatim-string",
      publicationDate: "verbatim-string",
      editionNumber: "verbatim-string",
      printing: "verbatim-string",
    },
    series: "verbatim-string",
    volume: "verbatim-string",
    language: "verbatim-string",
    carrierEdition: {
      editionType: INTELLIGENT_EDITION_TYPES,
      editionStatement: "verbatim-string",
      facsimileStatement: "verbatim-string",
    },
    sourceEdition: {
      dynasty: "verbatim-string",
      reignTitle: "verbatim-string",
      reignYear: "verbatim-string",
      absoluteYear: "integer",
      printer: "verbatim-string",
      imprint: "verbatim-string",
      bookshop: "verbatim-string",
      institution: "verbatim-string",
      printingPlace: "verbatim-string",
      editionType: INTELLIGENT_EDITION_TYPES,
      editionStatement: "verbatim-string",
      holdingInformation: "verbatim-string",
    },
  },
});

export const NUEXTRACT_CLASS_TEMPLATE = Object.freeze({
  materialClass: INTELLIGENT_MATERIAL_CLASSES,
  evidenceCandidateIds: ["verbatim-string"],
});

type NuExtractTask = "bibliography" | "pages" | "class";
type PdfTextPageProposal = { pageClass: PageClass };

export interface NuExtractChatCompletionRequest {
  model: string;
  temperature: number;
  seed: number;
  max_tokens: number;
  messages: Array<{ role: "user"; content: string }>;
  response_format: typeof LLAMA_RESPONSE_FORMAT & { schema: object };
  chat_template_kwargs: {
    template: string;
    instructions: string;
    enable_thinking: false;
  };
}

function nuExtractTemplate(task: NuExtractTask): object {
  if (task === "pages") return { pages: [{ page: "integer", pageClass: PAGE_REVIEW_CLASSES }] };
  return task === "class" ? NUEXTRACT_CLASS_TEMPLATE : NUEXTRACT_BIBLIOGRAPHY_TEMPLATE;
}

// Field lengths of parseIntelligentCanonicalBibliography where they differ from 255.
const RESPONSE_LENGTHS: Readonly<Record<string, number>> = {
  canonicalTitle: 512, subtitle: 512, alternativeTitles: 512, editionStatement: 512, facsimileStatement: 512, holdingInformation: 512,
  value: 128, editionNumber: 128, printing: 128, volume: 128, language: 128,
  dateStatement: 64, publicationDate: 64, dynasty: 64, reignTitle: 64, reignYear: 64, roleLabel: 64, scheme: 32,
};

// Without a schema, json_object constrains nothing. One stray brace, unlisted
// value or overlong string then costs the whole answer, and a small model can
// repeat one character until the token limit. Generate only what the contract admits.
function responseSchema(template: unknown, key = "", inList = false): object {
  if (Array.isArray(template)) {
    return template.length > 1 ? { enum: inList ? template : [...template, null] }
      : { type: "array", items: responseSchema(template[0], key, true), maxItems: key === "contributors" ? 64 : key === "evidenceCandidateIds" ? 4 : 32 };
  }
  if (typeof template === "object" && template !== null) {
    return {
      type: "object",
      properties: Object.fromEntries(Object.entries(template)
        .map(([name, value]) => [name, responseSchema(value, name, inList && name !== "roleLabel")])),
      required: Object.keys(template),
      additionalProperties: false,
    };
  }
  const value = template === "integer" ? { type: "integer" } : { type: "string", minLength: 1, maxLength: RESPONSE_LENGTHS[key] ?? 255 };
  return inList ? value : { anyOf: [value, { type: "null" }] };
}

function nuExtractNativeInput(prompt: string, task: NuExtractTask): { content: string; instructions: string } {
  let parsed: Record<string, unknown> | undefined;
  try {
    const candidate = JSON.parse(prompt) as unknown;
    if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    // A direct adapter caller still receives bounded literal content. Production
    // prompts are generated internally as JSON by the functions below.
  }
  if (!parsed) {
    return {
      content: prompt,
      instructions: task === "class" ? NUEXTRACT_CLASS_SYSTEM_INSTRUCTION : NUEXTRACT_SYSTEM_INSTRUCTION,
    };
  }
  if (task === "pages") {
    const pages = parsed.pages as Array<{ pageIndex: number; text: string }>;
    return {
      content: pages.map(page => `<<< PDF page ${page.pageIndex} >>>\n${page.text}`).join("\n\n"),
      instructions: String(parsed.task),
    };
  }
  if (task === "class") {
    return {
      content: JSON.stringify({ ...(parsed.record ? { record: parsed.record } : {}), evidenceCandidates: parsed.evidenceCandidates ?? [] }),
      instructions: [
        NUEXTRACT_CLASS_SYSTEM_INSTRUCTION,
        typeof parsed.task === "string" ? parsed.task : "",
        `materialClassDefinitions=${JSON.stringify(parsed.materialClassDefinitions ?? {})}`,
        `requiredSignals=${JSON.stringify(parsed.requiredSignals ?? {})}`,
        typeof parsed.confidenceRule === "string" ? parsed.confidenceRule : "",
        "materialClass and evidenceCandidateIds are required. Copy only supplied candidateId values. Cite the one to four strongest, at least one of them from an ordinary_body or contents_preface page. Use unknown with [] when positive class evidence is absent or conflicting.",
      ].filter(Boolean).join(" "),
    };
  }
  // Preserve line breaks for the native extractor. Narrative pages belong to
  // the separate classification step and cannot establish bibliographic facts.
  const sources = nuExtractEvidenceSources(prompt);
  const untitled = Array.isArray(parsed.pages) && !(parsed.pages as PdfTextPageProposal[]).some(page => sourceTypeFor(page.pageClass) === "title_page")
    && sources.some(source => source.titlePage);
  const repair = parsed.repair as Record<string, unknown> | undefined;
  return {
    content: sources.map(source => source.metadataKey ? `${source.metadataKey}: ${source.text}`
      : source.reviewDate ? source.text + "\n\n" + source.reviewDate : source.text).join("\n\n") || "{}",
    instructions: [
      `Extract bibliographic facts for the document itself. canonicalTitle is the full main title, including any wrapped lines, copied verbatim from ${untitled ? "where the work names itself as its text opens: its heading, the title inside its preface heading, or a running title. This document has no title page" : "the title page"}. Preserve the original language. Omit unsupported facts. Do not use cited works, running headers, affiliations or repository stamps as publication information.`,
      sources.some(source => source.reviewDate)
        ? "Copy the full literal proceedings date following the abstract heading as dateStatement only. Do not infer publisher or publicationDate." : "",
      sources.some(source => source.reviewByline?.length)
        ? "Copy names from the article byline in order as author proposals for review. Leave roleLabel null unless literal role wording is printed. Exclude affiliations and contacts. Omit inferred dates and languages."
        : "Copy the people named with the title, in order and without affiliation marks. roleLabel is only their printed role wording, such as by, edited by, 著 or 譯. Leave roleLabel null when no such wording is printed, and never repeat the name there. Exclude printers, agents and publishing staff from contributors. Omit inferred languages, dates and roles. Use only literal document evidence.",
      repair ? `Retain only previously proposed facts supported by the document. Omit unsupported facts. The following constraints are not evidence. previousCanonical=${JSON.stringify(repair.previousCanonical)} requiredFieldKeys=${JSON.stringify(repair.requiredFieldKeys)}` : "",
    ].filter(Boolean).join(" "),
  };
}

export function buildNuExtractChatCompletionRequest(
  prompt: string,
  task: NuExtractTask,
  maxTokens: number,
): NuExtractChatCompletionRequest {
  const native = nuExtractNativeInput(prompt, task);
  const template = nuExtractTemplate(task);
  return {
    model: NUEXTRACT_REASONING_MODEL.name,
    temperature: NUEXTRACT_TEMPERATURE,
    seed: 0,
    max_tokens: maxTokens,
    messages: [{ role: "user", content: native.content }],
    response_format: { ...LLAMA_RESPONSE_FORMAT, schema: responseSchema(template) },
    chat_template_kwargs: {
      template: JSON.stringify(template),
      instructions: native.instructions,
      enable_thinking: false,
    },
  };
}

function nativeExactRecord(
  value: unknown,
  allowed: readonly string[],
  diagnostic: "result_schema_invalid" | "canonical_schema_invalid" | "field_evidence_invalid",
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BibliographicIntelligenceError("invalid_result", diagnostic);
  }
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !allowed.includes(key))) {
    throw new BibliographicIntelligenceError("invalid_result", diagnostic);
  }
  return result;
}

function nativeFactEvidence(
  evidence: { sourcePageIndex: number | null; evidenceOrigin: string; evidenceText: string },
  fieldName: string,
  scopeKey: string,
): Record<string, unknown> {
  return {
    fieldName,
    scopeKey,
    // NuExtract native extraction does not provide a calibrated confidence.
    // Zero is the fail-closed value: exact evidence may remain reviewable but
    // can never pass the automatic-application confidence gate.
    confidence: 0,
    ...evidence,
  };
}

function nativeOptionalText(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") {
    throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  }
  // Native extraction preserves PDF/OCR line wrapping. Canonical scalar facts
  // are single-line text, and exactNativeEvidence already compares whitespace-
  // folded source/value pairs. Fold only layout whitespace here: no word,
  // punctuation, enum, number, control-character, or unsupported-fact repair.
  return value.replace(/[ \t\r\n]+/gu, " ");
}

function assignNativeCanonicalFact(canonical: Record<string, unknown>, fieldName: string, value: unknown): void {
  const separator = fieldName.indexOf(".");
  if (separator < 0) {
    canonical[fieldName] = value;
    return;
  }
  const group = fieldName.slice(0, separator);
  const key = fieldName.slice(separator + 1);
  const current = canonical[group];
  if (current !== undefined && (typeof current !== "object" || current === null || Array.isArray(current))) {
    throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  }
  const nested = (current ?? {}) as Record<string, unknown>;
  nested[key] = value;
  canonical[group] = nested;
}

interface NuExtractEvidenceSource {
  /** The page review named this page as the one that carries the title. */
  titlePage?: boolean;
  reviewDate?: string;
  reviewByline?: readonly string[];
  pageIndex: number | null;
  evidenceOrigin: "native_text" | "ocr" | "embedded_pdf_metadata";
  text: string;
  metadataKey?: string;
  articleTitle?: string;
}

function normalizedNativeEvidence(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

// PDF text runs split printed words ("scien ti fi c") and spaced titles separate
// every character. Spacing is layout. The characters and their order are the
// evidence, so return the literal slice that prints them. Numbers stay exact.
function printedSpan(text: string, value: string): string | undefined {
  if (text.includes(value)) return value;
  const characters = [...value.replace(/\s+/gu, "")];
  if (characters.length < 2 || characters.every(character => /\d/u.test(character))) return;
  return new RegExp(characters.map(character => character.replace(/[\\^$.*+?()[\]{}|]/u, "\\$&")).join("\\s*"), "u").exec(text)?.[0];
}

// Old title pages print other matter between the lines of the title. Return the
// slice that holds every word of it in order, close together. A reader decides.
function interleavedSpan(text: string, value: string): string | undefined {
  const words = value.split(/\s+/u).filter(Boolean);
  if (words.length < 3) return;
  let best: string | undefined;
  for (let start = text.indexOf(words[0]!); start >= 0; start = text.indexOf(words[0]!, start + 1)) {
    let end = start;
    for (const word of words) {
      const index = text.indexOf(word, end);
      end = index < 0 ? Number.POSITIVE_INFINITY : index + word.length;
    }
    if (end - start <= Math.min(3 * value.length, best?.length ?? Number.POSITIVE_INFINITY)) best = text.slice(start, end);
  }
  return best;
}

function nuExtractEvidenceSources(prompt: string): NuExtractEvidenceSource[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(prompt) as Record<string, unknown>;
  } catch {
    throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid");
  }
  if (!Array.isArray(parsed.pages)) throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid");
  const sources: NuExtractEvidenceSource[] = parsed.pages.flatMap((value) => {
    const page = nativeExactRecord(
      value,
      ["pageIndex", "pageClass", "titlePage", "evidenceOrigin", "fieldEvidenceEligible", "text", "reviewByline", "reviewDate"],
      "field_evidence_invalid",
    );
    if (!Number.isSafeInteger(page.pageIndex)
      || !["native_text", "ocr"].includes(String(page.evidenceOrigin))
      || typeof page.text !== "string"
      || typeof page.fieldEvidenceEligible !== "boolean") {
      throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid");
    }
    // Class context can include body/preface pages. They must not shadow a
    // later authoritative title/copyright page containing the same fact.
    if (!page.fieldEvidenceEligible) return [];
    const input = { pageIndex: page.pageIndex as number, text: page.text };
    const header = articleHeader(input);
    return [{
      pageIndex: input.pageIndex,
      evidenceOrigin: page.evidenceOrigin as "native_text" | "ocr",
      text: header ? page.text.slice(header.start, header.end) : page.text,
      ...(header && page.evidenceOrigin === "native_text" && typeof page.reviewDate === "string" &&
        input.text.slice(header.end).trim() === page.reviewDate ? { reviewDate: page.reviewDate } : {}),
      ...(header && page.evidenceOrigin==="native_text" && Array.isArray(page.reviewByline)
        ? {reviewByline:page.reviewByline.filter((name): name is string => typeof name==="string" && input.text.includes(name))} : {}),
      ...(header ? { articleTitle: header.title } : {}),
      ...(page.titlePage === true ? { titlePage: true } : {}),
    }];
  });
  if (parsed.embeddedMetadata !== undefined) {
    const metadata = nativeExactRecord(parsed.embeddedMetadata, ["title", "author", "subject", "keywords"], "field_evidence_invalid");
    Object.entries(metadata).forEach(([metadataKey, entry]) => {
      if (entry === null || entry === undefined) return;
      if (typeof entry !== "string") throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid");
      sources.push({ pageIndex: null, evidenceOrigin: "embedded_pdf_metadata", text: entry, metadataKey });
    });
  }
  return sources;
}

// The byline and affiliations are adjacent to the title. A literal match in
// that block alone cannot establish a publication or edition statement.
const ARTICLE_FIELD_LABELS: Readonly<Record<string, RegExp>> = {
  subtitle: /^(?:subtitle|副题名|副标题)\s*:/iu,
  alternativeTitles: /^(?:alternative title|其他题名)\s*:/iu,
  language: /^(?:language|语种|语言)\s*:/iu,
  series: /^(?:series|丛书)\s*:/iu,
  volume: /^(?:volume|vol\.|卷)[:\s]/iu,
  identifiers: /^(?:doi|issn|isbn|arxiv)[:\s]/iu,
  dateStatement: /^(?:date|year|出版日期|年份)\s*:/iu,
  "publication.publicationDate": /^(?:published|publication date|出版日期)[:\s]/iu,
  "publication.place": /^(?:place of publication|publication place|出版地)\s*:/iu,
  "publication.publisher": /^(?:publisher|published by|出版者|出版发行|出版社)[:\s]/iu,
};

function exactNativeEvidence(
  sources: readonly NuExtractEvidenceSource[],
  values: readonly (string | number)[],
  fieldName?: string,
): { sourcePageIndex: number | null; evidenceOrigin: string; evidenceText: string } | null {
  const expected = values.map((entry) => normalizedNativeEvidence(String(entry))).filter(Boolean);
  if (expected.length === 0) return null;
  for (const source of sources) {
    if (source.articleTitle && fieldName === "canonicalTitle" && normalizedNativeEvidence(source.articleTitle) !== expected[0]) continue;
    const normalized = normalizedNativeEvidence(source.text);
    const supports = (text: string): boolean => expected.every((entry) => (
      printedSpan(text, entry) !== undefined && evidenceContainsValue(text, entry)
    ));
    if (!supports(normalized)) {
      const span = source.titlePage && (fieldName === "canonicalTitle" || fieldName === "subtitle")
        ? interleavedSpan(normalized, expected[0]!) : undefined;
      if (span) return { sourcePageIndex: source.pageIndex, evidenceOrigin: source.evidenceOrigin, evidenceText: span };
      continue;
    }
    const lines = source.text.split(/\r?\n/u).map(normalizedNativeEvidence).filter(Boolean);
    const supportingLine = lines.find(line => {
      if (!supports(line)) return false;
      if (source.articleTitle && fieldName && fieldName !== "canonicalTitle" && !ARTICLE_FIELD_LABELS[fieldName]?.test(line)) return false;
      if (fieldName === "language" && /^[a-z]{2,3}$/iu.test(expected[0]!)) {
        return line.split(/[^\p{L}\p{N}]+/u).includes(expected[0]!);
      }
      return true;
    });
    if (!supportingLine && (fieldName === "language" || (source.articleTitle && fieldName !== "canonicalTitle"))) continue;
    const spans = expected.map(entry => printedSpan(normalized, entry)!);
    const evidenceText = supportingLine ?? (expected.length === 1 ? spans[0]!
      : [...normalized].length <= 2_048 ? normalized
        : normalized.slice(Math.min(...spans.map(span => normalized.indexOf(span))),
          Math.max(...spans.map(span => normalized.indexOf(span) + span.length))));
    if ([...evidenceText].length > 2_048) continue;
    return {
      sourcePageIndex: source.pageIndex,
      evidenceOrigin: source.evidenceOrigin,
      evidenceText,
    };
  }
  return null;
}

export function adaptNuExtractBibliographyResponse(value: unknown, prompt: string): Record<string, unknown> {
  const input = nativeExactRecord(value, ["canonical"], "result_schema_invalid");
  if (input.canonical === null) {
    return { status: "no_bibliography", overallConfidence: 0, canonical: null, classSupport: [], fields: [], warnings: [] };
  }
  const source = nativeExactRecord(input.canonical, [
    "canonicalTitle", "subtitle", "alternativeTitles", "dateStatement", "identifiers", "contributors",
    "publication", "series", "volume", "language", "carrierEdition", "sourceEdition",
  ], "canonical_schema_invalid");
  const sources = nuExtractEvidenceSources(prompt);
  const canonical: Record<string, unknown> = { materialClass: "unknown" };
  const fields: Array<Record<string, unknown>> = [];
  const add = (fieldName: string, valueToStore: unknown, valuesToProve: readonly (string | number)[]): boolean => {
    const evidence = exactNativeEvidence(sources, valuesToProve, fieldName);
    if (!evidence) return false;
    assignNativeCanonicalFact(canonical, fieldName, valueToStore);
    fields.push(nativeFactEvidence(evidence, fieldName, ""));
    return true;
  };
  const canonicalTitle = nativeOptionalText(source.canonicalTitle);
  if (canonicalTitle === null || !add("canonicalTitle", canonicalTitle, [canonicalTitle])) {
    return { status: "no_bibliography", overallConfidence: 0, canonical: null, classSupport: [], fields: [], warnings: [] };
  }
  const titleSpansOtherText = !evidenceContainsValue(String(fields[0]!.evidenceText), canonicalTitle);
  for (const key of ["subtitle", "dateStatement", "series", "volume", "language"] as const) {
    const text = nativeOptionalText(source[key]);
    if (text === null || (key === "series" && text === canonicalTitle) || add(key, text, [text])) continue;
    if (key === "dateStatement" && sources.some(s => s.articleTitle === canonicalTitle && s.reviewDate === text)) {
      canonical.dateStatement = text;
      fields.push(nativeFactEvidence({sourcePageIndex: 1, evidenceOrigin: "native_text", evidenceText: text}, key, ""));
    }
  }
  if (!Array.isArray(source.alternativeTitles)) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  if (source.alternativeTitles.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  }
  // One unprinted proposal must not cost those that the same page does print.
  const addPrinted = <T>(fieldName: string, entries: T[], printed: (entry: T) => string): void => {
    for (const page of sources) {
      const kept = entries.filter(entry => exactNativeEvidence([page], [printed(entry)], fieldName));
      if (kept.length > 0 && add(fieldName, kept, kept.map(printed))) return;
    }
  };
  addPrinted("alternativeTitles", [...new Set(source.alternativeTitles as string[])].filter(title => title !== canonicalTitle), title => title);
  if (!Array.isArray(source.identifiers)) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  const identifiers = source.identifiers.map((entry) => {
    const identifier = nativeExactRecord(entry, ["scheme", "value"], "canonical_schema_invalid");
    if (typeof identifier.scheme !== "string" || typeof identifier.value !== "string"
      || identifier.scheme.length === 0 || identifier.value.length === 0) {
      throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
    }
    return { scheme: identifier.scheme, value: identifier.value };
  }).filter(entry => !/^(?:e-?mail|mailto|vol(?:ume)?|issue|number|no|pages?|pp|year|date)\.?$/iu.test(entry.scheme.trim())
    && /\d/u.test(entry.value) && !/@/u.test(entry.value) && entry.scheme.trim().toLowerCase() !== entry.value.trim().toLowerCase());
  addPrinted("identifiers", identifiers, entry => entry.value);
  if (!Array.isArray(source.contributors)) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  const contributors: Array<Record<string, unknown>> = [];
  const proposedAuthors = new Set<string>();
  source.contributors.forEach((entry) => {
    const contributor = nativeExactRecord(entry, ["label", "role", "roleLabel"], "canonical_schema_invalid");
    if (contributor.label === null && contributor.role === null && contributor.roleLabel === null) return;
    const label = nativeOptionalText(contributor.label)?.replace(/,?\s+et\s+al\b.*$/iu, "") ?? null;
    const role = nativeOptionalText(contributor.role);
    const wording = nativeOptionalText(contributor.roleLabel);
    // A copied name, a contact mark or "et al." is not role wording.
    const roleLabel = label === null || wording === null || !/\p{L}/u.test(wording) || /^et\s+al\b/iu.test(wording)
      || normalizedNativeEvidence(wording).includes(normalizedNativeEvidence(label)) ? null : wording;
    if (label === null || role === null
      || !INTELLIGENT_CONTRIBUTOR_ROLES.includes(role as (typeof INTELLIGENT_CONTRIBUTOR_ROLES)[number])) {
      throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
    }
    // Keep unlabelled proposals separate until the native byline is checked.
    if (roleLabel === null && role === "author") proposedAuthors.add(label);
    if (roleLabel === null) return;
    const evidence = exactNativeEvidence(sources, [label, roleLabel]);
    if (!evidence) return;
    const scopeKey = `contributor:${contributors.length}`;
    contributors.push({ label, role, roleLabel });
    fields.push(
      nativeFactEvidence(evidence, "contributor.label", scopeKey),
      nativeFactEvidence(evidence, "contributor.role", scopeKey),
      nativeFactEvidence(evidence, "contributor.roleLabel", scopeKey),
    );
  });
  // Do not mix implicit bylines with explicit credits or invent a role label.
  const byline = sources.find(s=>s.reviewByline && s.articleTitle===canonicalTitle);
  if (!contributors.length && byline) {
    for (const label of byline.reviewByline!) {
      if (!proposedAuthors.has(label)) continue;
      const evidence = exactNativeEvidence([byline],[label]);
      if (!evidence) continue;
      // PDF text runs can include the preceding list separator. Keep only
      // the exact name span for the implicit-role proof, never an entire list.
      const span = evidence.evidenceText.replace(/^,\s*/u, "");
      if (span !== normalizedNativeEvidence(label)) continue;
      evidence.evidenceText = span;
      const scope = `contributor:${contributors.length}`;
      contributors.push({ label, role:"author", roleLabel:null });
      fields.push(nativeFactEvidence(evidence,"contributor.label",scope), nativeFactEvidence(evidence,"contributor.role",scope));
    }
  }
  // The page review found the title page and the model read the names beside
  // the title. Keep those printed there as author proposals; a reader decides.
  const titlePage = byline ? undefined : sources.find(s => s.titlePage && exactNativeEvidence([s], [canonicalTitle], "canonicalTitle"));
  if (!contributors.length && titlePage) {
    for (const label of proposedAuthors) {
      const evidence = exactNativeEvidence([titlePage], [label]);
      if (!evidence) continue;
      evidence.evidenceText = printedSpan(evidence.evidenceText, normalizedNativeEvidence(label))!;
      const scope = `contributor:${contributors.length}`;
      contributors.push({ label, role:"author", roleLabel:null });
      fields.push(nativeFactEvidence(evidence,"contributor.label",scope), nativeFactEvidence(evidence,"contributor.role",scope));
    }
  }
  canonical.contributors = contributors;
  const publication = inputNested(source.publication, ["publisher", "place", "publicationDate", "editionNumber", "printing"]);
  Object.entries(publication).forEach(([key, raw]) => {
    const text = nativeOptionalText(raw);
    if (text !== null && !(key === "editionNumber" && text === canonical.volume)) add(`publication.${key}`, text, [text]);
  });
  const carrier = inputNested(source.carrierEdition, ["editionType", "editionStatement", "facsimileStatement"]);
  const carrierStatement = nativeOptionalText(carrier.editionStatement);
  const carrierFacsimile = nativeOptionalText(carrier.facsimileStatement);
  if (carrierStatement !== null) add("carrierEdition.editionStatement", carrierStatement, [carrierStatement]);
  if (carrierFacsimile !== null) add("carrierEdition.facsimileStatement", carrierFacsimile, [carrierFacsimile]);
  const carrierType = nativeOptionalText(carrier.editionType);
  // An unlisted type ("review") is not a fact. It must not discard the title and authors beside it.
  if (carrierType !== null && INTELLIGENT_EDITION_TYPES.includes(carrierType as (typeof INTELLIGENT_EDITION_TYPES)[number])) {
    const proof = carrierStatement ?? carrierFacsimile;
    if (proof !== null) add("carrierEdition.editionType", carrierType, [proof]);
  }
  const sourceEdition = inputNested(source.sourceEdition, [
    "dynasty", "reignTitle", "reignYear", "absoluteYear", "printer", "imprint", "bookshop",
    "institution", "printingPlace", "editionType", "editionStatement", "holdingInformation",
  ]);
  for (const key of ["dynasty", "reignTitle", "reignYear", "printer", "imprint", "bookshop", "institution", "printingPlace", "editionStatement", "holdingInformation"] as const) {
    const text = nativeOptionalText(sourceEdition[key]);
    if (text !== null) add(`sourceEdition.${key}`, text, [text]);
  }
  if (sourceEdition.absoluteYear !== null && sourceEdition.absoluteYear !== undefined) {
    if (!Number.isSafeInteger(sourceEdition.absoluteYear)) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
    add("sourceEdition.absoluteYear", sourceEdition.absoluteYear, [sourceEdition.absoluteYear as number]);
  }
  const sourceEditionType = nativeOptionalText(sourceEdition.editionType);
  if (sourceEditionType !== null && INTELLIGENT_EDITION_TYPES.includes(sourceEditionType as (typeof INTELLIGENT_EDITION_TYPES)[number])) {
    const statement = nativeOptionalText(sourceEdition.editionStatement);
    if (statement !== null) add("sourceEdition.editionType", sourceEditionType, [statement]);
  }
  return {
    status: "ambiguous",
    overallConfidence: 0,
    canonical,
    classSupport: [],
    fields,
    warnings: ["uncertain_material_class", ...(titleSpansOtherText ? ["uncertain_title"] : [])],
  };
}

function inputNested(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  return nativeExactRecord(value, keys, "canonical_schema_invalid");
}

export function adaptNuExtractPageClassResponse(value: unknown): Array<{ page: number; pageClass: PageClass }> {
  const input = nativeExactRecord(value, ["pages"], "result_schema_invalid");
  if (!Array.isArray(input.pages)) throw new BibliographicIntelligenceError("invalid_result", "result_schema_invalid");
  return input.pages.flatMap((value) => {
    const entry = nativeExactRecord(value, ["page", "pageClass"], "result_schema_invalid");
    return Number.isSafeInteger(entry.page) && PAGE_REVIEW_CLASSES.includes(entry.pageClass as PageClass)
      ? [{ page: entry.page as number, pageClass: entry.pageClass as PageClass }] : [];
  });
}

export function adaptNuExtractClassResponse(value: unknown): Record<string, unknown> {
  const input = nativeExactRecord(value, ["materialClass", "evidenceCandidateIds"], "canonical_schema_invalid");
  if (typeof input.materialClass !== "string"
    || !INTELLIGENT_MATERIAL_CLASSES.includes(input.materialClass as IntelligentCanonicalBibliography["materialClass"])
    || !Array.isArray(input.evidenceCandidateIds)
    || input.evidenceCandidateIds.some((entry) => typeof entry !== "string")) {
    throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  }
  return {
    materialClass: input.materialClass,
    confidence: 0,
    evidenceCandidateIds: input.evidenceCandidateIds,
  };
}

function sparseRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new BibliographicIntelligenceError("invalid_result");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new BibliographicIntelligenceError("invalid_result");
  return input;
}

function projectModelRecord(
  value: unknown,
  allowed: readonly string[],
  diagnostic: "result_schema_invalid" | "canonical_schema_invalid" | "field_evidence_invalid",
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BibliographicIntelligenceError("invalid_result", diagnostic);
  }
  const input = value as Record<string, unknown>;
  return Object.fromEntries(allowed.flatMap((key) => (
    Object.prototype.hasOwnProperty.call(input, key) ? [[key, input[key]]] : []
  )));
}

function supplied(input: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.prototype.hasOwnProperty.call(input, key) ? input[key] : fallback;
}

function projectedOptionalText(input: Record<string, unknown>, key: string): unknown {
  const value = supplied(input, key, null);
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return value;
  const normalized = value.normalize("NFC").trim();
  return normalized.length === 0 ? null : normalized;
}

function projectedNestedRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  return projectModelRecord(value, allowed, "canonical_schema_invalid");
}

function inspectionText(inspection: PdfTextInspection): string {
  return inspection.pages.map((page) => page.text).join("\n").normalize("NFKC");
}

function compactInspectionText(inspection: PdfTextInspection): string {
  return inspectionText(inspection).replace(/[\s\p{P}\p{S}]+/gu, "");
}

function normalizeSparseCanonical(value: unknown): unknown {
  if (value === null) return null;
  const input = projectModelRecord(value, ["materialClass", "canonicalTitle", "subtitle", "alternativeTitles", "dateStatement", "identifiers", "contributors", "publication", "series", "volume", "language", "carrierEdition", "sourceEdition"], "canonical_schema_invalid");
  const publication = projectedNestedRecord(input.publication, ["publisher", "place", "publicationDate", "editionNumber", "printing"]);
  const contributorsValue = supplied(input, "contributors", []);
  if (!Array.isArray(contributorsValue)) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  const carrier = projectedNestedRecord(input.carrierEdition, ["editionType", "editionStatement", "facsimileStatement"]);
  const source = projectedNestedRecord(input.sourceEdition, ["dynasty", "reignTitle", "reignYear", "absoluteYear", "printer", "imprint", "bookshop", "institution", "printingPlace", "editionType", "editionStatement", "holdingInformation"]);
  const publisherValue = projectedOptionalText(publication, "publisher");
  const publisherKey = typeof publisherValue === "string" ? compactKey(publisherValue) : null;
  const normalizedContributors = contributorsValue.map((entry) => projectModelRecord(entry, ["label", "role", "roleLabel"], "canonical_schema_invalid"))
    .filter((contributor) => typeof contributor.label !== "string" || (
      compactKey(contributor.label) !== publisherKey
      && !/(?:出版社|出版公司|press|publishing)$/iu.test(contributor.label.trim())
    ));
  const identifiersValue = supplied(input, "identifiers", []);
  if (!Array.isArray(identifiersValue)) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  const normalizedIdentifiers = [...new Map(identifiersValue.flatMap((entry) => {
    const identifier = projectModelRecord(entry, ["scheme", "value"], "canonical_schema_invalid");
    if (typeof identifier.scheme !== "string" || typeof identifier.value !== "string") {
      throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
    }
    const scheme = identifier.scheme.normalize("NFC").trim().toLocaleLowerCase();
    const identifierValue = identifier.value.normalize("NFC").trim();
    if (!scheme || scheme.length > 32 || !identifierValue || identifierValue.length > 128
      || (scheme === "isbn" && !validIsbn(identifierValue))) return [];
    return [[`${scheme}\u0000${identifierValue}`, { scheme, value: identifierValue }] as const];
  })).values()];
  const alternativeTitlesValue = supplied(input, "alternativeTitles", []);
  if (!Array.isArray(alternativeTitlesValue)) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  const normalizedAlternativeTitles = alternativeTitlesValue.flatMap((value) => {
    if (typeof value !== "string") throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
    const title = value.normalize("NFC").trim();
    return title.length === 0 ? [] : [title];
  });
  const absoluteYear = supplied(source, "absoluteYear", null);
  return {
    materialClass: input.materialClass,
    canonicalTitle: input.canonicalTitle,
    subtitle: projectedOptionalText(input, "subtitle"),
    alternativeTitles: normalizedAlternativeTitles,
    dateStatement: projectedOptionalText(input, "dateStatement"),
    identifiers: normalizedIdentifiers,
    contributors: normalizedContributors.map((contributor) => ({
      label: contributor.label,
      role: contributor.role,
      roleLabel: projectedOptionalText(contributor, "roleLabel"),
    })),
    publication: {
      publisher: publisherValue,
      place: projectedOptionalText(publication, "place"),
      publicationDate: projectedOptionalText(publication, "publicationDate"),
      editionNumber: projectedOptionalText(publication, "editionNumber"),
      printing: projectedOptionalText(publication, "printing"),
    },
    series: projectedOptionalText(input, "series"),
    volume: projectedOptionalText(input, "volume"),
    language: projectedOptionalText(input, "language"),
    carrierEdition: {
      editionType: projectedOptionalText(carrier, "editionType"),
      editionStatement: projectedOptionalText(carrier, "editionStatement"),
      facsimileStatement: projectedOptionalText(carrier, "facsimileStatement"),
    },
    sourceEdition: {
      dynasty: projectedOptionalText(source, "dynasty"),
      reignTitle: projectedOptionalText(source, "reignTitle"),
      reignYear: projectedOptionalText(source, "reignYear"),
      absoluteYear: absoluteYear === undefined || absoluteYear === null || absoluteYear === "" ? null : absoluteYear,
      printer: projectedOptionalText(source, "printer"),
      imprint: projectedOptionalText(source, "imprint"),
      bookshop: projectedOptionalText(source, "bookshop"),
      institution: projectedOptionalText(source, "institution"),
      printingPlace: projectedOptionalText(source, "printingPlace"),
      editionType: projectedOptionalText(source, "editionType"),
      editionStatement: projectedOptionalText(source, "editionStatement"),
      holdingInformation: projectedOptionalText(source, "holdingInformation"),
    },
  };
}

// Read startup diagnostics only. Never forward native text or accept a
// suffix of an oversized line, even when stderr is split across chunks.
function observeGpuOffload(stderr: NodeJS.ReadableStream): () => void {
  let pending = "", oversized = false;
  const stop = () => {
    stderr.off("data", read);
    pending = "";
    stderr.resume();
  };
  const read = (chunk: Buffer) => {
    const text = chunk.toString("latin1");
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      if (pending.length + end - start > 128) oversized = true;
      if (!oversized) pending += text.slice(start, end);
      if (newline < 0) return;
      const match = !oversized && /^(?:llm_)?load_tensors: offloaded (0|[1-9][0-9]{0,2})\/([1-9][0-9]{0,2}) layers to GPU\r?$/u.exec(pending);
      pending = "";
      oversized = false;
      start = newline + 1;
      if (!match) continue;
      const offloadedLayers = Number(match[1]), totalLayers = Number(match[2]);
      if (offloadedLayers > totalLayers) continue;
      stop();
      process.stdout.write(`${JSON.stringify({ event: "compute.catalogue.gpu_offload", offloadedLayers, totalLayers })}\n`);
      return;
    }
  };
  stderr.on("data", read);
  return stop;
}

interface LlamaServerProcess {
  origin: string;
  child: ReturnType<typeof spawn>;
  exited: AbortSignal;
  closed: Promise<void>;
  retiring: boolean;
  active: number;
  queue: Set<() => void>;
}

export class LlamaServerBibliographicReasoner implements BibliographicReasoner {
  readonly #config: Required<LlamaReasonerConfig>;
  #server: LlamaServerProcess | undefined;
  #starting: { ready: Promise<LlamaServerProcess>; controller: AbortController; waiting: number } | undefined;
  #closing: Promise<void> | undefined;

  constructor(config: LlamaReasonerConfig = loadLlamaReasonerConfig()) {
    this.#config = { ...config, parallel: boundedParallel(String(config.parallel ?? 1)) };
  }

  async infer(prompt: string, signal?: AbortSignal): Promise<unknown> {
    return this.#complete(
      prompt,
      "bibliography",
      NUEXTRACT_MAX_COMPLETION_TOKENS,
      signal,
    );
  }

  async classifyPages(prompt: string, signal?: AbortSignal): Promise<unknown> {
    return this.#complete(prompt, "pages", NUEXTRACT_CLASS_MAX_COMPLETION_TOKENS, signal);
  }

  async classifyMaterial(prompt: string, signal?: AbortSignal): Promise<unknown> {
    return this.#complete(
      prompt,
      "class",
      NUEXTRACT_CLASS_MAX_COMPLETION_TOKENS,
      signal,
    );
  }

  // A slot belongs to one process generation. A shutdown must reject its
  // waiters, never cause a queued request to start a replacement process.
  #acquireSlot(server: LlamaServerProcess, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const resume = () => {
        server.queue.delete(resume);
        signal?.removeEventListener("abort", resume);
        if (signal?.aborted) reject(new BibliographicIntelligenceError("reasoner_timeout"));
        else if (server.retiring) reject(new BibliographicIntelligenceError("reasoner_unavailable", "server_exited"));
        else {
          server.active++;
          resolve();
        }
      };
      if (signal?.aborted || server.retiring || server.active < this.#config.parallel) return resume();
      server.queue.add(resume);
      signal?.addEventListener("abort", resume, { once: true });
    });
  }

  async #complete(
    prompt: string,
    task: NuExtractTask,
    maxTokens: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const server = await this.#ensureServer(signal);
    await this.#acquireSlot(server, signal);
    try {
      if (signal?.aborted) throw new BibliographicIntelligenceError("reasoner_timeout");
      if (server.retiring) throw new BibliographicIntelligenceError("reasoner_unavailable", "server_exited");
      const inference = boundedAbort(SERVER_INFERENCE_TIMEOUT_MILLISECONDS, signal);
      // Remove the listener on completion. Racing every request against a
      // single long-lived exit promise retains callbacks until process exit.
      const exit = Promise.withResolvers<null>();
      const onExit = () => exit.resolve(null);
      server.exited.addEventListener("abort", onExit, { once: true });
      let bytes: ArrayBuffer;
      try {
        const outcome = await Promise.race([
          fetch(`${server.origin}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: inference.signal,
            body: JSON.stringify(buildNuExtractChatCompletionRequest(prompt, task, maxTokens)),
          }).then(async response => {
            if (!response.ok) throw new BibliographicIntelligenceError("reasoner_unavailable", "http_non_ok");
            return response.arrayBuffer();
          }),
          exit.promise,
        ]);
        if (outcome === null) throw new BibliographicIntelligenceError("reasoner_unavailable", "server_exited");
        bytes = outcome;
      } catch (error: unknown) {
        // A disconnected request must not terminate another document's slot.
        if (server.active === 1 && !server.queue.size) this.#invalidateServer(server);
        if (inference.signal.aborted) {
          throw new BibliographicIntelligenceError("reasoner_timeout");
        }
        if (error instanceof BibliographicIntelligenceError) throw error;
        throw new BibliographicIntelligenceError("reasoner_unavailable", "request_failed");
      } finally {
        server.exited.removeEventListener("abort", onExit);
        inference.dispose();
      }
      const native = parseLlamaChatCompletionResponse(new Uint8Array(bytes));
      if (task === "pages") return adaptNuExtractPageClassResponse(native);
      return task === "bibliography"
        ? adaptNuExtractBibliographyResponse(native, prompt)
        : adaptNuExtractClassResponse(native);
    } catch (error: unknown) {
      if (error instanceof BibliographicIntelligenceError) throw error;
      throw new BibliographicIntelligenceError("reasoner_unavailable");
    } finally {
      server.active--;
      server.queue.values().next().value?.();
    }
  }

  async prepare(signal?: AbortSignal): Promise<void> {
    await this.#ensureServer(signal);
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closing;
    const server = this.#server;
    if (!server) {
      this.#starting?.controller.abort();
      return;
    }
    this.#invalidateServer(server);
    const closing = server.closed;
    this.#closing = closing;
    try { await closing; } finally { if (this.#closing === closing) this.#closing = undefined; }
  }

  #invalidateServer(server: LlamaServerProcess): void {
    if (server.retiring) return;
    // A kill request does not acknowledge native cleanup. Keep the retiring
    // child visible to close()/restart until Node has observed its closure.
    server.retiring = true;
    for (const resume of server.queue) resume();
    server.child.kill("SIGKILL");
  }

  async #ensureServer(signal?: AbortSignal): Promise<LlamaServerProcess> {
    if (this.#closing) await this.#closing;
    if (this.#server?.retiring) await this.#server.closed;
    if (signal?.aborted) throw new BibliographicIntelligenceError("reasoner_timeout");
    // Port allocation and the health check are both asynchronous. Share their
    // result, never just the child handle of a still-loading model.
    if (!this.#starting) {
      if (this.#server) return this.#server;
      const controller = new AbortController();
      const ready = this.#startServer(controller.signal).finally(() => { this.#starting = undefined; });
      this.#starting = { ready, controller, waiting: 0 };
    }
    const startup = this.#starting;
    startup.waiting++;
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(new BibliographicIntelligenceError("reasoner_timeout"));
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.race([startup.ready, cancelled.promise]);
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (--startup.waiting === 0 && this.#starting === startup) startup.controller.abort();
    }
  }

  async #startServer(signal: AbortSignal): Promise<LlamaServerProcess> {
    const port = await allocatePort();
    if (signal.aborted) throw new BibliographicIntelligenceError("reasoner_timeout");
    const parallel = this.#config.parallel;
    const origin = `http://127.0.0.1:${port}`;
    const observeOffload = process.env.NODE_ENV === "production";
    const child = spawn(this.#config.executablePath, [
      "--model", this.#config.modelPath,
      "--host", "127.0.0.1",
      "--port", String(port),
      // llama-server divides the total KV context among its parallel slots.
      "--ctx-size", String(NUEXTRACT_CONTEXT_TOKENS * parallel),
      "--threads", "2",
      "--parallel", String(parallel),
      ...(parallel > 1 ? ["--cont-batching"] : []),
      "--gpu-layers", String(this.#config.gpuLayers),
      "--reasoning", NUEXTRACT_REASONING_MODE,
      "--no-webui",
      ...(observeOffload ? ["--no-log-prefix", "--no-log-timestamps", "-lv", "4"] : ["--log-disable"]),
    ], { shell: false, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: { PATH: process.env.PATH, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" } });
    const stopObserving = observeOffload ? observeGpuOffload(child.stderr) : undefined;
    if (!observeOffload) child.stderr.resume();
    const exit = new AbortController();
    const exited = new Promise<void>((resolve) => {
      const stopped = () => {
        server.retiring = true;
        for (const resume of server.queue) resume();
        exit.abort();
        resolve();
      };
      child.once("exit", stopped);
      // Spawn failures emit error/close without necessarily emitting exit.
      child.once("close", stopped);
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => {
      if (this.#server === server) this.#server = undefined;
      resolve();
    }));
    const server: LlamaServerProcess = { origin, child, exited: exit.signal, closed, retiring: false, active: 0, queue: new Set() };
    this.#server = server;
    child.once("error", () => this.#invalidateServer(server));
    const startup = boundedAbort(SERVER_START_TIMEOUT_MILLISECONDS, signal);
    const health = new AbortController();
    try {
      const outcome = await Promise.race([waitForServer(origin, AbortSignal.any([startup.signal, health.signal])).then(() => true), exited.then(() => false)]);
      if (!outcome) throw new BibliographicIntelligenceError("reasoner_unavailable", "server_start_failed");
      return server;
    } catch (error: unknown) {
      this.#invalidateServer(server);
      if (startup.signal.aborted) throw new BibliographicIntelligenceError("reasoner_timeout");
      if (error instanceof BibliographicIntelligenceError) throw error;
      throw new BibliographicIntelligenceError("reasoner_unavailable");
    } finally {
      // The child may exit before /health resolves. Stop the losing poll even
      // when the startup deadline is cleared and the parent is still live.
      stopObserving?.();
      health.abort();
      startup.dispose();
    }
  }
}

function promptFor(inspection: PdfTextInspection): string {
  const pages: Array<{
    pageIndex: number;
    pageClass: string;
    evidenceOrigin: string;
    fieldEvidenceEligible: boolean;
    text: string;
  }> = [];
  for (const page of inspection.pages) {
    const pageClass = pageClassOf(page);
    pages.push({
      pageIndex: page.pageIndex,
      pageClass,
      evidenceOrigin: page.evidenceOrigin ?? "native_text",
      fieldEvidenceEligible: sourceTypeOf(page) !== undefined,
      ...(page.reviewedClass && sourceTypeOf(page) === "title_page" && {titlePage: true}),
      ...(page.reviewDate && {reviewDate: page.reviewDate}),
      ...(page.reviewByline && {reviewByline:page.reviewByline}),
      text: page.text,
    });
  }
  return JSON.stringify({
    task: "Return exactly one JSON result object matching outputContract; never repeat the task, controls, pages, evidence input, or contract itself. outputContract and controlledFields are vocabularies, NEVER checklists: populate only facts directly proved by supplied evidence. canonical.materialClass MUST be one controlledValues.materialClasses value and MUST NEVER be a classSupport signal. For every evidence object, copy sourcePageIndex from the pageIndex property of the exact page whose text contains evidenceText; sourcePageIndex is never the pages-array position. Extract only directly supported canonical bibliographic facts. Qwen proposes the intellectual-work class; the trusted runtime validates page-bound positive support and never replaces the proposal with title-keyword classification. Classify the primary intellectual content across the supplied pages, not a modern introduction or critical apparatus in isolation. A historical source text in a modern edited, collated, translated, annotated, or facsimile manifestation remains primary_source_modern_edition even when its introduction contains scholarly analysis; scholarly_monograph requires that the resource itself is chiefly a modern analytical argument rather than an edition of a historical source. For every proposed non-unknown class, emit only its required classSupport signals with an exact evidenceText excerpt. scholarly_analysis and historical_primary_work require narrative contents/preface/body evidence independent from a title, publisher, date, ISBN, or person line. primary_source_modern_edition requires BOTH historical_primary_work and edition_mediation support, and edition_mediation must bind a concrete retained edition/mediation fact. traditional_book requires BOTH historical_primary_work and traditional_artifact support, and traditional_artifact must bind a concrete retained source-edition fact. A modern publisher, publication date, ISBN, person, or analytical-looking title is auxiliary context only and is neither necessary nor sufficient class support. If positive support is missing, extraneous, or conflicting, propose unknown with uncertain_material_class instead of guessing. A person value or embedded metadata author field alone never proves either the work class or the contributor role. Preserve each contributor role only when canonical.roleLabel carries the exact source wording (for example by/author/editor/译者 in whatever script the source uses); otherwise omit that contributor. OCR confidence measures recognition only and MUST NOT be treated as bibliographic confidence. Embedded PDF metadata presence alone does not make a value trustworthy and cannot support materialClass or contributor roles. Canonical output is sparse: omit unsupported optional keys instead of emitting null placeholders. Never emit empty optional arrays or nested objects. Never emit a publisher as a contributor. Omit sourceEdition for modern scholarly works; preserve it only for supported primary-source/traditional evidence. The pages array contains only script-neutral usable evidence. Non-class fields may cite only a page whose fieldEvidenceEligible is true, or usable embedded metadata; classSupport may cite any supplied non-embedded page subject to the positive-evidence rules above. classSupport evidenceText and every field evidenceText must be the shortest exact excerpt that supports the actual value. Do not emit materialClass in fields because classSupport owns its independent provenance. Emit exactly one field evidence row for every other populated canonical fact and never duplicate a fieldName/scopeKey pair. Never emit evidence for a null, empty, absent, or unsupported fact. scopeKey MUST be the empty string for every non-contributor field; contributor fields MUST use contributor:N where N is the zero-based canonical contributor index. Every evidence row must point only to the supplied pageIndex/evidenceOrigin; the trusted runtime validates the excerpt and actual fact value, derives page class/source type/digest, and strips evidenceText before persistence. Never use overallConfidence to fill missing field evidence. warnings may use only the supplied controlled warning codes and must never quote source text. Return no_bibliography when usable evidence is insufficient; return ambiguous when facts or class remain unsupported or conflicting.",
    // llama.cpp uses generic json_object transport. The compact sparse prompt
    // avoids inducing exhaustive placeholders; the complete trusted parser and
    // value-bound evidence validator below remain authoritative.
    outputContract: MODEL_OUTPUT_CONTRACT,
    classificationRules: {
      intellectualWorkBeforeManifestation: true,
      modernPublicationDoesNotImplyScholarlyWork: true,
      personPresenceDoesNotImplyAuthor: true,
      unsupportedClass: "unknown",
      historicalModernManifestation: "primary_source_modern_edition",
      traditionalArtifact: "traditional_book",
      modernScholarlyAnalysis: "scholarly_monograph",
      classSupportSignals: MATERIAL_CLASS_SUPPORT_SIGNALS,
      primarySourceModernEditionRequires: ["historical_primary_work", "edition_mediation"],
      traditionalBookRequires: ["historical_primary_work", "traditional_artifact"],
      modernPublisherDatePersonAndTitleShapeAreAuxiliaryOnly: true,
      classifyPrimaryContentAcrossPagesNotIntroductionAlone: true,
      historicalSourceWithModernMediationOutranksScholarlyParatext: true,
      scholarlyMonographRequiresPrimaryPurposeOfModernAnalysis: true,
    },
    controlledValues: { materialClasses: INTELLIGENT_MATERIAL_CLASSES, contributorRoles: INTELLIGENT_CONTRIBUTOR_ROLES, editionTypes: INTELLIGENT_EDITION_TYPES },
    controlledFields: MODEL_FACT_FIELD_NAMES,
    controlledWarnings: MODEL_WARNING_CODES,
    embeddedMetadata: inspection.embeddedMetadata,
    pages,
  });
}

function pageClassOf(page: PdfTextPage): PageClass {
  return page.reviewedClass ?? classifySuggestionPage(page);
}

function sourceTypeOf(page: PdfTextPage): (typeof PAGE_SOURCES)[number] | undefined {
  return sourceTypeFor(pageClassOf(page)) ?? (page.openingPage ? "title_page" : undefined);
}

// The inspector puts every text run on its own line. Where the first page kept
// its layout, put runs that share a baseline back on one line. Elsewhere only a
// blank run marks a gap inside a line.
function printedText(page: PdfTextPage): string {
  if (page.evidenceOrigin === "ocr") return page.text;
  let text = "";
  let position = 0;
  page.nativeLayout?.forEach((run, index, runs) => {
    const previous = runs[index - 1];
    const gap = page.text.slice(position, run.start);
    const sameLine = previous && !gap.trim() && Math.abs(run.y - previous.y) < Math.max(run.height, previous.height) / 2;
    text += (sameLine ? (/[^\S\n]/u.test(gap) ? " " : "") : gap) + page.text.slice(run.start, run.end);
    position = run.end;
  });
  return (text + page.text.slice(position)).replace(/\n[^\S\n]+\n/gu, page.nativeLayout ? "\n" : " ");
}

function pageReviewPromptFor(pages: readonly PdfTextPage[]): string {
  const excerpt = Math.min(PAGE_REVIEW_CHARACTERS, Math.floor(NUEXTRACT_REASONING_INPUT_CHARACTERS / pages.length));
  return JSON.stringify({
    task: "Name the type of every page of one document. The input shows how its first and last pages begin, each after a marker <<< PDF page N >>>. Return one entry per page and copy N from the marker, never a printed page number. title_page prints the document's own title, usually with its author; the first page of an article counts. copyright_page and colophon state who published this document, where or when. A digitization notice, library stamp, scanning target or illegible page is unknown.",
    pages: pages.map(page => ({ pageIndex: page.pageIndex, text: page.text.normalize("NFC").slice(0, excerpt) })),
  });
}

// Wording rules miss most title pages: journals print no "Abstract" heading, and
// ornamental title pages break into many short lines. The reasoner reads how each
// page begins and names its type. The rules remain for an article header that
// they verified down to its byline and contact, and for a review that failed.
async function reviewedPages(
  pages: PdfTextInspection["pages"],
  reasoner: BibliographicReasoner,
  signal?: AbortSignal,
): Promise<PdfTextInspection["pages"]> {
  if (pages.length === 0 || pages.some(page => articleHeader(page))) return pages;
  const printed = pages.map(({ nativeLayout: _layout, ...page }, index) => ({ ...page, text: printedText(pages[index]!) }));
  // An unavailable or malformed classification need not discard exact facts from
  // the opening pages. These pages provide review candidates only.
  const unclassified = () => {
    const firstTitle=pages.findIndex(page=>sourceTypeOf(page)==="title_page");
    return pages.map((page,i)=>i<OPENING_PAGES && (firstTitle<0 || i<firstTitle) && !sourceTypeOf(page)
      ? {...printed[i]!,reviewedClass:pageClassOf(page),openingPage:true} : page);
  };
  if (!reasoner.classifyPages) return unclassified();
  let named: Map<number, PageClass>;
  try {
    signal?.throwIfAborted();
    const proposal = await reasoner.classifyPages(pageReviewPromptFor(printed), signal) as ReturnType<typeof adaptNuExtractPageClassResponse>;
    signal?.throwIfAborted();
    named = new Map([...proposal].reverse().map(entry => [entry.page, entry.pageClass]));
  } catch (error: unknown) {
    signal?.throwIfAborted();
    if (error instanceof BibliographicIntelligenceError && error.code === "invalid_result") return unclassified();
    throw error;
  }
  if (!printed.some(page => named.has(page.pageIndex))) return unclassified();
  const reviewed = printed.map(page => ({ ...page, reviewedClass: named.get(page.pageIndex) ?? "unknown" as const }));
  if (reviewed.some(page => sourceTypeFor(page.reviewedClass) === "title_page")) return reviewed;
  // A document without a title page prints its title where it begins. Let the
  // reasoner read the first legible pages instead of returning nothing.
  const legible = reviewed.filter(page => page.reviewedClass !== "unknown");
  const opening = new Set((legible.length ? legible : reviewed).slice(0, OPENING_PAGES));
  return reviewed.map(page => opening.has(page) ? { ...page, openingPage: true } : page);
}

function usableReasoningPages(inspection: PdfTextInspection): PdfTextInspection["pages"] {
  return inspection.pages.map(original => {
    const page = bibliographicPage(original);
    if (!original.nativeLayout || !articleHeader(page)) return page;
    const reviewDate = proceedingsDate(original, inspection.pageCount);
    return reviewDate ? { ...page, reviewDate, text: page.text + "\n" + reviewDate } : page;
  }).filter((page) => (
    isUsableBibliographicEvidence(
      page.text,
      page.evidenceOrigin === "ocr" ? "ocr" : "native_text",
      { ocrConfidence: page.ocrConfidence },
    )
  ));
}

function reasoningInspectionFor(inspection: PdfTextInspection, usablePages: PdfTextInspection["pages"]): PdfTextInspection {
  const sourcePages = usablePages.filter((page) => sourceTypeOf(page) !== undefined);
  const priorityPages = [...sourcePages, ...usablePages.filter((page) => !sourcePages.includes(page))];
  // The page review leaves few source pages. Share the budget among them: a
  // journal prints the article's own identifier below its abstract.
  const share = Math.max(NUEXTRACT_REASONING_PAGE_CHARACTERS, Math.floor(NUEXTRACT_REASONING_INPUT_CHARACTERS / Math.max(1, sourcePages.length)));
  let remaining = NUEXTRACT_REASONING_INPUT_CHARACTERS;
  const pages: PdfTextInspection["pages"] = [];
  for (const page of priorityPages) {
    if (remaining <= 0) break;
    const allowance = page.reviewedClass && sourcePages.includes(page) ? share : NUEXTRACT_REASONING_PAGE_CHARACTERS;
    const text = page.text.normalize("NFC").slice(0, Math.min(allowance, remaining));
    remaining -= text.length;
    if (text.length > 0) pages.push({ ...page, text });
  }
  pages.sort((left, right) => left.pageIndex - right.pageIndex);
  const hasFieldEvidencePage = pages.some((page) => sourceTypeOf(page) !== undefined);
  return {
    ...inspection,
    pageIndices: pages.map((page) => page.pageIndex),
    pages,
    // Keep the raw bounded metadata on the original inspection for provenance;
    // Qwen receives only the non-corrupt view, and only when no authoritative
    // page is available, preserving the single-source evidence contract.
    embeddedMetadata: hasFieldEvidencePage ? {} : usableEmbeddedMetadata(inspection.embeddedMetadata),
  };
}

function normalizedModelWarnings(
  value: unknown[],
  inspection: PdfTextInspection,
  canonical: IntelligentCanonicalBibliography | null,
  materialClassSupported: boolean,
): string[] {
  const normalized = value.map((entry) => (
    typeof entry === "string" && MODEL_WARNING_CODES.includes(entry as (typeof MODEL_WARNING_CODES)[number])
      ? entry
      : "model_uncertainty"
  ));
  const text = inspectionText(inspection);
  const compact = compactInspectionText(inspection);
  const explicitTitle = hasExplicitUnconflictedTitleEvidence(inspection);
  const explicitContributor = /(?:作者|著者|编者|編者|撰者|译者|譯者)\s*[:：]?\s*\S+/u.test(text);
  const explicitPublication = /(?:出版社|出版者|出版地|出版日期|出版年)\s*[:：]?\s*\S+/u.test(text);
  const explicitEdition = /(?:历史源版本|歷史源版本|现代载体版本|現代載體版本|影印本|点校本|點校本|校注本|校註本|刻本|钞本|鈔本|抄本|写本|寫本|活字本)/u.test(compact);
  const hasPublicationFact = canonical !== null && Object.values(canonical.publication).some((entry) => entry !== null);
  const hasEditionFact = canonical !== null && (
    Object.values(canonical.carrierEdition).some((entry) => entry !== null)
    || Object.values(canonical.sourceEdition).some((entry) => entry !== null)
  );
  // The header identifies a byline, but neither it nor a role word in the body proves a person's role.
  const uncreditedByline = canonical && (!canonical.contributors.length || canonical.contributors.some(c=>c.roleLabel===null)) && inspection.pages.some(page => {
    const header = articleHeader(page);
    return header !== undefined && normalizedNativeEvidence(header.title) === normalizedNativeEvidence(canonical.canonicalTitle);
  });
  const reviewedAuthor = canonical?.contributors.some(c => c.roleLabel === null) && inspection.pages.some(page => page.reviewedClass);
  if (uncreditedByline || reviewedAuthor) normalized.push("uncertain_contributor");
  return [...new Set(normalized)].filter((warning) => {
    if (warning === "uncertain_title" && explicitTitle) return false;
    if (warning === "uncertain_material_class" && materialClassSupported) return false;
    if (warning === "uncertain_contributor" && explicitContributor && !uncreditedByline && !reviewedAuthor) return false;
    if (warning === "uncertain_publication" && (explicitPublication || !hasPublicationFact)) return false;
    if (warning === "uncertain_edition" && (explicitEdition || !hasEditionFact)) return false;
    return true;
  });
}

function hasExplicitUnconflictedTitleEvidence(inspection: PdfTextInspection): boolean {
  const text = inspection.pages.map((page) => page.text).join("\n").normalize("NFKC");
  const hasTitleLabel = /(?:文章题名|文章題名|题名页题名|題名頁題名|封面题名|封面題名|题名|題名|书名|書名)\s*[:：]?\s*\S+/u.test(text);
  const declaresConflict = /(?:冲突|衝突|无法确认|無法確認|不能确认|不能確認|不详|不詳|矛盾|conflict|uncertain)/iu.test(text);
  return hasTitleLabel && !declaresConflict;
}

function discardUnresolvedModelFacts(
  canonical: IntelligentCanonicalBibliography,
  warnings: unknown[],
  inspection: PdfTextInspection,
): IntelligentCanonicalBibliography {
  const codes = new Set(warnings.filter((entry): entry is string => typeof entry === "string"));
  const text = inspectionText(inspection);
  const compact = compactInspectionText(inspection);
  const explicitContributor = /(?:作者|著者|编者|編者|撰者|译者|譯者)\s*[:：]?\s*\S+/u.test(text);
  const explicitPublication = /(?:出版社|出版者|出版地|出版日期|出版年)\s*[:：]?\s*\S+/u.test(text);
  const explicitEdition = /(?:历史源版本|歷史源版本|现代载体版本|現代載體版本|影印本|点校本|點校本|校注本|校註本|刻本|钞本|鈔本|抄本|写本|寫本|活字本)/u.test(compact);
  return parseIntelligentCanonicalBibliography({
    ...canonical,
    contributors: codes.has("uncertain_contributor") && !explicitContributor ? [] : canonical.contributors,
    publication: codes.has("uncertain_publication") && !explicitPublication
      ? { publisher: null, place: null, publicationDate: null, editionNumber: null, printing: null }
      : canonical.publication,
    carrierEdition: codes.has("uncertain_edition") && !explicitEdition
      ? { editionType: null, editionStatement: null, facsimileStatement: null }
      : canonical.carrierEdition,
    sourceEdition: codes.has("uncertain_edition") && !explicitEdition
      ? { dynasty: null, reignTitle: null, reignYear: null, absoluteYear: null, printer: null, imprint: null, bookshop: null, institution: null, printingPlace: null, editionType: null, editionStatement: null, holdingInformation: null }
      : canonical.sourceEdition,
  });
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sourceTypeFor(pageClass: PageClass): (typeof PAGE_SOURCES)[number] | undefined {
  if (pageClass === "cover" || pageClass === "half_title" || pageClass === "title_page") return "title_page";
  if (pageClass === "copyright_page" || pageClass === "cip_page" || pageClass === "colophon" || pageClass === "series_page") return pageClass;
  return undefined;
}

interface ValidatedEvidenceExcerpt {
  persisted: Record<string, unknown>;
  evidenceText: string;
  pageClass: ReturnType<typeof classifySuggestionPage> | null;
}

interface MaterialClassResolution {
  materialClass: IntelligentCanonicalBibliography["materialClass"];
  evidence: Record<string, unknown>;
  warnings: string[];
}

const MATERIAL_CLASS_REQUIREMENTS: Record<
  IntelligentCanonicalBibliography["materialClass"],
  readonly MaterialClassSupportSignal[]
> = {
  scholarly_monograph: ["scholarly_analysis"],
  edited_volume: ["scholarly_analysis", "edited_collection"],
  journal_article: ["serial_article"],
  book_chapter: ["chapter_container"],
  thesis_dissertation: ["thesis"],
  conference_paper: ["conference"],
  review: ["review"],
  reference_work: ["reference_work"],
  dictionary_lexicon: ["dictionary_lexicon"],
  primary_source_modern_edition: ["historical_primary_work", "edition_mediation"],
  traditional_book: ["historical_primary_work", "traditional_artifact"],
  archival_document: ["archival_document"],
  inscription_epigraphy: ["inscription_epigraphy"],
  rubbing: ["rubbing"],
  manuscript: ["manuscript"],
  collected_documents: ["historical_primary_work", "collected_documents"],
  catalogue_bibliography: ["catalogue_bibliography"],
  other: ["other_material"],
  unknown: [],
};

interface MaterialClassEvidenceCandidate {
  candidateId: string;
  sourcePageIndex: number;
  pageClass: ReturnType<typeof classifySuggestionPage>;
  evidenceOrigin: "native_text" | "ocr";
  text: string;
}

const MATERIAL_CLASS_DEFINITIONS = Object.freeze({
  scholarly_monograph: "modern authorial analytical study",
  edited_volume: "modern collection of analytical contributions",
  journal_article: "article or paper in a journal; its record has a journal name, volume, issue or DOI",
  book_chapter: "chapter within a larger scholarly book",
  thesis_dissertation: "degree thesis or dissertation",
  conference_paper: "conference contribution",
  review: "critical review of another work",
  reference_work: "modern systematic reference handbook or country study",
  dictionary_lexicon: "dictionary, lexicon, or terminology reference",
  primary_source_modern_edition: "historical source text in a later edited, translated, annotated, or facsimile edition",
  traditional_book: "historical work in its own traditional or early printing",
  archival_document: "archival document rather than a later analysis",
  inscription_epigraphy: "inscription or epigraphic source",
  rubbing: "rubbing as the intellectual/source object",
  manuscript: "manuscript source",
  collected_documents: "collection of historical source documents",
  catalogue_bibliography: "catalogue or bibliography",
  other: "supported material outside the controlled specific classes",
  unknown: "positive evidence is insufficient or conflicting",
});
const MODERN_SCHOLARLY_MATERIAL_CLASSES = new Set<IntelligentCanonicalBibliography["materialClass"]>([
  "scholarly_monograph",
  "edited_volume",
  "journal_article",
  "book_chapter",
  "thesis_dissertation",
  "conference_paper",
  "review",
  "reference_work",
  "dictionary_lexicon",
]);

function classEvidenceCandidatesFor(inspection: PdfTextInspection): MaterialClassEvidenceCandidate[] {
  const narrative = inspection.pages.filter((page) => NARRATIVE_CLASS_PAGE_CLASSES.has(pageClassOf(page)));
  const orderedPages = [
    ...narrative,
    ...inspection.pages.filter((page) => !narrative.includes(page)),
  ];
  const candidates: MaterialClassEvidenceCandidate[] = [];
  // Reserve space for each inspected page before spending the remaining input on long pages.
  let remaining = NUEXTRACT_REASONING_INPUT_CHARACTERS;
  let pagesLeft = orderedPages.length;
  for (const page of orderedPages) {
    if (remaining <= 0 || !Number.isSafeInteger(page.pageIndex)) break;
    const evidenceOrigin = page.evidenceOrigin === "ocr" ? "ocr" : "native_text";
    const allowance = Math.floor(remaining / pagesLeft--);
    const normalized = page.text.normalize("NFKC").replace(/\s+/gu, " ").trim()
      .slice(0, allowance).replace(/[\uD800-\uDBFF]$/u, "");
    let offset = 0;
    let chunkIndex = 1;
    while (offset < normalized.length && remaining > 0) {
      let end = Math.min(offset + MAX_CLASS_EVIDENCE_CHUNK_CHARACTERS, normalized.length, offset + remaining);
      if (end < normalized.length) {
        const boundary = normalized.lastIndexOf(" ", end);
        if (boundary > offset + Math.floor(MAX_CLASS_EVIDENCE_CHUNK_CHARACTERS / 2)) end = boundary;
      }
      if (end > offset && /[\uDC00-\uDFFF]/u.test(normalized[end] ?? "")) end -= 1;
      const text = normalized.slice(offset, end).trim();
      if (text) {
        candidates.push({
          candidateId: `page-${page.pageIndex}-chunk-${chunkIndex}`,
          sourcePageIndex: page.pageIndex,
          pageClass: pageClassOf(page),
          evidenceOrigin,
          text,
        });
        remaining -= text.length;
        chunkIndex += 1;
      }
      offset = end;
      while (normalized[offset] === " ") offset += 1;
    }
  }
  return candidates;
}

function classificationPromptFor(
  candidates: readonly MaterialClassEvidenceCandidate[],
  canonical: IntelligentCanonicalBibliography,
): string {
  const { canonicalTitle, dateStatement, series, volume, identifiers, contributors, publication, carrierEdition } = canonical;
  return JSON.stringify({
    // Facts already read from this document. They guide the choice; only the candidates are evidence.
    record: { canonicalTitle, dateStatement, series, volume, identifiers, publisher: publication.publisher,
      editionStatement: carrierEdition.editionStatement, contributorRoles: [...new Set(contributors.map(entry => entry.roleLabel ?? entry.role))] },
    task: "Classify the primary intellectual content across all candidates, not its PDF carrier or a modern introduction in isolation. A historical source text in a modern edited, collated, translated, annotated, or facsimile manifestation remains primary_source_modern_edition even when its introduction contains scholarly analysis; scholarly_monograph requires that the resource itself is chiefly a modern analytical argument rather than an edition of a historical source. Select only candidate IDs whose supplied text is positive evidence for the proposed class. Copy candidateId exactly and never create an ID. A title, publisher, date, ISBN, person line, or embedded metadata presence alone is not class evidence. Use unknown if positive evidence is absent or conflicting.",
    materialClassDefinitions: MATERIAL_CLASS_DEFINITIONS,
    requiredSignals: MATERIAL_CLASS_REQUIREMENTS,
    confidenceRule: "For unknown use confidence 0. For a non-unknown class, report the confidence of the positive selected evidence on a 0-100 scale; do not use 0 or 1 as a placeholder.",
    evidenceCandidates: candidates,
  });
}

function discardClassIncompatibleFacts(
  canonical: IntelligentCanonicalBibliography,
): IntelligentCanonicalBibliography {
  if (!MODERN_SCHOLARLY_MATERIAL_CLASSES.has(canonical.materialClass)) return canonical;
  return parseIntelligentCanonicalBibliography({
    ...canonical,
    sourceEdition: {
      dynasty: null,
      reignTitle: null,
      reignYear: null,
      absoluteYear: null,
      printer: null,
      imprint: null,
      bookshop: null,
      institution: null,
      printingPlace: null,
      editionType: null,
      editionStatement: null,
      holdingInformation: null,
    },
  });
}

function normalizedEvidenceText(value: unknown): string {
  if (typeof value !== "string") throw new BibliographicIntelligenceError("invalid_result");
  const normalized = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (!normalized || [...normalized].length > 2_048 || /[\u0000-\u001f\u007f-\u009f]/u.test(normalized)) {
    throw new BibliographicIntelligenceError("invalid_result");
  }
  return normalized;
}

const MODEL_EVIDENCE_KEYS = [
  "fieldName", "scopeKey", "confidence", "sourcePageIndex", "evidenceOrigin", "evidenceText",
] as const;

function projectedModelFieldEvidence(value: unknown): Record<string, unknown> {
  const field = projectModelRecord(value, MODEL_EVIDENCE_KEYS, "field_evidence_invalid");
  if (MODEL_EVIDENCE_KEYS.some((key) => !Object.prototype.hasOwnProperty.call(field, key))
    || typeof field.fieldName !== "string"
    || field.fieldName === "materialClass"
    || !INTELLIGENT_BIBLIOGRAPHIC_FIELD_NAMES.includes(field.fieldName as (typeof INTELLIGENT_BIBLIOGRAPHIC_FIELD_NAMES)[number])
    || typeof field.scopeKey !== "string"
    || !Number.isSafeInteger(field.confidence)
    || (field.confidence as number) < 0
    || (field.confidence as number) > 100
    || (!Number.isSafeInteger(field.sourcePageIndex) && field.sourcePageIndex !== null)
    || !["native_text", "ocr", "embedded_pdf_metadata"].includes(String(field.evidenceOrigin))
    || typeof field.evidenceText !== "string") {
    throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid");
  }
  return field;
}

function authoritativeEvidence(
  field: unknown,
  inspection: PdfTextInspection,
  purpose: "field" | "class" = "field",
): ValidatedEvidenceExcerpt {
  const input = sparseRecord(field, ["fieldName", "scopeKey", "confidence", "sourcePageIndex", "evidenceOrigin", "evidenceText"]);
  const evidenceText = normalizedEvidenceText(input.evidenceText);
  const { evidenceText: _discarded, ...persistedInput } = input;
  if (input.evidenceOrigin === "embedded_pdf_metadata") {
    if (purpose === "class") throw new BibliographicIntelligenceError("invalid_result");
    if (input.sourcePageIndex !== null) throw new BibliographicIntelligenceError("invalid_result");
    const metadataValues = Object.values(inspection.embeddedMetadata)
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map((value) => value.normalize("NFKC").replace(/\s+/gu, " ").trim());
    if (!metadataValues.some((value) => value.includes(evidenceText))) {
      throw new BibliographicIntelligenceError("invalid_result");
    }
    return {
      evidenceText,
      persisted: {
        ...persistedInput,
        sourcePageIndex: null,
        sourceType: "embedded_pdf_metadata",
        pageClass: null,
        evidenceSha256: sha256(JSON.stringify(inspection.embeddedMetadata)),
      },
      pageClass: null,
    };
  }
  if (!Number.isSafeInteger(input.sourcePageIndex)) throw new BibliographicIntelligenceError("invalid_result");
  const containsExactExcerpt = (page: PdfTextInspection["pages"][number]): boolean => (
    page.evidenceOrigin === input.evidenceOrigin
      && page.text.normalize("NFKC").replace(/\s+/gu, " ").trim().includes(evidenceText)
  );
  const citedPage = inspection.pages.find((entry) => entry.pageIndex === input.sourcePageIndex);
  // A small local model can copy the pages-array ordinal instead of the literal
  // pageIndex. For fact evidence only, recover the true selected-page identity
  // from the model-supplied exact excerpt. This never invents an excerpt or a
  // fact: the later value validator still requires that same excerpt to contain
  // the proposed value. Class rationale remains strictly bound to its cited page.
  const page = citedPage && containsExactExcerpt(citedPage)
    ? citedPage
    : purpose === "field"
      ? inspection.pages
        .filter((entry) => containsExactExcerpt(entry) && sourceTypeOf(entry) !== undefined)
        .sort((left, right) => left.pageIndex - right.pageIndex)[0]
      : undefined;
  if (!page) throw new BibliographicIntelligenceError("invalid_result");
  const pageClass = pageClassOf(page);
  const sourceType = purpose === "class" ? "class_support" : sourceTypeOf(page);
  if (!sourceType) throw new BibliographicIntelligenceError("invalid_result");
  return {
    evidenceText,
      persisted: {
        ...persistedInput,
        sourcePageIndex: page.pageIndex,
        sourceType,
        pageClass,
        evidenceSha256: sha256(page.text),
      },
    pageClass,
  };
}

function unknownMaterialClassEvidence(inspection: PdfTextInspection): Record<string, unknown> {
  const page = inspection.pages[0];
  if (page) {
    return authoritativeEvidence({
      fieldName: "materialClass",
      scopeKey: "",
      confidence: 0,
      sourcePageIndex: page.pageIndex,
      evidenceOrigin: page.evidenceOrigin ?? "native_text",
      evidenceText: page.text.normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, 2_048),
    }, inspection, "class").persisted;
  }
  const embeddedValue = Object.values(inspection.embeddedMetadata)
    .find((value): value is string => typeof value === "string" && value.length > 0);
  if (embeddedValue) {
    return authoritativeEvidence({
      fieldName: "materialClass",
      scopeKey: "",
      confidence: 0,
      sourcePageIndex: null,
      evidenceOrigin: "embedded_pdf_metadata",
      evidenceText: embeddedValue,
    }, inspection).persisted;
  }
  throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid", ["materialClass:"]);
}

const NARRATIVE_CLASS_PAGE_CLASSES = new Set<ReturnType<typeof classifySuggestionPage>>([
  "contents_preface",
  "ordinary_body",
]);
const NARRATIVE_CLASS_SIGNALS = new Set<MaterialClassSupportSignal>([
  "scholarly_analysis",
  "edited_collection",
  "serial_article",
  "chapter_container",
  "thesis",
  "conference",
  "review",
  "reference_work",
  "dictionary_lexicon",
  "historical_primary_work",
  "archival_document",
  "inscription_epigraphy",
  "rubbing",
  "manuscript",
  "collected_documents",
  "catalogue_bibliography",
  "other_material",
]);

function evidenceContainsValue(evidenceText: string, value: string | number): boolean {
  const normalizedEvidence = evidenceText.normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, " ").trim();
  const normalizedValue = String(value).normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, " ").trim();
  if (!normalizedValue) return false;
  const numeric = /^\d+$/u.test(normalizedValue);
  let position = normalizedEvidence.indexOf(normalizedValue);
  while (position >= 0) {
    if (!numeric) return true;
    const before = normalizedEvidence[position - 1] ?? "";
    const after = normalizedEvidence[position + normalizedValue.length] ?? "";
    if (!/\d/u.test(before) && !/\d/u.test(after)) return true;
    position = normalizedEvidence.indexOf(normalizedValue, position + 1);
  }
  return !numeric && printedSpan(normalizedEvidence, normalizedValue) !== undefined;
}

function evidenceContainsAnyValue(evidenceText: string, values: Array<string | number | null>): boolean {
  return values.some((value) => {
    if (value === null) return false;
    return evidenceContainsValue(evidenceText, value);
  });
}

function positivelySupportsClassSignal(
  signal: MaterialClassSupportSignal,
  evidence: Pick<ValidatedEvidenceExcerpt, "pageClass" | "evidenceText">,
  canonical: IntelligentCanonicalBibliography,
): boolean {
  if (NARRATIVE_CLASS_SIGNALS.has(signal)) {
    if (evidence.pageClass !== null && NARRATIVE_CLASS_PAGE_CLASSES.has(evidence.pageClass)) return true;
    // An article opens on its own title page, where the journal prints its volume and identifier.
    return signal === "serial_article" && evidenceContainsAnyValue(evidence.evidenceText,
      [canonical.volume, ...canonical.identifiers.map(entry => entry.value)]);
  }
  if (signal === "edition_mediation") {
    const mediationRoleLabels = canonical.contributors
      .filter((entry) => ["editor", "translator", "compiler", "commentator"].includes(entry.role))
      .map((entry) => entry.roleLabel);
    return evidenceContainsAnyValue(evidence.evidenceText, [
      canonical.carrierEdition.editionStatement,
      canonical.carrierEdition.facsimileStatement,
      canonical.publication.editionNumber,
      canonical.publication.printing,
      ...mediationRoleLabels,
    ]);
  }
  if (signal === "traditional_artifact") {
    return evidenceContainsAnyValue(evidence.evidenceText, [
      canonical.sourceEdition.dynasty,
      canonical.sourceEdition.reignTitle,
      canonical.sourceEdition.reignYear,
      canonical.sourceEdition.absoluteYear,
      canonical.sourceEdition.printer,
      canonical.sourceEdition.imprint,
      canonical.sourceEdition.bookshop,
      canonical.sourceEdition.institution,
      canonical.sourceEdition.printingPlace,
      canonical.sourceEdition.editionStatement,
    ]);
  }
  return true;
}

// The model can only cite supplied chunks. If even the union of all chunks
// cannot support any class, no subset returned by the model can do so.
// This test never grants a class or replaces authoritativeEvidence().
function canSupportMaterialClass(
  candidates: readonly MaterialClassEvidenceCandidate[],
  canonical: IntelligentCanonicalBibliography,
): boolean {
  return Object.values(MATERIAL_CLASS_REQUIREMENTS).some(required =>
    required.length > 0 && required.every(signal =>
      candidates.some(candidate => positivelySupportsClassSignal(signal, {
        pageClass: candidate.pageClass, evidenceText: candidate.text,
      }, canonical))));
}

function resolveMaterialClass(
  proposed: IntelligentCanonicalBibliography["materialClass"],
  rawSupport: unknown[],
  inspection: PdfTextInspection,
  canonical: IntelligentCanonicalBibliography,
): MaterialClassResolution {
  const positiveSupport = new Map<MaterialClassSupportSignal, ValidatedEvidenceExcerpt>();
  for (const value of rawSupport) {
    try {
      const input = projectModelRecord(value, ["signal", "confidence", "sourcePageIndex", "evidenceOrigin", "evidenceText"], "canonical_schema_invalid");
      if (typeof input.signal !== "string"
        || !MATERIAL_CLASS_SUPPORT_SIGNALS.includes(input.signal as MaterialClassSupportSignal)
        || !Number.isSafeInteger(input.confidence)
        || (input.confidence as number) < 0
        || (input.confidence as number) > 100
        || input.evidenceOrigin === "embedded_pdf_metadata") continue;
      const signal = input.signal as MaterialClassSupportSignal;
      if (!positiveSupport.has(signal)) {
        const evidence = authoritativeEvidence({
          fieldName: "materialClass",
          scopeKey: "",
          confidence: input.confidence,
          sourcePageIndex: input.sourcePageIndex,
          evidenceOrigin: input.evidenceOrigin,
          evidenceText: input.evidenceText,
        }, inspection, "class");
        if (positivelySupportsClassSignal(signal, evidence, canonical)) {
          positiveSupport.set(signal, evidence);
        }
      }
    } catch {
      // An untrusted or stale class citation cannot retain a semantic class.
    }
  }
  const requirements = MATERIAL_CLASS_REQUIREMENTS[proposed];
  const conflicts = [...positiveSupport.keys()].some((signal) => !requirements.includes(signal));
  const supported = proposed !== "unknown" && !conflicts && requirements.length > 0
    && requirements.every((signal) => positiveSupport.has(signal));
  if (!supported) {
    return {
      materialClass: "unknown",
      evidence: positiveSupport.values().next().value?.persisted ?? unknownMaterialClassEvidence(inspection),
      warnings: conflicts ? ["uncertain_material_class", "conflicting_evidence"] : ["uncertain_material_class"],
    };
  }
  const evidence = positiveSupport.get(requirements[0]!)!;
  return { materialClass: proposed, evidence: evidence.persisted, warnings: [] };
}

function resolveClassOnlyProposal(
  model: unknown,
  candidates: readonly MaterialClassEvidenceCandidate[],
  inspection: PdfTextInspection,
  canonical: IntelligentCanonicalBibliography,
): MaterialClassResolution {
  const input = sparseRecord(model, ["materialClass", "confidence", "evidenceCandidateIds"]);
  if (typeof input.materialClass !== "string"
    || !INTELLIGENT_MATERIAL_CLASSES.includes(input.materialClass as IntelligentCanonicalBibliography["materialClass"])
    || !Number.isSafeInteger(input.confidence)
    || (input.confidence as number) < 0
    || (input.confidence as number) > 100
    || !Array.isArray(input.evidenceCandidateIds)
    || input.evidenceCandidateIds.some((value) => typeof value !== "string")) {
    throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  }
  const proposed = input.materialClass as IntelligentCanonicalBibliography["materialClass"];
  const candidateMap = new Map(candidates.map((candidate) => [candidate.candidateId, candidate]));
  const selectedIds = [...new Set(input.evidenceCandidateIds as string[])];
  const selected = selectedIds.flatMap((candidateId) => {
    const candidate = candidateMap.get(candidateId);
    return candidate === undefined ? [] : [candidate];
  });
  if (selected.length !== selectedIds.length) {
    throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid", ["materialClass:"]);
  }
  const support = MATERIAL_CLASS_REQUIREMENTS[proposed].flatMap((signal) => selected.map((candidate) => ({
    signal,
    confidence: input.confidence,
    sourcePageIndex: candidate.sourcePageIndex,
    evidenceOrigin: candidate.evidenceOrigin,
    evidenceText: candidate.text,
  })));
  return resolveMaterialClass(proposed, support, inspection, canonical);
}

function applyClassOnlyProposal(
  result: IntelligentBibliographyResult,
  model: unknown,
  candidates: readonly MaterialClassEvidenceCandidate[],
  inspection: PdfTextInspection,
): IntelligentBibliographyResult {
  if (result.canonical === null || result.canonical.materialClass !== "unknown") return result;
  const resolution = resolveClassOnlyProposal(model, candidates, inspection, result.canonical);
  if (resolution.materialClass === "unknown") return result;
  const canonical = discardClassIncompatibleFacts(parseIntelligentCanonicalBibliography({
    ...result.canonical,
    materialClass: resolution.materialClass,
  }));
  const retainedFieldKeys = populatedFieldKeys(canonical);
  const fields = [
    resolution.evidence,
    ...result.fields.filter((field) => (
      !(field.fieldName === "materialClass" && field.scopeKey === "")
      && retainedFieldKeys.has(`${field.fieldName}:${field.scopeKey}`)
    )),
  ];
  const retainedWarnings = result.warnings.filter((warning) => (
    warning !== "uncertain_material_class" && warning !== "conflicting_evidence"
  ));
  const candidate = parseIntelligentBibliographyResult({
    ...result,
    status: "ambiguous",
    canonical,
    fields,
    warnings: retainedWarnings,
  });
  return parseIntelligentBibliographyResult({
    ...candidate,
    warnings: [...new Set([...candidate.warnings, ...deterministicWarnings(candidate)])],
  });
}

function canonicalFactValues(canonical: IntelligentCanonicalBibliography, fieldName: string, scopeKey: string): string[] {
  const publication = canonical.publication;
  const carrier = canonical.carrierEdition;
  const source = canonical.sourceEdition;
  if (fieldName === "canonicalTitle") return [canonical.canonicalTitle];
  if (fieldName === "subtitle") return canonical.subtitle === null ? [] : [canonical.subtitle];
  if (fieldName === "alternativeTitles") return canonical.alternativeTitles;
  if (fieldName === "dateStatement") return canonical.dateStatement === null ? [] : [canonical.dateStatement];
  if (fieldName === "identifiers") return canonical.identifiers.map((entry) => entry.value);
  if (fieldName.startsWith("publication.")) {
    const value = publication[fieldName.slice("publication.".length) as keyof typeof publication];
    return value === null ? [] : [value];
  }
  if (fieldName === "series" || fieldName === "volume" || fieldName === "language") {
    const value = canonical[fieldName];
    return value === null ? [] : [value];
  }
  if (fieldName.startsWith("carrierEdition.")) {
    const key = fieldName.slice("carrierEdition.".length) as keyof typeof carrier;
    const value = carrier[key];
    if (key === "editionType") return value === null ? [] : [carrier.editionStatement ?? carrier.facsimileStatement ?? ""];
    return value === null ? [] : [value];
  }
  if (fieldName.startsWith("sourceEdition.")) {
    const key = fieldName.slice("sourceEdition.".length) as keyof typeof source;
    const value = source[key];
    if (key === "editionType") return value === null ? [] : [source.editionStatement ?? ""];
    return value === null ? [] : [String(value)];
  }
  if (fieldName.startsWith("contributor.")) {
    const index = Number(scopeKey.slice("contributor:".length));
    const contributor = canonical.contributors[index];
    if (!contributor) return [];
    if (fieldName === "contributor.label") return [contributor.label];
    if (fieldName === "contributor.roleLabel") return contributor.roleLabel === null ? [] : [contributor.roleLabel];
    return contributor.roleLabel === null ? [] : [contributor.label, contributor.roleLabel];
  }
  return [];
}

function validatesCanonicalFact(
  canonical: IntelligentCanonicalBibliography,
  fieldName: string,
  scopeKey: string,
  evidenceText: string,
  inspection: PdfTextInspection,
  field: Record<string, unknown>,
): boolean {
  if (fieldName === "contributor.role") {
    const contributor = canonical.contributors[Number(scopeKey.slice("contributor:".length))];
    if (contributor?.roleLabel === null) {
      const page = inspection.pages.find(entry => entry.pageIndex === field.sourcePageIndex);
      if (page?.reviewedClass && sourceTypeOf(page) === "title_page") {
        return contributor.role === "author" && field.confidence === 0 && evidenceContainsValue(evidenceText, contributor.label);
      }
      return contributor.role === "author" && field.confidence === 0 && field.evidenceOrigin === "native_text" &&
        field.sourcePageIndex === 1 && evidenceText === normalizedNativeEvidence(contributor.label) &&
        inspection.pages.some(page => page.pageIndex === 1 && page.evidenceOrigin === "native_text" &&
          page.reviewByline?.includes(contributor.label) && articleHeader(page)?.title === canonical.canonicalTitle);
    }
  }
  const values = canonicalFactValues(canonical, fieldName, scopeKey);
  if (values.length === 0) return false;
  const titlePage = (fieldName === "canonicalTitle" || fieldName === "subtitle") && inspection.pages.some(page => (
    page.pageIndex === field.sourcePageIndex && page.reviewedClass && sourceTypeOf(page) === "title_page"));
  return values.every((value) => evidenceContainsValue(evidenceText, value)
    || (titlePage && interleavedSpan(evidenceText, normalizedNativeEvidence(value)) !== undefined));
}

function validatedFieldEvidence(
  canonical: IntelligentCanonicalBibliography,
  modelFields: unknown[],
  inspection: PdfTextInspection,
  materialClassEvidence: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const required = populatedFieldKeys(canonical);
  required.delete("materialClass:");
  const fields = new Map<string, Record<string, unknown>>([["materialClass:", materialClassEvidence]]);
  for (const value of modelFields) {
    const field = projectedModelFieldEvidence(value);
    const fieldName = field.fieldName as string;
    const scopeKey = field.scopeKey as string;
    const key = `${fieldName}:${scopeKey}`;
    // Facts removed by normalization do not acquire evidence or poison a valid
    // sparse result.
    if (!required.has(key)) continue;
    if (fields.has(key)) {
      throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid", [...required].sort());
    }
    try {
      const validated = authoritativeEvidence(field, inspection);
      if (!validatesCanonicalFact(canonical, fieldName, scopeKey, validated.evidenceText, inspection, validated.persisted)) {
        throw new BibliographicIntelligenceError("invalid_result");
      }
      fields.set(key, validated.persisted);
    } catch (error: unknown) {
      if (error instanceof BibliographicIntelligenceError) {
        throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid", [...required].sort());
      }
      throw error;
    }
  }
  if ([...required].some((key) => !fields.has(key))) {
    throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid", [...required].sort());
  }
  return [...fields.values()];
}

function pruneUnsupportedFieldFacts(
  canonical: IntelligentCanonicalBibliography,
  modelFields: unknown[],
  inspection: PdfTextInspection,
): { canonical: IntelligentCanonicalBibliography; fields: Array<Record<string, unknown>> } {
  const populated = populatedFieldKeys(canonical);
  populated.delete("materialClass:");
  const accepted = new Map<string, Record<string, unknown>>();
  const invalid = new Set<string>();
  for (const value of modelFields) {
    const field = projectedModelFieldEvidence(value);
    const fieldName = field.fieldName as string;
    const scopeKey = field.scopeKey as string;
    const key = `${fieldName}:${scopeKey}`;
    if (!populated.has(key) || invalid.has(key)) continue;
    if (accepted.has(key)) {
      accepted.delete(key);
      invalid.add(key);
      continue;
    }
    try {
      const validated = authoritativeEvidence(field, inspection);
      if (!validatesCanonicalFact(canonical, fieldName, scopeKey, validated.evidenceText, inspection, validated.persisted)) {
        invalid.add(key);
        continue;
      }
      accepted.set(key, validated.persisted);
    } catch {
      invalid.add(key);
    }
  }
  if (!accepted.has("canonicalTitle:")) {
    throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid", ["canonicalTitle:"]);
  }
  const keep = (fieldName: string): boolean => accepted.has(`${fieldName}:`);
  const contributorScope = new Map<string, string>();
  const contributors = canonical.contributors.flatMap((contributor, index) => {
    const oldScope = `contributor:${index}`;
    const keys = [
      `contributor.label:${oldScope}`,
      `contributor.role:${oldScope}`,
      ...(contributor.roleLabel === null ? [] : [`contributor.roleLabel:${oldScope}`]),
    ];
    if (!keys.every((key) => accepted.has(key))) return [];
    const newScope = `contributor:${contributorScope.size}`;
    contributorScope.set(oldScope, newScope);
    return [contributor];
  });
  const carrierEditionStatement = keep("carrierEdition.editionStatement") ? canonical.carrierEdition.editionStatement : null;
  const carrierFacsimileStatement = keep("carrierEdition.facsimileStatement") ? canonical.carrierEdition.facsimileStatement : null;
  const sourceEditionStatement = keep("sourceEdition.editionStatement") ? canonical.sourceEdition.editionStatement : null;
  const pruned = parseIntelligentCanonicalBibliography({
    ...canonical,
    subtitle: keep("subtitle") ? canonical.subtitle : null,
    alternativeTitles: keep("alternativeTitles") ? canonical.alternativeTitles : [],
    dateStatement: keep("dateStatement") ? canonical.dateStatement : null,
    identifiers: keep("identifiers") ? canonical.identifiers : [],
    contributors,
    publication: Object.fromEntries(Object.entries(canonical.publication).map(([key, value]) => (
      [key, keep(`publication.${key}`) ? value : null]
    ))),
    series: keep("series") ? canonical.series : null,
    volume: keep("volume") ? canonical.volume : null,
    language: keep("language") ? canonical.language : null,
    carrierEdition: {
      editionType: keep("carrierEdition.editionType") && (carrierEditionStatement !== null || carrierFacsimileStatement !== null)
        ? canonical.carrierEdition.editionType : null,
      editionStatement: carrierEditionStatement,
      facsimileStatement: carrierFacsimileStatement,
    },
    sourceEdition: {
      dynasty: keep("sourceEdition.dynasty") ? canonical.sourceEdition.dynasty : null,
      reignTitle: keep("sourceEdition.reignTitle") ? canonical.sourceEdition.reignTitle : null,
      reignYear: keep("sourceEdition.reignYear") ? canonical.sourceEdition.reignYear : null,
      absoluteYear: keep("sourceEdition.absoluteYear") ? canonical.sourceEdition.absoluteYear : null,
      printer: keep("sourceEdition.printer") ? canonical.sourceEdition.printer : null,
      imprint: keep("sourceEdition.imprint") ? canonical.sourceEdition.imprint : null,
      bookshop: keep("sourceEdition.bookshop") ? canonical.sourceEdition.bookshop : null,
      institution: keep("sourceEdition.institution") ? canonical.sourceEdition.institution : null,
      printingPlace: keep("sourceEdition.printingPlace") ? canonical.sourceEdition.printingPlace : null,
      editionType: keep("sourceEdition.editionType") && sourceEditionStatement !== null
        ? canonical.sourceEdition.editionType : null,
      editionStatement: sourceEditionStatement,
      holdingInformation: keep("sourceEdition.holdingInformation") ? canonical.sourceEdition.holdingInformation : null,
    },
  });
  const finalKeys = populatedFieldKeys(pruned);
  finalKeys.delete("materialClass:");
  const fields = [...accepted.entries()].flatMap(([key, field]) => {
    if (key.startsWith("contributor.")) {
      const oldScope = String(field.scopeKey ?? "");
      const newScope = contributorScope.get(oldScope);
      if (newScope === undefined) return [];
      const newKey = `${String(field.fieldName)}:${newScope}`;
      return finalKeys.has(newKey) ? [{ ...field, scopeKey: newScope }] : [];
    }
    return finalKeys.has(key) ? [field] : [];
  });
  return { canonical: pruned, fields };
}

function compactKey(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function validIsbn(value: string): boolean {
  const compact = value.normalize("NFKC").replace(/[^0-9X]/giu, "").toUpperCase();
  if (compact.length === 10) return [...compact].reduce((sum, character, index) => sum + (character === "X" ? 10 : Number(character)) * (10 - index), 0) % 11 === 0;
  if (compact.length === 13) {
    const sum = [...compact.slice(0, 12)].reduce((total, character, index) => total + Number(character) * (index % 2 === 0 ? 1 : 3), 0);
    return (10 - sum % 10) % 10 === Number(compact[12]);
  }
  return false;
}

function populatedFieldKeys(canonical: IntelligentCanonicalBibliography): Set<string> {
  const fields = new Set<string>(["materialClass:", "canonicalTitle:"]);
  if (canonical.subtitle !== null) fields.add("subtitle:");
  if (canonical.alternativeTitles.length > 0) fields.add("alternativeTitles:");
  if (canonical.dateStatement !== null) fields.add("dateStatement:");
  if (canonical.identifiers.length > 0) fields.add("identifiers:");
  for (const [key, value] of Object.entries(canonical.publication)) if (value !== null) fields.add(`publication.${key}:`);
  for (const key of ["series", "volume", "language"] as const) if (canonical[key] !== null) fields.add(`${key}:`);
  for (const [key, value] of Object.entries(canonical.carrierEdition)) if (value !== null) fields.add(`carrierEdition.${key}:`);
  for (const [key, value] of Object.entries(canonical.sourceEdition)) if (value !== null) fields.add(`sourceEdition.${key}:`);
  canonical.contributors.forEach((contributor, index) => {
    fields.add(`contributor.label:contributor:${index}`);
    fields.add(`contributor.role:contributor:${index}`);
    if (contributor.roleLabel !== null) fields.add(`contributor.roleLabel:contributor:${index}`);
  });
  return fields;
}

function deterministicWarnings(result: IntelligentBibliographyResult): string[] {
  const canonical = result.canonical;
  if (!canonical) return [];
  const warnings: string[] = [];
  const titleKey = compactKey(canonical.canonicalTitle);
  if (canonical.materialClass === "unknown") warnings.push("uncertain_material_class");
  if (/\.pdf$/iu.test(canonical.canonicalTitle) || /^(?:download|document|scan|untitled|academiccloud)/iu.test(titleKey)
    || /^[a-f0-9]{32,}$/iu.test(titleKey)) warnings.push("suspicious_title");
  if (canonical.subtitle !== null && compactKey(canonical.subtitle) === titleKey) warnings.push("duplicate_title_subtitle");
  if (/(?:作者|著者|主编|编者|译者|\bby\b)\s*[:：]?\s*[^—–-]+$/iu.test(canonical.canonicalTitle)) warnings.push("contributor_embedded_in_title");
  const publisher = canonical.publication.publisher === null ? null : compactKey(canonical.publication.publisher);
  if (publisher && canonical.contributors.some((entry) => compactKey(entry.label) === publisher)) warnings.push("publisher_as_contributor");
  if (canonical.contributors.some((entry) => /(?:出版社|出版公司|press|publishing)$/iu.test(entry.label))) warnings.push("publisher_shaped_contributor");
  if (canonical.identifiers.some((entry) => entry.scheme === "isbn" && !validIsbn(entry.value))) warnings.push("invalid_isbn");
  if (["scholarly_monograph", "edited_volume", "journal_article", "book_chapter", "thesis_dissertation", "conference_paper", "review", "reference_work", "dictionary_lexicon"].includes(canonical.materialClass)
    && Object.values(canonical.sourceEdition).some((entry) => entry !== null)) warnings.push("modern_carrier_source_edition_reversal");
  const required = populatedFieldKeys(canonical);
  const evidence = new Map(result.fields.map((field) => [`${field.fieldName}:${field.scopeKey}`, field]));
  if ([...required].some((key) => !evidence.has(key))) warnings.push("missing_field_provenance");
  if ([...required].some((key) => (evidence.get(key)?.confidence ?? 0) < AUTO_APPLY_CONFIDENCE)) warnings.push("field_confidence_below_auto_apply_gate");
  return [...new Set(warnings)];
}

function deriveIntelligentBibliographyFromModel(
  model: unknown,
  inspection: PdfTextInspection,
  legacyFallback = false,
  fieldEvidenceMode: "strict" | "prune" = "strict",
): IntelligentBibliographyResult {
  const raw = projectModelRecord(model, ["status", "overallConfidence", "canonical", "classSupport", "fields", "warnings"], "result_schema_invalid");
  if (!Array.isArray(raw.classSupport) || !Array.isArray(raw.fields) || !Array.isArray(raw.warnings)) {
    throw new BibliographicIntelligenceError("invalid_result", "result_schema_invalid");
  }
  if (!["auto_apply", "ambiguous", "no_bibliography"].includes(String(raw.status))
    || !Number.isSafeInteger(raw.overallConfidence)
    || (raw.overallConfidence as number) < 0
    || (raw.overallConfidence as number) > 100
    || raw.warnings.some((warning) => typeof warning !== "string"
      || !MODEL_WARNING_CODES.includes(warning as (typeof MODEL_WARNING_CODES)[number]))) {
    throw new BibliographicIntelligenceError("invalid_result", "result_schema_invalid");
  }
  let normalizedCanonical: IntelligentCanonicalBibliography | null;
  try {
    normalizedCanonical = raw.canonical === null ? null : parseIntelligentCanonicalBibliography(normalizeSparseCanonical(raw.canonical));
  } catch (error: unknown) {
    if (error instanceof BibliographicIntelligenceError && error.diagnostic !== "unspecified") throw error;
    throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  }
  let canonical: IntelligentCanonicalBibliography | null;
  let materialClassResolution: MaterialClassResolution | null = null;
  try {
    if (normalizedCanonical === null) {
      if (raw.classSupport.length > 0) throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
      canonical = null;
    } else {
      materialClassResolution = resolveMaterialClass(
        normalizedCanonical.materialClass,
        raw.classSupport,
        inspection,
        normalizedCanonical,
      );
      canonical = discardClassIncompatibleFacts(discardUnresolvedModelFacts(parseIntelligentCanonicalBibliography({
        ...normalizedCanonical,
        materialClass: materialClassResolution.materialClass,
      }), raw.warnings, inspection));
    }
  } catch (error: unknown) {
    if (error instanceof BibliographicIntelligenceError) throw error;
    throw new BibliographicIntelligenceError("invalid_result", "canonical_schema_invalid");
  }
  let fields: Array<Record<string, unknown>> = [];
  if (canonical !== null) {
    if (fieldEvidenceMode === "strict") {
      fields = validatedFieldEvidence(canonical, raw.fields, inspection, materialClassResolution!.evidence);
    } else {
      const projection = pruneUnsupportedFieldFacts(canonical, raw.fields, inspection);
      canonical = projection.canonical;
      materialClassResolution = resolveMaterialClass(
        normalizedCanonical!.materialClass,
        raw.classSupport,
        inspection,
        canonical,
      );
      canonical = discardClassIncompatibleFacts(discardUnresolvedModelFacts(parseIntelligentCanonicalBibliography({
        ...canonical,
        materialClass: materialClassResolution.materialClass,
      }), raw.warnings, inspection));
      const finalKeys = populatedFieldKeys(canonical);
      finalKeys.delete("materialClass:");
      fields = [
        materialClassResolution.evidence,
        ...projection.fields.filter((field) => finalKeys.has(`${String(field.fieldName)}:${String(field.scopeKey)}`)),
      ];
    }
  }
  const requestedStatus = raw.status;
  // Parse model output first as non-authoritative evidence. Only the final pass
  // below may promote a schema-valid, deterministic-warning-free result to
  // auto_apply, so strict callback validation never depends on model self-rating.
  const preliminaryStatus = canonical === null ? "no_bibliography" : "ambiguous";
  let candidate: IntelligentBibliographyResult;
  try {
    candidate = parseIntelligentBibliographyResult({
    contractVersion: 1,
    rulesetVersion: INTELLIGENT_RULESET_VERSION,
    status: preliminaryStatus,
    overallConfidence: raw.overallConfidence,
    canonical,
    fields,
    warnings: [...new Set([
      ...normalizedModelWarnings(
        raw.warnings,
        inspection,
        canonical,
        materialClassResolution !== null && materialClassResolution.warnings.length === 0,
      ),
      ...(materialClassResolution?.warnings ?? []),
    ])],
    provenance: {
      ocr: {
        used: inspection.pages.some((page) => page.evidenceOrigin === "ocr"),
        family: "PaddleOCR",
        packageVersion: PADDLE_OCR_PACKAGE_VERSION,
        runtimeFamily: "PaddlePaddle",
        runtimeVersion: PADDLE_RUNTIME_VERSION,
        detectionModel: PADDLE_DETECTION_MODEL,
        recognitionModel: PADDLE_RECOGNITION_MODEL,
        legacyFallback,
      },
      reasoning: {
        family: NUEXTRACT_REASONING_MODEL.family,
        name: NUEXTRACT_REASONING_MODEL.name,
        revision: NUEXTRACT_REASONING_MODEL.revision,
        sha256: NUEXTRACT_REASONING_MODEL.sha256,
        quantization: NUEXTRACT_REASONING_MODEL.quantization,
        runtimeFamily: LLAMA_RUNTIME.family,
        runtimeVersion: LLAMA_RUNTIME.version,
        runtimeRevision: LLAMA_RUNTIME.revision,
        runtimeSha256: LLAMA_RUNTIME.sha256,
      },
      selectedPages: [...inspection.pageIndices],
      promptVersion: INTELLIGENT_PROMPT_VERSION,
    },
    });
  } catch (error: unknown) {
    if (error instanceof BibliographicIntelligenceError) throw error;
    throw new BibliographicIntelligenceError("invalid_result", "result_schema_invalid");
  }
  if (candidate.status === "no_bibliography") return candidate;
  const warnings = [...new Set([...candidate.warnings, ...deterministicWarnings(candidate)])];
  const statusAllowsPromotion = requestedStatus === "auto_apply" && !candidate.fields.some(field=>
    inspection.pages.some(page=>page.openingPage && page.pageIndex===field.sourcePageIndex));
  try {
    return parseIntelligentBibliographyResult({
      ...candidate,
      status: statusAllowsPromotion && candidate.overallConfidence >= AUTO_APPLY_CONFIDENCE && warnings.length === 0
        ? "auto_apply" : "ambiguous",
      warnings,
    });
  } catch (error: unknown) {
    if (error instanceof BibliographicIntelligenceError) throw error;
    throw new BibliographicIntelligenceError("invalid_result", "result_schema_invalid");
  }
}

function evidenceRepairPromptFor(
  inspection: PdfTextInspection,
  requiredFieldKeys: readonly string[],
  originalProposal: unknown,
): string {
  const base = JSON.parse(promptFor(inspection)) as Record<string, unknown>;
  const original = projectModelRecord(
    originalProposal,
    ["status", "overallConfidence", "canonical", "classSupport", "fields", "warnings"],
    "result_schema_invalid",
  );
  return JSON.stringify({
    ...base,
    repair: {
      reason: "previous_field_evidence_invalid",
      requiredFieldKeys: [...new Set(requiredFieldKeys)].sort(),
      previousCanonical: original.canonical,
      instruction: "Return a complete new result object. You may only retain original proposed facts, omit unsupported optional facts/contributors, downgrade materialClass to unknown, or return no_bibliography; never add or change a fact. Every retained non-class fact needs exactly one fields row with an exact bounded evidenceText excerpt containing the actual value. materialClass uses classSupport, not fields. Never use overallConfidence or a one-page shortcut to create missing provenance.",
    },
  });
}

function proposalSubset(original: unknown, candidate: unknown, path = ""): boolean {
  if (candidate === null) return true;
  if (typeof candidate !== "object") {
    return path === "canonical.materialClass" && candidate === "unknown"
      ? true
      : Object.is(original, candidate);
  }
  if (Array.isArray(candidate)) {
    if (!Array.isArray(original)) return false;
    let position = 0;
    return candidate.every((entry) => {
      while (position < original.length && !proposalSubset(original[position], entry, `${path}[]`)) position += 1;
      if (position >= original.length) return false;
      position += 1;
      return true;
    });
  }
  if (typeof original !== "object" || original === null || Array.isArray(original)) return false;
  return Object.entries(candidate as Record<string, unknown>).every(([key, value]) => (
    Object.prototype.hasOwnProperty.call(original, key)
    && proposalSubset((original as Record<string, unknown>)[key], value, path ? `${path}.${key}` : key)
  ));
}

function evidenceOnlyRepair(original: unknown, repaired: unknown): Record<string, unknown> {
  const keys = ["status", "overallConfidence", "canonical", "classSupport", "fields", "warnings"] as const;
  const originalResult = projectModelRecord(original, keys, "result_schema_invalid");
  const repairedResult = projectModelRecord(repaired, keys, "result_schema_invalid");
  if (!Array.isArray(repairedResult.classSupport) || !Array.isArray(repairedResult.fields)
    || !Array.isArray(repairedResult.warnings)
    || !proposalSubset(originalResult.canonical, repairedResult.canonical, "canonical")) {
    throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid");
  }
  if (!Number.isSafeInteger(originalResult.overallConfidence)
    || (originalResult.overallConfidence as number) < 0
    || (originalResult.overallConfidence as number) > 100
    || !Number.isSafeInteger(repairedResult.overallConfidence)
    || (repairedResult.overallConfidence as number) < 0
    || (repairedResult.overallConfidence as number) > 100) {
    throw new BibliographicIntelligenceError("invalid_result", "field_evidence_invalid");
  }
  const originalConfidence = originalResult.overallConfidence as number;
  const repairedConfidence = repairedResult.overallConfidence as number;
  return {
    ...repairedResult,
    overallConfidence: Math.min(originalConfidence, repairedConfidence),
  };
}

export async function deriveIntelligentBibliography(
  inspection: PdfTextInspection,
  reasoner: BibliographicReasoner,
  signal?: AbortSignal,
  legacyFallback = false,
): Promise<IntelligentBibliographyResult> {
  const usablePages = await reviewedPages(usableReasoningPages(inspection), reasoner, signal);
  const reasoningInspection = reasoningInspectionFor(inspection, usablePages);
  const initialPrompt = promptFor(reasoningInspection);
  const model = await reasoner.infer(initialPrompt, signal);
  let result: IntelligentBibliographyResult;
  try {
    result = deriveIntelligentBibliographyFromModel(model, reasoningInspection, legacyFallback);
  } catch (error: unknown) {
    if (!(error instanceof BibliographicIntelligenceError)
      || error.diagnostic !== "field_evidence_invalid"
      || error.repairFieldKeys.length === 0) throw error;
    const repaired = await reasoner.infer(evidenceRepairPromptFor(reasoningInspection, error.repairFieldKeys, model), signal);
    try {
      result = deriveIntelligentBibliographyFromModel(
        evidenceOnlyRepair(model, repaired),
        reasoningInspection,
        legacyFallback,
      );
    } catch (repairError: unknown) {
      if (!(repairError instanceof BibliographicIntelligenceError)
        || repairError.diagnostic !== "field_evidence_invalid") throw repairError;
      result = deriveIntelligentBibliographyFromModel(model, reasoningInspection, legacyFallback, "prune");
    }
  }
  if (result.canonical === null || result.canonical.materialClass !== "unknown" || !reasoner.classifyMaterial) return result;
  const classification = { ...reasoningInspection, pages: usablePages, pageIndices: usablePages.map(page => page.pageIndex) };
  const candidates = classEvidenceCandidatesFor(classification);
  if (candidates.length === 0) return result;
  try {
    signal?.throwIfAborted();
    const selected = new Set(result.provenance.selectedPages);
    for (const candidate of candidates) selected.add(candidate.sourcePageIndex);
    const provenance = {
      ...result.provenance,
      selectedPages: [...selected].sort((a, b) => a - b),
      ocr: { ...result.provenance.ocr, used: result.provenance.ocr.used || candidates.some(c => c.evidenceOrigin === "ocr") },
    };
    if (!canSupportMaterialClass(candidates, result.canonical)) return { ...result, provenance };
    const classProposal = await reasoner.classifyMaterial(classificationPromptFor(candidates, result.canonical), signal);
    signal?.throwIfAborted();
    return applyClassOnlyProposal({ ...result, provenance }, classProposal, candidates, classification);
  } catch (error: unknown) {
    // The reasoner can report both its local timeout and parent cancellation
    // as reasoner_timeout. A cancelled/lost-lease attempt must still abort.
    signal?.throwIfAborted();
    // Optional classification failures retain the validated bibliography;
    // unclassified errors still surface rather than hiding programming faults.
    if (error instanceof BibliographicIntelligenceError) return result;
    throw error;
  }
}
