import { createHash, randomUUID } from "node:crypto";

import { isDesktopPageEngine, WINDOWS_PAGE_ENGINE } from "@academiccloud/compute-contracts";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { LocalOcrError } from "./model.js";
import type { LocalOcrService } from "./service.js";

export const DESKTOP_RETENTION_LIMITS = {
  pagesPerRequest: 32,
  activeRequestsPerAccount: 20,
  pageChars: 16_000,
  uploadTextBytes: 384 * 1024,
  uploadWindowMs: 7 * 24 * 3600_000,
  listLimit: 50,
} as const;

type State = "pending" | "approved" | "rejected" | "withdrawn" | "stored";
export interface DesktopRetentionInput {
  clientRequestId: string;
  resourceId: string;
  sourceId: string;
  engineVersion: string;
  language: string;
  physicalPages: number[];
  /** What read the pages. Clients before 0.5.3 only backed up Windows OCR and do not say so. */
  engine?: string | undefined;
  /** Pages whose text is the researcher's own correction. */
  correctedPages?: number[] | undefined;
  consent: true;
}
export interface DesktopRetentionPage { physicalPage: number; text: string; truncated: boolean }
interface Manifest { engineVersion: string; language: string; physicalPages: number[]; engine?: string; correctedPages?: number[] }
interface RequestRow {
  id: string; account_id: string; auth_revision: number; client_request_id: string; file_id: string; source_id: string;
  manifest_json: string; state: State; requested_at: string; expires_at: string;
  reviewed_at: string | null; withdrawn_at: string | null; stored_at: string | null; upload_digest: string | null;
}
const fail = (code: ConstructorParameters<typeof LocalOcrError>[0]): never => { throw new LocalOcrError(code); };
const manifest = (row: RequestRow): Manifest => JSON.parse(row.manifest_json) as Manifest;
const live = (row: RequestRow, now: string) => row.expires_at > now;
const perRequestPages = DESKTOP_RETENTION_LIMITS.pagesPerRequest;

export class DesktopOcrRetention {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly persistence: Persistence,
    private readonly localOcr: Pick<LocalOcrService, "resolveAuthorizedPdfFile" | "requireSpace">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private actor(accountId: string) {
    const account = this.persistence.repositories.accounts.findById(accountId);
    if (!account || account.state !== "active") return fail("not_found");
    return account;
  }

  private authorizeRequest(row: RequestRow) {
    const account = this.actor(row.account_id);
    if (row.auth_revision !== account.authRevision) return fail("not_found");
    this.localOcr.resolveAuthorizedPdfFile(account.id, row.file_id, row.source_id);
    return account;
  }

  private get(id: string, accountId?: string): RequestRow {
    const row = accountId === undefined
      ? this.database.prepare<[string], RequestRow>("SELECT * FROM desktop_ocr_retention_requests WHERE id=?").get(id)
      : this.database.prepare<[string, string], RequestRow>("SELECT * FROM desktop_ocr_retention_requests WHERE id=? AND account_id=?").get(id, accountId);
    if (!row) return fail("not_found");
    return row;
  }

  private memberView(row: RequestRow, now: string) {
    return { id: row.id, resourceId: row.file_id, sourceId: row.source_id, engine: WINDOWS_PAGE_ENGINE, ...manifest(row),
      state: (row.state === "pending" || row.state === "approved") && !live(row, now) ? "expired" as const : row.state,
      requestedAt: row.requested_at, expiresAt: row.expires_at, reviewedAt: row.reviewed_at,
      storedAt: row.stored_at, withdrawnAt: row.withdrawn_at };
  }

