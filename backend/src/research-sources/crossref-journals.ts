import { journalDoiUrl, type JournalIssn } from "../directory/crossref-journal-links.js";
import type { DatabaseCapabilityMatrix, DatabaseRegion, GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { mapRecords, validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError, type SourceRequestScope } from "./ports.js";
import { parseSourceJson } from "./source-json.js";

const CROSSREF_ORIGIN = "https://api.crossref.org";
const CROSSREF_SELECT = "DOI,title,ISSN,container-title,issued,published-print,published-online,volume,issue,page,type,author";

export function journalTitlePath(issn: JournalIssn, query: string, rows: number) {
  const fields = ["DOI", "title", "ISSN", "container-title", "issued", "published-print", "published-online", "volume", "issue", "page", "type", "author"];
  const params = new URLSearchParams({ "query.title": query, filter: "type:journal-article", rows: String(rows), select: fields.join(",") });
  return "/journals/" + issn + "/works?" + params;
}

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ResearchSourceRequestError("invalid_response");
  return input as Record<string, unknown>;
}

function date(raw: unknown) {
  if (!raw || typeof raw !== "object" || !("date-parts" in raw)) return null;
  const parts = Array.isArray(raw["date-parts"]) && raw["date-parts"][0];
  if (!Array.isArray(parts) || !parts.length || parts.length > 3 || !parts.every(Number.isSafeInteger) ||
      parts[0] < 1000 || parts[0] > 9999 || (parts.length > 1 && (parts[1] < 1 || parts[1] > 12)) ||
      (parts.length > 2 && (parts[2] < 1 || parts[2] > 31))) return null;
  return parts.map((part, i) => String(part).padStart(i ? 2 : 4, "0")).join("-");
}

export function parseJournalWorks(manifest: SourceManifestV1, raw: unknown, issn: JournalIssn, account: string) {
  const data = object(raw), message = object(data.message);
  if (data.status !== "ok" || data["message-type"] !== "work-list" || !Array.isArray(message.items) ||
      !Number.isSafeInteger(message["total-results"]) || Number(message["total-results"]) < message.items.length) {
    throw new ResearchSourceRequestError("invalid_response");
  }
  const byDoi = new Map<string, Record<string, unknown>>();
  for (const row of message.items) {
    const item = object(row);
    if (item.type !== "journal-article" || !Array.isArray(item.ISSN) || !item.ISSN.includes(issn) ||
        typeof item.DOI !== "string" || !journalDoiUrl(item.DOI) || !Array.isArray(item["container-title"]) ||
        typeof item["container-title"][0] !== "string" || !item["container-title"][0].trim()) {
      throw new ResearchSourceRequestError("invalid_response");
    }
    byDoi.set(item.DOI, item);
  }
  const { records, total } = mapRecords(manifest, raw, account);
  if (records.length !== byDoi.size) throw new ResearchSourceRequestError("invalid_response");
  return {
    total,
    records: records.map((record) => {
      const item = byDoi.get(record.nativeId)!;
      const print = date(item["published-print"]), online = date(item["published-online"]);
      const issue = [["volume", "vol. "], ["issue", "no. "], ["page", "pp. "]] as const;
      const citation = issue.flatMap(([field, label]) => {
        const value = item[field];
        return typeof value === "string" && value.trim() && value.length <= 110 ? [label + value] : [];
      });
      const viewing = ["ISSN " + issn, print && "Print · " + print, online && "Online · " + online].filter((s): s is string => !!s);
      return {
        ...record, date: print ?? online ?? date(item.issued),
        container: [record.container, ...citation].filter(Boolean).join(", "),
        url: journalDoiUrl(record.nativeId), snippet: null, originalConditions: { viewing, rights: [] },
      };
    }),
  };
}

export type CrossrefVenueScopeKind =
  | { readonly kind: "issn"; readonly issn: string; readonly workType?: string }
  | { readonly kind: "prefix"; readonly prefix: string; readonly workType?: string }
  | { readonly kind: "member"; readonly memberId: number; readonly workType?: string };

export interface CrossrefVenueSpec {
  readonly key: string;
  readonly name: string;
  readonly nativeName: string;
  readonly region: DatabaseRegion;
  readonly domain: string;
  readonly officialPortalUrl: string;
  readonly scope: CrossrefVenueScopeKind;
  readonly authGuidance: string;
}

