import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { ResearchError } from "./service.js";

export const SUPPORTED_CHECKSUM_ALGORITHMS = ["md5", "sha256"] as const;
export type ChecksumAlgorithm = (typeof SUPPORTED_CHECKSUM_ALGORITHMS)[number];

export const DUPLICATE_LOOKUP_SCOPES = ["all", "personal", "library"] as const;
export type DuplicateLookupScope = (typeof DUPLICATE_LOOKUP_SCOPES)[number];

export const DEFAULT_DUPLICATE_LOOKUP_LIMIT = 25;
export const MAX_DUPLICATE_LOOKUP_LIMIT = 50;

export interface DuplicateLookupInput {
  readonly algorithm: ChecksumAlgorithm;
  readonly checksum: string;
  readonly scope?: DuplicateLookupScope;
  readonly libraryId?: string;
  readonly limit?: number;
}

export interface DuplicateLookupMatch {
  readonly scope: "personal" | "library";
  readonly libraryId: string | null;
  readonly fileId: string;
  readonly displayName: string;
  readonly mediaType: string | null;
  readonly sizeBytes: number;
  readonly createdAt: string;
  readonly recordId: string | null;
  readonly artifactId: string | null;
  readonly versionId: string | null;
}

export interface DuplicateLookupResult {
  readonly algorithm: ChecksumAlgorithm;
  readonly checksum: string;
  readonly matches: readonly DuplicateLookupMatch[];
}

interface RawDuplicateRow {
  owner_domain_id: string;
  file_id: string;
  display_name: string;
  media_type: string | null;
  size_bytes: number;
  created_at: string;
  record_id: string | null;
  artifact_id: string | null;
  version_id: string | null;
}

const CHECKSUM_PATTERN = /^[A-Za-z0-9+/=_-]{16,128}$/u;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * RF-PROV01: Single authority-scoped, leak-safe fingerprint duplicate lookup
 * over authoritative stored file checksums. Never discloses inaccessible files,
 * other accounts' personal domains, non-member libraries, object keys, or
 * personal overlays. No-match and inaccessible-only matches return the exact
 * same empty result shape.
 */
export class DuplicateLookupService {
  readonly #database: SqliteDatabase;
  readonly #persistence: Persistence;

  constructor(options: { database: SqliteDatabase; persistence: Persistence }) {
    this.#database = options.database;
    this.#persistence = options.persistence;
  }

