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

// Paths and timestamps cannot establish identity. Only read another chunk
// when at least two candidates share the same prefix.
interface Candidates {
  first: File;
  next?: Map<string, Candidates>;
  unreadable?: boolean;
}

const chunkSize = 4 * 1024 * 1024;

export class LiteratureComparison {
  private readonly groups = new Map<string, Candidates>();
  private readonly seen = new WeakMap<File, string>();

  constructor(private readonly signal: AbortSignal, private readonly chunks: WeakMap<File, string[]>) {}

  private async digest(file: File, index: number) {
    this.signal.throwIfAborted();
    const hashes = this.chunks.get(file) ?? [];
    if (hashes[index]) return hashes[index];
    const bytes = await file.slice(index * chunkSize, (index + 1) * chunkSize).arrayBuffer();
    this.signal.throwIfAborted();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    this.chunks.set(file, hashes);
    return hashes[index] = String.fromCharCode(...hash);
  }

  async add({ file, path }: LiteratureFile): Promise<"same" | "unverified" | undefined> {
    const key = file.size && /\.pdf$/iu.test(file.name) ? `pdf:${file.size}` : `${file.size}:${path}`;
    if (this.seen.get(file) === key) return "same";
    this.seen.set(file, key);
    let group = this.groups.get(key);
    if (!group) {
      this.groups.set(key, { first: file });
      return;
    }
    let uncertain = false;
    for (let index = 0; index * chunkSize < file.size; index++) {
      if (!group.next) {
        group.next = new Map();
        try {
          group.next.set(await this.digest(group.first, index), { first: group.first });
        } catch { group.unreadable = true; }
      }
      let hash;
      try { hash = await this.digest(file, index); }
      catch { group.unreadable = true; return "unverified"; }
      uncertain ||= !!group.unreadable;
      const child: Candidates | undefined = group.next.get(hash);
      if (!child) {
        group.next.set(hash, { first: file });
        return uncertain ? "unverified" : undefined;
      }
      group = child;
    }
    return "same";
  }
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
  async function collectItem(item: typeof captured[number]): Promise<LiteratureSelection> {
    const result: LiteratureSelection = { sources: [], unreadable: [] };
    const handle = await item.handle;
    if (item.file && !item.entry?.isDirectory && (!handle || (handle.kind === "file" && handle.name === item.file.name))) {
      const file = item.file;
      const path = item.entry?.fullPath?.replace(/^\//u, "") || file.webkitRelativePath || file.name;
      // Reuse the File granted by this drop. Electron can expose an unusable
      // handle, so check the one-shot file before relying on that fallback.
      try {
        if (handle && !handle.queryPermission) await file.slice(0, 1).arrayBuffer();
        result.sources.push({ file, path, handle: handle?.queryPermission ? handle : null });
      } catch { result.unreadable.push(path); }
    } else if (handle) await collectHandle(handle, "", result, item.file);
    else if (item.entry) await collectEntry(item.entry, result);
    else result.unreadable.push("—");
    return result;
  }
  // Bound simultaneous directory walks and one-shot reads, preserving order.
  const parallel = 16;
  for (let i = 0; i < captured.length; i += parallel) {
    for (const result of await Promise.all(captured.slice(i, i + parallel).map(collectItem))) {
      for (const source of result.sources) found.sources.push(source);
      for (const path of result.unreadable) found.unreadable.push(path);
    }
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
