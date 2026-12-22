import { useEffect, useState } from "react";
import type { AgentConversationPage, AgentConversationSummary, AgentSessionApi } from "./agent-session.ts";
import { useLanguage } from "./i18n-react.tsx";

const statuses: Record<NonNullable<AgentConversationSummary["activeStatus"] | AgentConversationSummary["lastOutcome"]>, [string, string]> = {
  queued: ["已排队", "Queued"], running: ["执行中", "Running"], waiting_input: ["等待补充", "Needs input"],
  waiting_approval: ["等待确认", "Needs approval"], waiting_client: ["等待设备", "Waiting for device"], paused: ["已暂停", "Paused"],
  completed: ["已完成", "Completed"], partial: ["部分完成", "Partly completed"], failed: ["未完成", "Failed"],
  cancelled: ["已停止", "Stopped"], expired: ["已过期", "Expired"],
};

export function AgentConversationList({ api, currentId, revision, currentStatus, disabled, operationError, onOpen }: {
  api: Pick<AgentSessionApi, "listConversations">; currentId: string | null; revision: number; currentStatus: string | null; disabled: boolean;
  operationError: boolean; onOpen: (conversationId: string) => Promise<void>;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN", text = (cn: string, en: string) => zh ? cn : en;
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const [page, setPage] = useState<AgentConversationPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  function navigate(next: string[]) {
    setCursors(next);
    setPage(null);
    setFailed(false);
  }
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function refresh() {
      if (document.hidden || loading || controller.signal.aborted) return;
      loading = true;
      try {
        const result = await api.listConversations(cursor, controller.signal);
        if (!controller.signal.aborted) { setPage(result); setFailed(false); }
      } catch { if (!controller.signal.aborted) setFailed(true); }
      finally { loading = false; }
    }
    void refresh();
    const timer = cursor ? undefined : window.setInterval(() => void refresh(), 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [api, attempt, cursor, currentId, revision, currentStatus]);
  const shown = page?.conversations ?? [];
  const next = page?.nextCursor;
  const when = (value: string) => new Intl.DateTimeFormat(zh ? "zh-CN" : "en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    .format(new Date(value));
  function rows(group: AgentConversationSummary[], heading: string) {
    if (!group.length) return null;
    return <><h3>{heading}</h3><ol>{group.map(item => <li key={item.conversationId}>
      <button type="button" disabled={disabled} aria-current={item.conversationId === currentId ? "true" : undefined} onClick={() => void onOpen(item.conversationId)}>
        <span className="ga-history-preview" dir="auto">{item.preview || text("（还没有消息）", "(No messages yet)")}</span>
        <small>{item.lastOutcome && `${text(...statuses[item.lastOutcome])} · `}{item.activeStatus ? text(...statuses[item.conversationId === currentId && currentStatus === "running" ? "running" : item.activeStatus]) : when(item.updatedAt)} · {text(`${item.messageCount} 条消息`, `${item.messageCount} ${item.messageCount === 1 ? "message" : "messages"}`)}</small>
      </button></li>)}</ol></>;
  }
  return <nav className="ga-history" aria-label={text("会话列表", "Conversations")}>
    {operationError && <p className="agent-dock-error" role="alert">{text("会话操作未完成，请重试。", "The conversation could not be changed. Try again.")}</p>}
    {failed ? <p className="agent-dock-error" role="alert">{text("会话列表暂时无法读取。", "Conversations could not be loaded.")}
      <button type="button" onClick={() => setAttempt(value => value + 1)}>{text("重试", "Retry")}</button></p>
      : page === null ? <p className="agent-dock-loading" role="status">{text("正在读取会话…", "Loading conversations…")}</p>
      : !shown.length ? <p className="agent-dock-note ga-history-empty">{text("还没有以前的会话。", "No earlier conversations yet.")}</p>
      : <>{rows(shown.filter(item => item.activeStatus), text("未结束任务", "Open tasks"))}
        {rows(shown.filter(item => !item.activeStatus), cursor ? text("历史会话", "Past conversations") : text("最近会话", "Recent conversations"))}</>}
    {(cursor || next) && <div className="ga-history-pages">
      {cursor && <button type="button" onClick={() => navigate(cursors.slice(0, -1))}>{text("上一页", "Previous")}</button>}
      {next && <button type="button" onClick={() => navigate([...cursors, next])}>{text("下一页", "Next")}</button>}
    </div>}
  </nav>;
}
