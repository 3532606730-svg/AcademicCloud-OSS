import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { HandbookCapabilityMatrixDocument, HandbookCapabilityStatus } from "../directory/matrix-model.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { findGlobalAcademicDatabase, type DatabaseCapabilityMatrix, type GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import type { SourceManifestV1 } from "./manifest.js";
import { ResearchSourceError } from "./model.js";
import { createOaiPmhCatalogEntry, createOaiPmhFindingList, type OaiPmhSourceConfig } from "./oai-pmh.js";
import {
  computeSharedSourcesSha256, isSupportedSharedProtocol, SOURCE_KEY_RE,
  validateSharedSourceEntry, validateSharedSourcesFeed,
  type DynamicOaiPmhConfig, type DynamicSruConfig, type SharedSourceManifestEntry, type SharedSourcesFeedSnapshot,
} from "./shared-manifests-model.js";
import { createSruCatalogEntry, createSruFindingList, type SruCatalogConfig } from "./sru-catalog.js";

export type { SharedSourceManifestEntry, SharedSourcesFeedSnapshot } from "./shared-manifests-model.js";
export { computeSharedSourcesSha256, isSupportedSharedProtocol, SUPPORTED_SHARED_SOURCE_PROTOCOLS, validateSharedSourcesFeed } from "./shared-manifests-model.js";

interface SharedManifestRow {
  source_key: string;
  handbook_entry_id: string | null;
  handbook_address: string | null;
  display_name: string;
  native_name: string;
  region: string;
  protocol: string;
  auth_model: string;
  auth_guidance: string;
  manifest_json: string;
  capability_status: string;
  reading_depth: string;
  description: string;
  licence_json: string;
  manifest_version: number;
  status: "active" | "withdrawn";
  updated_by_account_id: string;
  created_at: string;
  updated_at: string;
}

export interface AdminSharedSourceRecord extends SharedSourceManifestEntry {
  status: "active" | "withdrawn";
  updatedByAccountId: string;
  createdAt: string;
  supported: boolean;
}

export interface SharedSourceRegistrationInput {
  sourceKey: string;
  handbookEntryId?: string | null;
  handbookAddress?: string | null;
  displayName: string;
  nativeName?: string;
  region?: GlobalDatabaseCatalogEntry["region"];
  protocol: string;
  authModel?: "free" | "institutional_or_key";
  authGuidance?: string;
  manifest: Record<string, unknown>;
  capabilityStatus?: HandbookCapabilityStatus;
  readingDepth?: GlobalDatabaseCatalogEntry["capabilities"] extends never ? never : SharedSourceManifestEntry["readingDepth"];
  description?: string;
  licence?: SharedSourceManifestEntry["licence"];
}

function rowToEntry(row: SharedManifestRow): SharedSourceManifestEntry {
  return {
    sourceKey: row.source_key,
    handbookEntryId: row.handbook_entry_id,
    handbookAddress: row.handbook_address,
    displayName: row.display_name,
    nativeName: row.native_name,
    region: row.region as SharedSourceManifestEntry["region"],
    protocol: row.protocol,
    authModel: row.auth_model as SharedSourceManifestEntry["authModel"],
    authGuidance: row.auth_guidance,
    manifest: JSON.parse(row.manifest_json) as Record<string, unknown>,
    capabilityStatus: row.capability_status as HandbookCapabilityStatus,
    readingDepth: row.reading_depth as SharedSourceManifestEntry["readingDepth"],
    description: row.description,
    licence: JSON.parse(row.licence_json) as SharedSourceManifestEntry["licence"],
    manifestVersion: row.manifest_version,
    updatedAt: row.updated_at,
  };
}

