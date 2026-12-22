import type { DesktopOriginal, DeviceCoreBridge } from "./desktop-host.ts";
import type { WorkspaceResource } from "./workspace-api.ts";

export interface OpenedDeviceOriginal {
  original: DesktopOriginal;
  source: Pick<WorkspaceResource, "resourceId" | "sourceId" | "libraryId" | "artifactId" | "artifactVersionId">;
  title: string;
}

export async function requestDeviceOriginal<T>(device: DeviceCoreBridge, operation: "open" | "check" | "page", body: object) {
  const result = await device.request({ method: "POST", path: "/api/device-library/" + operation, body });
  return result.ok && result.value.statusCode === 200 ? result.value.body as T : null;
}

// Check only the visible original. PDF.js can keep drawing a revoked page from memory.
export function watchVisibleOriginal(verify: () => Promise<void>, interval: number, checkFocus = true) {
  let checking = false;
  async function check() {
    if (checking || document.visibilityState === "hidden") return;
    checking = true;
    try { await verify(); } finally { checking = false; }
  }
  window.addEventListener("online", check);
  if (checkFocus) window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  const timer = window.setInterval(check, interval);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("online", check);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
}

export const SHARED_ORIGINAL_CHECK_MS = 5_000;

export function watchDeviceOriginal(device: DeviceCoreBridge, handle: string, onUnavailable: () => void, shared = false) {
  let active = true;
  const stop = watchVisibleOriginal(async () => {
    const result = await requestDeviceOriginal<{ current: boolean }>(device, "check", { handle }).catch(() => null);
    if (active && !result?.current) onUnavailable();
  }, shared ? SHARED_ORIGINAL_CHECK_MS : 30_000);
  return () => { active = false; stop(); };
}
