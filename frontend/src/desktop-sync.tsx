import { CloudIcon } from "./icons.tsx";
import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import { tocDescription } from "./manuscript-toc.tsx";
import { reviewPreview } from "./manuscript-word-format.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import type { ManuscriptDocumentV1, ManuscriptInlineNode } from "../../backend/src/contracts/manuscripts.ts";

type Kind = "project" | "project_source" | "memory" | "evidence" | "manuscript" | "page_note" | "highlight" | "reader_progress" | "collection" | "collection_item" | "translation";
type Row = Record<string, string | number | boolean | null>;
type Conflict = {kind: Kind; id: string; version: number; localHash: string; canKeepLocal: boolean; local: Row | null; remote: Row | null};
export type DeviceSyncResolution = {accountId:string;kind:Kind;id:string;version:number;localHash:string;resolution:"keep_local"|"keep_remote"};
type Status = {accountId:string;conflicts:Conflict[];conflictCount:number;pendingCount:number;lastSyncedAt:string|null;deferredProjectSources?:number;deferredReaderRecords?:number;deferredPageNotes?:number;unavailableCitationCount?:number;collectionsChanged?:boolean;deferredCollections?:number;deferredCollectionItems?:number;deferredTranslations?:number;deferredManuscriptReviews?:number;translationsChanged?:boolean};
type Reply = {ok:true;value:unknown}|{ok:false;code:string};
export type DeviceSyncBridge = {
  sync():Promise<Reply>; syncStatus():Promise<Reply>; resolveConflict(value:DeviceSyncResolution):Promise<Reply>;
};

function parseStatus(value:unknown,account:string): Status | null {
  const s=value as Status | undefined;
  return s?.accountId===account && Array.isArray(s.conflicts) && Number.isInteger(s.conflictCount) && Number.isInteger(s.pendingCount) ? s : null;
}

function translationTitle(row:Row|null,zh:boolean) {
  const label=zh?"私人译文":"Private translation";
  const page=row?.physical_page;
  return typeof page==="number" ? label+" · "+(zh?`第 ${page} 页`:`p. ${page}`) : label;
}

function describe(row:Row|null,zh:boolean) {
  if (!row) return zh?"已删除或已移出同步范围":"Removed from sync";
  if (typeof row.translated_text === "string") {
    const notes: unknown = JSON.parse(String(row.uncertain_notes_json ?? "[]"));
    const terms: unknown = JSON.parse(String(row.glossary_snapshot_json ?? "[]"));
    const origins: Record<string,string> = {
      human: zh?"人工翻译":"Human translation", ai_draft: zh?"AI 初译":"AI draft",
      ai_human_revised: zh?"AI 初译 · 人工校订":"AI draft revised by hand",
    };
    return [
      [row.source_language,row.target_language].filter(Boolean).join(" → "),
      [origins[String(row.provenance_kind)],row.model_label].filter(Boolean).join(" · "),
      row.source_text, row.translated_text,
      ...(Array.isArray(notes) ? notes.filter(note=>typeof note==="string").map(note=>(zh?"待核：":"Uncertain: ")+note) : []),
      ...(Array.isArray(terms) ? terms.flatMap(entry=>entry && typeof entry.term==="string" && typeof entry.rendering==="string" ? [entry.term+" → "+entry.rendering] : []) : []),
    ].filter(Boolean).join("\n");
  }
  if (row.included === true) return zh?"保留在收藏集中":"Included in the collection";
  if (typeof row.atRoot === "boolean") {
    const parent = row.atRoot ? (zh?"顶层":"Top level") : row.parentName ?? (zh?"上级收藏尚未同步":"Parent collection unavailable");
    const archived = row.archived_at ? (zh?"已归档":"Archived") : null;
    return [row.name,(zh?"位置：":"Location: ")+parent,archived].filter(Boolean).join("\n");
  }
  if (row.kind==="library_holding") return zh?"馆藏原件关联":"Library holding link";
  if (row.kind==="fileless_bibliography") return zh?"独立书目关联":"Bibliographic reference";
  if (typeof row.content_json === "string") {
    const doc = JSON.parse(row.content_json) as ManuscriptDocumentV1;
    const line = (nodes:readonly ManuscriptInlineNode[]) => nodes.map(n => n.type === "footnote" ? `〔${n.text}〕` : n.text).join("");
    const blocks = doc.blocks.map(b => {
      if (b.type === "figure") return [zh ? "插图" : "Figure",b.caption,b.alt,
        (b.widthTwips/20)+" × "+(b.heightTwips/20)+" pt"].filter(Boolean).join(" · ");
      if (b.type === "toc") return tocDescription(b, zh);
      if (b.type === "list") return b.items.map(line).join("\n");
      if (b.type === "table") return [b.caption,...b.rows.map(row => row.map(cell => typeof cell==="string" ? cell : line(cell)).join("\t"))].filter(Boolean).join("\n");
      if (b.type === "page_break") {
        if (!b.section) return zh ? "〔分页符〕" : "[Page break]";
        const kind={nextPage:["下一页","Next page"],continuous:["连续","Continuous"],evenPage:["偶数页","Even page"],oddPage:["奇数页","Odd page"],nextColumn:["下一栏","Next column"]}[b.section.kind];
        return zh ? `〔分节符 · ${kind[0]}〕` : `[Section break · ${kind[1]}]`;
      }
      return line(b.children);
    });
    return [row.title,...reviewPreview(doc,zh,typeof row.authored_review_json==="string" ? JSON.parse(row.authored_review_json) : undefined),...blocks].join("\n");
  }
  const fields=["name","title","description","research_question","entry_kind","content","epistemic_status","tags_json","evidence_ids_json",
    "body","selected_text","color","deleted_at","original_text","translation_text","analysis_note","locator","physical_page","stance","claim_ref","status","archived_at"];
  return fields.map(k=>row[k]).filter(x=>x!==null&&x!==undefined&&x!=="").join("\n");
}

