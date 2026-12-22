import { CloseIcon } from "./icons.tsx";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AcademicCloudApi } from "./api.ts";
import { desktopHost, type DesktopExportReceipt } from "./desktop-host.ts";
import type { ManuscriptDetailView } from "./manuscript-api.ts";
import { manuscriptPrintInput, manuscriptSaveNotice, pdfNoteLayoutNotice } from "./manuscript-print-input.ts";

const Reader = lazy(() => import("./pdf-reader.tsx").then(m => ({ default: m.PdfReader })));
type Proof = { id: string; file: File; receipt: DesktopExportReceipt };
type Props = { manuscript: ManuscriptDetailView; api: AcademicCloudApi["manuscripts"]; saved: boolean; zh: boolean; statusActions: ReactNode; children: (commands: ReactNode, status: ReactNode) => ReactNode };

type ResultProps = {
  restore?: (manuscriptId:string,revision:number)=>void;
  compare?: NonNullable<AcademicCloudApi["v1Workstation"]>["diffManuscriptRevisions"];
  api: NonNullable<AcademicCloudApi["manuscripts"]>;
  manuscriptId: string;
  revision: number;
  zh: boolean;
};

export function ManuscriptResultActions(props: ResultProps) {
  const { buttons, notice } = useManuscriptSave(props);
  const {restore,compare,manuscriptId,revision,zh}=props;
  if (!buttons && !restore) return null;
  return <div className="tt-output-actions">
    {buttons}
    {restore && compare && <RestoreChange key={JSON.stringify([manuscriptId,revision])}
      {...{restore,compare,manuscriptId,revision,zh}}/>}
    {notice && <span role="status">{notice}</span>}
  </div>;
}

// Only a committed private edit or note insertion has this action. Both save
// the immediately preceding revision in the same transaction as the write.
function RestoreChange({restore,compare,manuscriptId,revision,zh}:Required<Omit<ResultProps,"api">>) {
  const [open,setOpen]=useState(false);
  const reviewButton=useRef<HTMLButtonElement>(null);
  const reviewPanel=useRef<HTMLDivElement>(null);
  const returnFocus=useRef(false);
  const [preview,setPreview]=useState<Awaited<ReturnType<typeof compare>>|null>();
  useLayoutEffect(()=>{
    if (open) reviewPanel.current?.focus({preventScroll:true});
    else if (returnFocus.current) reviewButton.current?.focus();
    returnFocus.current=false;
  },[open]);
  useLayoutEffect(()=>{
    const panel=reviewPanel.current;
    if (panel && panel===document.activeElement) panel.scrollIntoView?.({block:"nearest"});
  },[open,preview]);
  useEffect(()=>{
    if (!open) return;
    let active=true;
    void compare(manuscriptId,revision-1,revision).then(result=>{
      if (active) setPreview(result.fromRevision===revision-1 && result.toRevision===revision ? result : null);
    },()=>{if (active) setPreview(null);});
    return ()=>{active=false;};
  },[open,compare,manuscriptId,revision]);
  if (!open) return <button ref={reviewButton} className="tt-btn" type="button" onClick={()=>{setPreview(undefined);setOpen(true);}}>
    {zh ? "查看并撤销这次修改" : "Review and undo this change"}
  </button>;
  const other=preview?.nonTextChanges;
  const display=(text:string)=>text.replace(/\[(脚注|参见注) [\w-]+(?=: |\])/gu,(_,kind:string)=>
    kind==="脚注" ? (zh ? "[注" : "[Note") : (zh ? "[参见注" : "[Note reference"));
  return <div ref={reviewPanel} tabIndex={-1} role="group" aria-label={zh ? "核对文稿修改" : "Review manuscript changes"} className="agent-restore-preview">
    {preview===undefined ? <p role="status">{zh ? "正在核对版本…" : "Comparing versions…"}</p> :
      !preview ? <p role="alert">{zh ? "无法核对版本，请到文稿的版本历史查看。" : "Could not compare versions. Check version history in the manuscript."}</p> :
      <>
        <p>{zh ? "将第 "+(revision-1)+" 版恢复为新版本，当前版本仍会保留。" :
          "Restore revision "+(revision-1)+" as a new version. The current version will remain in history."}</p>
        {other?.pageSettings && <p>{zh ? "页面设置有变化" : "Page settings changed"}</p>}
        {other?.review && <p>{zh ? "批注或修订有变化" : "Comments or tracked changes changed"}</p>}
        {other?.order && <p>{zh ? "段落顺序有变化" : "Paragraph order changed"}</p>}
        {!!other?.blocks && <p>{zh ? other.blocks+" 处格式或结构有变化" : "Formatting or structure changes in "+other.blocks+" blocks"}</p>}
        {!other && <p>{zh ? "仅对照文字，恢复将包含排版和审阅记录。" : "Only text is compared. Formatting and review history will also be restored."}</p>}
        <div className="agent-restore-changes">
          {preview.diffs.map(change=><div key={change.blockId}>
            <p><strong>{zh ? "修改前" : "Before"}</strong> {display(change.beforeText) || "—"}</p>
            <p><strong>{zh ? "当前" : "Current"}</strong> {display(change.afterText) || "—"}</p>
          </div>)}
        </div>
        <button type="button" className="tt-btn" onClick={()=>{setOpen(false);restore(manuscriptId,revision);}}>
          {zh ? "确认恢复" : "Confirm restore"}
        </button>
      </>}
    <button type="button" className="tt-btn" onClick={()=>{returnFocus.current=true;setOpen(false);}}>{zh ? "取消" : "Cancel"}</button>
  </div>;
}

