import { expect, it, vi } from "vitest";
import { ApiError, DriveClient, type AcademicCloudApi } from "./api.ts";
import { checkDriveBatch, type DriveUploadFile } from "./drive-upload-check.ts";

const files = (n: number) => Array.from({ length: n }, (_, index) => {
  const path = index + ".pdf";
  return { file: new File(["x"], path), path, handle: null };
});

it("batches 3000 legacy folder checks without duplicating fresh files", async () => {
  const { options, queued } = fixture(undefined);
  const enqueue = vi.fn(options.enqueue);
  options.api.listEntries = vi.fn().mockResolvedValue({ files: [
    { folderId: null, state: "active", checksumAlgorithm: "md5", checksum: "different", sizeBytes: 1 },
  ] });
  const candidates = files(3000);
  const { state } = await checkDriveBatch(candidates, { ...options, owner: false, enqueue });
  expect(state.queued).toBe(3000);
  expect(new Set(queued).size).toBe(3000);
  expect(enqueue.mock.calls[0]![0]).toHaveLength(1);
  expect(enqueue.mock.calls.length).toBeLessThan(50);
});

it.each([false, true])("flushes a short batch during a slow lookup unless cancelled (%s)", async cancel => {
  vi.useFakeTimers();
  try {
    const { options, queued, controller } = fixture(undefined);
    options.api.listEntries = vi.fn().mockResolvedValue({ files: [
      { folderId: null, state: "active", checksumAlgorithm: "md5", checksum: "different", sizeBytes: 1 },
    ] });
    const candidates = files(3);
    const pending = Promise.withResolvers<ArrayBuffer>();
    vi.spyOn(candidates[2]!.file, "slice").mockReturnValue({ arrayBuffer: () => pending.promise } as Blob);
    const run = checkDriveBatch(candidates, { ...options, owner: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(queued).toHaveLength(1);
    if (cancel) controller.abort();
    await vi.advanceTimersByTimeAsync(201);
    expect(queued).toHaveLength(cancel ? 1 : 2);
    pending.resolve(new Uint8Array([120]).buffer);
    if (cancel) await expect(run).rejects.toMatchObject({name: "AbortError"});
    else expect((await run).state.queued).toBe(3);
  } finally { vi.useRealTimers(); }
});

function fixture(checkDriveIntake: AcademicCloudApi["checkDriveIntake"]) {
  const controller = new AbortController();
  const queued: DriveUploadFile[] = [];
  const options = {
    api: { checkDriveIntake } as AcademicCloudApi, owner: true, library: null, folderId: null,
    signal: controller.signal, progress: vi.fn(), enqueue: (group: DriveUploadFile[]) => { queued.push(...group); },
  };
  return { controller, queued, options };
}

it("allows later candidates through while one read is stalled", async () => {
  vi.useFakeTimers();
  try {
    const candidates = files(512);
    const stalled = Promise.withResolvers<ArrayBuffer>();
    vi.spyOn(candidates[0]!.file, "slice").mockReturnValue({ arrayBuffer: () => stalled.promise } as Blob);
    const { options, queued } = fixture(async (sizes, hashes) => sizes.map(() => !hashes));
    const run = checkDriveBatch(candidates, options);
    await vi.advanceTimersByTimeAsync(250);
    const through = queued.length;
    stalled.resolve(new Uint8Array([120]).buffer);
    expect((await run).state.queued).toBe(512);
    expect(new Set(queued).size).toBe(512);
    expect(through).toBe(511);
  } finally { vi.useRealTimers(); }
});

it("returns only unsubmitted candidates when a later lookup fails with reads in flight", async () => {
  const candidates = files(800);
  const lookup = Promise.withResolvers<boolean[]>();
  let calls = 0;
  const { options, queued } = fixture(async (sizes, hashes) => {
    if (!hashes) return sizes.map(() => true);
    if (++calls === 2) return lookup.promise;
    return sizes.map(() => false);
  });
  const run = checkDriveBatch(candidates, options);
  await vi.waitFor(() => expect(calls).toBe(2));
  lookup.reject(new ApiError(403, "forbidden"));
  const result = await run;
  expect(result.state).toMatchObject({ queued: 256, failed: 544 });
  expect(result.failed).toEqual(candidates.filter(item => !queued.includes(item)));
});

it("cancels before a stalled file read finishes", async () => {
  const candidates = files(2);
  const stalled = Promise.withResolvers<ArrayBuffer>();
  const slice = vi.spyOn(candidates[0]!.file, "slice").mockReturnValue({ arrayBuffer: () => stalled.promise } as Blob);
  const { options, queued, controller } = fixture(async (sizes, hashes) => sizes.map(() => !hashes));
  const run = checkDriveBatch(candidates, options);
  await vi.waitFor(() => expect(slice).toHaveBeenCalled());
  controller.abort();
  await expect(run).rejects.toMatchObject({ name: "AbortError" });
  stalled.resolve(new Uint8Array([120]).buffer);
  expect(queued).toHaveLength(0);
});

it("checks 2882 files in 15 requests without disclosing names or treating size as proof", async () => {
  const group = files(2882);
  for (const item of group.slice(2600)) item.file = new File(["xx"], item.path);
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(url).toBe("/api/research/duplicates/intake");
    expect(String(init?.body)).not.toContain(".pdf");
    const { sizes, checksums } = JSON.parse(String(init?.body));
    if (checksums) {
      expect(queued).toHaveLength(282);
      expect(checksums.length).toBe(sizes.length);
      expect(checksums.length).toBeLessThanOrEqual(256);
    }
    return Response.json({ matches: sizes.map((size: number) => size === 1) });
  });
  const api = new DriveClient({ fetcher });
  const { queued, options } = fixture(api.checkDriveIntake.bind(api));
  const { state } = await checkDriveBatch(group, options);
  expect(state).toMatchObject({ queued: 282, duplicates: 2600, failed: 0 });
  expect(fetcher).toHaveBeenCalledTimes(15);
});

it("preserves earlier submissions when a later size or digest check fails", async () => {
  const group = files(800);
  const { queued, options } = fixture(vi.fn()
    .mockResolvedValueOnce(Array(768).fill(false)).mockRejectedValueOnce(new ApiError(403, "forbidden"))
    .mockResolvedValueOnce(Array(32).fill(true)).mockRejectedValueOnce(new ApiError(403, "forbidden"))
    .mockResolvedValueOnce(Array(32).fill(true)).mockResolvedValueOnce(Array(32).fill(false)));
  const first = await checkDriveBatch(group, options);
  expect(queued).toHaveLength(768);
  expect(first.failed).toEqual(group.slice(768));
  const second = await checkDriveBatch(first.failed, options);
  expect(second.failed).toEqual(first.failed);
  const third = await checkDriveBatch(second.failed, options);
  expect(third.state.queued).toBe(32);
  expect(queued).toEqual(group);
});

it("does not submit candidates after cancellation or a truncated response", async () => {
  const api = new DriveClient({ fetcher: async () => Response.json({ matches: [false] }) });
  await expect(api.checkDriveIntake([1, 1], undefined, new AbortController().signal)).rejects.toMatchObject({ status: 502 });
  const { queued, options, controller } = fixture(async (sizes, hashes) => {
    if (hashes) controller.abort();
    return sizes.map(() => !hashes);
  });
  await expect(checkDriveBatch(files(2), options)).rejects.toMatchObject({ name: "AbortError" });
  expect(queued).toHaveLength(0);
});
