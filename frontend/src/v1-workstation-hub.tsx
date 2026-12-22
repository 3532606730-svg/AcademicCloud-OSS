import { useEffect, useRef, useState } from "react";
import { AcademicSubscriptions } from "./academic-subscriptions.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import type { ManuscriptsApi } from "./manuscript-api.ts";
import type { ChangeHistoryEntry, TaskCenterSnapshot, V1WorkstationApi } from "./v1-workstation-api.ts";
import "./workstation-activity.css";

export { GlobalHybridSearchDialog } from "./global-search-dialog.tsx";
export type ActivityTab = "tasks" | "subscriptions" | "history";

type Props = {
  api: V1WorkstationApi;
  manuscripts?: ManuscriptsApi | undefined;
  open: boolean;
  onClose: () => void;
  onOpenConversation?: (id: string) => void;
  initialTab?: ActivityTab;
  direct?: boolean;
  zh?: boolean;
};

export function WorkstationHubDialog(props: Props) {
  return props.open ? <ActivityDialog {...props} /> : null;
}

function ActivityDialog({api, manuscripts, initialTab = "tasks", direct, onClose, zh = true, onOpenConversation}: Props) {
  const [selected, select] = useState(initialTab);
  const tab = direct ? initialTab : selected;
  const dialog = useModalDialog(onClose);
  const labels = {
    tasks: zh ? "任务进度" : "Task progress",
    subscriptions: zh ? "学术订阅" : "Subscriptions",
    history: zh ? "研究变更与撤销" : "Research history and undo",
  };
  return <dialog className="workstation-activity" ref={dialog} aria-label={labels[tab]}>
    <header>
      {direct ? <h2>{labels[tab]}</h2> : <nav>
        {(["tasks", "subscriptions", "history"] as const).map(key => <button type="button" key={key}
          aria-pressed={key === tab} className="button button--quiet" onClick={() => select(key)}>{labels[key]}</button>)}
      </nav>}
      <button type="button" className="button button--quiet" onClick={onClose}>{zh ? "关闭" : "Close"}</button>
    </header>
    <div className="workstation-activity__body">
      {tab === "subscriptions" ? <AcademicSubscriptions api={api} manuscripts={manuscripts} zh={zh} />
        : <ResearchActivity key={tab} api={api} tab={tab} zh={zh} onOpenConversation={onOpenConversation} />}
    </div>
  </dialog>;
}

const taskLabels = {
  queued: ["等待中", "Queued"], running: ["进行中", "Running"], paused: ["已暂停", "Paused"],
  awaiting_confirmation: ["需要确认", "Needs review"], completed: ["已完成", "Completed"],
  failed: ["未完成", "Failed"], cancelled: ["已取消", "Cancelled"],
  pause: ["暂停", "Pause"], resume: ["继续", "Resume"], cancel: ["取消", "Cancel"],
} as const;

function changeLabel(change: ChangeHistoryEntry, zh: boolean) {
  if (change.entityType !== "translation") return change.summary;
  if (change.actionKind === "create") return zh ? "保存译文" : "Saved translation";
  if (change.actionKind === "update") return zh ? "校订译文" : "Revised translation";
  if (change.actionKind === "undo") return zh ? "已撤销译文变更" : "Translation change undone";
  return change.summary;
}

function canUndo(change: ChangeHistoryEntry) {
  return change.reversible && !change.undoneAt;
}