type SaveProps = Pick<ResultProps, "manuscriptId" | "revision" | "zh"> & Pick<Props, "api"> & {
  manuscript?: ManuscriptDetailView;
  saved?: boolean;
  proof?: Proof | null;
  waitingForProof?: boolean;
};

function useManuscriptSave({
  api, manuscriptId, revision, zh, manuscript, saved = true, proof, waitingForProof = false,
}: SaveProps) {
  const host = desktopHost();
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setNotice("");
    setSaving(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [api, host, manuscript, manuscriptId, revision, saved]);

  async function save(format: "pdf" | "docx") {
    if (!host || pending.current || !saved) return;
    const request = new AbortController();
    pending.current = request;
    const { signal } = request;
    setSaving(true);
    setNotice("");
    try {
      const snapshot = manuscript ?? await api?.getManuscript(manuscriptId, signal);
      if (signal.aborted) return;
      if (!snapshot || snapshot.id !== manuscriptId || snapshot.revision !== revision || snapshot.archivedAt !== null) {
        setNotice(zh ? "文稿版本已变更或已归档，请返回写作重新核对。" : "The manuscript has changed or was archived. Return to Writing to review it.");
        return;
      }
      const { title, content, citationStyle } = snapshot;
      let result;
      if (format === "pdf" && proof && host.saveManuscriptProof) {
        result = await host.saveManuscriptProof(proof.id);
      } else {
        const data = await manuscriptPrintInput(
          { title, document: content, manuscriptId, manuscriptRevision: revision, citationStyle }, api,
          manuscript ? "allow-offline" : "require-current",
        );
        if (signal.aborted) return;
        result = format === "docx" ? await host.saveManuscriptDocx?.(data) : await host.saveManuscriptPdf(data);
      }
      if (signal.aborted || !result) return;
      const status = typeof result === "string" ? result : result.status;
      if (typeof result !== "string" && result.status === "saved") {
        setNotice(manuscriptSaveNotice(content, result.receipt, zh));
      } else if (status === "exists") setNotice(zh ? "同名文件已存在，请换一个名称。" : "This file already exists. Choose another name.");
      else if (status === "busy") setNotice(zh ? "另一个导出正在进行，结束后可再保存。" : "Another export is in progress. Save again when it finishes.");
      else if (status === "failed") setNotice(zh ? "保存失败，请重试。" : "Could not save. Try again.");
      else if (status === "saved") setNotice(zh ? "已保存。" : "Saved.");
      else if (status === "cancelled") setNotice(zh ? "已取消保存。" : "Save cancelled.");
    } catch {
      if (!signal.aborted) setNotice(zh ? "保存失败，请重试。" : "Could not save. Try again.");
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setSaving(false);
      }
    }
  }

  const buttons = host ? <>
    {host.saveManuscriptDocx && <button type="button" className="tt-btn" disabled={saving || !saved} onClick={() => void save("docx")}>{zh ? "导出 Word" : "Export .docx"}</button>}
    <button type="button" className="tt-btn" disabled={saving || !saved || waitingForProof} onClick={() => void save("pdf")}>{zh ? "保存 PDF" : "Save PDF"}</button>
  </> : null;
  return { buttons, notice, setNotice };
}