  submit(accountId: string, input: DesktopRetentionInput) {
    if (input.consent !== true) return fail("consent_required");
    const physicalPages = [...input.physicalPages].sort((a, b) => a - b);
    if (!physicalPages.length || physicalPages.length > perRequestPages ||
      new Set(physicalPages).size !== physicalPages.length ||
      !physicalPages.every(page => Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000)) return fail("invalid_request");
    const { engine = WINDOWS_PAGE_ENGINE } = input, correctedPages = [...new Set(input.correctedPages)].sort((a, b) => a - b);
    if (!isDesktopPageEngine(engine) || !correctedPages.every(page => physicalPages.includes(page))) return fail("invalid_request");
    const details = JSON.stringify({ engineVersion: input.engineVersion, language: input.language, physicalPages,
      ...(engine !== WINDOWS_PAGE_ENGINE && { engine }), ...(correctedPages.length && { correctedPages }) } satisfies Manifest);
    return this.persistence.runInTransaction(() => {
      const account = this.actor(accountId);
      this.localOcr.resolveAuthorizedPdfFile(account.id, input.resourceId, input.sourceId);
      const now = this.now();
      const previous = this.database.prepare<[string, string], RequestRow>(
        "SELECT * FROM desktop_ocr_retention_requests WHERE account_id=? AND client_request_id=?",
      ).get(account.id, input.clientRequestId);
      if (previous) {
        if (previous.auth_revision !== account.authRevision || previous.file_id !== input.resourceId ||
          previous.source_id !== input.sourceId || previous.manifest_json !== details) return fail("concurrent_change");
        return this.memberView(previous, now.toISOString());
      }
      const active = this.database.prepare<[string, number, string], { count: number }>(
        "SELECT count(*) AS count FROM desktop_ocr_retention_requests WHERE account_id=? AND auth_revision=? AND expires_at>? AND state IN ('pending','approved')",
      ).get(account.id, account.authRevision, now.toISOString())!.count;
      if (active >= DESKTOP_RETENTION_LIMITS.activeRequestsPerAccount) return fail("limit_exceeded");
      const id = randomUUID();
      this.database.prepare(`INSERT INTO desktop_ocr_retention_requests
        (id,account_id,auth_revision,client_request_id,file_id,source_id,manifest_json,state,requested_at,expires_at,reviewer_account_id,reviewed_at)
        VALUES (?,?,?,?,?,?,?,'approved',?,?,?,?)`).run(id, account.id, account.authRevision, input.clientRequestId,
        input.resourceId, input.sourceId, details, now.toISOString(), new Date(now.getTime() + DESKTOP_RETENTION_LIMITS.uploadWindowMs).toISOString(), account.id, now.toISOString());
      return this.memberView(this.get(id, account.id), now.toISOString());
    });
  }

  own(accountId: string, id: string) {
    return this.persistence.runInTransaction(() => {
      this.actor(accountId);
      const row = this.get(id, accountId);
      this.authorizeRequest(row);
      return this.memberView(row, this.now().toISOString());
    });
  }

  listOwn(accountId: string, resourceId: string, sourceId: string, after: string) {
    return this.persistence.runInTransaction(() => {
      const account = this.actor(accountId);
      this.localOcr.resolveAuthorizedPdfFile(account.id, resourceId, sourceId);
      const rows = this.database.prepare<[string, number, string, string, string, number], RequestRow>(`SELECT *
        FROM desktop_ocr_retention_requests WHERE account_id=? AND auth_revision=? AND file_id=? AND source_id=? AND id>?
        ORDER BY id LIMIT ?`).all(account.id, account.authRevision, resourceId, sourceId, after, DESKTOP_RETENTION_LIMITS.listLimit + 1);
      const selected = rows.slice(0, DESKTOP_RETENTION_LIMITS.listLimit);
      const now = this.now().toISOString();
      return { items: selected.map(row => this.memberView(row, now)),
        nextAfter: rows.length > selected.length ? selected.at(-1)!.id : null };
    });
  }

  // Legacy pending requests remain inert until the account explicitly opts in.
  // The original schema records the authorizing principal in reviewer_account_id.
  confirm(accountId: string, id: string, consent: boolean) {
    if (consent !== true) return fail("consent_required");
    return this.persistence.runInTransaction(() => {
      const row = this.get(id, accountId);
      this.authorizeRequest(row);
      const now = this.now().toISOString();
      if (row.state === "stored") return this.memberView(row, now);
      if (!live(row, now) || (row.state !== "pending" && row.state !== "approved")) return fail("concurrent_change");
      if (row.state === "pending") {
        this.database.prepare("UPDATE desktop_ocr_retention_requests SET state='approved', reviewer_account_id=?, reviewed_at=? WHERE id=?")
          .run(accountId, now, id);
      }
      return this.memberView(this.get(id, accountId), now);
    });
  }

