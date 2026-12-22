import { randomUUID } from "node:crypto";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { sourceMatchesFile } from "../drive/document-source.js";
import type { StoredFile } from "../drive/file.js";
import { LibraryError } from "../library/library-service.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";

export function insertResearchInboxEntry(db: SqliteDatabase, accountId: string, libraryId: string, fileId: string, sourceId: string, now: Date) {
  db.prepare(`INSERT INTO personal_research_inbox
    (account_id, id, library_id, file_id, source_id, state, revision, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 1, ?) ON CONFLICT(account_id, library_id, file_id, source_id) DO NOTHING`)
    .run(accountId, randomUUID(), libraryId, fileId, sourceId, now.toISOString());
}

/** Upload completion keeps its original private or shared destination across a product-mode change. */
export class ResearchInboxUploadStaging {
  constructor(private readonly db: SqliteDatabase, private readonly persistence: Persistence) {}

  // Called by the upload reservation and activation transactions, so recovered
  // completions follow precisely the same disposition as the original request.
  reserve(actor: AuthenticatedAccount, libraryId: string, file: StoredFile): void {
    this.db.prepare("INSERT INTO personal_research_inbox_uploads (file_id, account_id, library_id) VALUES (?, ?, ?)")
      .run(file.id, actor.id, libraryId);
  }

  activate(actor: AuthenticatedAccount, libraryId: string, file: StoredFile, now: Date): boolean {
    const stagedFor = this.db.prepare<[string, string], string>(
      "SELECT library_id FROM personal_research_inbox_uploads WHERE file_id=? AND account_id=?").pluck().get(file.id, actor.id);
    if (!stagedFor) return false;
    const source = this.persistence.repositories.files.findCurrentDocumentSource(file.id);
    if (stagedFor !== libraryId || file.mediaType !== "application/pdf" || !source || !sourceMatchesFile(source, file)) {
      throw new LibraryError("invalid_state");
    }
    insertResearchInboxEntry(this.db, actor.id, libraryId, file.id, source.sourceId, now);
    return true;
  }
}
