import { createHash } from "node:crypto";
import { matchesCatalogDefinition } from "./catalog-identity.js";
import { hansardEntry,readHansard,reviewedHansardId } from "./hansard.js";
import { strictXmlParser } from "../platform/strict-xml.js";
import type { SourceManifestV1 } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const EUROPE_PMC_BASE = "https://www.ebi.ac.uk/europepmc/webservices/rest";
export const LOC_ARCHIVE_BASE = "https://www.loc.gov";
export const IIIF_PRESENTATION_V3_CONTEXT = "http://iiif.io/api/presentation/3/context.json";
export const DOCUMENT_HANDLE_TTL_MS = 10 * 60_000;
/** Characters returned when a caller names no window, and the most that one call returns. */
export const DOCUMENT_WINDOW = 12_000;
export const MAX_DOCUMENT_WINDOW = 32_000;
const MAX_DOCUMENT_CHARACTERS = 400_000;
const MAX_IIIF_METADATA_ENTRIES = 40;
const MAX_IIIF_CANVASES = 200;
const XLINK = "http://www.w3.org/1999/xlink";
const NON_NARRATIVE_ELEMENTS = new Set([
  "sub-article", "supplementary-material", "fig", "fig-group", "caption", "graphic", "media",
  "table-wrap", "table-wrap-group", "array", "table", "boxed-text", "disp-quote", "verse-group",
  "preformat", "statement", "ref-list", "script", "style",
]);
const PARAGRAPH_BOUNDARIES = new Set(["p", "title", "list-item", "sec"]);

export type OfficialDocumentProvider = "europe_pmc" | "loc_iiif_v3" | "uk_hansard";

/** The manifest cannot configure a document URL, host, parser or authentication. */
export function officialDocumentProvider(manifest: SourceManifestV1): OfficialDocumentProvider | null {
  if (manifest.search.auth.kind !== "none"
    || manifest.licence.aiProcessing !== "allowed"
    || manifest.licence.fulltext !== "licensed") {
    return null;
  }
  if (matchesCatalogDefinition(hansardEntry,manifest)) return "uk_hansard";
  if (manifest.baseUrl === EUROPE_PMC_BASE && manifest.search.path === "/search"
    && manifest.search.params.format === "json"
    && manifest.results.items === "/resultList/result" && manifest.results.fields.id === "/pmcid") {
    return "europe_pmc";
  }
  if (manifest.baseUrl === LOC_ARCHIVE_BASE && (manifest.search.path === "/search/" || manifest.search.path === "/search")
    && manifest.search.params.fo === "json"
    && manifest.results.items === "/results" && manifest.results.fields.id === "/id") {
    return "loc_iiif_v3";
  }
  return null;
}

export function supportsOfficialDocuments(manifest: SourceManifestV1): boolean {
  return officialDocumentProvider(manifest) !== null;
}
export function pmcid(value: unknown): string | null {
  return typeof value === "string" && /^PMC[1-9][0-9]{0,11}$/u.test(value) ? value : null;
}
export function locItemId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^https?:\/\/www\.loc\.gov\/item\/([A-Za-z0-9][A-Za-z0-9._-]{1,63})\/?$/u.exec(value.trim());
  if (!match) return null;
  const id = match[1]!;
  if (id.includes("..")) return null;
  return id;
}
export function officialDocumentResponseFormat(provider: OfficialDocumentProvider): "jats_xml" | "iiif_manifest_v3" | "json" {
  if (provider==="uk_hansard") return "json";
  return provider === "loc_iiif_v3" ? "iiif_manifest_v3" : "jats_xml";
}
export function officialDocumentPath(id: string, provider: OfficialDocumentProvider = "europe_pmc"): string {
  if (provider==="uk_hansard") {
    if (!reviewedHansardId(id)) throw new ResearchSourceRequestError("invalid_response");
    return "/debates/debate/"+id+".json";
  }
  if (provider === "loc_iiif_v3") {
    const itemId = locItemId(id);
    if (!itemId) throw new ResearchSourceRequestError("invalid_response");
    return `/item/${itemId}/manifest.json`;
  }
  if (!pmcid(id)) throw new ResearchSourceRequestError("invalid_response");
  return `/europepmc/webservices/rest/${id}/fullTextXML`;
}
const invalid = (): never => { throw new ResearchSourceRequestError("invalid_response"); };

