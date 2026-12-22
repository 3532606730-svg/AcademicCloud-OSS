import { createHash } from "node:crypto";
import { normalizeAiProfile } from "../ai-gateway/profile-policy.js";
import type { HandbookCapabilityStatus } from "../directory/matrix-model.js";
import type { DatabaseRegion, ReadingDepth } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1 } from "./manifest.js";
import { ResearchSourceError } from "./model.js";
import type { OaiPmhMetadataPrefix } from "./oai-pmh.js";
import type { SruRecordSchema, SruVersion } from "./sru-catalog.js";

export const SUPPORTED_SHARED_SOURCE_PROTOCOLS = [
  "https_json_v1",
  "oai_pmh_v1",
  "sru_v1",
  "openalex_venue_v1",
  "crossref_journal_v1",
] as const;

export type SupportedSharedSourceProtocol = (typeof SUPPORTED_SHARED_SOURCE_PROTOCOLS)[number];

export interface DynamicOaiPmhConfig {
  endpointUrl: string;
  metadataPrefix: OaiPmhMetadataPrefix;
  setSpec?: string;
  recordUrlPrefix?: string;
  officialPortalUrl: string;
}

export interface DynamicSruConfig {
  endpointUrl: string;
  version: SruVersion;
  recordSchema: SruRecordSchema;
  cqlTemplate: string;
  officialPortalUrl: string;
}

export interface SharedSourceLicence {
  fulltext: "none" | "link" | "licensed";
  aiProcessing: "allowed" | "forbidden";
  cache: "none";
}

export interface SharedSourceManifestEntry {
  sourceKey: string;
  handbookEntryId: string | null;
  handbookAddress: string | null;
  displayName: string;
  nativeName: string;
  region: DatabaseRegion;
  protocol: string;
  authModel: "free" | "institutional_or_key";
  authGuidance: string;
  manifest: Record<string, unknown>;
  capabilityStatus: HandbookCapabilityStatus;
  readingDepth: ReadingDepth;
  description: string;
  licence: SharedSourceLicence;
  manifestVersion: number;
  updatedAt: string;
}

export interface SharedSourcesFeedSnapshot {
  schemaVersion: 1;
  registryVersion: number;
  updatedAt: string;
  sha256: string;
  entries: SharedSourceManifestEntry[];
}

export const SOURCE_KEY_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/u;
export const HANDBOOK_ID_RE = /^hb-[0-9a-f]{10}$/u;
const PROTOCOL_RE = /^[a-z0-9_]{2,40}$/u;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const SECRET_RE = /(sk-[A-Za-z0-9]|AKIA[0-9A-Z]{8}|Bearer\s|-----BEGIN|api[_-]?key=|token=|password)/i;
const REGIONS: readonly DatabaseRegion[] = ["global", "chinese", "classical_chinese", "public_web"];
const AUTH_MODELS = ["free", "institutional_or_key"] as const;
const CAP_STATUSES: readonly HandbookCapabilityStatus[] = ["live_verified", "auth_required", "navigation_only", "unavailable"];
const READING_DEPTHS: readonly ReadingDepth[] = ["fulltext", "iiif_manifest", "abstract", "snippet", "bibliographic_metadata", "webpage_text"];

export function isSupportedSharedProtocol(protocol: string): protocol is SupportedSharedSourceProtocol {
  return (SUPPORTED_SHARED_SOURCE_PROTOCOLS as readonly string[]).includes(protocol);
}

function cleanText(input: unknown, max: number, path: string, required = true): string {
  if (typeof input !== "string" || CONTROL_RE.test(input) || SECRET_RE.test(input)) {
    throw new ResearchSourceError("invalid_manifest", path);
  }
  const v = input.normalize("NFC").trim();
  if ((required && !v) || v.length > max) throw new ResearchSourceError("invalid_manifest", path);
  return v;
}

