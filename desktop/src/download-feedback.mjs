import { createHash } from "node:crypto";

// Observe native saves without giving the renderer a new way to start requests
// or exposing signed addresses, file names or local paths over IPC.
export function observeDownloads(contents, isCurrent, origin) {
  const session = contents.session;
  let generation = 0;
  const reset = () => { generation++; };
  contents.on("did-navigate", reset);
  contents.on("render-process-gone", reset);
  const observe = (_event, item, owner, frame) => {
    if (owner !== contents || (frame && frame !== contents.mainFrame) || !isCurrent()) return;
    const document = generation;
    const chain = item.getURLChain();
    const url = URL.parse(chain[0] ?? item.getURL());
    if (!url || !["http:", "https:"].includes(url.protocol)) return;
    url.hash = "";
    const key = createHash("sha256").update(url.href).digest("hex");
    const connector = url.origin === origin && url.pathname === "/workstation/local-ocr-connector.zip" &&
      (!url.search || /^\?attempt=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(url.search)) &&
      !url.username && !url.password &&
      [...chain, item.getURL()].every(address => URL.parse(address)?.href === url.href);
    const report = state => {
      if (generation === document && !contents.isDestroyed() && isCurrent()) {
        const payload = {key, state};
        if (state === "progressing") {
          payload.receivedBytes = Math.max(0, item.getReceivedBytes());
          payload.totalBytes = Math.max(0, item.getTotalBytes());
        }
        contents.send("desktop:download-state", payload);
      }
    };
    const finish = (_event, state) => {
      item.removeListener("updated", updated);
      item.removeListener("done", finish);
      report(state);
    };
    const updated = (event, state) => {
      if (connector && state === "progressing") return report(state);
      // A resumable interruption may never emit done. The next attempt must
      // obtain a fresh authorization rather than replaying the original URL.
      if (state !== "interrupted") return;
      finish(event, state);
      // Chromium has exhausted its own range retry. Release its partial save
      // through the item itself, never by deleting a path from the filesystem.
      if (item.canResume()) {
        const release = setImmediate(() => {
          if (item.getState() === "interrupted") item.cancel();
        });
        item.once("done", () => clearImmediate(release));
      }
    };
    item.on("updated", updated);
    item.once("done", finish);
    report("started");
  };
  session.on("will-download", observe);
  contents.once("destroyed", () => session.removeListener("will-download", observe));
}
