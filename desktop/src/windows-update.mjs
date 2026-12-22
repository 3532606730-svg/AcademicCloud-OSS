import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import disk, { mkdtemp, open, readFile, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { compareVersions, installerLimit, publishedWindowsRelease, readBounded, windowsInstallerPath, windowsReleasesPath } from "./windows-release.mjs";
import { serverOrigin } from "./server-workspaces.mjs";

export { latestSquirrelVersion } from "./windows-release.mjs";


const fail = state => Object.assign(new Error(state), { state });

function getPublicFile(downloads, fetchFile, name, timeout) {
  return fetchFile(new URL(name, downloads), { method: "GET", credentials: "omit", redirect: "error",
    cache: "no-store", headers: { "Accept-Encoding": "identity" }, signal: AbortSignal.timeout(timeout) });
}

export async function windowsReleaseTrust({ client, current, version = "", stage = "", mayInstall = () => false }) {
  const command = Buffer.from(await readFile(new URL("./windows-update.ps1", import.meta.url), "utf8"), "utf16le").toString("base64");
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", command], {
    windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env,
      AC_UPDATE_CLIENT: client, AC_UPDATE_CURRENT: current, AC_UPDATE_STAGE: stage, AC_UPDATE_RELEASE: version },
  });
  const lines = createInterface({ input: child.stdout });
  return new Promise(resolve => {
    let result = "failed";
    const timer = setTimeout(() => { result = "failed"; child.kill(); }, 60_000);
    const finish = result => { clearTimeout(timer); resolve(result); };
    child.once("error", () => finish("failed"));
    child.once("close", () => finish(result));
    child.stdin.on("error", () => { child.kill(); });
    lines.on("line", line => {
      if (line === "verified") {
        let allowed = false;
        try { allowed = Boolean(stage && mayInstall()); } catch { /* originating window closed */ }
        child.stdin.end(allowed ? "install\n" : "cancel\n");
      } else if (["trusted-client", "unsigned-client", "invalid-installer", "cancelled", "started", "failed"].includes(line)) {
        result = line;
        if (line === "started") finish(line);
      }
    });
  });
}

// RELEASES gives the compressed package size. Estimate the expanded payload
// from the currently installed version. Never count reclaiming it as free space.
async function installedBytes(root) {
  // Electron virtualizes app.asar. Count it once as a file on disk.
  const fs = process.versions.electron ? createRequire(import.meta.url)("original-fs").promises : disk;
  const pending = [root];
  let bytes = 0;
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) bytes += (await fs.stat(path)).size;
    }
  }
  return bytes;
}

async function volume(path) {
  const [{ dev }, { bavail, bsize }] = await Promise.all([disk.stat(path), disk.statfs(path)]);
  return { dev, free: bavail * bsize };
}

// Setup extracts to SquirrelTemp before Update.exe copies into packages.
async function extractionRoot(root, custom) {
  if (custom && isAbsolute(custom) && !custom.startsWith("\\\\")) {
    try {
      if ((await disk.stat(custom)).isDirectory()) {
        await disk.access(custom, disk.constants.W_OK);
        return custom;
      }
    } catch { /* Squirrel ignores unusable overrides. */ }
  }
  return process.env.LOCALAPPDATA || root;
}

export async function windowsUpdateSpace(client, tempPath, packageBytes, custom = process.env.SQUIRREL_TEMP) {
  const root = dirname(client);
  const expanded = await installedBytes(root).catch(() => { throw fail("storage-failed"); });
  return async setupBytes => {
    const scratch = await extractionRoot(root, custom);
    const [target, unpack, temp] = await Promise.all([volume(root), volume(scratch), volume(tempPath)])
      .catch(() => { throw fail("storage-failed"); });
    // Group by device even if TEMP, SquirrelTemp and the application use different paths.
    const required = new Map();
    for (const [location, bytes] of [[target, expanded + packageBytes], [unpack, packageBytes], [temp, setupBytes]]) {
      required.set(location.dev, (required.get(location.dev) ?? 0) + bytes);
    }
    if (target.free < required.get(target.dev)) throw fail("installation-space");
    if (unpack.free < required.get(unpack.dev) || temp.free < required.get(temp.dev)) throw fail("temporary-space");
  };
}

