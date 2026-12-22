import { lstatSync, renameSync } from "node:fs";
import { join } from "node:path";


const pages = new Set(["/workstation/", "/workstation/research"]);
export const readerProtocol = "ac";

export function workstationSession(session, profile, ephemeral, platform = process.platform, origin = null) {
  if (ephemeral) return session.fromPartition("academiccloud-fixture");
  const partition = "academiccloud-desktop";
  if (platform === "win32") {
    // Chromium's IndexedDB journal can exceed MAX_PATH before Core's database does.
    const parent = join(profile, "Partitions");
    const prior = join(parent, partition);
    const compact = join(profile, "web");
    const journal = join(prior, "IndexedDB", "https_" + (origin ? new URL(origin).hostname : "server.example.net") + "_0.indexeddb.leveldb", "MANIFEST-000001");
    const current = lstatSync(compact, { throwIfNoEntry: false });
    if (journal.length >= 260 || current) {
      const container = lstatSync(parent, { throwIfNoEntry: false });
      if ((container && !container.isDirectory()) || (current && !current.isDirectory())) {
        throw new Error("Invalid browser storage directory");
      }
      const previous = lstatSync(prior, { throwIfNoEntry: false });
      if (previous) {
        if (current || !previous.isDirectory()) throw new Error("Ambiguous browser storage");
        // Before opening Chromium, move the entire partition within this profile in
        // one rename. Never copy selected files, merge profiles or start empty on error.
        renameSync(prior, compact);
      }
      return session.fromPath(compact);
    }
  }
  return session.fromPartition("persist:" + partition);
}

export function desktopWorkstationUrl(origin) {
  return new URL("/workstation/", origin).href;
}

export async function loadDesktopEntry(window, value) {
  const target = new URL(value);
  if (target.pathname !== "/workstation/" || target.username || target.password) throw new Error("Invalid workstation entry");
  let responseCode;
  const response = (_event, url, code) => { if (url === target.href) responseCode = code; };
  window.webContents.on("did-navigate", response);
  try {
    await window.loadURL(target.href);
    if (responseCode >= 400) throw new Error("Installed workstation resources are unavailable");
  } finally {
    window.webContents.off("did-navigate", response);
  }
}

export function readReaderLink(args) {
  // Only opaque identifiers and a PDF physical page. No URL, local path, query or action survives parsing.
  for (const argument of args) {
    const match = /^ac:\/\/reader\/v1\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,128})\/([1-9][0-9]{0,6})$/u.exec(argument);
    if (!match || Number(match[3]) > 1_000_000) continue;
    return { resourceId: match[1], sourceId: match[2], physicalPage: Number(match[3]) };
  }
  return null;
}

export function desktopCoreOrigin(fixtureOrigin) {
  if (!fixtureOrigin) return null;
  const url = new URL(fixtureOrigin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.href !== url.origin + "/") {
    throw new Error("Desktop fixtures require an explicit loopback HTTP origin");
  }
  return url.origin;
}

export function isDesktopPage(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && pages.has(parsed.pathname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

// Ask once per failure. A workstation left in the OCR tray must stay there
// until the user brings it back. Never replay the URL or an interrupted action.
export function handleRendererLoss(window, { running, ask, reopen }) {
  const contents = window.webContents;
  let shown = window.isVisible();
  let pending = false;
  let asking = false;
  const live = () => running() && !window.isDestroyed() && !contents.isDestroyed();
  async function offer() {
    if (!pending || asking || !live() || !contents.isCrashed()) return;
    asking = true;
    pending = false;
    try {
      const retry = await ask();
      if (!live() || !contents.isCrashed()) return;
      if (retry) await reopen();
      else window.close();
    } catch {
      // If a native dialog or load fails, leave a way to retry on the next show.
      if (live() && contents.isCrashed()) window.close();
    } finally {
      asking = false;
      if (pending && live() && window.isVisible()) void offer();
    }
  }
  window.on("show", () => { shown = true; void offer(); });
  window.on("hide", () => { if (live() && contents.isCrashed()) pending = true; });
  contents.on("did-navigate", () => { pending = false; });
  contents.on("render-process-gone", (_event, {reason}) => {
    if (!live() || reason === "clean-exit") return;
    pending = true;
    if (!shown) window.show();
    if (window.isVisible()) void offer();
  });
}
