import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { withViewTransition } from "./motion.ts";

export type ThemeMode = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";
export const THEME_STORAGE_KEY = "academiccloud.theme";
export const THEME_MEDIA_QUERY = "(prefers-color-scheme: dark)";

export function normalizeThemeMode(value: unknown): ThemeMode {
  return value === "light" || value === "dark" ? value : "system";
}
function readMode(): ThemeMode {
  try { return normalizeThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY)); }
  catch { return "system"; }
}
function darkMedia(): MediaQueryList | null {
  try { return typeof window.matchMedia === "function" ? window.matchMedia(THEME_MEDIA_QUERY) : null; }
  catch { return null; }
}
interface ThemeValue { mode: ThemeMode; resolved: ResolvedTheme; setMode: (mode: ThemeMode) => void }
const ThemeContext = createContext<ThemeValue | null>(null);

/** Device appearance only. No account identity, document content or research state enters storage. */
export function ThemeProvider({ children, onModeChange }: { children: ReactNode; onModeChange?: ((mode: ThemeMode) => void) | undefined }) {
  const [mode, updateMode] = useState<ThemeMode>(readMode);
  useLayoutEffect(() => { onModeChange?.(mode); }, [mode, onModeChange]);
  const [systemDark, setSystemDark] = useState(() => darkMedia()?.matches ?? false);
  const resolved: ResolvedTheme = mode === "system" ? systemDark ? "dark" : "light" : mode;
  const setMode = useCallback((next: ThemeMode) => {
    const preference = normalizeThemeMode(next);
    try { window.localStorage.setItem(THEME_STORAGE_KEY, preference); } catch { /* Appearance still works when storage is unavailable. */ }
    withViewTransition(() => updateMode(preference), "theme");
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themeMode = mode;
  }, [mode, resolved]);
  useEffect(() => {
    const media = darkMedia();
    if (!media) return;
    setSystemDark(media.matches);
    const changed = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    }
    media.addListener(changed);
    return () => media.removeListener(changed);
  }, []);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) updateMode(normalizeThemeMode(event.newValue));
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
  const value = useMemo(() => ({ mode, resolved, setMode }), [mode, resolved, setMode]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
export function useTheme(): ThemeValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme requires ThemeProvider");
  return value;
}
