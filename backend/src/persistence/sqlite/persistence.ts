import type { Persistence, RepositorySet } from "../contracts.js";
import { SqliteAccountRepository } from "./account-repository.js";
import { SqliteInvitationRepository } from "./invitation-repository.js";
import { SqliteAnnouncementRepository } from "./announcement-repository.js";
import type { SqliteDatabase } from "./database.js";
import { openSqliteDatabase } from "./database.js";
import { SqliteFavoriteRepository } from "./favorite-repository.js";
import { SqliteFolderRepository } from "./folder-repository.js";
import { SqliteRecycleRepository } from "./recycle-repository.js";
import { SqliteSessionRepository } from "./session-repository.js";
import { SqliteStoredFileRepository } from "./stored-file-repository.js";
import { SqliteAuditRepository } from "./audit-repository.js";
import { SqliteScholarlyRepository } from "./scholarly-repository.js";
import { SqliteLibraryRepository } from "./library-repository.js";
import { SqliteContributionRepository } from "./contribution-repository.js";
import { SqliteCredentialResetRepository } from "./credential-reset-repository.js";
import { SqliteCanonicalMetadataRepository } from "./metadata-repository.js";
import { SqliteSuggestionRepository } from "./suggestion-repository.js";
import { SqliteMultipartUploadRepository } from "./multipart-upload-repository.js";
import { SqliteDerivedJobRepository } from "./derived-job-repository.js";
import { SqliteBibliographicRepository } from "./bibliographic-repository.js";
import { SqliteCatalogBatchHistory } from "./catalog-batch-history.js";

export class SqlitePersistence implements Persistence {
  readonly repositories: RepositorySet;
  readonly #database: SqliteDatabase;
  #transaction: { publishSearch?: () => void } | undefined;

  constructor(database: SqliteDatabase) {
    this.#database = database;
    this.repositories = {
      accounts: new SqliteAccountRepository(database),
      sessions: new SqliteSessionRepository(database),
      invitations: new SqliteInvitationRepository(database),
      announcements: new SqliteAnnouncementRepository(database),
      folders: new SqliteFolderRepository(database),
      files: new SqliteStoredFileRepository(database),
      recycle: new SqliteRecycleRepository(database),
      favorites: new SqliteFavoriteRepository(database),
      audit: new SqliteAuditRepository(database),
      research: new SqliteScholarlyRepository(database),
      libraries: new SqliteLibraryRepository(database, publish => { if (this.#transaction) this.#transaction.publishSearch = publish; }),
      contributions: new SqliteContributionRepository(database),
      credentialResets: new SqliteCredentialResetRepository(database),
      metadata: new SqliteCanonicalMetadataRepository(database),
      bibliography: new SqliteBibliographicRepository(database),
      catalogBatchHistory: new SqliteCatalogBatchHistory(database),
      suggestions: new SqliteSuggestionRepository(database),
      multipartUploads: new SqliteMultipartUploadRepository(database),
      derivedJobs: new SqliteDerivedJobRepository(database),
    };
  }

  runInTransaction<T>(work: (repositories: RepositorySet) => T): T {
    // Never carry a candidate list across a rollback or out of a nested savepoint.
    const previous = this.#transaction;
    const current: { publishSearch?: () => void } | undefined = this.#database.inTransaction ? undefined : {};
    this.#transaction = current;
    try {
      const result = this.#database.transaction(() => work(this.repositories)).immediate();
      current?.publishSearch?.();
      return result;
    } finally {
      this.#transaction = previous;
    }
  }

  isReady(): boolean {
    return this.#database.prepare<[], { ready: number }>("SELECT 1 AS ready").get()?.ready === 1;
  }

  close(): void {
    this.#database.close();
  }
}

export function openSqlitePersistence(filename: string): SqlitePersistence {
  return new SqlitePersistence(openSqliteDatabase(filename));
}
