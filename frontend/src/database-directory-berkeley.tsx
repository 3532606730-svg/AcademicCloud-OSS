import { berkeleyFileUrl } from "../../backend/src/directory/berkeley-links.ts";
import type { FederatedSearchResponse } from "./research-sources-api.ts";

type Conditions = FederatedSearchResponse["academicDatabaseResults"][number]["matchedSources"][number]["originalConditions"];
export function BerkeleyOriginals({id,conditions,zh}:{id:string;conditions:Conditions;zh:boolean}) {
  const files=conditions?.files?.filter(file=>berkeleyFileUrl(id,file.url)) ?? [];
  return <div>
    {files.length>0 && <div>
      <span>{zh?"馆方原件":"Library originals"}{(conditions?.fileCount ?? 0)>files.length && (zh ? `（列出 ${files.length}/${conditions?.fileCount} 件）` : ` (showing ${files.length} of ${conditions?.fileCount})`)}</span>
      <ul>{files.map(file=><li key={file.url}><a href={file.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{file.label}</a></li>)}</ul>
    </div>}
    <details><summary>{zh?"查看馆方阅览与使用条件":"Library access and reuse conditions"}</summary>
      <p>{[...(conditions?.viewing ?? []), ...(conditions?.rights ?? [])].join(" · ") || (zh?"请在馆方书目页核对。":"Check the library record.")}</p>
      <a href="https://www.lib.berkeley.edu/about/permissions-policies" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{zh?"伯克利图书馆使用政策":"UC Berkeley Library permissions"}</a>
    </details>
  </div>;
}