function capabilitiesFor(entry: SharedSourceManifestEntry): DatabaseCapabilityMatrix {
  const blocked = entry.authModel === "institutional_or_key" || entry.capabilityStatus === "auth_required";
  if (blocked) {
    return {
      bibliographicSearch: "auth_required", abstractRetrieval: "auth_required", fulltextSearch: "auth_required",
      fulltextRead: "auth_required", originalAccess: "auth_required", pageLocator: "unsupported", citationVerification: "auth_required",
    };
  }
  const hasFulltext = entry.readingDepth === "fulltext";
  const hasAbstract = hasFulltext || entry.readingDepth === "abstract" || entry.readingDepth === "snippet";
  return {
    bibliographicSearch: "supported",
    abstractRetrieval: hasAbstract ? "supported" : "partial",
    fulltextSearch: hasFulltext ? "supported" : "unsupported",
    fulltextRead: hasFulltext ? "supported" : "unsupported",
    originalAccess: entry.licence.fulltext === "link" || entry.licence.fulltext === "licensed" ? "partial" : "unsupported",
    pageLocator: "unsupported",
    citationVerification: "partial",
  };
}

function toOaiConfig(entry: SharedSourceManifestEntry): OaiPmhSourceConfig {
  const cfg = entry.manifest as unknown as DynamicOaiPmhConfig;
  return {
    key: entry.sourceKey, name: entry.displayName, nativeName: entry.nativeName, region: entry.region,
    domain: entry.description || entry.displayName, officialPortalUrl: cfg.officialPortalUrl,
    endpointUrl: cfg.endpointUrl, metadataPrefix: cfg.metadataPrefix,
    ...(cfg.setSpec ? { setSpec: cfg.setSpec } : {}),
    ...(cfg.recordUrlPrefix ? { recordUrlPrefix: cfg.recordUrlPrefix } : {}),
    authGuidance: entry.authGuidance || "Dynamically registered OAI-PMH 2.0 metadata source.",
    capabilities: capabilitiesFor(entry),
  };
}

function toSruConfig(entry: SharedSourceManifestEntry): SruCatalogConfig {
  const cfg = entry.manifest as unknown as DynamicSruConfig;
  return {
    key: entry.sourceKey, name: entry.displayName, nativeName: entry.nativeName, region: entry.region,
    domain: entry.description || entry.displayName, officialPortalUrl: cfg.officialPortalUrl,
    endpointUrl: cfg.endpointUrl, version: cfg.version, recordSchema: cfg.recordSchema, cqlTemplate: cfg.cqlTemplate,
    authGuidance: entry.authGuidance || "Dynamically registered SRU bibliographic source.",
    capabilities: capabilitiesFor(entry),
  };
}

export class SharedSourceManifestService {
  constructor(private readonly database: SqliteDatabase, private readonly now: () => Date = () => new Date()) {}

  private ensureState(): { registryVersion: number; updatedAt: string } {
    const row = this.database.prepare<[], { registry_version: number; updated_at: string }>(
      "SELECT registry_version, updated_at FROM shared_source_registry_state WHERE id = 1",
    ).get();
    if (row) return { registryVersion: row.registry_version, updatedAt: row.updated_at };
    const ts = this.now().toISOString();
    this.database.prepare("INSERT OR IGNORE INTO shared_source_registry_state (id, registry_version, updated_at) VALUES (1, 1, ?)").run(ts);
    return { registryVersion: 1, updatedAt: ts };
  }

  private bumpRegistryVersion(ts: string): number {
    this.ensureState();
    this.database.prepare("UPDATE shared_source_registry_state SET registry_version = registry_version + 1, updated_at = ? WHERE id = 1").run(ts);
    return (this.database.prepare<[], { registry_version: number }>("SELECT registry_version FROM shared_source_registry_state WHERE id = 1").get()!).registry_version;
  }

  private requireOwner(actor: AuthenticatedAccount): void {
    if (actor.role !== "owner") throw Object.assign(new Error("forbidden"), { statusCode: 403 });
  }