  // The Drive owner intake always targets the default library. Return only
  // positional matches, never filenames, stored digests or other domains.
  checkIntake(actor: AuthenticatedAccount, sizes: number[], checksums?: string[]) {
    if (!sizes.length || sizes.length > (checksums ? 256 : 768) ||
        sizes.some(size => !Number.isSafeInteger(size) || size < 1) ||
        (checksums && (checksums.length !== sizes.length || checksums.some(hash => !/^[A-Za-z0-9+/]{22}==$/.test(hash))))) {
      throw new ResearchError("invalid_input");
    }
    return this.#database.transaction(() => {
      const { accounts, libraries } = this.#persistence.repositories;
      const current = accounts.findById(actor.id);
      const library = libraries.findDefault();
      if (actor.role !== "owner" || current?.role !== "owner" || current.state !== "active" ||
          !library || !libraries.findMembership(library.id, actor.id)) throw new ResearchError("not_found");
      const column = checksums ? "checksum" : "size_bytes";
      const rows = this.#database.prepare<[string, string], { size: number; hash: string }>(
        `SELECT DISTINCT size_bytes AS size, ${checksums ? "checksum" : "''"} AS hash FROM files
         WHERE owner_domain_id = ? AND state = 'active' AND checksum_algorithm = 'md5'
           AND ${column} IN (SELECT value FROM json_each(?))`
      ).all(library.ownerDomainId, JSON.stringify(checksums ?? sizes));
      const known = new Set(rows.map(row => row.size + ":" + row.hash));
      return { matches: sizes.map((size, i) => known.has(size + ":" + (checksums?.[i] ?? ""))) };
    })();
  }

  lookupDuplicates(actor: AuthenticatedAccount, input: DuplicateLookupInput): DuplicateLookupResult {
    const algorithm = input.algorithm;
    if (!SUPPORTED_CHECKSUM_ALGORITHMS.includes(algorithm)) {
      throw new ResearchError("invalid_input");
    }

    const checksum = typeof input.checksum === "string" ? input.checksum.trim() : "";
    if (!CHECKSUM_PATTERN.test(checksum)) {
      throw new ResearchError("invalid_input");
    }

    const scope: DuplicateLookupScope = input.scope ?? "all";
    if (!DUPLICATE_LOOKUP_SCOPES.includes(scope)) {
      throw new ResearchError("invalid_input");
    }

    if (input.libraryId !== undefined) {
      if (typeof input.libraryId !== "string" || !ID_PATTERN.test(input.libraryId) || scope === "personal") {
        throw new ResearchError("invalid_input");
      }
    }

    const limit = input.limit ?? DEFAULT_DUPLICATE_LOOKUP_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DUPLICATE_LOOKUP_LIMIT) {
      throw new ResearchError("invalid_input");
    }

    return this.#database.transaction(() => {
      const repositories = this.#persistence.repositories;
      const account = repositories.accounts.findById(actor.id);
      if (!account || account.state !== "active" || account.role !== actor.role) {
        return { algorithm, checksum, matches: [] };
      }

      const personalDomainId = `account:${actor.id}`;
      const domainToLibrary = new Map<string, string>();
      const authorizedDomains: string[] = [];

      if (scope !== "library") {
        authorizedDomains.push(personalDomainId);
      }

      if (scope !== "personal") {
        const memberships = repositories.libraries.listForAccount(actor.id);
        for (const { library } of memberships) {
          if (input.libraryId !== undefined && library.id !== input.libraryId) continue;
          domainToLibrary.set(library.ownerDomainId, library.id);
          authorizedDomains.push(library.ownerDomainId);
        }
      }

      // Non-disclosing: inaccessible/unknown libraryId or empty domain set returns
      // the exact same shape as no matching fingerprint.
      if (authorizedDomains.length === 0) {
        return { algorithm, checksum, matches: [] };
      }

      const placeholders = authorizedDomains.map(() => "?").join(", ");
      const rows = this.#database
        .prepare<unknown[], RawDuplicateRow>(
          `SELECT
             f.owner_domain_id,
             f.id AS file_id,
             f.display_name,
             f.media_type,
             f.size_bytes,
             f.created_at,
             sa.record_id,
             sav.artifact_id,
             sav.id AS version_id
           FROM files f
           LEFT JOIN scholarly_artifact_versions sav
             ON sav.stored_file_id = f.id
            AND sav.owner_domain_id = f.owner_domain_id
           LEFT JOIN scholarly_artifacts sa
             ON sa.id = sav.artifact_id
            AND sa.owner_domain_id = f.owner_domain_id
            AND sa.attachment_state = 'attached'
           WHERE f.state = 'active'
             AND f.checksum_algorithm = ?
             AND f.checksum = ?
             AND f.owner_domain_id IN (${placeholders})
           ORDER BY f.created_at ASC, f.id ASC
           LIMIT ?`,
        )
        .all(algorithm, checksum, ...authorizedDomains, limit);

      const matches: DuplicateLookupMatch[] = rows.map((row) => {
        const libraryId = domainToLibrary.get(row.owner_domain_id) ?? null;
        return {
          scope: libraryId === null ? "personal" : "library",
          libraryId,
          fileId: row.file_id,
          displayName: row.display_name,
          mediaType: row.media_type,
          sizeBytes: row.size_bytes,
          createdAt: row.created_at,
          recordId: row.record_id,
          artifactId: row.artifact_id,
          versionId: row.version_id,
        };
      });

      return { algorithm, checksum, matches };
    })();
  }
}
