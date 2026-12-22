import { prefersNativeFileInput, type RecoverableFileHandle } from "./file-source-recovery.ts";
import { normalizeRecoveredFilename } from "./recovery-identity.ts";

export interface LiteratureFile { file: File; handle: RecoverableFileHandle | null; path: string }
export interface LiteratureSelection { sources: LiteratureFile[]; unreadable: string[] }

// Match the destination's SQLite NOCASE comparison without folding non-ASCII titles.
export function intakeNames(selected: readonly LiteratureFile[], queued: readonly string[]) {
  const key = (name: string) => normalizeRecoveredFilename(name).replace(/[A-Z]/gu, c => c.toLowerCase());
  const used = new Set(queued.map(key));
  const reserved = new Set(selected.map(item => key(item.file.name)));
  const names = new Map<LiteratureFile, string>();
  const next = new Map<string, number>();
  for (const item of selected) {
    const name = normalizeRecoveredFilename(item.file.name);
    let candidate = name;
    if (used.has(key(name))) {
      const dot = name.lastIndexOf(".");
      const ext = dot > 0 && name.length - dot <= 32 ? name.slice(dot) : "";
      const stem = name.slice(0, name.length - ext.length);
      let number = next.get(key(name)) ?? 2;
      do {
        const suffix = ` (${number++})${ext}`;
        candidate = stem.slice(0, 255 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "") + suffix;
      } while (reserved.has(key(candidate)) || used.has(key(candidate)));
      next.set(key(name), number);
      names.set(item, candidate);
    }
    used.add(key(candidate));
  }
  return names;
}

// Paths and timestamps cannot establish identity. Compare equal-size candidates
// in bounded chunks so even large scans fit in memory.
export async function sameLiteratureContent(left: File, right: File, signal: AbortSignal): Promise<boolean> {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  const chunkSize = 4 * 1024 * 1024;
  for (let start = 0; start < left.size; start += chunkSize) {
    signal.throwIfAborted();
    const digest = async (file: File) => new Uint8Array(await crypto.subtle.digest(
      "SHA-256", await file.slice(start, start + chunkSize).arrayBuffer(),
    ));
    const [a, b] = await Promise.all([digest(left), digest(right)]);
    if (!a.every((byte, index) => byte === b[index])) return false;
  }
  return true;
}
interface DirectoryHandle { kind: "directory"; name: string; values(): AsyncIterable<FileHandle> }
type FileHandle = RecoverableFileHandle | DirectoryHandle;

export function selectedLiteratureFiles(files: Iterable<File>): LiteratureSelection {
  return { sources: Array.from(files, file => ({ file, handle: null, path: file.webkitRelativePath || file.name })), unreadable: [] };
}

async function collectHandle(handle: FileHandle, prefix: string, found: LiteratureSelection, dropped?: File | null) {
  const path = prefix + handle.name;
  try {
    if (handle.kind === "file") found.sources.push({ file: await handle.getFile(), handle, path });
    else for await (const child of handle.values()) await collectHandle(child, path + "/", found);
  } catch {
    // Electron can reject a persistent handle while granting the file for this drop.
    if (handle.kind === "file" && dropped?.name === handle.name) {
      try {
        await dropped.slice(0, 1).arrayBuffer();
        found.sources.push({ file: dropped, handle: null, path });
        return;
      } catch { /* Report the unreadable item below. */ }
    }
    found.unreadable.push(path);
  }
}

async function collectEntry(entry: FileSystemEntry, found: LiteratureSelection) {
  try {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      found.sources.push({ file, handle: null, path: entry.fullPath.replace(/^\//u, "") || file.name });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!children.length) break;
        for (const child of children) await collectEntry(child, found);
      }
    }
  } catch { found.unreadable.push(entry.fullPath || entry.name); }
}

export async function readLiteratureDrop(transfer: DataTransfer): Promise<LiteratureSelection> {
  const items = Array.from(transfer.items ?? []).filter(item => item.kind === "file");
  if (!items.length) return selectedLiteratureFiles(Array.from(transfer.files ?? []));
  // All DataTransfer handles and fallbacks must be acquired during the drop event.
  const captured = items.map(item => ({
    handle: (item as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileHandle | null> })
      .getAsFileSystemHandle?.().catch(() => null),
    entry: item.webkitGetAsEntry?.(), file: item.getAsFile?.(),
  }));
  const found: LiteratureSelection = { sources: [], unreadable: [] };
  for (const item of captured) {
    const handle = await item.handle;
    if (handle) await collectHandle(handle, "", found, item.file);
    else if (item.entry) await collectEntry(item.entry, found);
    else if (item.file) found.sources.push({ file: item.file, handle: null, path: item.file.name });
    else found.unreadable.push("—");
  }
  return found;
}

export async function pickLiteratureFiles(kind: "files" | "folder"): Promise<LiteratureSelection | undefined> {
  if (prefersNativeFileInput()) return undefined;
  const host = window as Window & {
    showOpenFilePicker?: (options: { multiple: boolean }) => Promise<RecoverableFileHandle[]>;
    showDirectoryPicker?: (options: { mode: "read" }) => Promise<DirectoryHandle>;
  };
  let handles: FileHandle[];
  if (kind === "folder" && host.showDirectoryPicker) handles = [await host.showDirectoryPicker({ mode: "read" })];
  else if (kind === "files" && host.showOpenFilePicker) handles = await host.showOpenFilePicker({ multiple: true });
  else return undefined;
  const result: LiteratureSelection = { sources: [], unreadable: [] };
  for (const handle of handles) await collectHandle(handle, "", result);
  return result;
}
