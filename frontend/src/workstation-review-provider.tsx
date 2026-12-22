import {lazy, type ReactNode} from "react";
import {useAssistantBroker} from "./assistant-context.tsx";
import {ReviewTools} from "./contribution-checks.tsx";
import {readPdfPageTexts} from "./pdf-text.ts";
import {MAX_DOCX_PREVIEW_BYTES, parseDocxPreview, readBoundedPreviewBody} from "./drive-docx-preview.ts";

const reader=lazy(()=>import("./pdf-reader.tsx").then(module=>({default:module.PdfReader})));

async function extract(url:string, pdf:boolean, signal:AbortSignal) {
  const response=await fetch(url,{signal,credentials:"omit",referrerPolicy:"no-referrer",cache:"no-store"});
  const data=await readBoundedPreviewBody(response,MAX_DOCX_PREVIEW_BYTES,signal);
  if (!pdf) {
    const blocks=await parseDocxPreview(data,signal);
    return {text:blocks.filter(block=>block.kind==="paragraph").map(block=>block.runs.map(run=>run.text).join("")).join("\n").slice(0,3000),source:"docx" as const};
  }
  const {loadPdfEngine,pdfDocumentOptions}=await import("./pdf-engine.ts");
  const engine=await loadPdfEngine();
  signal.throwIfAborted();
  const task=engine.getDocument({...pdfDocumentOptions,data});
  const stop=()=>{void task.destroy().catch(()=>{});};
  signal.addEventListener("abort",stop,{once:true});
  try {
    const document=await task.promise;
    const {pages,reachedLimit}=await readPdfPageTexts(document,{start:1,end:Math.min(document.numPages,3),deadline:Date.now()+12000,maxChars:2950,signal});
    const visible=pages.filter(p=>p.text.trim());
    return {text:visible.map(p=>"["+p.page+"] "+p.text.trim()).join("\n"),
      source:{pages:visible.map(p=>p.page),total:document.numPages,reachedLimit}};
  } finally {
    signal.removeEventListener("abort",stop);
    if (!signal.aborted) stop();
  }
}

export function WorkstationReviewProvider({children}:{children:ReactNode}) {
  const assistant=useAssistantBroker();
  return <ReviewTools.Provider value={{reader,extract,...(assistant?.available && {host:assistant.setDialogHost,
    draft:(message:string,reviewDraft:NonNullable<import("./assistant-context.tsx").AssistantRequest["reviewDraft"]>)=>assistant.ask({scope:"general",send:false,message,reviewDraft})})}}>{children}</ReviewTools.Provider>;
}
