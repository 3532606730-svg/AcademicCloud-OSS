import { useEffect, useMemo, useRef, useState } from "react";
import { desktopHost,desktopLocalPdf,type DeviceCoreBridge } from "./desktop-host.ts";
import { requestDeviceOriginal, watchDeviceOriginal, type OpenedDeviceOriginal } from "./device-original-access.ts";
import { PdfReader } from "./pdf-reader.tsx";
import { useAssistantBroker } from "./assistant-context.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import type { AcademicCloudApi } from "./api.ts";
import { CitationDialog } from "./deferred-dialog.tsx";
import {validResearchId} from "./workstation-routes.ts";

type Originals=NonNullable<NonNullable<ReturnType<typeof desktopHost>>["originals"]>;

export function DeviceOriginalReader({device,originals,sourceKey,initialPage,zh,close,v1Api,api,onRead}:{
  api: Pick<AcademicCloudApi,"generateLibraryCitation"|"workspace">;
  onRead:(target:{resourceId:string;sourceId:string;artifactVersionId:string;readerPage:number})=>boolean;
  device:DeviceCoreBridge;originals:Originals;sourceKey:string;initialPage:number;zh:boolean;close():void;v1Api?:V1WorkstationApi;
}) {
  const dialog=useModalDialog(close),[opened,setOpened]=useState<OpenedDeviceOriginal|null>(null),[unavailable,setUnavailable]=useState(false);
  const [page,setPage]=useState(initialPage),[painted,setPainted]=useState(0),[verified,setVerified]=useState(""),[selection,setSelection]=useState("");
  const reader=useRef<HTMLDivElement>(null),generation=useRef(0);
  const assistant=useAssistantBroker();
  const [cite,setCite]=useState<HTMLElement|null>(null);
  const [handoff,setHandoff]=useState<"idle"|"checking"|"failed">("idle");
  const pending=useRef<AbortController|null>(null);
  const revoke=useRef<()=>void>(()=>{});
  const retry=useRef<(()=>void)|null>(null);
  const navigate=useRef(onRead);
  navigate.current=onRead;
  const pdf=useMemo(()=>opened ? desktopLocalPdf(opened.original,originals) : undefined,[opened,originals]);
  useEffect(()=>{
    let live=true,handle:string|undefined,stopWatching:(()=>void)|undefined;
    const release=()=>{if (handle) void originals.release(handle);handle=undefined;};
    const remove=()=>{
      pending.current?.abort();stopWatching?.();release();generation.current++;
      setOpened(null);setCite(null);setSelection("");setVerified("");setPainted(0);setHandoff("idle");
      retry.current=open;
      setUnavailable(true);
    };
    revoke.current=remove;
    function open() {
      retry.current=null;
      setUnavailable(false);
      void requestDeviceOriginal<OpenedDeviceOriginal>(device,"open",{key:sourceKey}).then(v=>{
        if(!v){if(live) remove();return;}
        if (!live) {void originals.release(v.original.handle);return;}
        handle=v.original.handle;stopWatching=watchDeviceOriginal(device,handle,remove,Boolean(v.source.libraryId));setOpened(v);
      }).catch(()=>{if(live)remove();});
    }
    open();
    return ()=>{live=false;retry.current=null;pending.current?.abort();generation.current++;stopWatching?.();release();};
  },[sourceKey,device,originals]);
  useEffect(()=>{
    const collect=()=>{
      const s=window.getSelection();
      const anchor=s?.anchorNode;
      const layer=(anchor instanceof Element ? anchor : anchor?.parentElement)?.closest(".textLayer");
      const text=layer && reader.current?.contains(layer) && layer.contains(s?.focusNode ?? null) ? s?.toString().trim() ?? "" : "";
      setSelection(text.length<=4000 ? text : "");setVerified("");generation.current++;
    };
    document.addEventListener("selectionchange",collect);
    return ()=>document.removeEventListener("selectionchange",collect);
  },[]);
  const currentSelection = !!opened && !!selection && page === painted && assistant?.context.selection === selection
    && assistant.context.page === page && assistant.context.deviceOcrHandle === opened.original.handle;
  const canRead=api.workspace && opened && [opened.source.libraryId,opened.source.resourceId,
    opened.source.sourceId,opened.source.artifactVersionId].every(validResearchId);
  function unpaint() {
    pending.current?.abort();
    setHandoff("idle");
    setPainted(0);
  }
  async function readInWorkspace() {
    if (!canRead || !api.workspace || !opened || page!==painted || handoff==="checking") return;
    const {resourceId,sourceId,libraryId,artifactVersionId}=opened.source;
    if (!artifactVersionId) return;
    const controller=new AbortController();
    pending.current=controller;
    setHandoff("checking");
    const result=await api.workspace.resource(resourceId,controller.signal).catch(()=>null);
    if (controller.signal.aborted) return;
    // Workspace metadata is not proof that this open PDF is still authorized.
    const check=await requestDeviceOriginal<{current:boolean}>(device,"check",{handle:opened.original.handle}).catch(()=>null);
    if (controller.signal.aborted) return;
    pending.current=null;
    if (!check?.current) {revoke.current();return;}
    const current=result?.resource;
    if (current?.mediaType!=="application/pdf" || current.libraryId!==libraryId || current.resourceId!==resourceId ||
        current.sourceId!==sourceId || current.artifactVersionId!==artifactVersionId) {
      setHandoff("failed");return;
    }
    setHandoff("idle");
    if (navigate.current({resourceId,sourceId,artifactVersionId,readerPage:page})) close();
  }
  async function verify(ask = false) {
    if(!opened || !selection || page!==painted) return;
    const g=++generation.current;
    const result=await requestDeviceOriginal<OpenedDeviceOriginal["source"] & {selection:string;physicalPage:number}>(device,"page",{handle:opened.original.handle,physicalPage:page,selection}).catch(()=>null);
    if (g!==generation.current) return;
    const matches = !!result?.selection && result.physicalPage === page
      && result.resourceId === opened.source.resourceId && result.sourceId === opened.source.sourceId
      && result.libraryId === opened.source.libraryId;
    if (ask && matches && currentSelection) assistant?.ask({scope:"selection",send:false});
    setVerified(matches ? (zh?"已与本机第 "+page+" 页正文核对。":"Verified against device page "+page+"."):
      (zh?"暂时无法核对选区。请检查原页文字，或稍后重试。":"Could not verify the selection. Check the original page or try again shortly."));
  }
  return <dialog ref={dialog} aria-label={zh?"本机原件":"Device original"} className="device-original-dialog" data-assistant={assistant?.presentation ?? "closed"}>
    <header><h2 title={opened?.title}>{opened?.title ?? (zh?"本机原件":"Device original")}</h2>
      {opened?.source.libraryId && api.generateLibraryCitation && <button type="button" className="button button--quiet"
        onClick={event=>setCite(event.currentTarget)}>{zh?"引用":"Cite"}</button>}
      <button className="button button--quiet" type="button" onClick={close}>{zh?"关闭":"Close"}</button></header>
    {opened && pdf ? <><div ref={reader} role="region" aria-label={zh?"原件阅读区":"Original reading area"} tabIndex={-1} data-assistant-return="" className="device-original-dialog__reader"><PdfReader inModal url={sourceKey} title={opened.title} localFile={pdf} deviceOcrHandle={opened.original.handle}
      contextIdentity={opened.source} {...(v1Api && {v1Api})} page={page} onPageChange={p=>{generation.current++;setSelection("");setVerified("");unpaint();setPage(p);}} onPageUnavailable={unpaint} onPageRendered={setPainted}/></div>
      <footer>
      {canRead && <button className="button button--quiet" type="button" disabled={painted!==page || page<1 || !Number.isSafeInteger(page) || page>1_000_000 || handoff==="checking"}
        onClick={()=>void readInWorkspace()}>{handoff==="checking" ? (zh?"正在核对版本…":"Checking edition…") : (zh?"进入阅读工作区":"Open in reading workspace")}</button>}
      {handoff==="failed" && <span role="status">{zh?"暂时无法核对工作区中的同一版本，可继续阅读本机原件。":"Could not verify this edition in the workspace. You can keep reading the device original."}</span>}
      <button className="button button--quiet" type="button" disabled={!selection || painted!==page} onMouseDown={e=>e.preventDefault()} onClick={()=>void verify()}>{zh?"核对选区":"Verify selection"}</button>
      {assistant?.available && <button className="button button--quiet" type="button" disabled={!currentSelection}
        onMouseDown={e=>e.preventDefault()} onClick={()=>void verify(true)}>{zh?"向助手询问此选段":"Ask about this selection"}</button>}
      {verified && <span role="status">{verified}</span>}</footer></> :
      <p><span role="status">{unavailable ? (zh?"暂时无法打开本机原件。":"Could not open the device original."):(zh?"正在核验本机原件…":"Checking the device original…")}</span>
        {unavailable && <button type="button" className="button button--quiet" onClick={()=>retry.current?.()}>{zh?"重试":"Retry"}</button>}</p>}
    <div ref={assistant?.setDialogHost} />
    {cite && opened?.source.libraryId && <CitationDialog api={api} returnFocus={cite} onClose={()=>setCite(null)}
      resource={{...opened.source,libraryId:opened.source.libraryId,title:opened.title}} />}
  </dialog>;
}
