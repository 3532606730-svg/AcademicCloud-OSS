import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError, type AcademicCloudApi, type DriveSearchResponse } from "./api.ts";
import { DriveApp } from "./drive-app.tsx";

const timestamp = "2026-12-05T00:00:00.000Z";
const file = (id: string, displayName: string) => ({ id, displayName, folderId: null, mediaType: "application/pdf", sizeBytes: 12,
  state: "active" as const, createdAt: timestamp, updatedAt: timestamp, deletedAt: null, activatedAt: timestamp, purgedAt: null,
  checksumAlgorithm: "md5" as const, checksum: "hash", version: "v".repeat(43) });
const emptySearch: DriveSearchResponse = { folders: [], files: [], nextCursor: null };
function fixture() {
  localStorage.setItem("academiccloud.language", "en");
  const api = {
    getSession: vi.fn().mockResolvedValue({ id: "account", loginName: "Owner", role: "owner" }),
    listFavorites: vi.fn().mockResolvedValue({ folders: [], files: [], libraryHoldings: [] }),
    listEntries: vi.fn().mockResolvedValue({ folder: null, folders: [], files: [] }),
    listLibraries: vi.fn().mockResolvedValue([]),
    listLibraryHoldings: vi.fn().mockResolvedValue([]),
    searchLibraryHoldings: vi.fn().mockResolvedValue({ results: [], nextCursor: null }),
    searchDriveEntries: vi.fn().mockResolvedValue(emptySearch),
  };
  return { api, show: () => render(<DriveApp api={api as unknown as AcademicCloudApi} />) };
}
afterEach(() => { localStorage.clear(); history.replaceState(null, "", "/"); });

it("streams a batch in bounded waves with separate authorization per file", async () => {
  const { api, show } = fixture();
  const files = Array.from({length: 36}, (_, i) => file(String(i), "paper.pdf"));
  api.listEntries.mockResolvedValue({ folder: null, folders: [], files });
  let pending = 0, peak = 0;
  const createDownload = vi.fn(async (id: string) => {
    peak = Math.max(peak, ++pending);
    await new Promise(resolve => setTimeout(resolve, 20));
    pending--;
    return { url: "/download/" + id };
  });
  Object.assign(api, { createDownload });
  const saved = new Set<string>();
  const getFileHandle = async (name: string, options?: { create: boolean }) => {
    if (!options?.create) throw new DOMException("Missing", "NotFoundError");
    saved.add(name);
    return { createWritable: async () => ({}) };
  };
  vi.stubGlobal("showDirectoryPicker", async () => ({ getDirectoryHandle: async () => ({ name: "Batch", getFileHandle }) }));
  vi.stubGlobal("fetch", async () => ({ status: 200, body: { pipeTo: async () => {} } }));
  try {
    show();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select all loaded files" }));
    const button = screen.getByRole("button", { name: "Download selected" });
    const start = performance.now();
    fireEvent.click(button);
    await screen.findByText("Saved 36 files to Batch", {}, { timeout: 4000 });
    process.stdout.write("36-file batch ms " + Math.round(performance.now() - start) + " peak " + peak + "\n");
    expect(saved.size).toBe(36);
    expect(createDownload).toHaveBeenCalledTimes(36);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(12);
  } finally { vi.unstubAllGlobals(); }
});

it("captures an entire drop synchronously, paginates transfers and accepts additional files", async () => {
  const { api, show } = fixture();
  Object.assign(api, { listPending: vi.fn().mockResolvedValue([]) });
  show();
  await screen.findByRole("navigation", { name: "Drive navigation" });
  const main = screen.getByRole("main");
  const files = Array.from({ length: 2101 }, (_, i) => new File(["a"], "scan-" + i + ".pdf"));
  let readable = true;
  const transfer = { types: ["Files"], items: files.map(file => ({ kind: "file", getAsFile: () => readable ? file : null })) };
  fireEvent.dragEnter(main, { dataTransfer: transfer });
  expect(screen.getByText("Drop to upload to Files")).toBeVisible();
  expect(fireEvent.drop(main, { dataTransfer: transfer })).toBe(false);
  readable = false;
  await screen.findByText("1–40 / 2101");
  expect(screen.getAllByRole("progressbar")).toHaveLength(40);
  fireEvent.click(screen.getByRole("button", {name:"Next"}));
  expect(screen.getByText("41–80 / 2101")).toBeVisible();
  fireEvent.drop(main, { dataTransfer: { types:["Files"], files:[new File(["x"], "later.pdf")] } });
  await screen.findByText("41–80 / 2102");
});

