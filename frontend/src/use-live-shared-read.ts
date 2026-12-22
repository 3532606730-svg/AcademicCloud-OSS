import { useCallback, useEffect, useRef, useState } from "react";

export function useLiveSharedRead<T>(read:(signal:AbortSignal)=>Promise<T>, source: "online" | "local-core" = "online") {
  const local = source === "local-core";
  const [value,setValue]=useState<T|null>(null);
  const [failed,setFailed]=useState(false);
  const [epoch,setEpoch]=useState(0);
  const reload=useRef<()=>void>(()=>{});
  useEffect(()=>{
    let active=true, request:AbortController|undefined, expiry:number|undefined, next:number|undefined;
    function clear(error:boolean) {
      window.clearTimeout(expiry);
      window.clearTimeout(next);
      request?.abort();
      request=undefined;
      setValue(null);
      setFailed(error);
    }
    function retry() {
      window.clearTimeout(next);
      next=window.setTimeout(load,5000);
    }
    async function load() {
      if (document.hidden || (!local && !navigator.onLine)) {clear(false);return;}
      if (request) return;
      window.clearTimeout(next);
      const mine=request=new AbortController();
      const expire=()=>{if(active){clear(true);retry();}};
      const deadline=window.setTimeout(()=>{if(request===mine)expire();},local ? 15000 : 25000);
      try {
        const result=await read(mine.signal);
        if (active && !mine.signal.aborted && !document.hidden && (local || navigator.onLine)) {
          setValue(result);
          setFailed(false);
          window.clearTimeout(expiry);
          expiry=window.setTimeout(expire,15000);
        }
      } catch {if(active && !mine.signal.aborted){clear(true);retry();}}
      finally {
        window.clearTimeout(deadline);
        if(request===mine){request=undefined;if(active)retry();}
      }
    }
    function revalidate(event: Event) {
      if (!local && event.type === "offline") { clear(false); return; }
      if (local) clear(false);
      void load();
    }
    // Refresh the same grant without unmounting an editor or extending its expiry.
    reload.current=()=>{
      request?.abort();
      request=undefined;
      void load();
    };
    clear(false);
    void load();
    window.addEventListener("offline",revalidate);
    window.addEventListener("online",revalidate);
    window.addEventListener("focus",revalidate);
    document.addEventListener("visibilitychange",revalidate);
    return ()=>{
      active=false;
      reload.current=()=>{};
      request?.abort();
      window.clearTimeout(expiry);
      window.clearTimeout(next);
      window.removeEventListener("offline",revalidate);
      window.removeEventListener("online",revalidate);
      window.removeEventListener("focus",revalidate);
      document.removeEventListener("visibilitychange",revalidate);
    };
  },[read,epoch,local]);
  return {value,failed,refresh:useCallback(()=>setEpoch(n=>n+1),[]),revalidate:useCallback(()=>reload.current(),[])};
}
