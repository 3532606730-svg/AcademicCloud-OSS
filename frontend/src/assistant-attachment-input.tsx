import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { RESEARCH_ATTACHMENT_FORMATS } from "../../backend/src/research-agent/contracts.ts";
import { attachmentError, extractAttachment } from "./assistant-attachment.ts";
import { csvCell } from "./assistant-attachment-office.ts";

type Draft = { name: string; contents?: Awaited<ReturnType<typeof extractAttachment>>; consent?: string; error?: string };
const basename = (file: File) => file.name.split(/[\\/]/u).at(-1)!.replace(/^[A-Za-z]:/u,"").replace(/[\u0000-\u001f\u007f]/gu," ").toWellFormed();

// Wrap each logical source record as a single CSV field. Embedded line breaks
// stay inside the field and duplicate basenames are distinguished by file position.
function packageRows(file: NonNullable<Draft["contents"]>, name: string, ordinal: number) {
  const {text,format} = file;
  const delimiter = format==="tsv" ? "\t" : format==="csv" || format==="xlsx" ? "," : "";
  const prefix = [ordinal,csvCell(name),format].join(",") + ",";
  const rows: string[] = [];
  let start=0, quoted=false, field=true;
  function emit(end:number) {
    rows.push(prefix + (rows.length+1) + "," + csvCell(text.slice(start,end)));
  }
  for (let i=0;i<text.length;i++) {
    const ch=text[i];
    if (delimiter && ch==='"' && (field || quoted)) {
      if (quoted && text[i+1]==='"') i++;
      else quoted=!quoted;
      field=false;
    } else if (!quoted && (ch==="\n" || ch==="\r")) {
      emit(i);
      if (ch==="\r" && text[i+1]==="\n") i++;
      start=i+1;
      field=true;
    } else field=ch===delimiter;
  }
  if (start<text.length) emit(text.length);
  return rows.join("\n");
}
export function useAssistantAttachment(options: {
  zh: boolean; local: boolean; conversation?: string | undefined; destination: string | null; model: string | null;
  allowed: boolean; locked: boolean; limit: number; owner: string | null; request: number | undefined;
  server?: object; notify: (notice: string) => void;
}) {
  const { zh, local, conversation, destination, model, allowed, locked, limit, owner, request } = options;
  const t = (cn: string, en: string) => zh ? cn : en;
  const [grant,setGrant] = useState<string|null>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const binding = conversation && owner && destination && model && allowed
    ? JSON.stringify([conversation,owner,destination,local,model]) : null;
  const full = !!binding && grant === binding;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [notes,setNotes] = useState<string[]>([]);
  const [page,setPage] = useState("");
  const [batch,setBatch] = useState<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const read = useRef<AbortController | null>(null);
  function clear() {
    read.current?.abort();
    setDraft(null);
  }
  useLayoutEffect(() => {
    setDraft(null);
    return () => read.current?.abort();
  }, [conversation, owner, request, options.server]);
  useLayoutEffect(() => {
    setDraft(current => current?.consent ? { name: current.name, contents: current.contents! } : current);
    setGrant(null);
    if (menu.current) menu.current.open = false;
  }, [binding, options.server]);
  const enabled = !!conversation && allowed && !locked;
  function ready() {
    if (!enabled) options.notify(!allowed
      ? t("此范围不支持附件。切换到自动或通用范围后重试。", "Choose Auto or General scope before attaching a file.")
      : t("请等当前操作完成后再添加附件。", "Wait for the current operation before attaching a file."));
    return enabled;
  }
  async function select(source: File | string | File[]) {
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    const name = Array.isArray(source) ? t("附件共 " + source.length + " 份", source.length + " files") :
      typeof source === "string" ? t("粘贴的文字", "Pasted text") : basename(source);
    setBatch([]);
    setPage("");
    setNotes([]);
    setDraft({ name });
    try {
      if (Array.isArray(source)) {
        const packed: string[] = [];
        for (const [index,file] of source.entries()) {
          const filename = basename(file);
          const label = (index+1) + ". " + filename;
          setPage(label);
          try {
            const details:string[]=[];
            const item = await extractAttachment(file,controller.signal,zh,
              (current,total)=>{ if (!controller.signal.aborted) setPage(label+" · "+current+" / "+total); },
              warnings=>details.push(...warnings));
            if (controller.signal.aborted) return;
            packed.push(packageRows(item,filename,index+1));
            setBatch(previous=>[...previous,[label,t("已提取","Extracted"),...details].join(" · ")]);
          } catch (error) {
            if (controller.signal.aborted) return;
            setBatch(previous=>[...previous,label+" · "+t("跳过","Skipped")+" · "+attachmentError(error,zh)]);
          }
        }
        if (!packed.length) {
          setDraft({name,error:t("没有提取到可发送的文字。","No readable files to send.")});
          return;
        }
        setDraft({name:t("已提取 "+packed.length+" / "+source.length+" 份", "Extracted "+packed.length+" of "+source.length+" files"),
          contents:{format:"csv",text:"file_number,filename,format,row,text\n"+packed.join("\n")}});
        return;
      }
      const contents = await extractAttachment(source, controller.signal, zh,
        (current,total) => setPage(current + " / " + total), setNotes);
      if (!controller.signal.aborted) setDraft({ name, contents });
    } catch (error) {
      if (!controller.signal.aborted) setDraft({ name, error: attachmentError(error, zh) });
    }
  }
  function files(list: FileList) {
    if (list.length === 1) void select(list[0]!);
    else if (list.length) void select(Array.from(list));
  }
  const contents = draft?.contents;
  const table = useMemo(() => contents && !batch.length && ["csv","tsv","xlsx"].includes(contents.format)
    ? {...contents,notes} : undefined, [contents,notes,batch.length]);
  const checked = !!binding && (full || draft?.consent === binding);
  function choose(next: boolean) {
    if (!binding || locked) return;
    setGrant(next ? binding : null);
    setDraft(current=>current?.consent ? {name:current.name,contents:current.contents!} : current);
    if (menu.current) {
      menu.current.open = false;
      menu.current.querySelector("summary")?.focus();
    }
  }
  const accept = RESEARCH_ATTACHMENT_FORMATS.map(ext => "." + ext).join(",");
  return {
    draft,
    full,
    table,
    contents: allowed && checked ? contents : undefined,
    blocked: !!draft && (!allowed || !contents || !checked),
    revoke() {
      if (contents) setDraft({ name: draft!.name, contents });
    },
    clear,
    button: allowed && <>
      <input ref={input} type="file" multiple hidden accept={accept} disabled={!enabled} aria-label={t("选择助手附件", "Choose assistant attachment")}
        onChange={event => { if (event.target.files) files(event.target.files); event.target.value = ""; }} />
      <button className="ga-web-toggle" type="button" disabled={!enabled} title={accept} onClick={() => input.current?.click()}>
        {draft ? t("更换附件", "Replace file") : t("添加附件", "Attach file")}
      </button>
      {binding && <details ref={menu} className="ga-access" onKeyDown={event=>{
        if(event.key==="Escape" && event.currentTarget.open) {
          event.stopPropagation(); event.currentTarget.open=false; event.currentTarget.querySelector("summary")?.focus();
        }
      }} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null)) event.currentTarget.open=false;}}>
        <summary className="ga-web-toggle" title={t("本次对话的附件访问权限","Attachment access in this chat")}>
          {full ? t("完全访问","Full access") : t("部分访问","Partial access")} ▾
        </summary>
        <div className="ga-skills-popover" role="group" aria-label={t("附件访问","Attachment access")}>
          <strong>{t("附件访问 · 仅当前对话","Attachment access · this chat only")}</strong>
          <span>{local ? t("本机 Core → ","Local Core → ") : t("服务器 → ","Server → ")}{model}</span>
          <button type="button" disabled={locked} aria-pressed={!full} onClick={()=>choose(false)}>
            {t("部分访问","Partial access")}<small>{t("逐次允许模型读取附件","Allow individual attachments")}</small>
          </button>
          <button type="button" disabled={locked} aria-pressed={full} onClick={()=>choose(true)}>
            {t("完全访问","Full access")}<small>{t("发送消息时，允许该模型读取本对话中随消息附上的文字。","Allow this model to read text attached to messages you send in this chat.")}</small>
          </button>
          <small>{t("回答和操作记录可能留有摘录。不会开放其他文件或更改写入权限。","Replies and activity may retain excerpts. Other files and write permissions are unchanged.")}</small>
        </div>
      </details>}
    </>,
    card: draft && <div className="ga-attachment">
      <button type="button" disabled={locked} onClick={clear} aria-label={t("移除附件", "Remove attachment")}>×</button>
      <strong dir="auto">{draft.name}</strong>
      {batch.length>0 && <ul style={{maxHeight:"9em",overflow:"auto"}}>{batch.map((line,i)=><li key={i}>{line}</li>)}</ul>}
      {draft.error ? <div role="alert">{draft.error}</div> : !contents
        ? <div role="status">{t("正在本机提取文字…", "Extracting text locally…")} {page}{" "}
          <button type="button" onClick={clear}>{t("停止提取","Stop extraction")}</button></div> : <>
          {batch.length>0 && <div>{t("发送内容包含已提取文件的文件名和文字，跳过的文件不会发送。","Only extracted files’ names and text will be sent. Skipped files are excluded.")}</div>}
          <details><summary>{t("预览", "Preview")} · {contents.format.toUpperCase()} · {contents.text.length.toLocaleString(zh ? "zh-CN" : "en")} {t("字符", "characters")}</summary>
            <pre dir="auto">{contents.text.slice(0, 800)}{contents.text.length > 800 ? "…" : ""}</pre>
          </details>
          {notes.length > 0 && <div role="status" style={{maxHeight:"7em",overflow:"auto"}}>{notes.join(" · ")}</div>}
          {contents.format === "docx" && <div>{t("仅含正文段落和表格。", "Body paragraphs and tables only.")}</div>}
          {contents.format === "xlsx" && <div>{t("工作表已转成 CSV，日期等按底层值读取。", "Worksheet converted to CSV using raw values, including dates.")}</div>}
          {!allowed ? <div role="alert">{t("请切回自动或通用范围，或移除附件。", "Choose Auto or General scope, or remove the file.")}</div> :
           !destination || !model ? <div role="status">{t("请先核对模型设置。","Check model settings first.")}</div> :
           full ? null : <div className="ga-attachment-once">
             <button type="button" className="ga-web-toggle" disabled={locked} aria-pressed={checked}
               title={model} onClick={() => setDraft(checked || !binding ? {name:draft.name,contents} : {...draft,consent:binding})}>
               {checked ? t("已允许本次读取","Allowed once") : t("仅允许本次读取","Allow once")}
             </button>
             <span>{model}</span>
           </div>}
        </>}
    </div>,
    events: {
      onDragOver(event: React.DragEvent) {
        if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = enabled ? "copy" : "none"; }
      },
      onDrop(event: React.DragEvent) {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        if (ready()) files(event.dataTransfer.files);
      },
      onPaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
        const filesInClipboard = event.clipboardData.files;
        const text = event.clipboardData.getData("text/plain");
        const field = event.currentTarget;
        if (!filesInClipboard?.length && field.value.length - (field.selectionEnd - field.selectionStart) + text.length <= limit) return;
        event.preventDefault();
        if (!ready()) return;
        if (filesInClipboard?.length) files(filesInClipboard);
        else void select(text);
      },
    },
  };
}