  registerOrUpdate(actor: AuthenticatedAccount, input: SharedSourceRegistrationInput): { record: AdminSharedSourceRecord; registryVersion: number } {
    this.requireOwner(actor);
    if (findGlobalAcademicDatabase(input.sourceKey)) {
      throw new ResearchSourceError("concurrent_change", "/sourceKey");
    }
    const validated = validateSharedSourceEntry(input, false);
    const ts = this.now().toISOString();
    return this.database.transaction(() => {
      const existing = this.database.prepare<[string], SharedManifestRow>(
        "SELECT * FROM shared_source_manifests WHERE source_key = ?",
      ).get(validated.sourceKey);
      const nextVer = existing ? existing.manifest_version + 1 : 1;
      const createdAt = existing?.created_at ?? ts;
      this.database.prepare(`
        INSERT INTO shared_source_manifests (
          source_key, handbook_entry_id, handbook_address, display_name, native_name, region, protocol,
          auth_model, auth_guidance, manifest_json, capability_status, reading_depth, description,
          licence_json, manifest_version, status, updated_by_account_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
        ON CONFLICT(source_key) DO UPDATE SET
          handbook_entry_id = excluded.handbook_entry_id, handbook_address = excluded.handbook_address,
          display_name = excluded.display_name, native_name = excluded.native_name, region = excluded.region,
          protocol = excluded.protocol, auth_model = excluded.auth_model, auth_guidance = excluded.auth_guidance,
          manifest_json = excluded.manifest_json, capability_status = excluded.capability_status,
          reading_depth = excluded.reading_depth, description = excluded.description, licence_json = excluded.licence_json,
          manifest_version = excluded.manifest_version, status = 'active',
          updated_by_account_id = excluded.updated_by_account_id, updated_at = excluded.updated_at
      `).run(
        validated.sourceKey, validated.handbookEntryId, validated.handbookAddress, validated.displayName, validated.nativeName,
        validated.region, validated.protocol, validated.authModel, validated.authGuidance, JSON.stringify(validated.manifest),
        validated.capabilityStatus, validated.readingDepth, validated.description, JSON.stringify(validated.licence),
        nextVer, actor.id, createdAt, ts,
      );
      const registryVersion = this.bumpRegistryVersion(ts);
      const saved = this.database.prepare<[string], SharedManifestRow>("SELECT * FROM shared_source_manifests WHERE source_key = ?").get(validated.sourceKey)!;
      return {
        record: { ...rowToEntry(saved), status: saved.status, updatedByAccountId: saved.updated_by_account_id, createdAt: saved.created_at, supported: isSupportedSharedProtocol(saved.protocol) },
        registryVersion,
      };
    })();
  }

  withdraw(actor: AuthenticatedAccount, sourceKey: string): { sourceKey: string; status: "withdrawn"; registryVersion: number } {
    this.requireOwner(actor);
    if (!SOURCE_KEY_RE.test(sourceKey)) throw new ResearchSourceError("invalid_input", "/sourceKey");
    const ts = this.now().toISOString();
    return this.database.transaction(() => {
      const existing = this.database.prepare<[string], SharedManifestRow>("SELECT * FROM shared_source_manifests WHERE source_key = ?").get(sourceKey);
      if (!existing) throw new ResearchSourceError("not_found");
      this.database.prepare(
        "UPDATE shared_source_manifests SET status = 'withdrawn', manifest_version = manifest_version + 1, updated_by_account_id = ?, updated_at = ? WHERE source_key = ?",
      ).run(actor.id, ts, sourceKey);
      const registryVersion = this.bumpRegistryVersion(ts);
      return { sourceKey, status: "withdrawn" as const, registryVersion };
    })();
  }

  listAll(actor: AuthenticatedAccount): { registryVersion: number; updatedAt: string; records: AdminSharedSourceRecord[] } {
    this.requireOwner(actor);
    const state = this.ensureState();
    const rows = this.database.prepare<[], SharedManifestRow>("SELECT * FROM shared_source_manifests ORDER BY source_key ASC").all();
    return {
      ...state,
      records: rows.map((r) => ({ ...rowToEntry(r), status: r.status, updatedByAccountId: r.updated_by_account_id, createdAt: r.created_at, supported: isSupportedSharedProtocol(r.protocol) })),
    };
  }

