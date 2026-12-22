import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { ConversationContext, RunEvent } from "../../backend/src/research-agent/contracts.ts";
import { AnswerMarkdown, bareUuid } from "./answer-markdown.tsx";
import { isAgentToolName } from "./agent-tool-labels.ts";
import { AgentToolTrace } from "./agent-turn-view.tsx";
import { TERMINAL_AGENT_STATES } from "./agent-session.ts";
import type { AgentSessionApi } from "./agent-session.ts";
import { useLanguage } from "./i18n-react.tsx";

function subscribeVisibility(update:()=>void) {
  document.addEventListener("visibilitychange",update);
  return ()=>document.removeEventListener("visibilitychange",update);
}
const isVisible=()=>!document.hidden;

// Unmount private content and abort pending reads while hidden. Reopening
// requires a fresh authorized read, including after a tab visibility change.
function VisibleContent({children}:{children:ReactNode}) {
  return useSyncExternalStore(subscribeVisibility,isVisible,()=>false) ? children : null;
}

type Lookup = NonNullable<AgentSessionApi["modelReasoning"]>;

/** Only the separate, reauthorized public activity field may be shown automatically. */
type ActivityProps = {
  runId:string; count:number; status:string; lookup:NonNullable<AgentSessionApi["modelActivity"]>; draft:string; answer:string;
};

export function AgentModelActivity(props:ActivityProps) {
  const zh = useLanguage().language === "zh-CN";
  const [open,setOpen] = useState(false);
  if (props.status !== "completed" && props.status !== "history") return <VisibleContent><WorkNotes key={props.runId} {...props} /></VisibleContent>;
  return <details className="agent-turn-trace agent-activity" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{zh ? "工作说明" : "Work notes"}</summary>
    {open && <VisibleContent><WorkNotes key={props.runId} {...props} status="history" /></VisibleContent>}
  </details>;
}

// Match exact protocol tokens, including when adjacent to Chinese prose.
// Keep ordinary call numbers, dates and unfamiliar identifiers in the preview.
const referenceFields = new Set([
  "libraryId", "collectionId", "projectId", "manuscriptId", "objectId",
  "documentId", "sourceId", "proposalId", "toolCallId", "receiptId",
  "runId", "turnId", "conversationId", "approvalId", "toolName", "receiptIds", "operationReceiptId",
]);
// An unlabelled tool can still appear as a call with JSON or no arguments.
const toolInvocation = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\s*\(\s*[){]/iu;
function hasProtocolDetails(text:string) {
  if (bareUuid.test(text) || toolInvocation.test(text)) return true;
  for (const [token] of text.matchAll(/[A-Za-z0-9_]+/g)) {
    if (isAgentToolName(token) || referenceFields.has(token)) return true;
  }
  return false;
}

function WorkNotes({runId,count,status,lookup,draft,answer}:ActivityProps) {
  const {language}=useLanguage();
  const [notes,setNotes]=useState<string[] | null>();
  const [retry,reload]=useState(0);
  const zh=language==="zh-CN";
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    setNotes(undefined);
    void lookup(runId,signal).then(page=>{
      if (signal.aborted) return;
      if (!Array.isArray(page.activity)) throw new Error("invalid_activity");
      setNotes(page.activity.filter(note=>typeof note==="string" && note.trim().length>0));
    }).catch(()=>{ if (!signal.aborted) setNotes(null); });
    return ()=>controller.abort();
  },[runId,count,status,lookup,retry]);
  if (notes === null) return <p role="status">{zh ? "暂时无法读取工作说明。" : "Could not load work notes."}
    <button type="button" onClick={()=>reload(n=>n+1)}>{zh ? "重试" : "Retry"}</button></p>;
  if (!notes) return status==="history" ? <p role="status">{zh ? "正在读取工作说明…" : "Loading work notes…"}</p> : null;
  const shown=notes.filter(note=>!draft.includes(note) && !answer.includes(note));
  if(!shown.length) return status==="history" ? <p role="status">{zh ? "没有可显示的独立工作说明。" : "No separate work notes are available."}</p> : null;
  const earlier = status === "history" ? [] : shown.slice(0, -2);
  const renderNote = (note:string,index:number) => <AnswerMarkdown key={index} text={note} approvedExternalUrls={[]} />;
  return <div className="agent-model-activity" role="group" aria-live="polite" aria-label={zh ? "工作说明" : "Work notes"}>
    {earlier.length > 0 && <details className="agent-turn-trace agent-activity">
      <summary>{zh ? `此前的工作说明（${earlier.length}）` : `Earlier work notes (${earlier.length})`}</summary>
      {earlier.map(renderNote)}
    </details>}
    {shown.slice(earlier.length).map((note,index)=>{
      if (status === "history") return renderNote(note,index);
      const boundary = note.search(/\n\s*\n/u);
      const lead = boundary > 0 ? note.slice(0,boundary) : note;
      const fold = hasProtocolDetails(lead);
      if (!fold && lead.length <= 180 && lead === note) return renderNote(note,index);
      const preview = fold ? null : lead.length > 180 ? Array.from(lead).slice(0,180).join("") + "…" : lead;
      const position = earlier.length + index + 1;
      return <div key={`detail-${position}`}>
        {preview && <AnswerMarkdown text={preview} approvedExternalUrls={[]} />}
        <details className="agent-turn-trace agent-activity">
          <summary>{fold
            ? zh ? `工作说明（${position}）` : `Work note (${position})`
            : zh ? "查看详细说明" : "Show detailed note"}</summary>
          <AnswerMarkdown text={lead === preview ? note.slice(boundary).trimStart() : note} approvedExternalUrls={[]} />
        </details>
      </div>;
    })}
  </div>;
}

