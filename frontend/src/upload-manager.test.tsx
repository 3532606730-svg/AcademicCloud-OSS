import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DirectUploadError } from "./direct-upload.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { LanguageProvider } from "./i18n-react.tsx";
import { useUploadManager } from "./upload-manager.ts";
import { checkDriveBatch, type DriveUploadFile } from "./drive-upload-check.ts";
import { calculateFileMd5 } from "./md5.ts";

it("reads 3000 same-size candidates once each through duplicate checking and fresh upload", async () => {
  const { result, api, checksumFile, completeUpload } = setup();
  const entries = Array.from({length: 3000}, (_, i) => {
    const path = i + ".pdf";
    return { path, handle: null, file: new File([String(i).padStart(8, "0")], path) };
  });
  const reads = vi.spyOn(File.prototype, "slice");
  checksumFile.mockImplementation(calculateFileMd5);
  api.checkDriveIntake = async (sizes, hashes) => sizes.map((_, i) => !hashes || i % 2 === 0);
  const enqueue = vi.fn((batch: DriveUploadFile[]) => { result.current.enqueueFiles(batch); });
  await act(async () => {
    const { state } = await checkDriveBatch(entries, {
      api, owner: true, library: null, folderId: "folder", signal: new AbortController().signal,
      progress: vi.fn(), enqueue,
    });
    expect(state).toMatchObject({ queued: 1500, duplicates: 1500, failed: 0 });
  });
  expect(enqueue).toHaveBeenCalledTimes(12);
  expect(completeUpload).toHaveBeenCalledTimes(1500);
  expect(reads).toHaveBeenCalledTimes(3000);
  expect(checksumFile).not.toHaveBeenCalled();
  await act(async () => { result.current.enqueueFiles([entries[1]!]); });
  expect(checksumFile).toHaveBeenCalledOnce();
}, 30_000);

function setup(directPartUpload = vi.fn()) {
  const createUpload = vi.fn(async ({ displayName }) => ({ file: { id: displayName }, upload: {} }));
  const completeUpload = vi.fn(async (_id: string) => {});
  const refresh = vi.fn();
  const checksumFile = vi.fn<typeof calculateFileMd5>(async () => "checksum");
  const directUpload = vi.fn(async () => {});
  const api = { createUpload, completeUpload } as unknown as AcademicCloudApi;
  const { result } = renderHook(() => useUploadManager({
    api, checksumFile, directUpload, directPartUpload,
    currentFolderId: "folder", setError: vi.fn(), setNotice: vi.fn(), refresh, successDismissMs: 30_000,
  }), { wrapper: LanguageProvider });
  return { api, result, directUpload, refresh, completeUpload, createUpload, checksumFile };
}

it("drains 2,000 files once each with bounded refreshes", async () => {
  const { result, completeUpload, refresh } = setup();
  const entries = Array.from({ length: 2000 }, (_, i) => ({ file: new File(["x"], i + ".pdf") }));
  act(() => { result.current.enqueueFiles(entries); });
  await act(async () => {});
  expect(refresh).toHaveBeenCalledOnce();
  expect(new Set(completeUpload.mock.calls.map(([id]) => id)).size).toBe(entries.length);
  expect(completeUpload).toHaveBeenCalledTimes(entries.length);
  expect(result.current.jobs.every(job => job.phase === "complete")).toBe(true);
}, 30_000);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("preserves input indices, destinations and aliases when empty files are skipped", async () => {
  const { result, createUpload } = setup();
  const file = new File(["a"], "one.pdf");
  let ids: (string | undefined)[] = [];
  await act(async () => {
    ids = result.current.enqueueFiles([{ file, displayName: "alias.pdf" }, { file: new File([], "empty") }, { file }],
      null, "research_inbox");
  });
  expect(ids).toEqual([result.current.jobs[1]!.id, undefined, result.current.jobs[0]!.id]);
  expect(createUpload).toHaveBeenCalledWith(expect.objectContaining({
    folderId: null, destination: "research_inbox", displayName: "alias.pdf",
  }));
});

