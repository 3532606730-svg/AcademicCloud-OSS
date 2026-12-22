import { useEffect, useRef, useState, type FormEvent } from "react";
import { desktopHost, type DesktopEvidenceList, type DesktopEvidenceSync } from "./desktop-host.ts";
import { useLanguage } from "./i18n-react.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";

export type EvidenceSelection = { physicalPage: number; quote: string };

export function OfflineEvidence({ handle, selection, onClose }: {
  handle: string; selection: EvidenceSelection | null; onClose: () => void;
}) {
  const offline = desktopHost()?.offline;
  const zh = useLanguage().language === "zh-CN";
  const [state, setState] = useState<DesktopEvidenceList | null>();
  const [refresh, setRefresh] = useState(0);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let active = true;
    void offline?.evidence?.(handle).then(result => { if (active) setState(result); })
      .catch(() => { if (active) setState(null); });
    return () => { active = false; };
  }, [handle, offline, refresh]);

  return <>
    {saved && <p role="status" className="muted">{zh ? "证据卡已保存到本机。" : "Evidence saved on this device."}</p>}
    {!!state?.pending.length && <details className="desktop-page-notes">
      <summary>{zh ? `待同步证据卡（${state.pending.length}）` : `Pending evidence (${state.pending.length})`}</summary>
      <ul>{state.pending.map(item => <li className="research-note" key={item.requestId}>
        <strong><bdi>{item.projectTitle}</bdi></strong>
        <span>{zh ? `第 ${item.physicalPage} 页` : `Page ${item.physicalPage}`}</span>
        <p className="research-note-body">{item.originalText}</p>
      </li>)}</ul>
    </details>}
    {selection && <EvidenceDialog selection={selection} projects={state === undefined ? undefined : state?.projects ?? null} onClose={onClose}
      onSave={async (projectId, analysisNote) => {
        if (!(await offline?.saveEvidence?.(handle, { ...selection, projectId, analysisNote }))) return false;
        setSaved(true);
        setRefresh(current => current + 1);
        return true;
      }} />}
  </>;
}

function EvidenceDialog({ selection, projects, onClose, onSave }: {
  selection: EvidenceSelection;
  projects: DesktopEvidenceList["projects"] | undefined;
  onClose: () => void;
  onSave: (projectId: string, analysisNote: string) => Promise<boolean>;
}) {
  const zh = useLanguage().language === "zh-CN";
  const [projectId, setProjectId] = useState("");
  const [analysisNote, setAnalysisNote] = useState("");
  const [saving, setSaving] = useState(false);
  const started = useRef(false);
  const [error, setError] = useState(false);
  const dialog = useModalDialog(onClose, saving);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (started.current || !projects?.some(item => item.id === projectId)) return;
    started.current = true;
    setSaving(true);
    setError(false);
    try {
      if (!(await onSave(projectId, analysisNote))) throw new Error("Cannot save offline evidence");
      onClose();
    } catch { setError(true); }
    finally { started.current = false; setSaving(false); }
  }

  return <dialog ref={dialog} className="desktop-evidence-dialog" aria-labelledby="offline-evidence-title">
    <form onSubmit={event => void submit(event)}>
      <h2 id="offline-evidence-title">{zh ? "存为证据卡" : "Save evidence"}</h2>
      <p className="muted">{zh ? `原件第 ${selection.physicalPage} 页` : `Original, page ${selection.physicalPage}`}</p>
      <blockquote className="desktop-evidence-quote">{selection.quote}</blockquote>
      {projects?.length ? <>
        <div className="field">
          <label htmlFor="offline-evidence-project">{zh ? "写作项目" : "Writing project"}</label>
          <select id="offline-evidence-project" autoFocus value={projectId} required disabled={saving} onChange={event => setProjectId(event.target.value)}>
            <option value="">{zh ? "选择项目" : "Select a project"}</option>
            {projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="offline-evidence-note">{zh ? "分析札记" : "Analysis note"}</label>
          <textarea id="offline-evidence-note" rows={3} maxLength={4000} value={analysisNote} disabled={saving} onChange={event => setAnalysisNote(event.target.value)} />
        </div>
      </> : <p role="status">{projects === undefined ? (zh ? "正在读取本机项目…" : "Loading saved projects…")
        : projects === null ? (zh ? "暂时无法读取工作台项目。" : "Workstation projects are temporarily unavailable.")
          : (zh ? "请先在工作台创建写作项目。" : "Create a writing project in the workstation first.")}</p>}
      {error && <p role="alert">{zh ? "证据卡未能保存，请检查本机原件与项目后重试。" : "Could not save the card. Check the cached original and project and try again."}</p>}
      <div className="research-row-actions">
        <button type="submit" className="button button--primary" disabled={!projectId || saving}>{zh ? "保存到本机" : "Save on device"}</button>
        <button type="button" className="button button--quiet" disabled={saving} onClick={onClose}>{zh ? "取消" : "Cancel"}</button>
      </div>
    </form>
  </dialog>;
}

export function OfflineEvidenceSync() {
  const offline = desktopHost()?.offline;
  const zh = useLanguage().language === "zh-CN";
  const [result, setResult] = useState<DesktopEvidenceSync | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (!offline?.syncEvidence) return;
    let active = true;
    setSyncing(true);
    void offline.syncEvidence().then(next => { if (active) setResult(next); })
      .catch(() => { if (active) setResult({ ok: false, pending: [] }); })
      .finally(() => { if (active) setSyncing(false); });
    return () => { active = false; };
  }, [offline, attempt]);

  if (!result || (result.ok && !result.pending.length)) return null;
  return <section className="desktop-page-notes" aria-label={zh ? "证据卡同步" : "Evidence sync"}>
    <h2>{zh ? "证据卡同步" : "Evidence sync"}</h2>
    {!result.ok && <p role="status">{zh ? "暂时无法同步证据卡。" : "Evidence sync is temporarily unavailable."}</p>}
    {result.pending.map(item => <article className="research-note" key={item.requestId}>
      {item.issue ? <p>{zh ? "项目或原件已变更，证据卡仍保存在本机。" : "The project or original changed. The evidence card remains on this device."}</p>
        : <p><bdi>{item.sourceTitle}</bdi> · {zh ? `第 ${item.physicalPage} 页` : `page ${item.physicalPage}`} · <bdi>{item.projectTitle}</bdi></p>}
    </article>)}
    <button type="button" className="button button--small" disabled={syncing} onClick={() => setAttempt(value => value + 1)}>
      {zh ? "重试证据卡同步" : "Retry evidence sync"}
    </button>
  </section>;
}