export function createWindowsUpdates({ current, packaged, updateOrigin, client = process.execPath, platform = process.platform, arch = process.arch,
  fetchFile = fetch, trust = windowsReleaseTrust, tempPath = tmpdir(), space = windowsUpdateSpace, installed = async () =>
    basename(client).toLowerCase() === "academiccloud.exe" && basename(dirname(client)) === "app-" + current &&
    (await stat(join(dirname(client), "..", "Update.exe")).catch(() => null))?.isFile() }) {
  const downloads = updateOrigin ? new URL("/downloads/", serverOrigin(updateOrigin,false)) : null;
  let available = null;
  let busy = false;

  const published = () => publishedWindowsRelease(new URL(windowsReleasesPath, downloads), fetchFile);

  async function perform(action) {
    if (busy) return { state: "busy" };
    if (!downloads || platform !== "win32" || arch !== "x64") return { state: "unsupported" };
    busy = true;
    try { return await action(); }
    catch (error) {
      if (["EACCES", "ENOSPC", "EDQUOT", "EIO", "EPERM", "EROFS"].includes(error?.code)) return { state: "storage-failed" };
      return { state: error?.state ?? "unavailable" };
    }
    finally { busy = false; }
  }
  return {
    check() {
      return perform(async () => {
        available = null;
        const release = await published();
        const { version } = release;
        const change = compareVersions(version, current);
        if (change <= 0) return { state: change === 0 ? "current" : "older-release", version };
        if (!packaged || !await installed()) return { state: "manual-install", version };
        const result = await trust({ client, current });
        if (result !== "trusted-client") return { state: result === "unsigned-client" ? result : "verification-failed", version };
        available = release;
        return { state: "available", version };
      });
    },
    install(requested, confirm, mayInstall) {
      return perform(async () => {
        if (!available || requested !== available.version || !mayInstall()) return { state: "check-required" };
        const { version, hash, packageBytes } = available;
        if (!await confirm(version) || !mayInstall()) return { state: "cancelled", version };
        available = null;
        const fresh = await published();
        if (fresh.version !== version || fresh.hash !== hash || fresh.packageBytes !== packageBytes) return { state: "check-required" };
        if (!mayInstall()) return { state: "cancelled", version };
        const checkSpace = await space(client, tempPath, packageBytes);
        await checkSpace(packageBytes);
        if (!mayInstall()) return { state: "cancelled", version };
        const response = await getPublicFile(downloads, fetchFile, windowsInstallerPath, 10 * 60_000);
        if (!response.ok) {
          await response.body?.cancel();
          return { state: [404, 410].includes(response.status) ? "missing-installer" : "unavailable", version };
        }
        let stage, result;
        try {
          const declared = Number(response.headers.get("content-length"));
          if (declared > packageBytes && declared <= installerLimit) {
            try { await checkSpace(declared); }
            catch (error) { await response.body?.cancel(); throw error; }
          }
          stage = await mkdtemp(join(tempPath, "academiccloud-update-"));
          const file = await open(join(stage, "AcademicCloud-Setup.exe"), "wx", 0o600);
          try {
            await readBounded(response, installerLimit, async chunk => {
              if (!mayInstall()) throw fail("cancelled");
              await file.writeFile(chunk);
            });
          } finally { await file.close(); }
          if (!mayInstall()) return { state: "cancelled", version };
          await checkSpace(0);
          if (!mayInstall()) return { state: "cancelled", version };
          result = await trust({ client, current, stage, version, mayInstall });
          return { state: ["started", "cancelled", "invalid-installer", "unsigned-client"].includes(result) ? result : "verification-failed", version };
        } finally {
          // After a successful launch the Windows helper owns cleanup until Setup exits.
          if (stage && result !== "started") {
            await rm(join(stage, "AcademicCloud-Setup.exe"), { force: true });
            await rmdir(stage);
          }
        }
      });
    },
  };
}