it("waits out 429 responses without reserving or posting successful bytes twice", async () => {
  vi.useFakeTimers();
  const { result, createUpload, directUpload, completeUpload } = setup();
  createUpload.mockRejectedValueOnce(new ApiError(429, "rate_limited"));
  directUpload.mockRejectedValueOnce(new DirectUploadError("upload_rejected", "busy", 429));
  await act(async () => { result.current.enqueueFiles([{ file: new File(["a"], "one.pdf") }]); });
  await act(async () => { await vi.advanceTimersByTimeAsync(999); });
  expect(createUpload).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
  expect(createUpload).toHaveBeenCalledTimes(2);
  expect(directUpload).toHaveBeenCalledTimes(2);
  expect(completeUpload).toHaveBeenCalledOnce();
});

it("recovers the reservation returned during pause before allowing retry", async () => {
  const { result, createUpload, directUpload, completeUpload } = setup();
  const pending = Promise.withResolvers<{ file: { id: string }; upload: object }>();
  createUpload.mockReturnValueOnce(pending.promise);
  await act(async () => { result.current.enqueueFiles([{ file: new File(["a"], "one.pdf") }]); });
  await act(async () => {
    result.current.pauseJob(result.current.jobs[0]!.id);
    pending.resolve({ file: { id: "reserved" }, upload: {} });
  });
  expect(result.current.jobs[0]).toMatchObject({ fileId: "reserved", phase: "paused" });
  expect(directUpload).not.toHaveBeenCalled();
  await act(async () => { result.current.retryJob(result.current.jobs[0]!); });
  expect(completeUpload).toHaveBeenCalledWith("reserved");
  expect(createUpload).toHaveBeenCalledOnce();
});

it("abandons an unreserved queued item locally and stops the other slots on sign out", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const { result, createUpload, checksumFile } = setup();
  const pending = Promise.withResolvers<string>();
  checksumFile.mockReturnValue(pending.promise);
  act(() => {
    result.current.enqueueFiles(Array.from({ length: 40 }, (_, i) => ({ file: new File(["x"], i + ".pdf") })));
  });
  const queued = result.current.jobs.find(job => job.phase === "queued")!;
  await act(async () => { await result.current.abandonJob(queued); });
  expect(result.current.jobs.some(job => job.id === queued.id)).toBe(false);
  await act(async () => { result.current.abortUploads(); pending.resolve("checksum"); });
  expect(checksumFile).toHaveBeenCalledTimes(12);
  expect(createUpload).not.toHaveBeenCalled();
});

