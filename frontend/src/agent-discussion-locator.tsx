import { useEffect, useRef, useState } from "react";
import type { AcademicCloudApi } from "./api.ts";
import type { NamedDiscussion } from "../../backend/src/contracts/shared-projects.ts";

export function DiscussionLocator({account,selection,api,zh,openSource,readingPage,navigationKey}:{readingPage?:number;navigationKey?:string;account:string;selection:NamedDiscussion;api:AcademicCloudApi;zh:boolean;
  openSource:((resource:string,source:string,page:number)=>void)|undefined}) {
  const [failed,setFailed]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>{setFailed(false);return ()=>pending.current?.abort();},[account,selection,api,navigationKey]);
  async function open() {
    pending.current?.abort();
    const stop=pending.current=new AbortController();
    try {
      const locator=await api.manuscripts?.shared?.locate(account,selection,stop.signal);
      if(stop.signal.aborted) return;
      if(!locator || locator.sourceId!==selection.sourceId || locator.physicalPage!==selection.physicalPage) throw Error();
      setFailed(false);openSource?.(locator.resourceId,locator.sourceId,locator.physicalPage);
    } catch {if(!stop.signal.aborted)setFailed(true);}
  }
  return <section aria-label={zh?"共享批注定位":"Selected annotation locator"}>
    <p>{zh?"你可以直接打开原页，也可以让模型选择定位工具。页码由资料库核实。":"Open the original page directly, or ask the model to select the locator. The Library verifies the page number."}</p>
    {readingPage && readingPage!==selection.physicalPage && <p>{zh?`批注在第 ${selection.physicalPage} 页，正在阅读第 ${readingPage} 页。`:`Discussion on page ${selection.physicalPage}. Reading page ${readingPage}.`}</p>}
    {openSource && <button type="button" onClick={()=>void open()}>{zh?"核对并打开讨论原页":"Verify and open the discussion page"}</button>}
    {failed && <p role="status">{zh?"当前无法核实这条批注的原页。":"The annotation’s original page could not be verified."}</p>}
  </section>;
}
