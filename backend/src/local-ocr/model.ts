import type { LocalOcrBookJob, LocalOcrBookPage, LocalOcrBookQuery, LocalOcrDevice, LocalOcrResult, OcrEngineCapabilities } from '@academiccloud/compute-contracts';

export class LocalOcrError extends Error {
  constructor(readonly code: 'invalid_request' | 'not_found' | 'pairing_invalid' | 'device_authentication_required'
    | 'device_offline' | 'device_unavailable' | 'limit_exceeded' | 'idempotency_conflict' | 'request_inactive' | 'concurrent_change'
    | 'consent_required' | 'provider_unavailable') {
    super(code); this.name = 'LocalOcrError';
  }
}
export interface PairingRow {
  accountId: string; codeDigest: string; label: string; authRevision: number; expiresAt: string; consumedAt: string | null;
}
export interface DeviceRow extends Omit<LocalOcrDevice, 'online'> {
  accountId: string; tokenDigest: string; authRevision: number;
}
export interface BookJobRow extends Omit<LocalOcrBookJob, 'savedPhysicalPages'> {
  accountId: string; authRevision: number; attemptId: string | null; decodedPageCount: number | null;
  requestDigest: string;
  capabilities: OcrEngineCapabilities;
}
export interface BookPageReceiptRow {
  bookId: string; physicalPage: number; resultId: string; acceptedAttemptId: string; payloadDigest: string; createdAt: string;
}
/** Core-observed metadata, not a raw engine log or proof of the device's cause. */
export interface LocalOcrRequestEvent {
  jobId: string; sequence: number; resourceId: string; sourceId: string; physicalPage: number;
  state: 'queued'|'running'|'succeeded'|'failed'|'cancelled'; errorCode: string|null;
  attemptId: string|null; resultId: string|null; recordedAt: string;
}
export interface LocalOcrBookEvent {
  jobId: string; sequence: number; kind: 'snapshot'|'created'|'state_changed'|'page_saved';
  state: LocalOcrBookJob['state']; errorCode: string|null; failedPhysicalPage: number|null;
  physicalPage: number|null; attemptId: string|null; resultId: string|null; recordedAt: string;
}
export interface LocalOcrRepository {
  deviceFreeBytes(): number;
  recordRequestEvent(accountId: string, event: Omit<LocalOcrRequestEvent,'sequence'>): void;
  requestEvents(accountId: string, jobId: string): LocalOcrRequestEvent[];
  recentRequestEvents(accountId: string, resourceId: string, sourceId: string, physicalPages: readonly number[] | null, limit: number): LocalOcrRequestEvent[];
  bookEvents(accountId: string, jobId: string, afterSequence: number, limit: number): LocalOcrBookEvent[];
  bookEventHead(accountId: string, jobId: string): number;
  savePairing(pairing: PairingRow): void;
  pairing(digest: string): PairingRow | null;
  consumePairing(digest: string, now: string): boolean;
  devices(accountId: string): DeviceRow[];
  device(accountId: string, id: string): DeviceRow | null;
  deviceByDigest(digest: string): DeviceRow | null;
  createDevice(device: DeviceRow): void;
  syncCloudDevice(device: DeviceRow): void;
  touchDevice(id: string, now: string): void;
  revokeDevice(accountId: string, id: string, now: string): void;
  countResults(accountId: string): number;
  bookPages(accountId: string, query: LocalOcrBookQuery): LocalOcrBookPage[];
  savedPhysicalPages(accountId: string, query: LocalOcrBookQuery): number[];
  saveResult(accountId: string, result: LocalOcrResult): void;
  result(accountId: string, id: string): LocalOcrResult | null;
  results(accountId: string, resourceId: string, sourceId: string, physicalPage: number): LocalOcrResult[];
  correctResult(accountId: string, id: string, revision: number, correctedText: string, now: string): boolean;
  bookJob(accountId: string, id: string): BookJobRow | null;
  bookJobByClientRequest(accountId: string, clientRequestId: string): BookJobRow | null;
  countBookJobs(accountId: string, unexpiredAt?: string): number;
  bookJobs(accountId: string, filter: { resourceId?: string; sourceId?: string }): BookJobRow[];
  activeBookJobs(): BookJobRow[];
  saveBookJob(job: BookJobRow): void;
  updateBookJob(job: BookJobRow): void;
  bookReceipt(bookId: string, physicalPage: number): BookPageReceiptRow | null;
  saveBookReceipt(receipt: BookPageReceiptRow): void;
}
