import type { OcrServiceConfig, OcrServiceFailure, OcrServiceKind, OcrServicePrice } from "@academiccloud/compute-contracts";

export type OcrServiceErrorCode = OcrServiceFailure | "not_found" | "invalid_input" | "invalid_address" | "address_needs_https"
  | "key_needs_https" | "service_limit" | "concurrent_change" | "vault_unavailable" | "cancelled";

export class OcrServiceError extends Error {
  /** What the service itself wrote, shortened. It helps the researcher set a connection up and is never stored. */
  readonly detail: string | null;
  readonly retryAfterMs: number | undefined;
  /** Nothing of the page left the computer, so sending it again cannot be charged twice. */
  readonly unsent: boolean;
  constructor(readonly code: OcrServiceErrorCode, more: { detail?: string | null; retryAfterMs?: number | undefined; unsent?: boolean } = {}) {
    super(code);
    this.name = "OcrServiceError";
    this.detail = more.detail ?? null;
    this.retryAfterMs = more.retryAfterMs;
    this.unsent = more.unsent === true;
  }
}

export const OCR_SERVICES_PER_ACCOUNT = 30;

export interface OcrServiceRecord extends OcrServiceConfig {
  id: string;
  accountId: string;
  kind: OcrServiceKind;
  price: OcrServicePrice | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface OcrServiceCredential {
  handle: string;
  accountId: string;
  serviceId: string;
  credentialRevision: number;
  /** The key was entered for this origin and is not sent anywhere else. */
  origin: string;
  keyVersion: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}

/** `secret`: left out keeps the saved key, null forgets it. */
export interface SaveOcrService { config: OcrServiceConfig; secret?: string | null }

/** One rendered page. The bytes are a PNG of at most 2 MiB (LOCAL_OCR_LIMITS). */
export interface OcrPageImage { bytes: Buffer; width: number; height: number; /** BCP 47, or "auto". */ language: string }