export const CROSSREF_VENUES: readonly CrossrefVenueSpec[] = Object.freeze([
  {
    key: "crossref_brill_prefix", name: "Crossref · Brill Open DOI Metadata (10.1163)",
    nativeName: "Brill 出版物 · Crossref DOI 开放书目", region: "global",
    domain: "Brill Sinology, Asian studies, monographs and journal DOI records deposited under prefix 10.1163",
    officialPortalUrl: "https://brill.com/browse?level=parent", scope: { kind: "prefix", prefix: "10.1163" },
    authGuidance: "Free public Crossref DOI metadata (prefix 10.1163). Full text follows Brill institutional subscription or OA terms.",
  },
  {
    key: "crossref_cup_journals", name: "Crossref · Cambridge University Press Journals",
    nativeName: "剑桥大学出版社期刊 · Crossref DOI 开放书目", region: "global",
    domain: "Journal article DOI records deposited by Cambridge University Press (Crossref member 56)",
    officialPortalUrl: "https://www.cambridge.org/core", scope: { kind: "member", memberId: 56, workType: "journal-article" },
    authGuidance: "Free public Crossref DOI metadata (member 56). Full text follows Cambridge Core institutional or OA access.",
  },
  {
    key: "crossref_oup_monographs", name: "Crossref · Oxford University Press Monographs",
    nativeName: "牛津大学出版社专著 · Crossref DOI 开放书目", region: "global",
    domain: "Academic monograph DOI records deposited by Oxford University Press (Crossref member 286)",
    officialPortalUrl: "https://academic.oup.com", scope: { kind: "member", memberId: 286, workType: "monograph" },
    authGuidance: "Free public Crossref DOI metadata (member 286, monographs). Full text follows Oxford Scholarship Online access terms.",
  },
  {
    key: "crossref_tandf_journals", name: "Crossref · Taylor & Francis Journals (10.1080)",
    nativeName: "Taylor & Francis 期刊 · Crossref DOI 开放书目", region: "global",
    domain: "Taylor & Francis journal article DOI metadata under prefix 10.1080",
    officialPortalUrl: "https://www.tandfonline.com", scope: { kind: "prefix", prefix: "10.1080", workType: "journal-article" },
    authGuidance: "Free public Crossref DOI metadata (prefix 10.1080). Full text follows Taylor & Francis subscription or OA terms.",
  },
  {
    key: "crossref_tandf_ebooks", name: "Crossref · Routledge / T&F Books (10.4324)",
    nativeName: "Taylor & Francis / Routledge 图书 · Crossref DOI 开放书目", region: "global",
    domain: "Routledge / Taylor & Francis monograph and chapter DOI metadata under prefix 10.4324",
    officialPortalUrl: "https://www.taylorfrancis.com/", scope: { kind: "prefix", prefix: "10.4324" },
    authGuidance: "Free public Crossref DOI metadata (prefix 10.4324). Full text follows Taylor & Francis eBooks authorization.",
  },
  {
    key: "crossref_springer_works", name: "Crossref · SpringerLink DOI Metadata (10.1007)",
    nativeName: "SpringerLink · Crossref DOI 开放书目", region: "global",
    domain: "Springer journal and book DOI metadata deposited under prefix 10.1007",
    officialPortalUrl: "https://link.springer.com", scope: { kind: "prefix", prefix: "10.1007" },
    authGuidance: "Free public Crossref DOI metadata (prefix 10.1007). Full text follows SpringerLink subscription or OA licence.",
  },
  {
    key: "crossref_wiley_works", name: "Crossref · Wiley Online Library DOI Metadata",
    nativeName: "Wiley Online Library · Crossref DOI 开放书目", region: "global",
    domain: "Wiley journal and reference DOI metadata (Crossref member 311)",
    officialPortalUrl: "https://onlinelibrary.wiley.com", scope: { kind: "member", memberId: 311 },
    authGuidance: "Free public Crossref DOI metadata (member 311). Full text follows Wiley institutional or OA access.",
  },
  {
    key: "crossref_oecd_works", name: "Crossref · OECD iLibrary DOI Metadata (10.1787)",
    nativeName: "OECD iLibrary · Crossref DOI 开放书目", region: "global",
    domain: "OECD reports, monographs and datasets deposited under Crossref member 1963",
    officialPortalUrl: "http://www.oecd-ilibrary.org", scope: { kind: "member", memberId: 1963 },
    authGuidance: "Free public Crossref DOI metadata (member 1963). OECD publications are generally readable online at DOI landing pages.",
  },
  {
    key: "crossref_ssrn_preprints", name: "Crossref · SSRN Working Papers (10.2139)",
    nativeName: "SSRN 工作论文 · Crossref DOI 开放书目", region: "global",
    domain: "SSRN social science and history working paper DOI metadata under prefix 10.2139",
    officialPortalUrl: "https://www.ssrn.com", scope: { kind: "prefix", prefix: "10.2139" },
    authGuidance: "Free public Crossref DOI metadata (prefix 10.2139). Working paper downloads follow SSRN access terms.",
  },
]);

function venueBasePath(scope: CrossrefVenueScopeKind): string {
  if (scope.kind === "issn") return `/journals/${scope.issn}/works`;
  if (scope.kind === "prefix") return `/prefixes/${scope.prefix}/works`;
  return `/members/${scope.memberId}/works`;
}

export function buildCrossrefVenuePath(scope: CrossrefVenueScopeKind, query: string, rows: number): string {
  const trimmed = query.normalize("NFC").trim();
  if (!trimmed || trimmed.length > 300 || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) {
    throw new ResearchSourceRequestError("invalid_response");
  }
  const params = new URLSearchParams({
    "query.title": trimmed,
    rows: String(Math.max(1, Math.min(15, Math.trunc(rows)))),
    select: CROSSREF_SELECT,
  });
  if (scope.workType) params.set("filter", `type:${scope.workType}`);
  return `${venueBasePath(scope)}?${params.toString()}`;
}