function cleanHttpsUrl(input: unknown, path: string): string {
  const raw = cleanText(input, 2048, path);
  if (/[\\#]/u.test(raw) || /^https:\/\/[^/]*@/iu.test(raw)) throw new ResearchSourceError("invalid_manifest", path);
  try {
    return normalizeAiProfile({ label: "Shared source", protocol: "openai_compatible", execution: "cloud", baseUrl: raw, modelId: "shared-source" }).baseUrl;
  } catch {
    throw new ResearchSourceError("invalid_manifest", path);
  }
}

export function validateDynamicProtocolManifest(protocol: string, raw: unknown, allowUnknownProtocol: boolean): Record<string, unknown> {
  if (!PROTOCOL_RE.test(protocol)) throw new ResearchSourceError("invalid_manifest", "/protocol");
  if (protocol === "https_json_v1" || protocol === "openalex_venue_v1" || protocol === "crossref_journal_v1") {
    return validateSourceManifest(raw) as unknown as Record<string, unknown>;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ResearchSourceError("invalid_manifest", "/manifest");
  }
  const obj = raw as Record<string, unknown>;
  const serialized = JSON.stringify(obj);
  if (serialized.length > 32_768 || SECRET_RE.test(serialized)) {
    throw new ResearchSourceError("invalid_manifest", "/manifest");
  }
  if (protocol === "oai_pmh_v1") {
    const endpointUrl = cleanHttpsUrl(obj.endpointUrl, "/manifest/endpointUrl");
    const officialPortalUrl = cleanHttpsUrl(obj.officialPortalUrl ?? endpointUrl, "/manifest/officialPortalUrl");
    const prefix = obj.metadataPrefix === "marcxml" ? "marcxml" : obj.metadataPrefix === "oai_dc" ? "oai_dc" : null;
    if (!prefix) throw new ResearchSourceError("invalid_manifest", "/manifest/metadataPrefix");
    const setSpec = obj.setSpec !== undefined ? cleanText(obj.setSpec, 128, "/manifest/setSpec") : undefined;
    const recordUrlPrefix = obj.recordUrlPrefix !== undefined ? cleanHttpsUrl(obj.recordUrlPrefix, "/manifest/recordUrlPrefix") : undefined;
    return { endpointUrl, metadataPrefix: prefix, officialPortalUrl, ...(setSpec ? { setSpec } : {}), ...(recordUrlPrefix ? { recordUrlPrefix } : {}) };
  }
  if (protocol === "sru_v1") {
    const endpointUrl = cleanHttpsUrl(obj.endpointUrl, "/manifest/endpointUrl");
    const officialPortalUrl = cleanHttpsUrl(obj.officialPortalUrl ?? endpointUrl, "/manifest/officialPortalUrl");
    const version = obj.version === "1.1" || obj.version === "1.2" || obj.version === "2.0" ? obj.version : null;
    const recordSchema = obj.recordSchema === "marcxml" || obj.recordSchema === "dc" || obj.recordSchema === "oai_dc" || obj.recordSchema === "dublincore" ? obj.recordSchema : null;
    if (!version || !recordSchema) throw new ResearchSourceError("invalid_manifest", "/manifest");
    const cqlTemplate = cleanText(obj.cqlTemplate, 200, "/manifest/cqlTemplate");
    if (!cqlTemplate.includes("{term}")) throw new ResearchSourceError("invalid_manifest", "/manifest/cqlTemplate");
    return { endpointUrl, version, recordSchema, cqlTemplate, officialPortalUrl };
  }
  if (!allowUnknownProtocol) throw new ResearchSourceError("invalid_manifest", "/protocol");
  return JSON.parse(serialized) as Record<string, unknown>;
}

export function validateSharedSourceEntry(raw: unknown, allowUnknownProtocol: boolean): SharedSourceManifestEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ResearchSourceError("invalid_manifest", "");
  const r = raw as Record<string, unknown>;
  const sourceKey = cleanText(r.sourceKey, 64, "/sourceKey");
  if (!SOURCE_KEY_RE.test(sourceKey)) throw new ResearchSourceError("invalid_manifest", "/sourceKey");
  const handbookEntryId = r.handbookEntryId === null || r.handbookEntryId === undefined ? null : cleanText(r.handbookEntryId, 16, "/handbookEntryId");
  if (handbookEntryId !== null && !HANDBOOK_ID_RE.test(handbookEntryId)) throw new ResearchSourceError("invalid_manifest", "/handbookEntryId");
  const handbookAddress = r.handbookAddress === null || r.handbookAddress === undefined ? null : cleanText(r.handbookAddress, 2048, "/handbookAddress");
  if (handbookAddress !== null && !/^https?:\/\/[^\s/]+\.[^\s]+$/u.test(handbookAddress)) throw new ResearchSourceError("invalid_manifest", "/handbookAddress");
  const displayName = cleanText(r.displayName, 120, "/displayName");
  const nativeName = cleanText(r.nativeName ?? displayName, 120, "/nativeName");
  const region = (r.region ?? "global") as DatabaseRegion;
  if (!REGIONS.includes(region)) throw new ResearchSourceError("invalid_manifest", "/region");
  const protocol = cleanText(r.protocol, 40, "/protocol");
  const authModel = (r.authModel ?? "free") as "free" | "institutional_or_key";
  if (!AUTH_MODELS.includes(authModel)) throw new ResearchSourceError("invalid_manifest", "/authModel");
  const authGuidance = cleanText(r.authGuidance ?? "", 500, "/authGuidance", false);
  const capabilityStatus = (r.capabilityStatus ?? (authModel === "institutional_or_key" ? "auth_required" : "live_verified")) as HandbookCapabilityStatus;
  if (!CAP_STATUSES.includes(capabilityStatus)) throw new ResearchSourceError("invalid_manifest", "/capabilityStatus");
  const readingDepth = (r.readingDepth ?? "bibliographic_metadata") as ReadingDepth;
  if (!READING_DEPTHS.includes(readingDepth)) throw new ResearchSourceError("invalid_manifest", "/readingDepth");
  const description = cleanText(r.description ?? "", 500, "/description", false);
  const manifest = validateDynamicProtocolManifest(protocol, r.manifest, allowUnknownProtocol);
  const lic = (r.licence ?? (manifest as Partial<SourceManifestV1>).licence ?? { fulltext: "link", aiProcessing: "allowed", cache: "none" }) as Record<string, unknown>;
  if (!["none", "link", "licensed"].includes(String(lic.fulltext)) || !["allowed", "forbidden"].includes(String(lic.aiProcessing)) || lic.cache !== "none") {
    throw new ResearchSourceError("invalid_manifest", "/licence");
  }
  const manifestVersion = typeof r.manifestVersion === "number" && Number.isSafeInteger(r.manifestVersion) && r.manifestVersion >= 1 ? r.manifestVersion : 1;
  const updatedAt = typeof r.updatedAt === "string" && r.updatedAt.length >= 10 ? r.updatedAt : new Date().toISOString();
  return {
    sourceKey, handbookEntryId, handbookAddress, displayName, nativeName, region, protocol, authModel, authGuidance,
    manifest, capabilityStatus, readingDepth, description,
    licence: { fulltext: lic.fulltext as "none" | "link" | "licensed", aiProcessing: lic.aiProcessing as "allowed" | "forbidden", cache: "none" },
    manifestVersion, updatedAt,
  };
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function computeSharedSourcesSha256(entries: readonly SharedSourceManifestEntry[]): string {
  const ordered = [...entries].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  return createHash("sha256").update(canonicalJson(ordered)).digest("hex");
}

export function validateSharedSourcesFeed(raw: unknown): SharedSourcesFeedSnapshot {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ResearchSourceError("invalid_manifest", "/sharedSources");
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || typeof obj.registryVersion !== "number" || !Number.isSafeInteger(obj.registryVersion) || obj.registryVersion < 1) {
    throw new ResearchSourceError("invalid_manifest", "/sharedSources/registryVersion");
  }
  if (typeof obj.updatedAt !== "string" || !Array.isArray(obj.entries) || obj.entries.length > 500 || typeof obj.sha256 !== "string") {
    throw new ResearchSourceError("invalid_manifest", "/sharedSources");
  }
  const seen = new Set<string>();
  const entries = obj.entries.map((entry) => {
    const validated = validateSharedSourceEntry(entry, true);
    if (seen.has(validated.sourceKey)) throw new ResearchSourceError("invalid_manifest", "/sharedSources/entries");
    seen.add(validated.sourceKey);
    return validated;
  }).sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  const expectedHash = computeSharedSourcesSha256(entries);
  if (obj.sha256 !== expectedHash) throw new ResearchSourceError("invalid_manifest", "/sharedSources/sha256");
  return { schemaVersion: 1, registryVersion: obj.registryVersion, updatedAt: obj.updatedAt, sha256: expectedHash, entries };
}