  buildFeedSnapshot(): SharedSourcesFeedSnapshot {
    const state = this.ensureState();
    const rows = this.database.prepare<[], SharedManifestRow>(
      "SELECT * FROM shared_source_manifests WHERE status = 'active' ORDER BY source_key ASC",
    ).all();
    const entries = rows.map(rowToEntry);
    return { schemaVersion: 1, registryVersion: state.registryVersion, updatedAt: state.updatedAt, sha256: computeSharedSourcesSha256(entries), entries };
  }

  /** Atomically replaces the local device mirror after verifying schema & SHA-256 integrity. */
  applyFeedSnapshot(raw: unknown): SharedSourcesFeedSnapshot {
    const feed = validateSharedSourcesFeed(raw);
    const keys = new Set(feed.entries.map((e) => e.sourceKey));
    this.database.transaction(() => {
      const existingKeys = this.database.prepare<[], { source_key: string }>("SELECT source_key FROM shared_source_manifests WHERE status = 'active'").all();
      for (const row of existingKeys) {
        if (!keys.has(row.source_key)) {
          this.database.prepare("UPDATE shared_source_manifests SET status = 'withdrawn', updated_at = ? WHERE source_key = ?").run(feed.updatedAt, row.source_key);
        }
      }
      for (const e of feed.entries) {
        this.database.prepare(`
          INSERT INTO shared_source_manifests (
            source_key, handbook_entry_id, handbook_address, display_name, native_name, region, protocol,
            auth_model, auth_guidance, manifest_json, capability_status, reading_depth, description,
            licence_json, manifest_version, status, updated_by_account_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'synced', ?, ?)
          ON CONFLICT(source_key) DO UPDATE SET
            handbook_entry_id = excluded.handbook_entry_id, handbook_address = excluded.handbook_address,
            display_name = excluded.display_name, native_name = excluded.native_name, region = excluded.region,
            protocol = excluded.protocol, auth_model = excluded.auth_model, auth_guidance = excluded.auth_guidance,
            manifest_json = excluded.manifest_json, capability_status = excluded.capability_status,
            reading_depth = excluded.reading_depth, description = excluded.description, licence_json = excluded.licence_json,
            manifest_version = excluded.manifest_version, status = 'active', updated_at = excluded.updated_at
        `).run(
          e.sourceKey, e.handbookEntryId, e.handbookAddress, e.displayName, e.nativeName, e.region, e.protocol,
          e.authModel, e.authGuidance, JSON.stringify(e.manifest), e.capabilityStatus, e.readingDepth, e.description,
          JSON.stringify(e.licence), e.manifestVersion, e.updatedAt, e.updatedAt,
        );
      }
      this.database.prepare("INSERT INTO shared_source_registry_state (id, registry_version, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET registry_version = excluded.registry_version, updated_at = excluded.updated_at")
        .run(feed.registryVersion, feed.updatedAt);
    })();
    return feed;
  }

  toCatalogEntry(entry: SharedSourceManifestEntry): GlobalDatabaseCatalogEntry | null {
    if (!isSupportedSharedProtocol(entry.protocol)) return null;
    if (entry.protocol === "oai_pmh_v1") {
      const built = createOaiPmhCatalogEntry(toOaiConfig(entry));
      return entry.authModel === "institutional_or_key" ? { ...built, authModel: "institutional_or_key", capabilities: capabilitiesFor(entry) } : built;
    }
    if (entry.protocol === "sru_v1") {
      const built = createSruCatalogEntry(toSruConfig(entry));
      return entry.authModel === "institutional_or_key" ? { ...built, authModel: "institutional_or_key", capabilities: capabilitiesFor(entry) } : built;
    }
    const manifest = entry.manifest as unknown as SourceManifestV1;
    return {
      key: entry.sourceKey,
      name: entry.displayName,
      nativeName: entry.nativeName,
      region: entry.region,
      domain: entry.description || entry.displayName,
      provenanceTier: "academic_database",
      authModel: entry.authModel,
      authGuidance: entry.authGuidance || "Dynamically registered academic database source.",
      wireFormat: "json",
      usesGenericJsonMapping: true,
      defaultFederated: false,
      officialPortalUrl: entry.handbookAddress ?? manifest.baseUrl,
      capabilities: capabilitiesFor(entry),
      manifest,
    };
  }