export function parseCrossrefVenueWorks(
  manifest: SourceManifestV1,
  raw: unknown,
  spec: CrossrefVenueSpec,
  account: string,
): { records: SourceRecord[]; total: number } {
  const data = object(raw), message = object(data.message);
  if (data.status !== "ok" || data["message-type"] !== "work-list" || !Array.isArray(message.items) ||
      !Number.isSafeInteger(message["total-results"]) || Number(message["total-results"]) < message.items.length) {
    throw new ResearchSourceRequestError("invalid_response");
  }
  const byDoi = new Map<string, Record<string, unknown>>();
  for (const row of message.items) {
    const item = object(row);
    if (typeof item.DOI !== "string" || !journalDoiUrl(item.DOI)) continue;
    if (spec.scope.kind === "issn" && (!Array.isArray(item.ISSN) || !item.ISSN.includes(spec.scope.issn))) continue;
    byDoi.set(item.DOI, item);
  }
  const { records, total } = mapRecords(manifest, raw, account);
  const filtered = records
    .filter((rec) => byDoi.has(rec.nativeId))
    .map((record) => {
      const item = byDoi.get(record.nativeId)!;
      const print = date(item["published-print"]), online = date(item["published-online"]);
      const issue = [["volume", "vol. "], ["issue", "no. "], ["page", "pp. "]] as const;
      const citation = issue.flatMap(([field, label]) => {
        const value = item[field];
        return typeof value === "string" && value.trim() && value.length <= 110 ? [label + value] : [];
      });
      const scopeTag = spec.scope.kind === "issn"
        ? `ISSN ${spec.scope.issn}`
        : spec.scope.kind === "prefix"
          ? `DOI Prefix ${spec.scope.prefix}`
          : `Crossref Member ${spec.scope.memberId}`;
      const viewing = [scopeTag, print && "Print · " + print, online && "Online · " + online].filter((s): s is string => !!s);
      return {
        ...record, date: print ?? online ?? date(item.issued),
        container: [record.container, ...citation].filter(Boolean).join(", ") || null,
        url: journalDoiUrl(record.nativeId), snippet: null,
        originalConditions: { viewing, rights: ["Crossref open bibliographic DOI metadata (CC0)."] },
      };
    });
  return { total: total ?? filtered.length, records: filtered };
}

const CROSSREF_VENUE_CAP: DatabaseCapabilityMatrix = {
  bibliographicSearch: "supported", abstractRetrieval: "unsupported", fulltextSearch: "unsupported",
  fulltextRead: "unsupported", originalAccess: "partial", pageLocator: "partial", citationVerification: "supported",
};

function venueManifest(spec: CrossrefVenueSpec): SourceManifestV1 {
  return validateSourceManifest({
    version: 1, label: spec.name.slice(0, 80), baseUrl: CROSSREF_ORIGIN,
    search: {
      method: "GET", path: venueBasePath(spec.scope), params: { "query.title": "{query}", rows: "{pageSize}" },
      pageSize: 10, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" },
    },
    results: {
      items: "/message/items", total: "/message/total-results",
      fields: {
        id: "/DOI", title: "/title/0", creators: { each: "/author", join: ["/given", "/family"] },
        date: "/issued/date-parts/0", container: "/container-title/0", doi: "/DOI", url: "/URL",
      },
    },
    licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
  });
}

export const crossrefVenueEntries: readonly GlobalDatabaseCatalogEntry[] = CROSSREF_VENUES.map((spec) => ({
  key: spec.key, name: spec.name, nativeName: spec.nativeName, region: spec.region, domain: spec.domain,
  provenanceTier: "academic_database", authModel: "free", authGuidance: spec.authGuidance,
  wireFormat: "json", defaultFederated: false, officialPortalUrl: spec.officialPortalUrl,
  capabilities: CROSSREF_VENUE_CAP, manifest: venueManifest(spec),
}));

export const crossrefVenueFindingLists = new Map(
  CROSSREF_VENUES.map((spec) => {
    const manifest = venueManifest(spec);
    return [
      spec.key,
      {
        namespace: `crossref-venue:${spec.key}`,
        useStandardDedup: true as const,
        transport: () => ({ baseUrl: CROSSREF_ORIGIN, responseFormat: "json" as const }),
        path: (query: string) => buildCrossrefVenuePath(spec.scope, query, 10),
        search: (body: Buffer, _query: string, limit: number, account: string) => {
          const parsed = parseCrossrefVenueWorks(manifest, parseSourceJson(body), spec, account);
          return { records: parsed.records.slice(0, limit), total: parsed.total };
        },
      },
    ];
  }),
);

export function isCrossrefVenueRequest(scope: Omit<SourceRequestScope, "deadlineAt">): boolean {
  if (scope.origin !== CROSSREF_ORIGIN || scope.baseUrl !== CROSSREF_ORIGIN || scope.authHeader !== null) return false;
  return CROSSREF_VENUES.some((v) => scope.path.startsWith(`${venueBasePath(v.scope)}?`));
}