/** Fetch only on explicit expansion. Each reopen must recheck current permissions. */
export function HistoricalActivity({ session, conversationId, message }: {
  session: AgentSessionApi; conversationId: string; message: ConversationContext["messages"][number];
}) {
  const zh = useLanguage().language === "zh-CN";
  const [tools, showTools] = useState(false);
  const {runId, turnId} = message;
  if (!runId) return null;
  return <>
    {message.hasModelActivity && session.modelActivity &&
      <AgentModelActivity runId={runId} lookup={session.modelActivity} status="history" count={1} draft="" answer={message.content} />}
    {message.hasToolActivity && <details className="agent-turn-trace" onToggle={e=>showTools(e.currentTarget.open)}>
      <summary>{zh ? "操作记录" : "Activity log"}</summary>
      {tools && <VisibleContent><HistoricalTools key={runId} session={session} conversationId={conversationId} runId={runId} turnId={turnId} /></VisibleContent>}
    </details>}
  </>;
}

function HistoricalTools({session, conversationId, runId, turnId}: {
  session:AgentSessionApi; conversationId:string; runId:string; turnId:string;
}) {
  const zh = useLanguage().language === "zh-CN";
  const [retry, reload] = useState(0);
  const [events, setEvents] = useState<RunEvent[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    setEvents(undefined);
    async function load() {
      const tools: RunEvent[] = [];
      let cursor = 0;
      do {
        const {run, events} = await session.runSnapshot(runId, cursor, signal);
        if (signal.aborted) return;
        if (run.conversationId !== conversationId || run.runId !== runId || run.turnId !== turnId || run.transient ||
            !TERMINAL_AGENT_STATES.has(run.status) || !Number.isSafeInteger(run.lastEventSequence) ||
            !events.length || run.lastEventSequence > 100_000) throw new Error("invalid_history");
        for (const event of events) {
          if (event.runId !== runId || event.turnId !== turnId || event.sequence !== ++cursor || cursor > run.lastEventSequence)
            throw new Error("invalid_history");
          if (event.type === "tool_state") tools.push(event);
        }
        if (cursor === run.lastEventSequence) break;
      } while (!signal.aborted);
      if (!signal.aborted) setEvents(tools);
    }
    void load().catch(() => { if (!signal.aborted) setEvents(null); });
    return () => controller.abort();
  }, [session, conversationId, runId, turnId, retry]);
  if (events === undefined) return <p role="status">{zh ? "正在读取操作记录…" : "Loading activity log…"}</p>;
  if (events === null) return <p role="status">{zh ? "暂时无法读取操作记录。" : "Could not load the activity log."}
    <button type="button" onClick={() => reload(n=>n+1)}>{zh ? "重试" : "Retry"}</button></p>;
  return <AgentToolTrace events={events} expandedList />;
}

export function AgentModelReasoning({ runId, count, lookup }: { runId:string; count?:number; lookup:Lookup }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [open, setOpen] = useState(false);
  return <details className="agent-turn-trace agent-model-reasoning" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{zh ? "模型思考" : "Model reasoning"}{count ? zh ? "（" + count + " 步）" : " (" + count + ")" : ""}</summary>
    {open && <VisibleContent><ReasoningText key={runId} runId={runId} count={count} lookup={lookup} zh={zh} /></VisibleContent>}
  </details>;
}

function ReasoningText({ runId, count, lookup, zh }: { runId:string; count:number | undefined; lookup:Lookup; zh:boolean }) {
  const [steps, setSteps] = useState<{stepId:string; text:string}[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const result = new Map<string,string>();
      let offset: number | null = 0;
      setStatus("loading");
      try {
        do {
          const page = await lookup(runId, offset, controller.signal);
          if (controller.signal.aborted) return;
          for (const step of page.steps) result.set(step.stepId, (result.get(step.stepId) ?? "") + step.text);
          if (page.nextOffset !== null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset)) throw new Error("invalid_cursor");
          offset = page.nextOffset;
        } while (offset !== null);
        setSteps([...result].map(([stepId,text]) => ({stepId,text})));
        setStatus(result.size ? "ready" : "unavailable");
      } catch {
        if (controller.signal.aborted) return;
        setSteps([]);
        setStatus("unavailable");
      }
    }
    void load();
    return () => controller.abort();
  }, [runId, count, lookup]);
  if (status === "loading") return <p role="status">{zh ? "正在读取模型返回的文字…" : "Loading model reasoning…"}</p>;
  if (status === "unavailable") return <p role="status">{zh ? "目前无法读取这次模型思考。" : "This reasoning is currently unavailable."}</p>;
  return <ol>{steps.map((step, index) => <li key={step.stepId}>
    <strong>{zh ? "第 " + (index + 1) + " 步" : "Step " + (index + 1)}</strong><p dir="auto">{step.text}</p>
  </li>)}</ol>;
}
