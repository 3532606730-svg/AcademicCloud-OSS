export type PreferenceSection = "account" | "appearance" | "ai" | "ocr" | "compute" | "storage" | "export" | "shortcuts" | "advanced" | "about";
export const preferenceSections: readonly (readonly [PreferenceSection, string, string])[];
export const workstationCommands: readonly string[];
export const paletteShortcuts: readonly ["Ctrl+K", "Ctrl+Shift+K", "Ctrl+Shift+P"];
export function preferenceSection(value: unknown): PreferenceSection | null;
