import { invalidEntriesLabel } from "./bibliography-notice.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { desktopHost, type WatchedBibliographyFile } from "./desktop-host.ts";

type Bridge = NonNullable<NonNullable<ReturnType<typeof desktopHost>>["bibliographyFolder"]>;
type Inventory = {folder:string|null;folderId?:string;unavailable?:boolean;limited?:boolean;page?:number;pageCount?:number;files:WatchedBibliographyFile[]};

function errorLabel(code:string, zh:boolean) {
  const messages: Record<string,[string,string]> = {
    file_changed:["文件已更改或移走，请重新查看。","The file changed or moved. Review the new listing."],
    folder_unavailable:["无法读取所选文件夹。","The selected folder is unavailable."],
    no_entries:["未解析出有效书目。","No bibliography entries could be read."],
    invalid_encoding:["文件需要 UTF-8 编码。","UTF-8 encoding is required."],
    import_unavailable:["导入中断，重试时会核对已保存的书目。","Import interrupted. A retry checks previously saved references."],
    receipt_unavailable:["处理回执未保存。重试时会核对已有来源。","The receipt could not be saved. A retry checks existing sources."],
    not_authorized:["账户或课题已不可用。","The account or project is unavailable."],
  };
  return (messages[code] ?? ["无法完成本机导入，请重试。","The local import could not finish. Try again."])[zh?0:1];
}