it("expires completed jobs independently of later uploads", async () => {
  vi.useFakeTimers();
  const { result } = setup();
  await act(async () => { result.current.enqueueFile(new File(["a"], "first.pdf")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  await act(async () => { result.current.enqueueFile(new File(["b"], "second.pdf")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(result.current.jobs.map(job => job.file.name)).toEqual(["second.pdf"]);
});

it("starts earlier selections before later additions", async () => {
  const { result, createUpload } = setup();
  const files = ["a","b","c","d","e"].map(name => ({file: new File([name], name+".pdf")}));
  await act(async () => {
    result.current.enqueueFiles(files.slice(0, 3));
    result.current.enqueueFiles(files.slice(3));
  });
  expect(createUpload.mock.calls.map(([entry]) => entry.displayName)).toEqual(files.map(entry => entry.file.name));
});

it("uses the fresh full-file digest for an identical single part", async () => {
  const { api, result, checksumFile } = setup();
  const file = { id: "single" };
  const authorizeUploadPart = vi.fn(async () => ({}));
  Object.assign(api, {
    createUpload: async () => ({ file, transfer: { file, version: "v", state:"uploading", totalParts:1,
      partSizeBytes: 1024, completedParts:[], completedBytes:0 } }),
    authorizeUploadPart, resumeUpload: vi.fn(), completeMultipartUpload: vi.fn(),
    getUploadStatus: vi.fn(async () => ({kind:"complete", file})),
  });
  await act(async () => { result.current.enqueueFiles([{file:new File(["abc"],"one.pdf")}]); });
  expect(api.getUploadStatus).not.toHaveBeenCalled();
  expect(api.completeMultipartUpload).toHaveBeenCalledWith("single", "v");
  expect(checksumFile).toHaveBeenCalledOnce();
  expect(authorizeUploadPart).toHaveBeenCalledWith("single",1,{version:"v",sizeBytes:3,contentMd5:"checksum"});
  expect(result.current.jobs[0]?.phase).toBe("complete");
});

it("leaves large uploads at two concurrent checks even in a long queue", async () => {
  const { result, checksumFile } = setup();
  const pending = Promise.withResolvers<string>();
  checksumFile.mockReturnValue(pending.promise);
  const file = new File([new Uint8Array(3 * 1024 * 1024)], "large.pdf");
  act(() => { result.current.enqueueFiles(Array.from({ length: 20 }, () => ({file}))); });
  expect(checksumFile).toHaveBeenCalledTimes(2);
  await act(async () => { result.current.abortUploads(); pending.resolve("checksum"); });
});

it("reconciles a single PUT when completion acknowledgement is lost", async () => {
  const { api, result } = setup();
  const file = { id: "single" };
  const transfer = { file, version: "v", state: "uploading", totalParts: 1,
    partSizeBytes: 1024, completedParts: [], completedBytes: 0 };
  Object.assign(api, {
    createUpload: async () => ({ file, transfer }),
    authorizeUploadPart: vi.fn(), resumeUpload: vi.fn(),
    completeMultipartUpload: vi.fn().mockRejectedValue(new Error("lost")),
    getUploadStatus: vi.fn(async () => ({kind:"complete", file})),
  });
  await act(async () => { result.current.enqueueFiles([{file:new File(["abc"],"one.pdf")}]); });
  expect(api.getUploadStatus).toHaveBeenCalledOnce();
  expect(api.completeMultipartUpload).toHaveBeenCalledOnce();
  expect(result.current.jobs[0]?.phase).toBe("complete");
});

it("pipelines medium PDFs while keeping checksum and payload work bounded", async () => {
  vi.useFakeTimers();
  let hashing = 0, peakHashing = 0, sending = 0, peakSending = 0;
  let active = 0, peakActive = 0;
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const { result, api, checksumFile } = setup(vi.fn(async () => { await delay(10); sending--; }));
  checksumFile.mockImplementation(async () => {
    peakActive = Math.max(peakActive, ++active);
    peakHashing = Math.max(peakHashing, ++hashing);
    await delay(10);
    hashing--;
    return "checksum";
  });
  const start = Date.now();
  let finish = start;
  const complete = vi.fn(async () => { await delay(120); finish = Date.now(); active--; });
  Object.assign(api, {
    createUpload: async ({ displayName }: { displayName: string }) => {
      const file = { id: displayName };
      peakSending = Math.max(peakSending, ++sending);
      await delay(20);
      return { file, transfer: { file, version: "v", state: "uploading", totalParts: 1,
        partSizeBytes: 8 * 1024 * 1024, completedParts: [], completedBytes: 0 } };
    },
    authorizeUploadPart: async () => { await delay(10); return {}; },
    resumeUpload: vi.fn(), completeMultipartUpload: complete, getUploadStatus: vi.fn(),
  });
  const file = new File([new Uint8Array(3 * 1024 * 1024)], "paper.pdf");
  const entries = Array.from({length: 60}, (_, i) => ({ file, displayName: i + ".pdf" }));
  await act(async () => {
    result.current.enqueueFiles(entries);
    await vi.advanceTimersByTimeAsync(6000);
  });
  // Serial pairs would take 30 waves of 170 ms under these simulated delays.
  expect(finish - start).toBeLessThan(2000);
  expect(complete).toHaveBeenCalledTimes(entries.length);
  expect(peakHashing).toBe(2);
  expect(peakSending).toBeGreaterThan(2);
  expect(peakSending).toBeLessThanOrEqual(6);
  expect(peakActive).toBeLessThanOrEqual(12);
  expect(result.current.jobs.every(job => job.phase === "complete")).toBe(true);
});

it("keeps large payloads bounded while confirmations overlap new uploads", async () => {
  const { result, directUpload, completeUpload } = setup();
  const confirm = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  completeUpload.mockReturnValue(confirm.promise);
  directUpload.mockReturnValue(sending.promise);
  const file = new File([new Uint8Array(12 * 1024 * 1024)], "large.pdf");
  const entries = Array.from({ length: 20 }, (_, i) => ({ file, displayName: i + ".pdf" }));
  await act(async () => { result.current.enqueueFiles(entries); });
  expect(directUpload).toHaveBeenCalledTimes(2);
  await act(async () => { sending.resolve(); });
  expect(completeUpload).toHaveBeenCalledTimes(12);
  expect(result.current.jobs.every(job => job.phase !== "complete")).toBe(true);
  await act(async () => { confirm.resolve(); });
  expect(completeUpload).toHaveBeenCalledTimes(entries.length);
  expect(result.current.jobs.every(job => job.phase === "complete")).toBe(true);
});