function ResearchActivity({api,tab,zh,onOpenConversation}: {
  api: V1WorkstationApi; tab: "history" | "tasks"; zh: boolean; onOpenConversation: Props["onOpenConversation"];
}) {
  const [tasks, setTasks] = useState<TaskCenterSnapshot>();
  const [changes, setChanges] = useState<Awaited<ReturnType<V1WorkstationApi["listChangeHistory"]>>>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState("");
  const [selection, select] = useState<string[] | null>(null);
  const [review, setReview] = useState(false);
  const selected = changes?.entries.filter(row => canUndo(row) && selection?.includes(row.id)) ?? [];
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const time = new Intl.DateTimeFormat(zh ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" });
  const history = tab === "history";
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    if (busy) return;
    let stale = false;
    let timer: number | undefined;
    async function read() {
      try {
        if (history) {
          const historyPage = await api.listChangeHistory(60);
          if (!stale) setChanges(historyPage);
        } else {
          const snapshot = await api.getTaskCenter(false);
          if (stale) return;
          setTasks(snapshot);
          if (snapshot.counts.active || snapshot.counts.awaitingConfirmation) timer = window.setTimeout(read, 4000);
        }
        if (!stale) setFailed(false);
      } catch {
        if (!stale) {
          setFailed(true);
          setChanges(undefined);
          setTasks(undefined);
        }
      }
    }
    void read();
    return () => { stale = true; window.clearTimeout(timer); };
  }, [api, busy, history, revision]);

  async function apply(work: () => Promise<unknown>) {
    setBusy(true);
    setNotice("");
    try {
      const result = await work();
      if (history) setNotice(typeof result === "string" ? result : zh ? "已撤销" : "Change undone");
    } catch {
      setNotice(zh ? "操作未完成，请核对最新记录。" : "Could not apply the change. Check the latest record.");
    } finally { setBusy(false); }
  }

  async function undoSelected() {
    let confirmed = 0;
    // Each source needs its own current access proof. Stop on conflict or an
    // ambiguous response, without retrying a write that may already have landed.
    try {
      for (const change of selected) {
        if (!active.current) break;
        await api.undoChange(change.id);
        confirmed++;
      }
      return zh ? `已撤销 ${confirmed} 项` : `Undone: ${confirmed}`;
    } catch {
      return zh ? `已确认撤销 ${confirmed} 项，另有 ${selected.length-confirmed} 项未确认。已停止，请核对最新记录。`
        : `Confirmed: ${confirmed}. Unconfirmed: ${selected.length-confirmed}. Stopped. Check the latest records.`;
    } finally {
      if (selected.some(row => row.entityType === "translation")) window.dispatchEvent(new Event("ac-translations-synced"));
      select(null);
      setReview(false);
    }
  }

  return <>
    <div className="workstation-activity__row">
      {history ? <span>{zh ? "文稿正文可在版本历史中恢复。" : "Restore manuscript text from its version history."}</span>
        : <span>{tasks && (zh ? `进行中 ${tasks.counts.active} · 待确认 ${tasks.counts.awaitingConfirmation}`
          : `Active ${tasks.counts.active} · Needs review ${tasks.counts.awaitingConfirmation}`)}
          {!!tasks?.counts.pausedOrRecoverable && ` · ${taskLabels.paused[zh ? 0 : 1]} ${tasks.counts.pausedOrRecoverable}`}
          {tasks && tasks.totalActualCostUsd > 0 && ` · ${zh ? "已记录费用" : "Recorded costs"} US$${tasks.totalActualCostUsd.toFixed(4)}`}</span>}
      <div className="workstation-activity__actions">
        {selection ? <>
          <button type="button" className="button button--quiet" disabled={busy}
            onClick={() => review ? setReview(false) : select(null)}>
            {review ? (zh ? "返回选择" : "Back") : (zh ? "取消" : "Cancel")}
          </button>
          <button type="button" className="button" disabled={busy || !selected.length}
            onClick={() => review ? void apply(undoSelected) : setReview(true)}>
            {review ? (zh ? `确认撤销 ${selected.length} 项` : `Confirm undo (${selected.length})`)
              : (zh ? `核对 ${selected.length} 项` : `Review (${selected.length})`)}
          </button>
        </> : <>
          {changes && changes.entries.filter(canUndo).length > 1 &&
            <button type="button" className="button button--quiet" disabled={busy}
              onClick={() => { select([]); setNotice(""); }}>{zh ? "批量撤销" : "Undo multiple"}</button>}
          <button type="button" className="button button--quiet" onClick={refresh} disabled={busy}>{zh ? "刷新" : "Refresh"}</button>
        </>}
      </div>
    </div>
    {failed ? <p role="alert">{zh ? "暂时无法读取，请刷新重试。" : "Could not load records. Refresh to retry."}</p>
      : !changes && !tasks && <p role="status">{zh ? "正在读取…" : "Loading…"}</p>}
    {notice && <p role="status">{notice}</p>}
    {changes?.limitedSources && <p role="status">{zh ? "仅核对最近变更涉及的 128 份原件，更早的记录可能未显示。"
      : "Only the 128 most recently changed sources were checked. Earlier records may be missing."}</p>}
    {review && <p>{zh ? "将按下列顺序逐项撤销。遇到冲突或关闭面板时停止，已完成的撤销会保留。"
      : "Changes are undone in order. Conflicts or closing this panel stop further requests. Completed changes remain undone."}</p>}
    {(review ? selected : changes?.entries)?.map(change => <div className="workstation-activity__row" key={change.id}>
      <div><strong>{changeLabel(change,zh)}</strong>
        {change.mappingSource?.title && <div><bdi>{change.mappingSource.title}</bdi></div>}
        {change.translationSource && <div><bdi>{change.translationSource.title}</bdi>
          {change.translationSource.page && ` · PDF ${change.translationSource.page}`}</div>}
        <div className="workstation-activity__meta">{time.format(new Date(change.createdAt))}
          {change.actorKind === "agent" && " · AI"}{change.undoneAt && (zh ? " · 已撤销" : " · Undone")}</div>
      </div>
      {canUndo(change) && !review && (selection ? <input type="checkbox" checked={selection.includes(change.id)}
        aria-label={[changeLabel(change,zh),change.mappingSource?.title,change.translationSource?.title,
          change.translationSource?.page && `PDF ${change.translationSource.page}`,time.format(new Date(change.createdAt))].filter(Boolean).join(" · ")}
        onChange={event => select(event.target.checked ? [...selection,change.id] : selection.filter(id => id !== change.id))} />
        : <button type="button" disabled={busy} className="button"
        aria-label={change.mappingSource?.title
          ? [zh ? "撤销" : "Undo",change.mappingSource.title,change.summary].join(" · ") : undefined}
        onClick={() => void apply(async () => {
          await api.undoChange(change.id);
          if (change.entityType === "translation") window.dispatchEvent(new Event("ac-translations-synced"));
        })}>{zh ? "撤销" : "Undo"}</button>)}
    </div>)}
    {tasks?.tasks.map(task => <div className="workstation-activity__row" key={task.id}>
      <div><strong>{task.title}</strong>
        <div className="workstation-activity__meta">{taskLabels[task.status][zh ? 0 : 1]} · {time.format(new Date(task.updatedAt))}
          {task.progressTotal > 0 && ` · ${task.progressCurrent}/${task.progressTotal}`}</div>
        {task.summary && <div>{task.summary}</div>}
        {task.errorMessage && <div role="alert">{task.errorMessage}</div>}
      </div>
      <div className="workstation-activity__actions">
        {task.conversationId && onOpenConversation && <button className="button" type="button"
          onClick={() => onOpenConversation(task.conversationId!)}>{zh ? "查看对话" : "Open conversation"}</button>}
        {task.actions?.map(action => <button key={action} type="button" className="button" disabled={busy}
          onClick={() => void apply(() => api.controlTaskCheckpoint(task.id, action))}>{taskLabels[action][zh ? 0 : 1]}</button>)}
      </div>
    </div>)}
    {changes?.entries.length === 0 && !changes.limitedSources && <p>{zh ? "暂无变更记录。" : "No changes yet."}</p>}
    {tasks?.tasks.length === 0 && <p>{zh ? "暂无任务。" : "No tasks yet."}</p>}
  </>;
}