function licensedUrl(value: string, allowPublicDomainMark = false): { kind: "CC0" | "PDM" | "CC-BY" | "CC-BY-SA"; url: string } | null {
  // A machine-readable article/manifest-wide link is required; prose, an OA flag, NC/ND and unknown terms grant nothing.
  const match = /^https?:\/\/creativecommons\.org\/(licenses\/(by|by-sa)\/(1\.0|2\.0|2\.5|3\.0|4\.0)|publicdomain\/(zero|mark)\/1\.0)\/?$/u.exec(value);
  if (!match) return null;
  if (match[4] === "mark") {
    if (!allowPublicDomainMark) return null;
    return { kind: "PDM", url: "https://creativecommons.org/publicdomain/mark/1.0/" };
  }
  return {
    kind: match[2] === "by" ? "CC-BY" : match[2] === "by-sa" ? "CC-BY-SA" : "CC0",
    url: `https://creativecommons.org/${match[1]}/`,
  };
}

export interface OfficialDocument {
  nativeId: string;
  title: string;
  text: string;
  licence: { kind: "CC0" | "PDM" | "CC-BY" | "CC-BY-SA" | "OPL-3.0"; url: string; attribution?: string };
  responseSha256: string;
  textSha256: string;
}

function stripHtmlAndNormalize(raw: string, maxChars = 1000): string {
  return raw
    .replace(/<[^>]{1,200}>/gu, " ")
    .replace(/[\t\r\n ]+/gu, " ")
    .trim()
    .normalize("NFC")
    .slice(0, maxChars);
}

function readIiifLanguageMap(value: unknown, maxChars = 1000): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "";
  const map = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const [lang, entries] of Object.entries(map)) {
    if (!Array.isArray(entries)) continue;
    const cleaned = entries
      .filter((item): item is string => typeof item === "string")
      .map((item) => stripHtmlAndNormalize(item, maxChars))
      .filter(Boolean);
    if (!cleaned.length) continue;
    parts.push(lang === "none" ? cleaned.join("; ") : `[${lang}] ${cleaned.join("; ")}`);
    if (parts.join(" | ").length >= maxChars) break;
  }
  return parts.join(" | ").slice(0, maxChars);
}

function boundedJsonParse(body: Buffer): Record<string, unknown> {
  if (!Buffer.isBuffer(body) || body.byteLength > 1024 * 1024) invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); } catch { return invalid(); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) invalid();
  const stack: Array<{ value: unknown; depth: number }> = [{ value: parsed, depth: 1 }];
  let values = 0;
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (++values > 200_000 || depth > 64) invalid();
    if (typeof value === "object" && value !== null) {
      for (const child of Object.values(value)) {
        stack.push({ value: child, depth: depth + (typeof child === "object" && child !== null ? 1 : 0) });
      }
    }
  }
  return parsed as Record<string, unknown>;
}

