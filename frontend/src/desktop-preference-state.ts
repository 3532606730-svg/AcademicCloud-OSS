import { useSyncExternalStore } from "react";
import { preferenceSections, type PreferenceSection } from "../../desktop/src/workstation-commands.mjs";
export { paletteShortcuts } from "../../desktop/src/workstation-commands.mjs";
import "./desktop-appearance.css";
import { desktopHost } from "./desktop-host.ts";
import { MANUSCRIPT_CITATION_STYLES, type ManuscriptCitationStyle } from "../../backend/src/contracts/manuscripts.ts";

const prefix = "academiccloud.desktop.";
export const desktopSettingsChanged = prefix + "settings-changed";
const preferenceChange = "academiccloud-desktop-preference";

export function readDesktopPreference(key: string, fallback: string) {
  try { return localStorage.getItem(prefix + key) ?? fallback; }
  catch { return fallback; }
}

export function writeDesktopPreference(key: string, value: string) {
  try { localStorage.setItem(prefix + key, value); }
  catch { return; }
  window.dispatchEvent(new Event(preferenceChange));
}

function subscribe(callback: () => void) {
  window.addEventListener("storage", callback);
  window.addEventListener(preferenceChange, callback);
  return () => {
    window.removeEventListener("storage", callback);
    window.removeEventListener(preferenceChange, callback);
  };
}

export function useDesktopPreference(key: string, fallback: string) {
  return useSyncExternalStore(subscribe, () => readDesktopPreference(key, fallback), () => fallback);
}

export function openDesktopPreferences(section: PreferenceSection, fallback?: () => void) {
  const host = desktopHost()?.workstation;
  if (host?.kind !== "workspace") { fallback?.(); return; }
  void host.open(section).then(opened => { if (!opened) fallback?.(); }, () => fallback?.());
}

export function preferredOcrDevice(accountId: string) {
  return desktopHost()?.workstation?.kind === "workspace" ? readDesktopPreference(`ocr-device:${accountId}`, "") : "";
}

export function desktopCitationStyle(value: string): ManuscriptCitationStyle {
  return MANUSCRIPT_CITATION_STYLES.find(style => style === value) ?? "lishi_yanjiu";
}

export function preferenceTitle(section: PreferenceSection, zh: boolean) {
  return preferenceSections.find(([id]) => id === section)?.[zh ? 1 : 2] ?? "";
}
