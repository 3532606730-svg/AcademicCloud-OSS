import type { OcrServiceCredential, OcrServiceRecord } from "../../ocr-services/contracts.js";
import type { SqliteDatabase } from "./database.js";

type Row = Omit<OcrServiceRecord, "price"> & { pricePerThousand: number | null; priceCurrency: "CNY" | "USD" | null };
const COLUMNS = `id, account_id AS accountId, name, kind, base_url AS baseUrl, model, provider_id AS providerId, price_per_thousand AS pricePerThousand,
  price_currency AS priceCurrency, revision, created_at AS createdAt, updated_at AS updatedAt`;
const record = ({ pricePerThousand, priceCurrency, ...row }: Row): OcrServiceRecord =>
  ({ ...row, price: pricePerThousand === null || priceCurrency === null ? null : { perThousandPages: pricePerThousand, currency: priceCurrency } });
const values = ({ price, ...service }: OcrServiceRecord) =>
  ({ ...service, pricePerThousand: price?.perThousandPages ?? null, priceCurrency: price?.currency ?? null });

export class SqliteOcrServiceRepository {
  constructor(private readonly database: SqliteDatabase) {}

  list(accountId: string): OcrServiceRecord[] {
    return this.database.prepare<[string], Row>(`SELECT ${COLUMNS} FROM ocr_services WHERE account_id = ? ORDER BY created_at, id`).all(accountId).map(record);
  }
  find(accountId: string, id: string): OcrServiceRecord | null {
    const row = this.database.prepare<[string, string], Row>(`SELECT ${COLUMNS} FROM ocr_services WHERE account_id = ? AND id = ?`).get(accountId, id);
    return row ? record(row) : null;
  }
  create(service: OcrServiceRecord): void {
    this.database.prepare(`INSERT INTO ocr_services (id, account_id, name, kind, base_url, model, provider_id, price_per_thousand, price_currency, revision, created_at, updated_at)
      VALUES (@id, @accountId, @name, @kind, @baseUrl, @model, @providerId, @pricePerThousand, @priceCurrency, @revision, @createdAt, @updatedAt)`).run(values(service));
  }
  save(service: OcrServiceRecord, expectedRevision: number): boolean {
    return this.database.prepare(`UPDATE ocr_services SET name = @name, kind = @kind, base_url = @baseUrl, model = @model, provider_id = @providerId,
      price_per_thousand = @pricePerThousand, price_currency = @priceCurrency, revision = @revision, updated_at = @updatedAt
      WHERE account_id = @accountId AND id = @id AND revision = @expectedRevision`).run({ ...values(service), expectedRevision }).changes === 1;
  }
  /** The saved key goes with the service. */
  remove(accountId: string, id: string, expectedRevision: number): boolean {
    return this.database.prepare("DELETE FROM ocr_services WHERE account_id = ? AND id = ? AND revision = ?").run(accountId, id, expectedRevision).changes === 1;
  }

  credential(accountId: string, serviceId: string): OcrServiceCredential | null {
    return this.database.prepare<[string, string], OcrServiceCredential>(`SELECT handle, account_id AS accountId, service_id AS serviceId, credential_revision AS credentialRevision,
      origin, key_version AS keyVersion, nonce, ciphertext, tag FROM ocr_service_credentials WHERE account_id = ? AND service_id = ?`).get(accountId, serviceId) ?? null;
  }
  replaceCredential(credential: OcrServiceCredential): void {
    this.database.prepare(`INSERT INTO ocr_service_credentials (handle, account_id, service_id, credential_revision, origin, key_version, nonce, ciphertext, tag)
      VALUES (@handle, @accountId, @serviceId, @credentialRevision, @origin, @keyVersion, @nonce, @ciphertext, @tag)
      ON CONFLICT (account_id, service_id) DO UPDATE SET handle = excluded.handle, credential_revision = excluded.credential_revision, origin = excluded.origin,
        key_version = excluded.key_version, nonce = excluded.nonce, ciphertext = excluded.ciphertext, tag = excluded.tag`).run(credential);
  }
  forgetCredential(accountId: string, serviceId: string): void {
    this.database.prepare("DELETE FROM ocr_service_credentials WHERE account_id = ? AND service_id = ?").run(accountId, serviceId);
  }
}
