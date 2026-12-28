import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AcademicCloudApi } from "./api.ts";
import { LanguageProvider } from "./i18n-react.tsx";
import { LibraryIntake, readLiteratureDrop } from "./library-intake.tsx";

const renderLocal = vi.hoisted(() => vi.fn());
vi.mock("./pdf-reader.tsx", () => ({
  PdfReader: (props: import("./pdf-reader.tsx").PdfReaderProps) => {
    renderLocal(props);
    return <button onClick={() => props.onPageChange(props.page + 1)}>Page {props.page}</button>;
  },
}));

beforeEach(() => {
  localStorage.setItem("academiccloud.language", "en");
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => { vi.unstubAllGlobals(); });

it("keeps every directory page, applies off-page choices and compares appended files against the full queue", async () => {
  const files = Array.from({ length: 2100 }, (_, i) => new File([String(i).padStart(8, "0")], i + ".pdf"));
  const pending = files.map(file => ({
    isFile: true, fullPath: "/Books/Scans/" + file.name, file: (resolve: (file: File) => void) => resolve(file),
  }));
  const folder = { isDirectory: true, createReader: () => ({
    readEntries: (resolve: (page: unknown[]) => void) => resolve(pending.splice(0, 100)),
  }) };
  const selection = await readLiteratureDrop({ items: [
    { kind: "file", webkitGetAsEntry: () => folder },
  ] } as unknown as DataTransfer);
  expect(selection.sources.map(source => source.path)).toEqual(files.map(file => "Books/Scans/" + file.name));
  const upload = vi.fn();
  const read = vi.spyOn(files[0]!, "slice");
  render(<LanguageProvider><LibraryIntake api={{} as AcademicCloudApi} initialSelection={Promise.resolve(selection)}
    onUpload={upload} onClose={vi.fn()}/></LanguageProvider>);
  await screen.findByText("Upload 2100 originals to the Library", {}, { timeout: 8000 });
  expect(screen.getAllByLabelText(/^Use for /)).toHaveLength(50);
  fireEvent.click(screen.getByText("Next"));
  fireEvent.change(screen.getByLabelText("Use for Books/Scans/50.pdf"), { target: { value: "skip" } });
  fireEvent.click(screen.getByText("Previous"));
  fireEvent.click(screen.getByText("Upload 2099 originals to the Library"));
  expect(upload.mock.calls.map(([file]) => file.name)).toEqual(files.filter((_, i) => i !== 50).map(file => file.name));
  const added = new File(["00002100"], "append.pdf");
  fireEvent.paste(screen.getByRole("dialog"), { clipboardData: { files: [new File(["00002099"], "copy.pdf"), added] } });
  await screen.findByText("· Identical contents");
  fireEvent.click(screen.getByText("Upload 1 originals to the Library"));
  expect(upload.mock.calls.at(-1)?.[0]).toBe(added);
  expect(read).toHaveBeenCalledOnce();
}, 15000);

it("uses the dropped File without fetching it again, retaining a recoverable handle", async () => {
  const file = new File(["bytes"], "paper.pdf");
  const handle = { kind: "file", name: file.name, getFile: vi.fn(), queryPermission: vi.fn() };
  const result = await readLiteratureDrop({ items: [{
    kind: "file", getAsFileSystemHandle: async () => handle, getAsFile: () => file,
  }] } as unknown as DataTransfer);
  expect(handle.getFile).not.toHaveBeenCalled();
  expect(result.sources).toEqual([{ file, handle, path: file.name }]);
});

it("batches once per destination, preserves names and handles, and keeps rejected entries for retry", async () => {
  const first = new File(["first"], "paper.pdf");
  const second = new File(["second"], "paper.pdf");
  const privateFile = new File(["private"], "notes.pdf");
  const handle = { kind: "file" as const, name: first.name, getFile: async () => first };
  const sources = [first, second, privateFile].map((file, i) => ({ file, path: i + "/" + file.name, handle: i ? null : handle }));
  const batch = vi.fn().mockReturnValueOnce(["first", undefined]).mockReturnValueOnce(["second"]).mockReturnValueOnce(["private"]);
  const single = vi.fn();
  render(<LanguageProvider><LibraryIntake api={{} as AcademicCloudApi} onUpload={single} onPrivateUpload={single}
    onUploadBatch={batch} initialSelection={Promise.resolve({ sources, unreadable: [] })} onClose={vi.fn()}/></LanguageProvider>);
  fireEvent.change(await screen.findByLabelText("Use for 2/notes.pdf"), { target: { value: "private" } });
  fireEvent.click(screen.getByText("Upload 2 originals to the Library"));
  expect(batch).toHaveBeenCalledExactlyOnceWith([{ file: first, handle }, { file: second, handle: null, displayName: "paper (2).pdf" }], false);
  fireEvent.click(screen.getByText("Upload 1 originals to the Library"));
  expect(batch).toHaveBeenLastCalledWith([{ file: second, handle: null, displayName: "paper (2).pdf" }], false);
  fireEvent.click(screen.getByText("Save 1 privately in the cloud"));
  expect(batch).toHaveBeenLastCalledWith([{ file: privateFile, handle: null }], true);
  expect(single).not.toHaveBeenCalled();
});

it("names an unreadable bibliography, continues with the next file and retains only the failed file", async () => {
  const broken = new File(["TY  - BOOK"], "missing.ris");
  vi.spyOn(broken, "text").mockRejectedValue(new Error("unreadable"));
  const valid = new File(["TY  - BOOK\nTI  - Source\nER  -"], "valid.ris");
  const importBibliography = vi.fn().mockResolvedValue({ parsedCount: 1, importedCount: 1, duplicateCount: 0, skippedCount: 0, nextOffset: null });
  const api = { v1Workstation: { importBibliography }, manuscripts: { listProjects: async () => [{ id: "p", title: "Only project" }] } } as unknown as AcademicCloudApi;
  const sources = [broken, valid].map(file => ({file, handle:null, path:file.name}));
  render(<LanguageProvider><LibraryIntake api={api} initialSelection={Promise.resolve({ sources, unreadable: [] })} onUpload={vi.fn()} onClose={vi.fn()}/></LanguageProvider>);
  const button = await screen.findByRole("button", { name: "Parse & Import" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("missing.ris · Could not read the file");
  expect(screen.getByLabelText("Use for missing.ris")).toBeVisible();
  expect(screen.queryByLabelText("Use for valid.ris")).toBeNull();
  expect(importBibliography).toHaveBeenCalledOnce();
});
