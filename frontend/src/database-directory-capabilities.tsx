import { useEffect, useRef, useState } from "react";
import { ApiError } from "./api.ts";
import type { DatabaseDirectoryApi, DirectoryEntry } from "./database-directory-api.ts";
import type { HandbookCapabilityEntry, HandbookCapabilityFields } from "../../backend/src/directory/matrix-model.ts";

const labels = {
  bibliographicSearch: ["书目检索", "Bibliographic search"],
  abstractRetrieval: ["获取摘要", "Abstract retrieval"],
  fulltextSearch: ["全文检索", "Full-text search"],
  fulltextRead: ["正文阅读", "Document reading"],
  originalAccess: ["访问原件", "Original access"],
  citationVerification: ["引文核验", "Citation verification"],
} satisfies Record<keyof HandbookCapabilityFields, string[]>;
const levels = {
  supported: ["支持", "Supported"], partial: ["部分支持", "Partial"],
  auth_required: ["需要授权", "Authorization required"], unsupported: ["不支持", "Unsupported"],
};
const statuses = {
  live_verified: ["已核验检索", "Verified search"], auth_required: ["需要授权", "Authorization required"],
  navigation_only: ["仅提供导航", "Navigation only"], unavailable: ["不可用", "Unavailable"],
};
type State = HandbookCapabilityEntry | "loading" | "missing" | "error";

export function DirectoryEntryCapabilities({ entry, load, zh, back }: {
  entry: DirectoryEntry; load: NonNullable<DatabaseDirectoryApi["capability"]>; zh: boolean; back: () => void;
}) {
  const [state, setState] = useState<State>("loading");
  const [attempt, retry] = useState(0);
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { backButton.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    load(entry.id, controller.signal).then(value => {
      if (!controller.signal.aborted) setState(value?.handbookId === entry.id ? value : "missing");
    }, (error: unknown) => {
      if (!controller.signal.aborted) setState(error instanceof ApiError && error.code === "directory_unavailable" ? "missing" : "error");
    });
    return () => controller.abort();
  }, [entry.id, load, attempt]);
  const lang = zh ? 0 : 1;
  return <section className="dbd-body dbd-catalog">
    <button className="button" type="button" ref={backButton} onClick={back}>{zh ? "返回目录" : "Back to directory"}</button>
    <h3>{entry.name}</h3>
    {state === "loading" && <p role="status">{zh ? "正在读取能力记录…" : "Loading capabilities…"}</p>}
    {(state === "missing" || state === "error") && <p role="alert">{state === "missing"
      ? (zh ? "本设备暂无此条目的能力记录。请连接 AcademicCloud 后重试。" : "This device has no capability record for this entry. Reconnect to AcademicCloud and try again.")
      : (zh ? "读取能力记录失败。" : "Could not load capabilities.")}{" "}
      <button className="button" type="button" onClick={() => retry(i => i + 1)}>{zh ? "重试" : "Retry"}</button></p>}
    {typeof state === "object" && <>
      <p>{statuses[state.status][lang]}</p>
      <dl className="dbd-capabilities">{(Object.keys(labels) as (keyof HandbookCapabilityFields)[]).map(key =>
        <div key={key}><dt>{labels[key][lang]}</dt><dd>{levels[state.capabilities[key]][lang]}</dd></div>)}</dl>
      <p>{state.reason}</p>
    </>}
  </section>;
}
