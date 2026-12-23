import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { LOCAL_OCR_LIMITS, OCR_SERVICE_KINDS, desktopOcrLanguage, type OcrServiceConfig, type OcrServicePage, type OcrServicePrice,
  type OcrServiceView } from "@academiccloud/compute-contracts";
import { AiGatewayError } from "../ai-gateway/model.js";
import { validateAiSecret, type AiVaultKey, type ServerAiCredentialVault } from "../ai-gateway/credential-vault.js";
import { providerCredentialSource } from "../model-providers/discovery-source.js";
import type { ProviderRecord, SqliteModelProviderRepository } from "../model-providers/repository.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteOcrServiceRepository } from "../persistence/sqlite/ocr-service-repository.js";
import { openSecret, sealSecret } from "../security/sealed-secret.js";
import { normalizeVaultKeys, type VaultKeyring } from "../security/vault-keyring.js";
import { isOwnNetworkHost, keepsKeyPrivate, needsKey, ocrEndpoint, ocrServiceAddress } from "./address.js";
import { OCR_SERVICES_PER_ACCOUNT, OcrServiceError, type OcrPageImage, type OcrServiceCredential, type OcrServiceRecord, type SaveOcrService } from "./contracts.js";
import { SAMPLE_PAGE } from "./sample-page.js";
import { nodeOcrHttp, type OcrHttp } from "./transport.js";
import { columnsFromTheRight } from "./page-text.js";
import { OCR_WIRES } from "./wires.js";

const DEEPSEEK_ORIGIN = "https://api.deepseek.com";
/** Published prices per page of December 2026. The researcher can enter another one. */
const KNOWN_PRICES: Record<string, OcrServicePrice> = {
  [DEEPSEEK_ORIGIN]: { perThousandPages: 1.5, currency: "CNY" },
};
/** An AI connection to a service that also reads pages needs no second setup. */
const AUTOMATIC = "ai-";

/** Waits between attempts. Only requests that cannot be charged twice are repeated: never sent, or refused by the service itself. */
const PAUSES = { service_unreachable: [500, 3_000, 12_000], service_busy: [2_000, 8_000, 20_000, 40_000], service_down: [3_000, 12_000] } as const;
const LONGEST_PAUSE = 60_000;

interface Target { view: OcrServiceView; dialect: "openai" | "anthropic"; key: string | null }

export class OcrServicesService {
  readonly #keys: VaultKeyring | null;
  readonly #http: OcrHttp;
  constructor(private readonly persistence: Persistence, private readonly repository: SqliteOcrServiceRepository,
    private readonly providers: Pick<SqliteModelProviderRepository, "provider" | "credential" | "listProviders">,
    private readonly aiVault: Pick<ServerAiCredentialVault, "withProviderCredential">, keys: AiVaultKey | VaultKeyring | null,
    private readonly device: boolean, http?: OcrHttp, private readonly now: () => Date = () => new Date(),
    private readonly pause: (ms: number, signal: AbortSignal) => Promise<unknown> = (ms, signal) => delay(ms, undefined, { signal })) {
    this.#keys = normalizeVaultKeys(keys);
    this.#http = http ?? nodeOcrHttp(device);
  }