function SyncDialog({zh,status,error,busy,close,run,resolve}:{
  zh:boolean;status:Status|null;error:string;busy:boolean;close():void;run():void;resolve(c:Conflict,r:DeviceSyncResolution["resolution"]):void;
}) {
  const dialog=useModalDialog(close);
  const deferred=status?.deferredReaderRecords ?? status?.deferredPageNotes ?? 0;
  const paused=status?.deferredManuscriptReviews ?? 0;
  return <dialog ref={dialog} aria-labelledby="sync-title" className="desktop-workstation-dialog" tabIndex={-1}>
    <h2 id="sync-title">{zh?"研究工作同步":"Research sync"}</h2>
    <p>{zh?"同步私人收藏集、译文、阅读记录、课题及其来源、文稿、项目记忆和独立证据卡。私人 PDF 引文随稿同步，关联证据卡留在本机。":"Syncs private collections, translations, reading records, projects and their sources, manuscripts, project memory and standalone evidence cards. Personal PDF citations travel with the manuscript. Their evidence cards stay on this device."}</p>
    {status && <p>{paused>0 ? (zh?"待上传":"Pending uploads") : (zh?"待同步":"Pending")} {status.pendingCount} · {zh?"冲突":"Conflicts"} {status.conflictCount}
      {status.lastSyncedAt && <> · {new Date(status.lastSyncedAt).toLocaleString()}</>}</p>}
    {error && <p role="status">{error}</p>}
    {paused>0 && <p role="status">{zh
      ? `${paused} 篇文稿已保留在本机。云盘升级支持审阅前，这些文稿暂停同步。`
      : `Sync is paused for ${paused} manuscript${paused===1?"":"s"} saved on this device until the cloud drive supports reviews.`}</p>}
    {!!status?.deferredTranslations && <p role="status">{zh?`有 ${status.deferredTranslations} 条私人译文已保存在本机，等待连接支持译文同步的云盘。`:`${status.deferredTranslations} private translation(s) are saved on this device until a compatible cloud drive is connected.`}</p>}
    {!!status?.deferredCollections && <p role="status">{zh?"收藏修改已保存在本机，连接支持收藏同步的云盘后会继续同步。":"Collection changes are saved on this device until a compatible cloud drive is connected."}</p>}
    {!!status?.deferredCollectionItems && <p role="status">{zh?"部分收藏资料正在等待访问权限核对。":"Access to some collection items is awaiting verification."}</p>}
    {!!status?.deferredProjectSources && <p role="status">{zh?`有 ${status.deferredProjectSources} 条课题来源留在本机，等待支持来源同步的云盘连接。`:`${status.deferredProjectSources} project source(s) are waiting for a compatible sync connection.`}</p>}
    {!!deferred && <p role="status">{zh?`有 ${deferred} 条私人阅读记录正在等待资料访问确认。下次同步时会重试。`:`Source access is pending for ${deferred} private reading record(s). They will retry on the next sync.`}</p>}
    {!!status?.unavailableCitationCount && <p role="status">{zh?`有 ${status.unavailableCitationCount} 篇文稿的引证资料尚不可用。文稿已留在本机，可在核对引证后再次同步。`:`Citations in ${status.unavailableCitationCount} manuscript(s) could not be verified. Your edits remain on this device. Check their sources and sync again.`}</p>}
    {status?.conflicts.map(c=><article key={c.kind+c.id}><h3>{c.kind==="collection" ? String(c.local?.name ?? c.remote?.name ?? (zh?"收藏集":"Collection")) :
        c.kind==="collection_item" ? (zh?"收藏集里的资料":"Collection membership") : c.kind==="project_source" ? (zh?"课题来源关联":"Project source association") : c.kind==="reader_progress" ? (zh?"阅读进度":"Reading progress") :
        c.kind==="translation" ? translationTitle(c.local ?? c.remote,zh) :
        c.kind==="highlight" ? (zh?"第 "+c.local?.physical_page+" 页的高亮":"Highlight on page "+c.local?.physical_page) :
        c.kind==="page_note" ? (zh?"第 "+c.local?.physical_page+" 页的私人页注":"Private note on page "+c.local?.physical_page) : String(c.local?.title ?? c.remote?.title ?? c.id)}</h3>
      <details><summary>{zh?"比较本机与云端内容":"Compare device and cloud"}</summary>
        <h4>{zh?"本机":"Device"}</h4><pre style={{whiteSpace:"pre-wrap"}}>{describe(c.local,zh)}</pre>
        <h4>{zh?"云端":"Cloud"}</h4><pre style={{whiteSpace:"pre-wrap"}}>{describe(c.remote,zh)}</pre></details>
      {c.canKeepLocal && <button type="button" disabled={busy} onClick={()=>resolve(c,"keep_local")}>{zh?"保留本机版本":"Keep device version"}</button>}
      <button type="button" disabled={busy} onClick={()=>resolve(c,"keep_remote")}>{zh?"采用云端版本":"Use cloud version"}</button>
    </article>)}
    <button type="button" disabled={busy} onClick={run}>{busy?(zh?"同步中…":"Syncing…"):(zh?"立即同步":"Sync now")}</button>
    <button type="button" onClick={close}>{zh?"关闭":"Close"}</button>
  </dialog>;
}

