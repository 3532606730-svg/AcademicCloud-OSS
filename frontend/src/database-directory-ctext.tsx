import { useEffect, useRef, useState } from "react";
import type { DirectorySearch } from "./database-directory-search.tsx";

export function CtextEdition({urn,search,zh}:{urn:string;search:DirectorySearch;zh:boolean}) {
  const [busy,setBusy] = useState(false);
  const [detail,setDetail] = useState("");
  const [error,setError] = useState("");
  const active = useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function showEdition() {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setBusy(true); setError("");
    try {
      const result = await search({query:urn,databaseKeys:["ctext_catalog"],includeConfiguredSources:false,includePublicWeb:false,maxResultsPerSource:1},request.signal);
      if (request.signal.aborted) return;
      const status = result.sourceStatuses.find(item=>item.key==="ctext_catalog")?.status;
      const record = result.academicDatabaseResults.find(item=>item.matchedSources.some(source=>source.key==="ctext_catalog" && source.nativeId===urn));
      if (status==="ok" && record) {
        setDetail([record.creators.join(", "),record.container || (zh?"馆方未著录版本。":"No edition statement supplied.")].filter(Boolean).join(" · "));
      } else if (status==="rate_limited") {
        setError(zh?"馆方暂时限制请求，请稍后重试。":"The catalogue is limiting requests. Try again later.");
      } else if (status==="auth_required" || status==="auth_failed") {
        setError(zh?"馆方要求授权，请到原站核对。":"CTP requires authorization. Check the record at the provider.");
      } else if (status==="timeout") {
        setError(zh?"CTP 未在时限内响应，请稍后重试。":"CTP timed out. Please try again later.");
      } else {
        setError(zh?"未取得该标识的版本记录。":"Could not retrieve the edition record for this identifier.");
      }
    } catch {
      if (!request.signal.aborted) setError(zh?"未取得版本，请稍后重试。":"Could not retrieve the edition. Try again later.");
    } finally {
      if (!request.signal.aborted) {active.current=null;setBusy(false);}
    }
  }
  return <div>
    {detail ? <span role="status">{detail}</span> :
      <button type="button" className="button button--quiet" disabled={busy} onClick={()=>void showEdition()}>
        {busy ? (zh?"正在查询…":"Loading…") : (zh?"查看版本":"View edition")}
      </button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
