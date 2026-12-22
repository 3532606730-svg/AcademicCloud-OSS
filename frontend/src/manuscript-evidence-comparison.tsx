import { useEffect, useRef, useState } from "react";
import type { LocalResearchOutcome } from "@academiccloud/compute-contracts/local-research";
import type { EvidenceCardView, ManuscriptsApi } from "./manuscript-api.ts";
import { currentEvidencePages } from "./manuscript-evidence-insertion.ts";
import { desktopHost } from "./desktop-host.ts";
import { ResearchResult } from "./local-research-result.tsx";

export function CompareEvidencePages({api, cards, zh, wholeGroup = false}: {
  api: ManuscriptsApi; cards: EvidenceCardView[]; zh: boolean; wholeGroup?: boolean;
}) {
  const runtime = desktopHost()?.localResearch;
  const [result, setResult] = useState<LocalResearchOutcome | null>(null);
  const [labels, setLabels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const active = useRef<{id:string; controller:AbortController} | null>(null);
  const selection = JSON.stringify(cards.map(card => [card.projectId, card.id, card.revision, card.fileId, card.sourceId, card.physicalPage, card.sourceStatus]));
  useEffect(() => {
    function clear() {
      const request = active.current;
      active.current = null;
      if (request) { request.controller.abort(); void runtime?.cancel(request.id).catch(() => undefined); }
      setResult(null); setLabels([]); setUnavailable(false); setBusy(false);
    }
    clear();
    window.addEventListener("blur",clear); window.addEventListener("online",clear);
    document.addEventListener("visibilitychange",clear);
    return () => { clear(); window.removeEventListener("blur",clear); window.removeEventListener("online",clear); document.removeEventListener("visibilitychange",clear); };
  }, [selection, runtime]);
  useEffect(() => {
    if (!result) return;
    const timeout=window.setTimeout(() => setResult(null),30_000);
    return () => window.clearTimeout(timeout);
  }, [result]);
  if (!runtime || cards.length !== 2) return null;
  async function compare() {
    const first=cards[0];
    if (!runtime || active.current || !first) return;
    const request={id:crypto.randomUUID(), controller:new AbortController()};
    active.current=request; setBusy(true); setResult(null); setUnavailable(false);
    try {
      const read = () => api.getProjectDetail(first.projectId, request.controller.signal);
      const project = await read();
      const checked = currentEvidencePages(project, cards, wholeGroup);
      if (active.current !== request) return;
      const names = checked.map(card => {
        const title = card.sourceTitle || project.sources.find(source => source.id === card.projectSourceId)?.displayTitle || (zh ? "馆藏原件" : "Library original");
        return `${title} · PDF ${card.physicalPage}`;
      });
      const [base,...witnesses]=checked.map(card=>({label:card.id,text:card.originalText}));
      const answer=await runtime.execute(request.id,{operation:"collation",input:{base:base!,witnesses,foldVariants:false,ignorePunctuation:false}});
      currentEvidencePages(await read(), cards, wholeGroup);
      if (active.current===request) { setLabels(names); setResult(answer); }
    } catch { if(active.current===request) setUnavailable(true); }
    finally { if(active.current===request) { active.current=null; setBusy(false); } }
  }
  return <div>
    <button type="button" className="button button--small" disabled={busy} onClick={()=>void compare()}>
      {zh?"对勘两段原引":"Compare quotation text"}</button>
    {unavailable && <p role="status">{zh?"原引已变或来源不可用，请重新选择。":"The quotation changed or its source is unavailable. Select it again."}</p>}
    {result && <><p>{zh ? "底本" : "Base"} · {labels[0]}<br/>{zh ? "校本" : "Witness"} · {labels[1]}</p>
      <ResearchResult answer={result} zh={zh}/></>}
  </div>;
}