  listActiveCatalogEntries(): GlobalDatabaseCatalogEntry[] {
    const rows = this.database.prepare<[], SharedManifestRow>(
      "SELECT * FROM shared_source_manifests WHERE status = 'active' ORDER BY source_key ASC",
    ).all();
    return rows.map((r) => this.toCatalogEntry(rowToEntry(r))).filter((v): v is GlobalDatabaseCatalogEntry => v !== null);
  }

  findCatalogEntry(sourceKey: string): GlobalDatabaseCatalogEntry | null {
    if (!SOURCE_KEY_RE.test(sourceKey)) return null;
    const row = this.database.prepare<[string], SharedManifestRow>(
      "SELECT * FROM shared_source_manifests WHERE source_key = ? AND status = 'active'",
    ).get(sourceKey);
    return row ? this.toCatalogEntry(rowToEntry(row)) : null;
  }

  findingListFor(sourceKey: string) {
    if (!SOURCE_KEY_RE.test(sourceKey)) return null;
    const row = this.database.prepare<[string], SharedManifestRow>(
      "SELECT * FROM shared_source_manifests WHERE source_key = ? AND status = 'active'",
    ).get(sourceKey);
    if (!row) return null;
    const entry = rowToEntry(row);
    if (entry.protocol === "oai_pmh_v1") return createOaiPmhFindingList(toOaiConfig(entry));
    if (entry.protocol === "sru_v1") return createSruFindingList(toSruConfig(entry));
    return null;
  }

  /** Overlays active dynamic handbook mappings onto a capability matrix copy without mutating the static artifact. */
  overlayCapabilityMatrix(matrix: HandbookCapabilityMatrixDocument): HandbookCapabilityMatrixDocument {
    const rows = this.database.prepare<[], SharedManifestRow>(
      "SELECT * FROM shared_source_manifests WHERE status = 'active' AND handbook_entry_id IS NOT NULL",
    ).all();
    if (!rows.length) return matrix;
    const byHandbook = new Map(rows.map((r) => [r.handbook_entry_id!, rowToEntry(r)]));
    const updatedEntries = matrix.entries.map((item) => {
      const dyn = byHandbook.get(item.handbookId);
      if (!dyn) return item;
      const supported = isSupportedSharedProtocol(dyn.protocol);
      const caps = capabilitiesFor(dyn);
      return {
        ...item,
        status: supported ? dyn.capabilityStatus : item.status,
        catalogKey: dyn.sourceKey,
        relation: supported ? "dynamic_shared_source" : item.relation,
        capabilities: supported ? {
          bibliographicSearch: caps.bibliographicSearch,
          abstractRetrieval: caps.abstractRetrieval,
          fulltextSearch: caps.fulltextSearch,
          fulltextRead: caps.fulltextRead,
          originalAccess: caps.originalAccess,
          citationVerification: caps.citationVerification,
        } : item.capabilities,
        reason: supported ? (dyn.description || item.reason) : `${item.reason} (requires newer client for protocol ${dyn.protocol})`.trim(),
      };
    });
    const summary: Record<HandbookCapabilityStatus, number> = { live_verified: 0, auth_required: 0, navigation_only: 0, unavailable: 0 };
    for (const e of updatedEntries) summary[e.status] = (summary[e.status] ?? 0) + 1;
    return {
      ...matrix,
      entries: updatedEntries,
      summary,
    };
  }
}