/** Bounded IIIF Presentation API 3.0 Manifest parser. Never dereferences image or annotation URLs. */
export function parseOfficialIiifV3Manifest(body: Buffer, expectedId: string): OfficialDocument {
  const itemId = locItemId(expectedId);
  if (!itemId) return invalid();
  const manifest = boundedJsonParse(body);
  const context = manifest["@context"];
  const validContext = context === IIIF_PRESENTATION_V3_CONTEXT
    || (Array.isArray(context) && context.length > 0 && context[context.length - 1] === IIIF_PRESENTATION_V3_CONTEXT);
  if (!validContext || manifest.type !== "Manifest") return invalid();

  const expectedHttps = `${LOC_ARCHIVE_BASE}/item/${itemId}/manifest.json`;
  const expectedHttp = `http://www.loc.gov/item/${itemId}/manifest.json`;
  if (manifest.id !== expectedHttps && manifest.id !== expectedHttp) return invalid();

  if (typeof manifest.rights !== "string") return invalid();
  const licence = licensedUrl(manifest.rights.trim(), true);
  if (!licence) return invalid();

  const title = readIiifLanguageMap(manifest.label, 1000);
  if (!title) return invalid();

  const lines: string[] = [
    `IIIF Presentation 3.0 Manifest: ${title}`,
    `Manifest ID: ${expectedHttps}`,
    `Rights: ${licence.kind} (${licence.url})`,
  ];

  const viewingDirection = typeof manifest.viewingDirection === "string" ? manifest.viewingDirection.trim() : "";
  if (["left-to-right", "right-to-left", "top-to-bottom", "bottom-to-top"].includes(viewingDirection)) {
    lines.push(`Viewing Direction: ${viewingDirection}`);
  }
  if (Array.isArray(manifest.behavior)) {
    const behaviors = manifest.behavior.filter((b): b is string => typeof b === "string" && /^[a-z0-9-]{1,40}$/u.test(b)).slice(0, 8);
    if (behaviors.length) lines.push(`Behavior: ${behaviors.join(", ")}`);
  }

  const summary = readIiifLanguageMap(manifest.summary, 2000);
  if (summary) lines.push(`Summary: ${summary}`);

  if (typeof manifest.requiredStatement === "object" && manifest.requiredStatement !== null && !Array.isArray(manifest.requiredStatement)) {
    const req = manifest.requiredStatement as Record<string, unknown>;
    const reqLabel = readIiifLanguageMap(req.label, 200) || "Attribution";
    const reqValue = readIiifLanguageMap(req.value, 1000);
    if (reqValue) lines.push(`${reqLabel}: ${reqValue}`);
  }

  if (Array.isArray(manifest.provider)) {
    const providers = manifest.provider
      .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null && !Array.isArray(p))
      .map((p) => readIiifLanguageMap(p.label, 200))
      .filter(Boolean)
      .slice(0, 8);
    if (providers.length) lines.push(`Provider: ${providers.join("; ")}`);
  }

  if (Array.isArray(manifest.metadata)) {
    const metaLines: string[] = [];
    for (const entry of manifest.metadata.slice(0, MAX_IIIF_METADATA_ENTRIES)) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const k = readIiifLanguageMap(obj.label, 200);
      const v = readIiifLanguageMap(obj.value, 1000);
      if (k && v) metaLines.push(`- ${k}: ${v}`);
    }
    if (metaLines.length) {
      lines.push("Metadata:");
      lines.push(...metaLines);
    }
  }

  if (!Array.isArray(manifest.items)) return invalid();
  const canvases = manifest.items.filter(
    (item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item) && item.type === "Canvas",
  );
  lines.push(`Canvases: ${canvases.length} total${canvases.length > MAX_IIIF_CANVASES ? ` (listing first ${MAX_IIIF_CANVASES})` : ""}`);
  for (let i = 0; i < Math.min(canvases.length, MAX_IIIF_CANVASES); i++) {
    const canvas = canvases[i]!;
    const cLabel = readIiifLanguageMap(canvas.label, 200) || `Canvas ${i + 1}`;
    const dims = typeof canvas.width === "number" && typeof canvas.height === "number" ? ` (${canvas.width}x${canvas.height})` : "";
    const cId = typeof canvas.id === "string" && /^https?:\/\//u.test(canvas.id) ? ` [${canvas.id.slice(0, 200)}]` : "";
    lines.push(`${i + 1}. ${cLabel}${dims}${cId}`);
  }

  const plain = lines.join("\n").trim().normalize("NFC");
  if (!plain || plain.length > MAX_DOCUMENT_CHARACTERS) return invalid();
  return {
    nativeId: expectedId,
    title,
    text: plain,
    licence,
    responseSha256: createHash("sha256").update(body).digest("hex"),
    textSha256: createHash("sha256").update(plain).digest("hex"),
  };
}

