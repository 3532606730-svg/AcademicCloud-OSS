import { useEffect, useRef, useState } from "react";
import type { AcademicCloudApi } from "./api.ts";
import { ShareManuscriptDialog } from "./direct-manuscripts.tsx";
import { isImeKey } from "./ime-key.ts";
import type { ManuscriptDetailView, ManuscriptSummaryView } from "./manuscript-api.ts";

export function DiscussionManuscripts({api,account,recipient,zh,returnFocus,close}:{
  api: AcademicCloudApi; account: string; recipient: string; zh: boolean;
  returnFocus: HTMLElement | null; close: (notice?: string) => void;
}) {
  const [items,setItems] = useState<ManuscriptSummaryView[]>();
  const [query,setQuery] = useState("");
  const [draft,setDraft] = useState<ManuscriptDetailView>();
  const [loading,setLoading] = useState(false);
  const [failed,setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const manuscripts = api.manuscripts;

  useEffect(() => {
    if (!manuscripts) return;
    const controller = request.current = new AbortController();
    void manuscripts.listManuscripts(undefined,controller.signal).then(list => {
      if (!controller.signal.aborted) setItems(list.filter(item => !item.archivedAt));
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [manuscripts,account]);

  async function choose(item: ManuscriptSummaryView) {
    const signal = request.current?.signal;
    if (!manuscripts || loading || !signal) return;
    setLoading(true);
    setFailed(false);
    try {
      const current = await manuscripts.getManuscript(item.id,signal);
      if (signal.aborted) return;
      if (current.id !== item.id || current.projectId !== item.projectId || current.archivedAt) setFailed(true);
      else setDraft(current);
    } catch { if (!signal.aborted) setFailed(true); }
    finally { if (!signal.aborted) setLoading(false); }
  }

  if (draft) return <ShareManuscriptDialog api={api} account={account} zh={zh} manuscript={draft}
    recipient={recipient} returnFocus={returnFocus} close={close} onShared={close}/>;
  const term = query.trim().toLocaleLowerCase();
  const matches = items?.filter(item => [item.title,item.projectTitle].some(value => value.toLocaleLowerCase().includes(term)));
  const search = zh ? "搜索文稿或课题" : "Find a manuscript or project";
  return <div className="holding-picker">
    <input type="search" autoFocus value={query} aria-label={search} placeholder={search} onChange={event => setQuery(event.target.value)}
      onKeyDown={event => {
        if (event.key !== "Enter" || event.repeat || isImeKey(event.nativeEvent) || matches?.length !== 1) return;
        event.preventDefault();
        void choose(matches[0]!);
      }}/>
    {failed && <p role="alert">{zh ? "未能读取文稿，请重新选择。" : "Could not open the manuscript. Choose it again."}</p>}
    {(!items && !failed || loading) && <p role="status">{zh ? "正在读取文稿…" : "Loading manuscripts…"}</p>}
    {matches?.length === 0 && <p role="status">{zh ? "没有匹配的文稿。" : "No matching manuscripts."}</p>}
    {matches && <ul>{matches.map(item => <li key={item.id}><button type="button" disabled={loading}
      onClick={() => void choose(item)}><span>{item.title} · {item.projectTitle}</span>
      <span>{zh ? "共享…" : "Share…"}</span></button></li>)}</ul>}
  </div>;
}
