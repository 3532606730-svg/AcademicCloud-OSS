import { ApiError, type AcademicCloudApi, type LibraryHoldingsPage, type LibrarySummary } from "./api.ts";
import type { LiteratureFile } from "./literature-files.ts";
import { calculateFileMd5 } from "./md5.ts";
import { enqueueChecked } from "./upload-job.ts";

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

    // Let completed reads cross batch boundaries. A slow file should only
    // occupy one reader, while digest lookups remain serialized and bounded.
    const pending = candidates.entries();
    const submitted = new Set<number>();
    const ready: { index: number; digest: string }[] = [];
    const done = Promise.withResolvers<void>();
    let readers = Math.min(4, candidates.length);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: Promise<void> | undefined;
    let stopped = false;
    let lookupFailed = false;
    const cancel = () => done.reject(signal.reason);
    async function flush() {
      const group = ready.splice(0, 256).sort((a, b) => a.index - b.index);
      const bytes = group.map(({ index }) => candidates[index]!.file.size);
      const hashes = group.map(({ digest }) => digest);
      let matches: boolean[];
      try { matches = await read(signal, s => api.checkDriveIntake!(bytes, hashes, s)); }
      catch {
        signal.throwIfAborted();
        lookupFailed = true;
        stopped = true;
        done.resolve();
        return;
      }
      signal.throwIfAborted();
      const fresh = group.filter((_, index) => !matches[index]);
      if (fresh.length) enqueueChecked(fresh.map(row => candidates[row.index]!), fresh.map(row => row.digest), enqueue);
      for (const row of group) submitted.add(row.index);
      state.queued += fresh.length;
      state.duplicates += group.length - fresh.length;
      state.failed = failed.length;
      progress({ ...state });
    }
    function schedule(force = false) {
      if (active || stopped || signal.aborted) return;
      if (!ready.length) {
        if (!readers) done.resolve();
        return;
      }
      if (!force && readers && ready.length < 256) {
        timer ??= setTimeout(() => schedule(true), 200);
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      active = flush().then(() => { active = undefined; schedule(); }, done.reject);
    }
    async function hashNext() {
      for (const [index, item] of pending) {
        while (!stopped && !signal.aborted && active && ready.length >= 256) await active;
        if (stopped || signal.aborted) return;
        try {
          const digest = await calculateFileMd5(item.file, { signal });
          ready.push({ index, digest });
          schedule();
        } catch {
          if (signal.aborted) return;
          failed.push(item);
        }
      }
      readers--;
      schedule();
    }
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel);
    try {
      for (let i = 0; i < readers; i++) void hashNext().catch(done.reject);
      schedule();
      await done.promise;
      signal.throwIfAborted();
    } finally {
      stopped = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
    if (lookupFailed) {
      const remaining = candidates.filter((_, index) => !submitted.has(index));
      return { failed: remaining, state: { ...state, failed: remaining.length } };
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
  const batch: DriveUploadFile[] = [], checksums: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    signal.throwIfAborted();
    if (!batch.length) return;
    const entries = batch.splice(0);
    try {
      enqueueChecked(entries, checksums.splice(0), enqueue);
      state.queued += entries.length;
    } catch {
      failed.push(...entries);
      state.failed = failed.length;
      stop = true;
    }
  }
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
        else {
          batch.push(item);
          checksums.push(checksum);
          if (!state.queued || batch.length >= 128) flush();
          else timer ??= setTimeout(() => {
            if (signal.aborted) return;
            flush();
            progress({ ...state });
          }, 200);
        }
      } catch (error) {
        signal.throwIfAborted();
        failed.push(item);
        state.failed++;
        // Stop a prolonged outage from producing thousands of failed requests.
        if ((error instanceof ApiError && ([0, 401, 403, 429].includes(error.status) || state.failed >= 8)) ||
            (error instanceof DOMException && error.name === "TimeoutError")) stop = true;
      }
      if (performance.now() - lastProgress >= 200) {
        flush();
        lastProgress = performance.now();
        progress({ ...state });
      }
    }
  }
  try { await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker)); }
  finally { clearTimeout(timer); }
  flush();
  for (const item of remaining) failed.push(item);
  state.failed = failed.length;
  progress({ ...state });
  return { failed, state };
}