it("blocks accidental file navigation in trash and leaves text drags alone", async () => {
  history.replaceState(null, "", "/?view=recycle");
  const { api, show } = fixture();
  Object.assign(api, { listRecycle: vi.fn().mockResolvedValue({ folders:[], files:[] }) });
  show();
  await screen.findByRole("navigation", { name: "Drive navigation" });
  const main = screen.getByRole("main");
  expect(fireEvent.drop(main, { dataTransfer: { types:["Files"], files:[new File(["x"], "x.pdf")] } })).toBe(false);
  expect(fireEvent.drop(main, { dataTransfer: { types:["text/plain"] } })).toBe(true);
  expect(screen.queryByRole("region", { name: "File transfers" })).toBeNull();
});

it("accepts 2462 simulated file entries without waiting for optional handles", async () => {
  const { api, show } = fixture();
  Object.assign(api, { listPending: vi.fn().mockResolvedValue([]) });
  show();
  await screen.findByRole("navigation", {name: "Drive navigation"});
  const main = screen.getByRole("main");
  const files = Array.from({length:2462}, (_, i) => new File(["a"], i + ".pdf"));
  const getAsFileSystemHandle = vi.fn(() => new Promise(() => {}));
  fireEvent.drop(main, {dataTransfer: { types:["Files"], files,
    items:files.map(file => ({kind:"file", getAsFile:()=>file, getAsFileSystemHandle})) }});
  expect(await screen.findByText("Queued 2462, skipped 0 existing files")).toBeVisible();
  expect(getAsFileSystemHandle).not.toHaveBeenCalled();
  expect(screen.getAllByRole("progressbar")).toHaveLength(40);
});

it("confirms folder flattening, compares bytes and skips only matching files in the destination", async () => {
  const { api, show } = fixture();
  Object.assign(api, { listPending: vi.fn().mockResolvedValue([]) });
  api.listEntries.mockResolvedValue({folder:null,folders:[],files:[{...file("old","existing.pdf"),
    sizeBytes:1, checksum:"DMF1ucDxtqgxw5niaXcmYQ=="}]} as never);
  const confirm = vi.spyOn(window,"confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  try {
    show();
    await screen.findByText("existing.pdf");
    const input = document.querySelector("input[webkitdirectory]")!;
    const files = ["a","b"].map((body,i) => Object.defineProperty(new File([body], i+".pdf"), "webkitRelativePath", {value:"folder/"+i+".pdf"}));
    await act(async () => { fireEvent.change(input, {target:{files}}); });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByRole("progressbar")).toHaveLength(0);
    fireEvent.change(input, {target:{files}});
    expect(await screen.findByText("Queued 1, skipped 1 existing files")).toBeVisible();
  } finally { confirm.mockRestore(); }
});

it("checks the default library beyond page one for Owner uploads and only looks up equal sizes", async () => {
  const { api, show } = fixture();
  const hasLibraryUpload = vi.fn().mockResolvedValue(true);
  Object.assign(api, {
    listPending: vi.fn().mockResolvedValue([]),
    listLibraries: vi.fn().mockResolvedValue([{id:"canonical", name:"Archive", isDefault:true}]),
    listLibraryHoldingsSorted: vi.fn(async (_id, _sort, cursor) => cursor
      ? {holdings:[{file:file("old","other.pdf"),version:"v"}], nextCursor:null}
      : {holdings:[], nextCursor:"page2"}),
    hasLibraryUpload,
  });
  show();
  await screen.findByRole("navigation", {name:"Drive navigation"});
  fireEvent.drop(screen.getByRole("main"), {dataTransfer: {types:["Files"],files:[
    new File(["123456789012"],"new.pdf"),new File(["x"],"different.pdf")]}});
  expect(await screen.findByText("Queued 1, skipped 1 existing files")).toBeVisible();
  expect(hasLibraryUpload).toHaveBeenCalledExactlyOnceWith("canonical", expect.any(String), 12, expect.any(AbortSignal));
});

function batchFixture() {
  const { api, show } = fixture();
  const hasLibraryUpload = vi.fn();
  const createUpload = vi.fn(() => new Promise(() => {}));
  Object.assign(api, {
    listPending: vi.fn().mockResolvedValue([]),
    listLibraries: vi.fn().mockResolvedValue([{ id: "primary", name: "Archive", isDefault: true }]),
    listLibraryHoldingsSorted: vi.fn().mockResolvedValue({
      holdings: [{ file: file("old", "archive.pdf"), version: "v" }], nextCursor: null,
    }),
    hasLibraryUpload, createUpload,
  });
  const files = [new File(["123456789012"], "candidate.pdf"), new File(["x"], "fresh.pdf")];
  return { show, files, hasLibraryUpload, createUpload };
}