  withdraw(accountId: string, id: string) {
    return this.persistence.runInTransaction(() => {
      this.actor(accountId);
      const row = this.get(id, accountId);
      const now = this.now().toISOString();
      if (row.state !== "withdrawn") {
        if (row.state !== "approved" && row.state !== "pending") return fail("concurrent_change");
        // A member can withdraw a request even after losing access to its source.
        this.database.prepare("UPDATE desktop_ocr_retention_requests SET state='withdrawn', withdrawn_at=? WHERE id=?").run(now, id);
      }
      return this.memberView(this.get(id, accountId), now);
    });
  }

  upload(accountId: string, id: string, submitted: DesktopRetentionPage[]) {
    return this.persistence.runInTransaction(() => {
      this.actor(accountId);
      const row = this.get(id, accountId);
      this.authorizeRequest(row);
      const now = this.now().toISOString();
      if (row.state !== "stored" && (row.state !== "approved" || !live(row, now))) return fail("concurrent_change");
      const approvedPages = manifest(row).physicalPages;
      const pages = submitted.map(page => ({ physicalPage: page.physicalPage, text: page.text, truncated: page.truncated }))
        .sort((a, b) => a.physicalPage - b.physicalPage);
      if (pages.length !== approvedPages.length || !pages.every((page, index) => page.physicalPage === approvedPages[index] &&
        page.text.trim().length > 0 && page.text.length <= DESKTOP_RETENTION_LIMITS.pageChars && !page.text.includes("\u0000") &&
        typeof page.truncated === "boolean")) return fail("invalid_request");
      if (pages.reduce((total, page) => total + Buffer.byteLength(page.text), 0) > DESKTOP_RETENTION_LIMITS.uploadTextBytes) return fail("limit_exceeded");
      const digest = createHash("sha256").update(JSON.stringify(pages)).digest("hex");
      if (row.state === "stored") {
        if (digest !== row.upload_digest) return fail("concurrent_change");
        return this.memberView(row, now);
      }
      this.localOcr.requireSpace(accountId, pages.length);
      const insert = this.database.prepare("INSERT INTO desktop_ocr_retained_pages VALUES (?,?,?,?)");
      for (const page of pages) insert.run(id, page.physicalPage, page.text, page.truncated ? 1 : 0);
      this.database.prepare("UPDATE desktop_ocr_retention_requests SET state='stored', stored_at=?, upload_digest=? WHERE id=?")
        .run(now, digest, id);
      return this.memberView(this.get(id, accountId), now);
    });
  }

  readPage(accountId: string, resourceId: string, sourceId: string, physicalPage: number) {
    return this.persistence.runInTransaction(() => {
      const account = this.actor(accountId);
      this.localOcr.resolveAuthorizedPdfFile(account.id, resourceId, sourceId);
      const row = this.database.prepare<[string, string, string, number], { id: string; text: string; truncated: number; manifest_json: string; stored_at: string }>(
        `SELECT r.id, p.text, p.truncated, r.manifest_json, r.stored_at
          FROM desktop_ocr_retention_requests r JOIN desktop_ocr_retained_pages p ON p.request_id=r.id
          WHERE r.account_id=? AND r.file_id=? AND r.source_id=? AND r.state='stored' AND p.physical_page=?
          ORDER BY r.stored_at DESC, r.id DESC LIMIT 1`,
      ).get(account.id, resourceId, sourceId, physicalPage);
      if (!row) return null;
      const { engineVersion, language, engine = WINDOWS_PAGE_ENGINE, correctedPages } = JSON.parse(row.manifest_json) as Manifest;
      return { id: row.id, resourceId, sourceId, physicalPage, text: row.text, truncated: row.truncated === 1,
        origin: correctedPages?.includes(physicalPage) ? "researcher_correction" as const : "desktop_ocr_unverified" as const, engine, engineVersion, language, storedAt: row.stored_at };
    });
  }
}
