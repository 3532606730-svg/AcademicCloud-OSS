import { win32 as path } from "node:path";
import { compareVersions } from "./windows-release.mjs";

function installation(executable) {
  const directory = path.dirname(executable);
  if (path.basename(executable).toLowerCase() !== "academiccloud.exe") return;
  const version = /^app-(.+)$/iu.exec(path.basename(directory))?.[1];
  if (version) return { root: path.dirname(directory).toLowerCase(), version };
}

/**
 * Safely synchronize Windows `ac://` URL protocol association during Squirrel lifecycle events.
 * Never hijacks or removes a protocol handler owned by a different application.
 */
export async function syncReaderProtocol({
  event,
  fixture,
  isPackaged,
  readerProtocol,
  execPath,
  app,
}) {
  if (fixture || !isPackaged) return { action: "skipped", reason: "unpacked_or_fixture" };
  const protocolUrl = `${readerProtocol}://reader`;
  const handler = app.getApplicationNameForProtocol(protocolUrl);
  const installedAsHandler = app.isDefaultProtocolClient(readerProtocol);
  if (handler && !installedAsHandler) {
    const owner = installation((await app.getApplicationInfoForProtocol(protocolUrl)).path);
    const current = installation(execPath);
    if (!owner || !current || owner.root !== current.root) return { action: "skipped", reason: "owned_by_other_app" };
    // A delayed lifecycle event must not undo the registration of a later release.
    try {
      if (compareVersions(owner.version, current.version) > 0) return { action: "skipped", reason: "newer_version" };
    } catch {
      return { action: "skipped", reason: "unknown_version" };
    }
  }
  if (event === "--squirrel-uninstall") {
    if (!installedAsHandler) return { action: "skipped", reason: "not_registered" };
    return app.removeAsDefaultProtocolClient(readerProtocol, execPath)
      ? { action: "removed", executable: execPath }
      : { action: "failed", reason: "removal_failed" };
  }
  return app.setAsDefaultProtocolClient(readerProtocol)
    ? { action: "registered", executable: execPath }
    : { action: "failed", reason: "registration_failed" };
}