  list(accountId: string): { services: OcrServiceView[]; vaultAvailable: boolean } {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const saved = this.repository.list(accountId);
      const views = saved.map(service => this.view(service));
      for (const provider of this.providers.listProviders(accountId)) {
        if (readsPages(provider) && !saved.some(service => service.kind === "deepseek" && service.providerId === provider.id)) views.push(automatic(provider));
      }
      return { services: views, vaultAvailable: this.#keys !== null };
    });
  }

  find(accountId: string, id: string): OcrServiceView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      return this.resolve(accountId, id);
    });
  }

  create(accountId: string, input: SaveOcrService): OcrServiceView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      if (this.repository.list(accountId).length >= OCR_SERVICES_PER_ACCOUNT) throw new OcrServiceError("service_limit");
      const now = this.now().toISOString();
      const service: OcrServiceRecord = { ...this.config(accountId, input.config), id: randomUUID(), accountId, revision: 1, createdAt: now, updatedAt: now };
      this.repository.create(service);
      if (input.secret) this.seal(service, input.secret);
      return this.view(service);
    });
  }

  update(accountId: string, id: string, input: SaveOcrService & { revision: number }): OcrServiceView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const previous = this.repository.find(accountId, id);
      if (!previous) throw new OcrServiceError("not_found");
      const service: OcrServiceRecord = { ...previous, ...this.config(accountId, input.config), revision: previous.revision + 1, updatedAt: this.now().toISOString() };
      if (!this.repository.save(service, input.revision)) throw new OcrServiceError("concurrent_change");
      // A key entered for one address is never offered to another.
      const moved = new URL(previous.baseUrl).origin !== new URL(service.baseUrl).origin || previous.kind !== service.kind;
      if (service.providerId || input.secret === null || moved && !input.secret) this.repository.forgetCredential(accountId, id);
      else if (input.secret) this.seal(service, input.secret);
      return this.view(service);
    });
  }

  remove(accountId: string, id: string, revision: number): void {
    this.persistence.runInTransaction(() => {
      this.account(accountId);
      if (!this.repository.find(accountId, id)) throw new OcrServiceError("not_found");
      if (!this.repository.remove(accountId, id, revision)) throw new OcrServiceError("concurrent_change");
    });
  }

  /** Reads a page made for this purpose, so that the researcher sees whether address, key and model work before a book depends on them. */
  async test(accountId: string, id: string, signal: AbortSignal): Promise<{ service: OcrServiceView; page: OcrServicePage; elapsedMs: number }> {
    const started = performance.now();
    const { view, page } = await this.read(accountId, id, { bytes: Buffer.from(SAMPLE_PAGE.png, "base64"), width: SAMPLE_PAGE.width, height: SAMPLE_PAGE.height, language: "auto" }, signal, 1);
    return { service: view, page, elapsedMs: Math.round(performance.now() - started) };
  }

  /** The caller has shown the researcher where the page goes, and holds the right to read it. */
  async recognize(accountId: string, id: string, image: OcrPageImage, signal: AbortSignal): Promise<{ service: OcrServiceView; page: OcrServicePage }> {
    const { bytes, width, height, language } = image;
    if (!bytes.length || bytes.length > LOCAL_OCR_LIMITS.maxImageBytes || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      ![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 20_000) || !desktopOcrLanguage(language)) throw new OcrServiceError("invalid_input");
    const { view, page } = await this.read(accountId, id, image, signal);
    return { service: view, page };
  }

  private async read(accountId: string, id: string, image: OcrPageImage, signal: AbortSignal, attempts = Infinity): Promise<{ view: OcrServiceView; page: OcrServicePage }> {
    const { view, dialect, key } = await this.target(accountId, id);
    const { url, wire } = ocrEndpoint(view.kind, view.baseUrl, view.model, dialect);
    for (let attempt = 0; ; attempt++) {
      try {
        const page = await OCR_WIRES[wire](image, { url, key, model: view.model, http: this.#http, signal, pause: this.pause });
        return { view, page: columnsFromTheRight(page, image) };
      } catch (error) {
        if (signal.aborted) throw new OcrServiceError("cancelled");
        if (!(error instanceof OcrServiceError)) throw error;
        const pauses: readonly number[] = error.code === "service_unreachable" && !error.unsent ? [] : PAUSES[error.code as keyof typeof PAUSES] ?? [];
        const wait = Math.max(pauses[attempt] ?? 0, error.retryAfterMs ?? 0);
        if (attempt + 1 >= attempts || attempt >= pauses.length || wait > LONGEST_PAUSE) throw error;
        try { await this.pause(wait, signal); } catch { throw new OcrServiceError("cancelled"); }
      }
    }
  }

  /** The key is opened for one request and never kept. */
  private async target(accountId: string, id: string): Promise<Target> {
    const found = this.persistence.runInTransaction(() => {
      this.account(accountId);
      const view = this.resolve(accountId, id);
      if (!view.ready) throw new OcrServiceError("service_key_missing");
      // A model on this computer has a connection and no key.
      if (view.providerId) return view.hasKey ? { view, borrowed: this.borrowed(accountId, view.providerId) } : { view, key: null };
      const credential = this.repository.credential(accountId, view.id);
      return { view, key: credential && this.open(credential, view) };
    });
    if (!found.borrowed) return { view: found.view, dialect: anthropicAddress(found.view.baseUrl) ? "anthropic" : "openai", key: found.key ?? null };
    const { scope, credential } = found.borrowed;
    try {
      const key = await this.aiVault.withProviderCredential(this.providers, scope, credential.handle, async secret => secret);
      return { view: found.view, dialect: scope.dialect === "anthropic" ? "anthropic" : "openai", key };
    } catch (error) { throw error instanceof AiGatewayError ? new OcrServiceError("service_key_missing") : error; }
  }

  private borrowed(accountId: string, providerId: string) {
    const provider = this.providers.provider(accountId, providerId);
    if (!provider) throw new OcrServiceError("service_key_missing");
    try {
      return providerCredentialSource(this.persistence, this.providers, accountId, providerId, { providerRevision: provider.revision, credentialRevision: provider.credentialRevision });
    } catch { throw new OcrServiceError("service_key_missing"); }
  }

  private resolve(accountId: string, id: string): OcrServiceView {
    if (id.startsWith(AUTOMATIC)) {
      const provider = this.providers.provider(accountId, id.slice(AUTOMATIC.length));
      if (!provider || !readsPages(provider)) throw new OcrServiceError("service_missing");
      return automatic(provider);
    }
    const service = this.repository.find(accountId, id);
    if (!service) throw new OcrServiceError("service_missing");
    return this.view(service);
  }

  private view({ accountId, createdAt: _, ...service }: OcrServiceRecord): OcrServiceView {
    const provider = service.providerId ? this.providers.provider(accountId, service.providerId) : null;
    // A borrowed key goes to the address of its connection, also after that address was changed there.
    const baseUrl = provider?.baseUrl ?? service.baseUrl;
    const hasKey = service.providerId ? !!provider && configured(provider) : this.repository.credential(accountId, service.id) !== null;
    const keyless = provider ? provider.execution === "member_device" && provider.enabled && provider.archivedAt === null : !service.providerId && !needsKey(service.kind, baseUrl);
    return { ...service, baseUrl, ...place(baseUrl), hasKey, automatic: false, ready: hasKey || keyless, price: service.price ?? KNOWN_PRICES[new URL(baseUrl).origin] ?? null };
  }

  private config(accountId: string, input: OcrServiceConfig): OcrServiceConfig {
    if (!OCR_SERVICE_KINDS.includes(input.kind)) throw new OcrServiceError("invalid_input");
    const model = input.model.trim(), name = input.name.trim();
    if (!name || name.length > 120 || model.length > 200 || /[\u0000-\u001f\u007f]/u.test(name + model) || (!model && input.kind === "vision_model")) throw new OcrServiceError("invalid_input");
    const provider = input.providerId ? this.providers.provider(accountId, input.providerId) : null;
    if (input.providerId && (!provider || provider.archivedAt !== null || !["openai_chat", "anthropic_messages"].includes(provider.protocol))) throw new OcrServiceError("invalid_input");
    if (input.kind === "deepseek" && provider && !readsPages(provider)) throw new OcrServiceError("invalid_input");
    return { name, kind: input.kind, model, baseUrl: provider ? provider.baseUrl : ocrServiceAddress(input.baseUrl, this.device), providerId: provider?.id ?? null,
      price: input.price && input.price.perThousandPages >= 0 && Number.isFinite(input.price.perThousandPages) ? { ...input.price } : null };
  }

  private seal(service: OcrServiceRecord, secret: string): void {
    const key = secret.trim();
    try { validateAiSecret(key); } catch { throw new OcrServiceError("invalid_input"); }
    if (!this.#keys) throw new OcrServiceError("vault_unavailable");
    if (!keepsKeyPrivate(service.baseUrl)) throw new OcrServiceError("key_needs_https");
    const scope = { accountId: service.accountId, serviceId: service.id, credentialRevision: service.revision, origin: new URL(service.baseUrl).origin };
    this.repository.replaceCredential({ ...scope, handle: randomUUID(), ...sealSecret(this.#keys.current, aad(scope), key) });
  }

  private open(credential: OcrServiceCredential, view: OcrServiceView): string {
    const bytes = this.#keys?.keys.get(credential.keyVersion);
    if (!bytes) throw new OcrServiceError("vault_unavailable");
    if (credential.origin !== new URL(view.baseUrl).origin) throw new OcrServiceError("service_key_missing");
    try { return openSecret({ version: credential.keyVersion, bytes }, credential, aad(credential)); }
    catch { throw new OcrServiceError("vault_unavailable"); }
  }

  private account(accountId: string): void {
    if (this.persistence.repositories.accounts.findById(accountId)?.state !== "active") throw new OcrServiceError("not_found");
  }
}

/** Must match the domain in security/vault-reseal.ts. */
const aad = (scope: Pick<OcrServiceCredential, "accountId" | "serviceId" | "credentialRevision" | "origin">) =>
  Buffer.from(JSON.stringify(["academiccloud-ocr-vault-v1", scope.accountId, scope.serviceId, scope.credentialRevision, scope.origin]), "utf8");
const anthropicAddress = (baseUrl: string) => { const url = new URL(baseUrl); return url.hostname === "api.anthropic.com" || /\/anthropic(?:\/v1)?$/u.test(url.pathname); };
/** Plain http is accepted for the own network only (address.ts). */
const place = (baseUrl: string) => { const url = new URL(baseUrl); return { host: url.host, local: url.protocol === "http:" || isOwnNetworkHost(url.hostname) }; };
const configured = (provider: ProviderRecord) => provider.enabled && provider.archivedAt === null && provider.execution === "cloud" && provider.credentialStatus === "configured";
const readsPages = (provider: ProviderRecord) => configured(provider) && new URL(provider.baseUrl).origin === DEEPSEEK_ORIGIN;
const automatic = (provider: ProviderRecord): OcrServiceView => ({ id: AUTOMATIC + provider.id, name: "DeepSeek", kind: "deepseek", baseUrl: provider.baseUrl, model: "",
  providerId: provider.id, price: KNOWN_PRICES[DEEPSEEK_ORIGIN]!, ...place(provider.baseUrl), hasKey: true, ready: true, automatic: true,
  revision: provider.revision, updatedAt: provider.updatedAt });