export function DesktopSyncControl({accountId,bridge,zh,buttonRef}:{accountId:string;bridge:DeviceSyncBridge;zh:boolean;buttonRef?:Ref<HTMLButtonElement>}) {
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[status,setStatus]=useState<Status|null>(null),[error,setError]=useState("");
  const generation=useRef(0),running=useRef(false),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),failures=useRef(0);
  const run=useCallback(async (resolution?:DeviceSyncResolution)=>{
    if (running.current) return;
    const g=generation.current;
    clearTimeout(timer.current);
    running.current=true;setBusy(true);
    try {
      if (resolution) {
        const resolved=await bridge.resolveConflict(resolution);
        if (!resolved.ok) throw new Error(resolved.code);
        if (g!==generation.current) return;
        if (resolution.kind==="translation") window.dispatchEvent(new Event("ac-translations-synced"));
      }
      const result=await bridge.sync();
      if (g!==generation.current) return;
      if (!result.ok) throw new Error(result.code);
      const value=parseStatus(result.value,accountId);
      if (!value) throw new Error("sync_session_changed");
      window.dispatchEvent(new CustomEvent("ac-workspace-synced",{detail:accountId}));
      if (value.collectionsChanged) window.dispatchEvent(new CustomEvent("ac-collections-synced",{detail:accountId}));
      if (value.translationsChanged) window.dispatchEvent(new Event("ac-translations-synced"));
      setStatus(value);setError("");failures.current=0;
    } catch(e) {
      if (g!==generation.current) return;
      const code=e instanceof Error?e.message:"";
      setStatus(null);
      if (["not_authorized","sync_session_changed","sync_http_401","sync_http_403"].includes(code)) {
        setError(zh?"请重新登录以同步当前账户。":"Sign in again to sync this account.");
      } else {
        setError(code==="sync_record_unavailable"?(zh?"这条记录已无法访问，请检查原件或课题权限。":"This record is no longer accessible. Check the original or project permissions."):
          code==="sync_conflict_changed"?(zh?"版本已更新，请重新比较。":"The versions have changed. Compare them again."):
          (zh?"同步尚未完成。联网后会自动重试。":"Sync is incomplete. It will retry when connected."));
        const local=await bridge.syncStatus().catch(()=>null);
        if (g===generation.current && local?.ok) setStatus(parseStatus(local.value,accountId));
      }
      failures.current++;
    } finally {
      if (g===generation.current) {
        running.current=false;setBusy(false);
        timer.current=setTimeout(()=>{if (navigator.onLine && document.visibilityState!=="hidden") void run();},
          Math.min(60000,failures.current ? 3000*2**Math.min(failures.current-1,5) : 60000));
      }
    }
  },[accountId,bridge,zh]);
  useEffect(()=>{
    generation.current++;running.current=false;failures.current=0;setStatus(null);setError("");
    const connect=()=>{if(document.visibilityState!=="hidden") void run();};
    const initial=setTimeout(connect,0);
    window.addEventListener("online",connect);window.addEventListener("focus",connect);document.addEventListener("visibilitychange",connect);
    return ()=>{generation.current++;clearTimeout(initial);clearTimeout(timer.current);
      window.removeEventListener("online",connect);window.removeEventListener("focus",connect);document.removeEventListener("visibilitychange",connect);};
  },[run]);
  const visibleStatus=status?.accountId===accountId ? status : null;
  const label = (zh ? "同步" : "Sync") + (visibleStatus?.conflictCount ? " (" + visibleStatus.conflictCount + ")" : "");
  const waiting = visibleStatus && [visibleStatus.pendingCount, visibleStatus.deferredCollections, visibleStatus.deferredCollectionItems,
    visibleStatus.deferredProjectSources, visibleStatus.deferredReaderRecords, visibleStatus.deferredPageNotes,
    visibleStatus.deferredTranslations, visibleStatus.deferredManuscriptReviews].some(count => (count ?? 0) > 0);
  const state = error || visibleStatus?.conflictCount || visibleStatus?.unavailableCitationCount ? "attention"
    : busy ? "running" : visibleStatus?.lastSyncedAt && !waiting ? "current" : "pending";
  const description = (zh
    ? { attention: "有项目需要处理", running: "正在同步", current: "已同步", pending: "等待同步" }
    : { attention: "Needs attention", running: "Syncing", current: "Up to date", pending: "Awaiting sync" })[state];
  return <><button ref={buttonRef} type="button" className="workstation-sync" data-sync={state} aria-label={label} aria-description={description} title={description} aria-haspopup="dialog" onClick={()=>setOpen(true)}>
    <CloudIcon/><span className="sync-label">{label}</span></button>
    {open && <SyncDialog zh={zh} status={visibleStatus} error={error} busy={busy} close={()=>setOpen(false)} run={()=>void run()}
      resolve={(c,resolution)=>void run({accountId,kind:c.kind,id:c.id,version:c.version,localHash:c.localHash,resolution})}/>}</>;
}
