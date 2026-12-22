export const ASSISTANT_SESSION_DRAFT_CHARS = 4000;

export function browserSessionStorage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}

export function restoreAssistantDraft(storage: Pick<Storage, "getItem"> | null, key: string): string {
  try {
    const raw = storage?.getItem(key);
    if (!raw || raw.length > 100_000) return "";
    const value = JSON.parse(raw) as { draft?: unknown } | null;
    return typeof value?.draft === "string" && value.draft.length <= ASSISTANT_SESSION_DRAFT_CHARS ? value.draft : "";
  } catch { return ""; }
}

export function persistAssistantDraft(storage: Pick<Storage, "setItem"> | null, key: string, draft: string): void {
  try { storage?.setItem(key, JSON.stringify({ draft: draft.slice(0, ASSISTANT_SESSION_DRAFT_CHARS) })); }
  catch { /* The draft stays in memory when browser storage is unavailable. */ }
}
