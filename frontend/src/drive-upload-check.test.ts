import { expect, it, vi } from "vitest";
import { ApiError, DriveClient, type AcademicCloudApi } from "./api.ts";
import { checkDriveBatch, type DriveUploadFile } from "./drive-upload-check.ts";

const files = (n: number) => Array.from({ length: n }, (_, index) => {
  const path = index + ".pdf";
  return { file: new File(["x"], path), path, handle: null };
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
