import { ApiError, type AcademicCloudApi, type LibraryHoldingsPage, type LibrarySummary } from "./api.ts";
import type { LiteratureFile } from "./literature-files.ts";
import { calculateFileMd5 } from "./md5.ts";

export type DriveUploadFile = LiteratureFile & { displayName?: string };
export type DriveCheckProgress = { total: number; queued: number; duplicates: number; failed: number; pages: number };

interface Options {
  api: AcademicCloudApi;
  owner: boolean;
  library: LibrarySummary | null;
  folderId: string | null;
  signal: AbortSignal;
  enqueue: (files: DriveUploadFile[]) => void;
  progress: (value: DriveCheckProgress) => void;
}

// Read-only checks can be retried. Never replay an upload reservation here.
async function read<T>(signal: AbortSignal, request: (signal: AbortSignal) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const result = await request(AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      const retry = error instanceof ApiError ? [0, 408, 429, 502, 503, 504].includes(error.status)
        : error instanceof DOMException && error.name === "TimeoutError";
      if (!retry || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

export async function checkDriveBatch(files: DriveUploadFile[], options: Options) {
  const { api, folderId, library, owner, signal, enqueue, progress } = options;
  const state = { total: files.length, queued: 0, duplicates: 0, failed: 0, pages: 0 };
  if (owner && api.checkDriveIntake) {
    const failed: DriveUploadFile[] = [], candidates: DriveUploadFile[] = [];
    const submit = (entries: DriveUploadFile[]) => {
      if (entries.length) enqueue(entries);
      state.queued += entries.length;
    };
    // Keep only the current request in flight. The server decides the default
    // library and verifies membership again on every bounded read.
    for (let i = 0; i < files.length; i += 768) {
      const group = files.slice(i, i + 768);
      const bytes = group.map(item => item.file.size);
      let matches: boolean[];
      try { matches = await read(signal, s => api.checkDriveIntake!(bytes, undefined, s)); }
      catch {
        signal.throwIfAborted();
        const remaining = candidates.concat(files.slice(i));
        return { failed: remaining, state: { ...state, failed: remaining.length } };
      }
      const fresh: DriveUploadFile[] = [];
      group.forEach((item, index) => (matches[index] ? candidates : fresh).push(item));
      submit(fresh);
      state.pages++;
      progress({ ...state });
    }

    for (let i = 0; i < candidates.length; i += 256) {
      const group = candidates.slice(i, i + 256);
      const pending = group.entries();
      const digests: string[] = [];
      async function hashNext() {
        for (const [index, item] of pending) {
          signal.throwIfAborted();
          try { digests[index] = await calculateFileMd5(item.file, { signal }); }
          catch { signal.throwIfAborted(); failed.push(item); }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, group.length) }, hashNext));
      signal.throwIfAborted();
      const ready = group.filter((_, index) => digests[index]);
      if (!ready.length) continue;
      const bytes = ready.map(item => item.file.size);
      const hashes = digests.filter(Boolean);
      let matches: boolean[];
      try { matches = await read(signal, s => api.checkDriveIntake!(bytes, hashes, s)); }
      catch {
        signal.throwIfAborted();
        const remaining = failed.concat(ready, candidates.slice(i + group.length));
        return { failed: remaining, state: { ...state, failed: remaining.length } };
      }
      const fresh = ready.filter((_, index) => !matches[index]);
      submit(fresh);
      state.duplicates += ready.length - fresh.length;
      state.failed = failed.length;
      progress({ ...state });
    }
    state.failed = failed.length;
    return { failed, state };
  }
  const sizes = new Map<number, Set<string>>();
  const sharedSizes = new Set<number>();
  let target = owner && api.hasLibraryUpload && library?.isDefault ? library : undefined;
  if (owner && api.hasLibraryUpload && !target) {
    const libraries = await read(signal, s => api.listLibraries(s));
    target = libraries.find(item => item.isDefault);
    if (!target) throw new ApiError(404, "not_found");
  }
  if (target) {
    const id = target.id;
    let cursor: string | null = null;
    const visited = new Set<string>();
    do {
      const after: string | null = cursor;
      const result: LibraryHoldingsPage = await read<LibraryHoldingsPage>(signal, async s => api.listLibraryHoldingsSorted
        ? api.listLibraryHoldingsSorted(id, "newest", after, s)
        : { holdings: await api.listLibraryHoldings(id, s), nextCursor: null });
      for (const row of result.holdings) sharedSizes.add(row.file.sizeBytes);
      cursor = result.nextCursor;
      if (cursor && visited.has(cursor)) throw new Error("Repeated library cursor");
      if (cursor) visited.add(cursor);
      state.pages++;
      progress({ ...state });
    } while (cursor);
  } else {
    const entries = await read(signal, s => api.listEntries(folderId, s));
    for (const entry of entries.files) {
      if (entry.folderId !== folderId || entry.state !== "active" || entry.checksumAlgorithm !== "md5") continue;
      const hashes = sizes.get(entry.sizeBytes) ?? new Set<string>();
      hashes.add(entry.checksum);
      sizes.set(entry.sizeBytes, hashes);
    }
  }

  // A size miss needs no content lookup. Release those files immediately,
  // even if every other item in the directory is a potential duplicate.
  signal.throwIfAborted();
  const fresh: DriveUploadFile[] = [], candidates: DriveUploadFile[] = [];
  for (const item of files) {
    (sharedSizes.has(item.file.size) || sizes.has(item.file.size) ? candidates : fresh).push(item);
  }
  if (fresh.length) enqueue(fresh);
  state.queued = fresh.length;
  progress({ ...state });

  const failed: DriveUploadFile[] = [];
  const remaining = candidates.values();
  let lastProgress = performance.now();
  let stop = false;
  async function worker() {
    while (!stop) {
      signal.throwIfAborted();
      const next = remaining.next();
      if (next.done) break;
      const item = next.value;
      try {
        const checksum = await calculateFileMd5(item.file, { signal });
        const duplicate = target
          ? await read(signal, s => api.hasLibraryUpload!(target.id, checksum, item.file.size, s))
          : sizes.get(item.file.size)?.has(checksum);
        signal.throwIfAborted();
        if (duplicate) state.duplicates++;
        else { enqueue([item]); state.queued++; }
      } catch (error) {
        signal.throwIfAborted();
        failed.push(item);
        state.failed++;
        // Stop a prolonged outage from producing thousands of failed requests.
        if ((error instanceof ApiError && ([0, 401, 403, 429].includes(error.status) || state.failed >= 8)) ||
            (error instanceof DOMException && error.name === "TimeoutError")) stop = true;
      }
      if (performance.now() - lastProgress >= 200) {
        lastProgress = performance.now();
        progress({ ...state });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
  for (const item of remaining) failed.push(item);
  state.failed = failed.length;
  progress({ ...state });
  return { failed, state };
}