export function WatchedBibliographyFolder({bridge,projectId,zh,onImport}:{bridge:Bridge;projectId:string;zh:boolean;onImport:(id:string)=>Promise<void>}) {
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false);
  const [view,setView]=useState<Inventory>(),[skip,setSkip]=useState<string[]>([]);
  const [report,setReport]=useState(""),[error,setError]=useState("");
  const mounted=useRef(false), operation=useRef(false), version=useRef(0);
  const currentPage = useRef(0);
  const refresh=useCallback(async()=>{
    if (operation.current) return;
    const sequence=++version.current;
    try {
      const result=await bridge.run({projectId,action:"status",page:currentPage.current});
      if (!mounted.current || sequence!==version.current) return;
      if (result.ok && "files" in result) {currentPage.current=result.page ?? 0;setView(result);setError("");}
      else {setView(undefined);setError(errorLabel(result.ok?"unavailable":result.code,zh));}
    } catch {if (mounted.current && sequence===version.current) {setView(undefined);setError(errorLabel("unavailable",zh));}}
  },[bridge,projectId,zh]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;version.current++;};},[]);
  useEffect(()=>{
    if (!open) return;
    void refresh();
    const off=bridge.subscribe(()=>void refresh());
    window.addEventListener("focus",refresh);
    const timer=window.setInterval(()=>{if (document.visibilityState==="visible") void refresh();},30_000);
    return ()=>{off();window.removeEventListener("focus",refresh);window.clearInterval(timer);};
  },[bridge,open,refresh]);
  async function change(action:"choose"|"stop") {
    if (operation.current) return;
    operation.current=true;version.current++;setBusy(true);
    try {
      const result=await bridge.run({projectId,action});
      if (!mounted.current) return;
      if (result.ok && "files" in result) {currentPage.current=0;setView(result);setReport("");setSkip([]);setError("");}
      else if (!result.ok && result.code!=="cancelled") setError(errorLabel(result.code,zh));
    } catch {if(mounted.current) setError(errorLabel("unavailable",zh));}
    finally {operation.current=false;if(mounted.current) setBusy(false);}
  }
  function showPage(page: number) {
    currentPage.current = page;
    void refresh();
  }
  const page = view?.page ?? 0;
  const pageCount = view?.pageCount ?? 1;
  const pending=view?.files.filter(file=>file.state==="pending" && !skip.includes(file.id)) ?? [];
  async function importSelected() {
    if (operation.current || !view?.folderId || !pending.length) return;
    operation.current=true;version.current++;setBusy(true);setReport("");setError("");
    let added=0,duplicates=0,skipped=0;
    const errors:string[]=[];
    try {
      for (const file of pending) {
        if (!mounted.current) break;
        const result=await bridge.run({projectId,action:"import",folderId:view.folderId,id:file.id,version:file.version,page:view.page ?? 0});
        if (result.ok && "added" in result) {
          added+=result.added;duplicates+=result.duplicates;skipped+=result.skipped ?? 0;
          if (result.skippedEntries?.length) errors.push(file.name+" · "+invalidEntriesLabel(result.skippedEntries,zh));
          if (result.oversizedEntries?.length) errors.push(file.name+" · "+(zh?"单条超过 8 MiB，请缩短摘要或附注后重试。条目 ":"Shorten notes or abstracts over 8 MiB. Entries ")+result.oversizedEntries.join(", "));
        }
        else {const code=result.ok?"unavailable":result.code;errors.push(file.name+" — "+errorLabel(code,zh));if(code==="not_authorized") break;}
      }
      if (!mounted.current) return;
      setReport(zh?`新增 ${added} 条书目，重复 ${duplicates} 条，跳过无效条目 ${skipped} 条。`:`Added ${added} entries. Skipped ${duplicates} duplicates and ${skipped} invalid entries.`);
      if (added) await onImport(projectId);
    } catch {errors.push(errorLabel("unavailable",zh));}
    finally {
      operation.current=false;
      if (mounted.current) {setBusy(false);await refresh();if(errors.length) setError(errors.join("\n"));}
    }
  }
  return <details className="ms-watched-bibliography" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{zh?"监控本机书目文件夹":"Watch a local bibliography folder"}</summary>
    {open && <>
      <p>{zh?"检查所选文件夹这一层的 BibTeX、RIS 文件。确认后，书目将加入当前课题，原文件仍留在文件夹。":"Checks BibTeX and RIS files directly inside the chosen folder. Confirm to add entries to this project. Source files stay in the folder."}</p>
      <button className="button button--quiet" type="button" disabled={busy} onClick={()=>void change("choose")}>
        {view?.folder?(zh?"更换监控文件夹":"Change watched folder"):(zh?"选择文件夹":"Choose folder")}</button>
      {view?.folder && <>
        <p>{zh?"监控文件夹":"Watched folder"} · {view.folder}</p>
        <button type="button" className="button button--quiet" disabled={busy} onClick={()=>void change("stop")}>{zh?"停止监控":"Stop watching"}</button>
        {view.unavailable ? <p role="alert">{zh?"文件夹已移走或不可读，请重新选择。":"The folder moved or is unavailable. Select it again."}</p> :
          view.files.length===0 ? <p>{pageCount > 1 ? (zh?"本页没有可导入的文件。":"No importable files on this page.") : (zh?"此层尚无可导入的 .bib 或 .ris 文件。":"This folder has no .bib or .ris files to import.")}</p> :
          <ul>{view.files.map(file=><li key={file.id}>
            {file.state==="pending"?<label><input type="checkbox" disabled={busy} checked={!skip.includes(file.id)}
              onChange={event=>setSkip(current=>event.target.checked?current.filter(id=>id!==file.id):[...current,file.id])}/> {file.name}</label>:
              <>{file.name} · {file.state==="too_large"?(zh?"此版客户端无法处理大文件，请更新或改用手动导入":"Update this client or import the large file manually"):(zh?"已处理":"Processed")}</>}
          </li>)}</ul>}
        {pageCount > 1 && <nav aria-label={zh?"书目文件分页":"Bibliography file pages"}>
          <button type="button" className="button button--quiet" disabled={busy || page === 0}
            onClick={() => showPage(page - 1)}>{zh?"上一页":"Previous page"}</button>
          <span>{zh?`第 ${page + 1} / ${pageCount} 页`:`Page ${page + 1} of ${pageCount}`}</span>
          <button type="button" className="button button--quiet" disabled={busy || page + 1 >= pageCount}
            onClick={() => showPage(page + 1)}>{zh?"下一页":"Next page"}</button>
        </nav>}
        {view.limited && <p>{zh?"本次只扫描了前 4096 个目录项。":"This scan covers the first 4,096 directory entries."}</p>}
        {pending.length>0 && <button type="button" className="button" disabled={busy} onClick={()=>void importSelected()}>
          {zh?`导入所选 ${pending.length} 个文件的书目`:`Import entries from ${pending.length} selected files`}</button>}
      </>}
      {report && <p role="status">{report}</p>}{error && <p role="alert" style={{whiteSpace:"pre-line"}}>{error}</p>}
    </>}
  </details>;
}
