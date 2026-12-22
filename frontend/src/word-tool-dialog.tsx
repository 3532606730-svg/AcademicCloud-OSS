import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AssistantButton } from "./assistant-button.tsx";
import { useAssistantBroker, usePublishAssistantContext, type AssistantContextData } from "./assistant-context.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";

export type WordToolContext = { writing?: AssistantContextData | undefined };

export function wordBlockContext(writing:AssistantContextData | undefined, blockIndex:number, blockId:string,
  anchor?:NonNullable<AssistantContextData["word"]>["anchor"]):AssistantContextData | undefined {
  if (!writing?.word) return writing;
  const {revision,editionId,sharedId}=writing.word;
  return {...writing,wordSelectionUnavailable:false,word:{revision,...(editionId && {editionId}),
    ...(sharedId && {sharedId}),blockIndex,blockId,...(anchor && {anchor})}};
}

// Keep the native dialog and global assistant outside the editor subtree.
// That subtree is inert while the assistant is expanded.
export function WordToolDialog({title,close,locked=false,zh,className="",writing,children,live=false}:WordToolContext & {
  title:string; close:()=>void; locked?:boolean; zh:boolean; className?:string; children:ReactNode; live?:boolean;
}) {
  const dialog=useModalDialog(close,locked);
  const broker=useAssistantBroker();
  const assistant=writing && broker?.available ? broker : undefined;
  usePublishAssistantContext(writing ?? {module:"research"},61,!!assistant);
  const [revision]=useState(writing?.word?.revision);
  // Forms start with a copy of the saved settings. A new revision from an
  // approved change or a peer must not be overwritten from that stale copy.
  const changed=!live && revision!==undefined && writing?.word && revision!==writing.word.revision;
  const anchor=writing?.word?.anchor;
  return createPortal(<dialog ref={dialog} aria-label={title} className="assistant-dialog word-tool-dialog" data-assistant={assistant?.presentation}
    onKeyDown={event=>{if (event.metaKey || event.ctrlKey) event.stopPropagation();}}>
    <div className={`assistant-dialog-body tt-format ${className}`}>
      <header><strong>{title}</strong>
        {assistant && <AssistantButton zh={zh} selected={!!anchor && (anchor.start!==anchor.end || !!anchor.endBlockId || anchor.row!==undefined)}/>}
        <button type="button" className="tt-btn" disabled={locked} onClick={close}>{live ? (zh ? "完成" : "Done") : (zh ? "取消" : "Cancel")}</button>
      </header>
      {changed ? <p role="alert">{zh ? "文稿已更新，请关闭后重新打开，核对最新设置。" :
        "The manuscript changed. Close and reopen to review the latest settings."}</p> : children}
    </div>
    {assistant && <div ref={assistant.setDialogHost}/>}
  </dialog>,document.body);
}