it("starts fresh files from the native picker before lookups finish and retries only unchecked files", async () => {
  const { show, files, hasLibraryUpload, createUpload } = batchFixture();
  const lookup = Promise.withResolvers<boolean>();
  hasLibraryUpload.mockReturnValueOnce(lookup.promise).mockResolvedValue(true);
  vi.stubGlobal("showOpenFilePicker", async () => files.map(item => ({
    kind: "file", name: item.name, getFile: async () => item,
  })));
  try {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Upload" }));
    await waitFor(() => expect(createUpload).toHaveBeenCalledTimes(1));
    expect(createUpload).toHaveBeenCalledWith(expect.objectContaining({ displayName: "fresh.pdf" }));
    await waitFor(() => expect(hasLibraryUpload).toHaveBeenCalledTimes(1));
    lookup.reject(new Error("lookup unavailable"));
    expect(await screen.findByText("1 unchecked file, not uploaded")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry checks" }));
    expect(await screen.findByText("Queued 0, skipped 1 existing files")).toBeVisible();
    expect(hasLibraryUpload).toHaveBeenCalledTimes(2);
    expect(createUpload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Retry checks")).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

it("stops a pending check without queuing a late result or removing a fresh file", async () => {
  const { show, files, hasLibraryUpload, createUpload } = batchFixture();
  const lookup = Promise.withResolvers<boolean>();
  hasLibraryUpload.mockReturnValue(lookup.promise);
  show();
  await screen.findByRole("navigation", { name: "Drive navigation" });
  fireEvent.drop(screen.getByRole("main"), { dataTransfer: { types: ["Files"], files } });
  await waitFor(() => expect(hasLibraryUpload).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Stop checking and keep queued files" }));
  expect(hasLibraryUpload.mock.calls[0]![3].aborted).toBe(true);
  await act(async () => { lookup.resolve(false); });
  await waitFor(() => expect(createUpload).toHaveBeenCalledTimes(1));
  expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  expect(screen.queryByText("Retry checks")).toBeNull();
});

it("bounds lookup concurrency and recovers from a temporary service failure", async () => {
  const { show, hasLibraryUpload, createUpload } = batchFixture();
  let active = 0, peak = 0;
  hasLibraryUpload.mockRejectedValueOnce(new ApiError(503, "service_unavailable")).mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
    return true;
  });
  show();
  const files = Array.from({ length: 20 }, (_, i) => new File([String(i).padStart(12, "0")], i + ".pdf"));
  await screen.findByRole("navigation", { name: "Drive navigation" });
  fireEvent.drop(screen.getByRole("main"), { dataTransfer: { types: ["Files"], files } });
  expect(await screen.findByText("Queued 0, skipped 20 existing files", {}, { timeout: 3000 })).toBeVisible();
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(hasLibraryUpload).toHaveBeenCalledTimes(21);
  expect(createUpload).not.toHaveBeenCalled();
});

it("stops on a sustained outage and resumes every unchecked candidate without replaying fresh files", async () => {
  const { show, hasLibraryUpload, createUpload, files } = batchFixture();
  hasLibraryUpload.mockRejectedValue(new ApiError(0, "service_unreachable"));
  const candidates = Array.from({ length: 12 }, (_, i) => new File([String(i).padStart(12, "0")], i + ".pdf"));
  show();
  await screen.findByRole("navigation", { name: "Drive navigation" });
  fireEvent.drop(screen.getByRole("main"), {
    dataTransfer: { types: ["Files"], files: [...candidates, files[1]!] },
  });
  expect(await screen.findByText("12 unchecked files, not uploaded", {}, { timeout: 4000 })).toBeVisible();
  expect(hasLibraryUpload).toHaveBeenCalledTimes(12); // Four in flight, three attempts each.
  expect(createUpload).toHaveBeenCalledTimes(1);
  hasLibraryUpload.mockClear().mockResolvedValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry checks" }));
  expect(await screen.findByText("Queued 0, skipped 12 existing files")).toBeVisible();
  expect(new Set(hasLibraryUpload.mock.calls.map(call => call[1])).size).toBe(12);
  expect(createUpload).toHaveBeenCalledTimes(1);
});