/** Parse one bounded, source-identified official document. Never dereference a URL in the payload. */
export function parseOfficialDocument(
  body: Buffer,
  expectedId: string,
  provider: OfficialDocumentProvider = "europe_pmc",
): OfficialDocument {
  if (provider==="uk_hansard") return readHansard(body,boundedJsonParse(body),expectedId);
  if (provider === "loc_iiif_v3") return parseOfficialIiifV3Manifest(body, expectedId);
  if (!Buffer.isBuffer(body) || body.byteLength > 1024 * 1024 || !pmcid(expectedId)) return invalid();
  let xml: string;
  try { xml = new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { return invalid(); }
  const stack: string[] = [];
  let nodes = 0, characters = 0, roots = 0, title = "", articleId = "", capturingId = false, articleIds = 0;
  let licence: OfficialDocument["licence"] | null = null, licences = 0, bodyCount = 0;
  const text: string[] = [];
  const path = () => stack.join("/");
  const isNarrative = () => stack[1] === "body" && stack.length > 2
    && !stack.some(tag => tag.startsWith("foreign:") || NON_NARRATIVE_ELEMENTS.has(tag));
  const append = (value: string) => {
    characters += value.length;
    if (characters > MAX_DOCUMENT_CHARACTERS) invalid();
    text.push(value);
  };
  const parser = strictXmlParser();
  parser.onerror = invalid;
  parser.ondoctype = value => { if (value.includes("[")) invalid(); };
  parser.onopentag = tag => {
    if (++nodes > 100_000 || stack.length >= 64 || Object.keys(tag.attributes).length > 64) invalid();
    // Only unnamespaced JATS elements can establish article identity or grant rights.
    stack.push(tag.uri ? `foreign:${tag.local}` : tag.local);
    if (stack.length === 1 && (++roots !== 1 || path() !== "article")) invalid();
    const here = path();
    if (here === "article/front/article-meta/article-id") {
      const type = tag.attributes["pub-id-type"]?.value;
      capturingId = type === "pmc" || type === "pmcid";
      if (capturingId && ++articleIds > 1) invalid();
    }
    if (here === "article/front/article-meta/permissions/license") {
      if (++licences > 1) invalid();
      const href = Object.values(tag.attributes).find(attribute => attribute.uri === XLINK && attribute.local === "href");
      licence = href ? licensedUrl(href.value) : null;
      if (!licence) invalid();
    }
    if (here === "article/body" && ++bodyCount > 1) invalid();
    // A separate rights assertion in narrative content makes the article-level licence insufficient.
    if (isNarrative() && (tag.local === "permissions" || tag.local === "attrib")) invalid();
    if (isNarrative() && PARAGRAPH_BOUNDARIES.has(tag.local)) append("\n");
  };
  const captureText = (value: string) => {
    if (++nodes > 100_000) invalid();
    const here = path();
    if (capturingId && here === "article/front/article-meta/article-id") articleId += value;
    if (here === "article/front/article-meta/title-group/article-title" || here.startsWith("article/front/article-meta/title-group/article-title/")) title += value;
    if (isNarrative()) append(value);
  };
  parser.ontext = captureText;
  parser.oncdata = captureText;
  parser.onclosetag = () => {
    if (path() === "article/front/article-meta/article-id") capturingId = false;
    stack.pop();
  };
  try { parser.write(xml).close(); } catch { return invalid(); }
  const normalizedId = articleId.trim().replace(/^(?:PMC)?([1-9][0-9]*)$/u, "PMC$1");
  const plain = text.join("").replace(/[\t\r ]+/gu, " ").replace(/ *\n */gu, "\n").replace(/\n{3,}/gu, "\n\n").trim().normalize("NFC");
  if (normalizedId !== expectedId || articleIds !== 1 || licences !== 1 || !licence || bodyCount !== 1 || !plain) return invalid();
  return { nativeId: expectedId, title: title.replace(/\s+/gu, " ").trim().normalize("NFC").slice(0, 1000), text: plain, licence,
    responseSha256: createHash("sha256").update(body).digest("hex"), textSha256: createHash("sha256").update(plain).digest("hex") };
}
