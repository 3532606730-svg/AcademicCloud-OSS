import { useEffect, useRef, useState } from "react";
import type { NamedQuotation, SharedQuotation } from "../../backend/src/contracts/shared-projects.ts";
import { readSelectedQuotation, type SharedProjectsApi } from "./shared-projects-api.ts";
import type { Language } from "./i18n.ts";

export type QuotationSource={api:SharedProjectsApi;selection:NamedQuotation};
type Props={source:QuotationSource;account:string;language:Language;page:number|null;goToPage:(page:number)=>Promise<boolean>};

export function QuotationComparison(props:Props) {
  const [open,setOpen]=useState(true),zh=props.language==="zh-CN";
  return <aside aria-label={zh?"原页与共享引文对照":"Compare PDF and shared quotation"} className="research-quotation-comparison">
    <button type="button" className="button button--small button--quiet" aria-expanded={open} onClick={()=>setOpen(!open)}>
      {zh?"对照共享原引":"Compare shared quotation"}</button>
    {open && <CurrentQuotation key={JSON.stringify([props.account,props.source.selection])} {...props}/>}
  </aside>;
}

function CurrentQuotation({account,source:{api,selection},language,page,goToPage}:Props) {
  const [entry,setEntry]=useState<SharedQuotation|null>(null),[unavailable,setUnavailable]=useState(false);
  const check=useRef<(navigate:boolean)=>void>(()=>{}),navigate=useRef(goToPage);
  navigate.current=goToPage;
  useEffect(()=>{
    let pending:AbortController|null=null,expiry:number|undefined,live=true;
    function hide() {
      pending?.abort();pending=null;clearTimeout(expiry);setEntry(null);setUnavailable(true);
    }
    async function read(navigateAfter:boolean) {
      if(document.hidden || !navigator.onLine){hide();return;}
      if(pending && !navigateAfter)return;
      pending?.abort();
      const request=pending=new AbortController();
      const timeout=window.setTimeout(()=>{if(live && pending===request)hide();},12000);
      try {
        const item=await readSelectedQuotation(api,account,selection,request.signal);
        if(!live || request.signal.aborted || document.hidden || !navigator.onLine)return;
        setEntry(item);setUnavailable(false);
        clearTimeout(expiry);expiry=window.setTimeout(hide,15000);
        if(navigateAfter && !await navigate.current(item.physicalPage) && live && !request.signal.aborted)hide();
      } catch {if(live && !request.signal.aborted)hide();}
      finally {clearTimeout(timeout);if(pending===request)pending=null;}
    }
    check.current=go=>void read(go);
    const refresh=()=>void read(false);
    refresh();
    const timer=window.setInterval(refresh,5000);
    document.addEventListener("visibilitychange",refresh);window.addEventListener("focus",refresh);
    window.addEventListener("offline",hide);window.addEventListener("online",refresh);
    return ()=>{live=false;pending?.abort();check.current=()=>{};clearInterval(timer);clearTimeout(expiry);
      document.removeEventListener("visibilitychange",refresh);window.removeEventListener("focus",refresh);
      window.removeEventListener("offline",hide);window.removeEventListener("online",refresh);};
  },[api,selection,account]);
  const zh=language==="zh-CN";
  if(!entry)return <p role="status">{unavailable?(zh?"当前无法核对这条共享原引。":"This shared quotation is unavailable."):(zh?"正在核对共享权限…":"Checking quotation access…")}</p>;
  return <><blockquote>{entry.quotation}</blockquote>
    <p>{entry.authorLogin} · {zh?`原件物理第 ${entry.physicalPage} 页`:`Physical PDF page ${entry.physicalPage}`}
      {page!==null && page!==entry.physicalPage && <> · {zh?`正在阅读第 ${page} 页`:`Reading page ${page}`}
        {" "}<button type="button" className="button button--small button--quiet" onClick={()=>check.current(true)}>
          {zh?"回到引文原页":"Return to quotation page"}</button></>}</p></>;
}