export function ManuscriptWordOutput({ manuscript, api, saved, zh, statusActions, children }: Props) {
  const host = desktopHost();
  const { id, title, revision, citationStyle, content } = manuscript;
  const [open, setOpen] = useState(false);
  const [proof, setProof] = useState<Proof | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const usable = saved && open && proof?.receipt.manuscriptId === id && proof.receipt.manuscriptRevision === revision ? proof : null;
  const { buttons, notice, setNotice } = useManuscriptSave({
    api, manuscriptId: id, revision, zh, manuscript, saved, proof: usable, waitingForProof: open && !usable && !error,
  });
  useEffect(() => {
    if (!open || !host?.previewManuscriptPdf) return;
    let active = true;
    const requestId = crypto.randomUUID();
    setError("");
    setNotice("");
    if (!saved) return;
    // Wait until a saved revision settles. Typing into a long manuscript should not start an office process per key.
    const timer = window.setTimeout(async () => {
      try {
        const input = await manuscriptPrintInput({ title, document: content, manuscriptId: id, manuscriptRevision: revision, citationStyle }, api);
        if (!active) return;
        const result = await host.previewManuscriptPdf!(requestId, input);
        if (!active) return;
        if (result.status !== "ready") {
          if (result.status === "cancelled") setProof(null);
          const messages = {
            too_large: zh ? "预览超过内存限额。可直接保存完整 PDF。" : "The preview exceeds the memory limit. Save the full PDF directly.",
            busy: zh ? "另一个导出正在进行。结束后可重试。" : "Another export is in progress. Retry when it finishes.",
            cancelled: zh ? "本次校样已关闭。重新打开可核对当前文稿。" : "This proof has closed. Reopen it to check the current manuscript.",
            failed: zh ? "本次分页未完成，请重试。" : "Pagination did not finish. Try again.",
          };
          setError(messages[result.status]);
          return;
        }
        setProof({ id: requestId, receipt: result.receipt, file: new File([result.bytes], result.receipt.outputFileName, {type:"application/pdf"}) });
        setPage(previous => Math.min(previous, Math.max(1, result.receipt.pageCount ?? 1)));
      } catch { if (active) setError(zh ? "无法在本机准备预览。" : "Could not prepare the local preview."); }
    }, 700);
    return () => { active = false; window.clearTimeout(timer); void host.releaseManuscriptProof?.(requestId)?.catch(() => {}); };
  }, [api, host, open, saved, id, title, revision, citationStyle, content, retry, zh]);

  if (!host) return <>{children(null, statusActions)}</>;

  const commands = <>
      {host.previewManuscriptPdf && <button type="button" className="tt-btn" aria-pressed={open}
        onClick={() => { setOpen(!open); setProof(null); setNotice(""); }}>{zh ? "分页校样" : "Page proof"}</button>}
      {buttons}
  </>;
  return <>
    {notice && <div className="tt-proof-caption" role="status">{notice}</div>}
    <div className={open ? "tt-proof-layout is-open" : "tt-proof-layout"}>
      {children(commands, statusActions)}
      {open && <section className="tt-proof-panel" aria-label={zh ? "文稿分页校样" : "Paginated manuscript proof"}>
        <div className="tt-proof-caption">
          <span>{proof ? (zh ? `校样 · 第 ${proof.receipt.manuscriptRevision} 版` : `Page proof · revision ${proof.receipt.manuscriptRevision}`) : (zh ? "分页校样" : "Page proof")}
            {proof && !usable && !error && (zh ? " · 等待新版校样" : " · Updating")}
          </span>
          <button type="button" className="tt-btn tt-close-proof" onClick={() => setOpen(false)}
            aria-label={zh ? "关闭校样" : "Close proof"} title={zh ? "关闭校样" : "Close proof"}><CloseIcon size={16}/></button>
          {proof && pdfNoteLayoutNotice(content,proof.receipt,zh)}
          {proof && error && <><span role="alert">{error}</span><button className="tt-btn" type="button" onClick={()=>setRetry(v=>v+1)}>{zh ? "重试" : "Retry"}</button></>}
        </div>
        {proof ? <Suspense fallback={<p role="status">{zh ? "正在打开校样…" : "Opening proof…"}</p>}>
            <Reader manuscriptPreview url={"manuscript-proof:"+proof.id} localFile={proof.file} title={title}
              page={page} onPageChange={setPage} focusReading />
          </Suspense>
        : <div className="tt-proof-message" role={error ? "alert" : "status"}>
          {error || (saved ? (zh ? "正在本机分页…" : "Paginating on this device…") : (zh ? "文稿保存后更新校样。" : "The proof updates after the manuscript is saved."))}
          {error && <button className="tt-btn" type="button" onClick={() => setRetry(value => value + 1)}>{zh ? "重试" : "Retry"}</button>}
        </div>}
      </section>}
    </div>
  </>;
}
