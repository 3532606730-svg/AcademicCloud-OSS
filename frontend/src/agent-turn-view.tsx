import { isInvestigationSummary, type InvestigationSummary } from "../../backend/src/research-agent/contracts.ts";
import { ERROR_MESSAGES } from "./i18n.ts";
import { TOOL_LABELS } from "./agent-tool-labels.ts";
import type { AgentRunView, AgentSessionState } from "./agent-session.ts";
import { useLanguage } from "./i18n-react.tsx";
import { AnswerMarkdown } from "./answer-markdown.tsx";
import { manuscriptProposalFailure } from "./agent-failure.tsx";
import "./agent-turn-view.css";

/**
 * One session run, as the dock will show it: the settled answer, the ADR-072 draft while a step is still being written, the tool trace from
 * the run's own events, and the actions Core allows in this state. It renders private run state and owns no request: cancel and resume are
 * the caller's, so this stays usable from any entrance.
 */
export function AgentTurnView({ state, inlineTrace = true, busy = false, deviceOcr, onCancel, onPause, onResume }:  { state: Pick<AgentSessionState, "run" | "output" | "draft" | "reasoningActive" | "writingActive" | "events">; inlineTrace?: boolean;
  deviceOcr?: { counts?: { saved:number; total:number } } | null | undefined;
  busy?: boolean; onPause?: ((run: AgentRunView) => void) | undefined;
  onCancel?: ((run: AgentRunView) => void) | undefined; onResume?: ((run: AgentRunView) => void) | undefined }) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const { run, output, draft } = state;
  if (!run) return null;
  const running = run.status === "running";
  const modelQueued = running && run.modelQueued === true;
  const modelRetry = running ? run.modelRetry : undefined;
  const resumable = run.status === "paused" || run.status === "waiting_approval" || run.status === "waiting_client";
  // Draft text is not output yet: it is the step being written, shown after the settled answer and withdrawable.
  const shownDraft = running && !modelQueued && !modelRetry ? draft : "";
  const events = state.events.filter(event => event.runId === run.runId);
  const progress = running && !shownDraft && !run.pauseRequested
    ? latestResearchActivity(events, text) : null;
  const status = deviceOcr ? deviceOcr.counts
    ? text(`本机识别中，本次已保存 ${deviceOcr.counts.saved}/${deviceOcr.counts.total} 页`,
      `On-device OCR · ${deviceOcr.counts.saved}/${deviceOcr.counts.total} ${deviceOcr.counts.total===1 ? "page" : "pages"} saved this time`)
    : text("正在核对本机识别任务…", "Checking the on-device OCR task…")
    : run.status === "completed" ? text("已完成", "Completed") : run.status === "partial" ? text("部分完成", "Partly completed")
    : run.status === "failed" ? text("未完成", "Did not complete") : run.status === "cancelled" ? text("已停止", "Stopped")
    : run.status === "expired" ? text("已超时", "Expired") : run.status === "waiting_approval" ? text("等待你的确认", "Waiting for your approval")
    : run.status === "paused" ? text("已暂停", "Paused") : run.status === "waiting_client" ? text("等待此设备", "Waiting for this device")
    : run.status === "queued" ? text("已排队", "Queued")
    : run.pauseRequested ? text("当前步骤结束后暂停", "Pausing after this step")
    : modelQueued ? text("正在排队，等待模型可用", "Queued · Waiting for the model")
    : modelRetry ? modelRetry === "busy" ? text("模型服务繁忙，稍候自动重试", "The model service is busy. Trying again shortly.")
      : text("暂时连不上模型服务，正在重试", "Could not reach the model service. Trying again.")
    : shownDraft || (running && state.writingActive) ? text("正在撰写", "Writing")
    : running && state.reasoningActive ? <span>{progress && <>{progress} · </>}<span>{text("模型正在思考", "Model is thinking")}</span></span>
    : running ? progress ?? text("进行中", "In progress") : text("状态待确认", "Status unavailable");
  return <section className="agent-turn" aria-label={text("本次回答", "This answer")} data-status={run.status}>
    <p className="agent-turn-status" role="status">{status}</p>
    {output && <div className="agent-turn-output"><AnswerMarkdown text={output} /></div>}
    {shownDraft && <div className="agent-turn-draft" dir="auto" role="status" aria-label={text("正在写入的内容", "Text being written")}>
      <AnswerMarkdown text={shownDraft} streaming /><span className="agent-turn-caret" aria-hidden="true">▍</span></div>}
    {inlineTrace && <AgentToolTrace events={events} />}
    <div className="agent-turn-actions">
      {running && !run.transient && onPause && <button type="button" disabled={busy || run.pauseRequested} onClick={() => onPause(run)}>
        {run.pauseRequested ? text("正在暂停…", "Pausing…") : text("暂停", "Pause")}</button>}
      {resumable && onResume && <button type="button" disabled={busy} onClick={() => onResume(run)}>{text("继续", "Continue")}</button>}
      {(running || resumable || run.status === "queued") && onCancel && <button type="button" disabled={busy} onClick={() => onCancel(run)}>{text("停止", "Stop")}</button>}
    </div>
  </section>;
}

const FAILURE_LABELS: Record<string, [string, string]> = {
  invalid_input: ["所需信息有误", "Invalid details"],
  unauthenticated: ["需要重新登录", "Sign in again"],
  not_found_or_forbidden: ["无法访问资料", "Source unavailable"],
  source_changed: ["资料已变更", "Source changed"],
  context_conflict: ["所选范围已变更", "Selection changed"],
  context_unavailable: ["所选资料已不可用", "Selection unavailable"],
  ambiguous_reference: ["无法确定所指资料", "Ambiguous reference"],
  capability_unavailable: ["此功能暂不可用", "Feature unavailable"],
  server_upgrade_required: [ERROR_MESSAGES["zh-CN"].server_upgrade_required, ERROR_MESSAGES.en.server_upgrade_required],
  tool_not_allowed: ["当前范围不允许这项操作", "Outside the allowed scope"],
  approval_required: ["需要确认", "Approval required"],
  approval_expired: ["确认已过期", "Approval expired"],
  approval_mismatch: ["操作与确认内容不符", "Approval does not match"],
  version_conflict: ["版本已变更", "Version changed"],
  idempotency_conflict: ["与先前的操作不符", "Conflicts with an earlier action"],
  budget_exhausted: ["已达用量上限", "Usage limit reached"],
  cancelled: ["已停止", "Stopped"],
  timeout: ["超时", "Timed out"],
  egress_denied: ["系统已拦截本次模型请求", "Model request blocked"],
  provider_failure: ["模型服务未完成请求", "Model request failed"],
  invalid_provider_output: ["无法读取模型回复", "Unreadable model reply"],
  lease_lost: ["操作中断", "Interrupted"],
  outcome_unknown: ["结果尚未确认", "Outcome unconfirmed"],
};

interface SummarizedToolItem {
  key: string;
  sequence: number;
  investigation: InvestigationSummary | null;
  toolName: string;
  state: "started" | "completed" | "failed";
  code: string;
  hasReceipt: boolean;
}

function outcomeDetail(item:SummarizedToolItem,text:(cn:string,en:string)=>string) {
  if (item.state !== "completed") return null;
  if (item.toolName === "investigate_sources") {
    if (!item.investigation) return text("查阅已结束", "Source check ended");
    const {total,reported,mode} = item.investigation;
    if (total === 1) return reported ? text("已形成查阅报告", "Report ready") : text("未形成查阅报告", "No report ready");
    const how = mode === "serial" ? text("依次查阅", "Checked in sequence")
      : mode === "parallel" ? text("并行查阅", "Checked in parallel") : "";
    const result = reported ? text(`${total} 项中有 ${reported} 项形成报告`, `${reported} of ${total} reports ready`)
      : text(`${total} 项均未形成报告`, "No reports ready");
    return how ? how + " · " + result : result;
  }
  if (item.toolName === "start_library_cataloguing") return text("已收到编目请求回执", "Cataloguing request acknowledged");
  if (item.toolName === "start_library_ocr") return text("已收到文字识别请求回执", "OCR request acknowledged");
  if (item.toolName === "search_indexed_passages" && item.code === "partial_coverage")
    return text("仅检索了部分资料，仍有文献或页面未覆盖", "Only some documents or pages could be searched");
  if (item.toolName === "format_scholarly_citation" && item.code === "offline_partial_citation")
    return text("已按离线题录生成引文，信息不完整，请联网核对", "Citation from an incomplete offline record. Verify online.");
  if (item.toolName === "format_scholarly_citation" && item.code === "offline_citation")
    return text("已按离线题录生成引文，定稿前请联网核对", "Citation from an offline record. Verify online before publication.");
  if (item.toolName === "format_scholarly_citation" && item.code === "partial_citation")
    return text("已生成引文，题录信息不完整", "Citation formatted with incomplete metadata");
  if (item.toolName === "read_document_page_mappings" && item.code === "page_unmapped")
    return text("此页没有已保存的印刷页码", "No printed page number saved for this page");
  if (["read_indexed_pages","read_current_page","read_current_selection"].includes(item.toolName))
    return item.hasReceipt ? text("已读取原文", "Source text read") : text("已检查页面，未确认原文", "Page checked, source text unconfirmed");
  return null;
}

function activityFailure(item:SummarizedToolItem,text:(cn:string,en:string)=>string) {
  const proposal = manuscriptProposalFailure(item);
  if (proposal) return text(...proposal);
  if (item.toolName==="propose_manuscript_patch" && item.code==="unauthenticated")
    return text("无法核实文稿署名，请联网重新登录后重试", "Could not verify the manuscript author. Reconnect and sign in again.");
  if (item.toolName === "format_scholarly_citation" && item.code === "capability_unavailable")
    return text("未能从资料库生成引文，请核对题录及页码", "Could not generate a Library citation. Check the catalogue record and page number.");
  if (item.toolName==="propose_evidence_card" && item.code==="context_unavailable")
    return text("证据卡所需信息尚未核实", "Evidence card details could not be verified");
  if (item.toolName==="read_document_page_mappings" && item.code==="context_unavailable")
    return text("需先读取此页，页码尚未核实", "Read the page first. Its printed number is unverified");
  if (item.toolName==="discover_uncatalogued_library_pdfs" && item.code==="context_unavailable")
    return text("暂时无法读取未编目清单", "Could not read the uncatalogued list");
  if (item.toolName==="read_indexed_pages" && item.code==="context_unavailable")
    return text("暂时无法读取指定页面", "Could not read the requested page");
  if (item.toolName==="search_indexed_passages" && item.code==="context_unavailable")
    return text("暂时无法检索这些资料的全文", "Full-text search is unavailable for these sources");
  return Object.hasOwn(FAILURE_LABELS,item.code) ? text(...FAILURE_LABELS[item.code]!) : text("未完成", "Did not complete");
}

function summarizeToolEvents(events: AgentSessionState["events"]): SummarizedToolItem[] {
  const items = new Map<string | number, SummarizedToolItem>();
  for (const event of events) {
    if (event.type !== "tool_state" || !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) continue;
    const payload = event.payload as { toolCallId?: string; toolName?: string; state?: string; code?:string; receiptIds?:unknown; investigation?:unknown };
    const toolName = typeof payload.toolName === "string" ? payload.toolName : "";
    const state = payload.state;
    if (!toolName || toolName === "load_research_tools" || (state !== "started" && state !== "completed" && state !== "failed")) continue;
    const code = typeof payload.code === "string" ? payload.code : "";
    const hasReceipt = Array.isArray(payload.receiptIds) && payload.receiptIds.some(id => typeof id === "string" && !!id.trim());
    const callId = typeof payload.toolCallId === "string" && payload.toolCallId ? payload.toolCallId : null;
    const investigation = toolName === "investigate_sources" && isInvestigationSummary(payload.investigation)
      ? payload.investigation : null;
    // Map updates keep the log in first-call order, even when the parent finishes last.
    items.set(callId ?? event.sequence, { key: callId ? "call:" + callId : String(event.sequence),
      sequence: event.sequence, toolName, state, code, hasReceipt, investigation });
  }
  return [...items.values()];
}

// One transient status, derived from the same ledger as the collapsed log. Never infer
// a hit, a completed change or a next step from an intent or a started call.
function latestResearchActivity(events: AgentSessionState["events"], text:(cn:string,en:string)=>string) {
  const epoch = events.at(-1)?.leaseEpoch;
  const trace = summarizeToolEvents(events.filter(event => event.leaseEpoch === epoch));
  const group = trace.findLast(item => item.state === "started" && !!item.investigation)?.investigation;
  if (group) return text(`正在分头查 ${group.total} 个问题`, `Checking ${group.total} questions`)
    + (group.reported ? text(` · 已完成 ${group.reported} 个`, ` · ${group.reported} done`) : "");
  const current = trace.findLast(item => item.state === "started")
    ?? trace.reduce<SummarizedToolItem | undefined>((last,item) => !last || item.sequence > last.sequence ? item : last, undefined);
  if (!current || !Object.hasOwn(TOOL_LABELS,current.toolName)) return null;
  const action = text(...TOOL_LABELS[current.toolName]!);
  if (current.state === "failed") {
    const reason = activityFailure(current,text);
    return action + " · " + reason;
  }
  const detail = outcomeDetail(current,text);
  if (detail) return detail;
  const completed = current.state === "completed";
  switch (current.toolName) {
    case "global_hybrid_search":
    case "search_indexed_passages":
    case "search_academic_corpus":
      return completed ? text("已完成一次检索", "Search finished") : text("正在检索资料", "Searching sources");
    case "read_indexed_pages":
    case "read_current_page":
    case "read_current_selection":
      return text("正在读取原文", "Reading source text");
    case "read_manuscript_review_state":
      return completed ? text("已查看批注与修订", "Comments and revisions reviewed") : text("正在查看批注与修订", "Reading comments and revisions");
    case "propose_shared_manuscript_patch":
      return completed ? text("协作稿修改已准备好，等待确认", "Shared manuscript changes ready for approval") : action;
    case "propose_shared_review":
    case "decide_shared_review":
    case "propose_manuscript_patch":
      return completed ? text("已准备好修改建议", "Proposed change prepared") : action;
    case "read_manuscript_content":
      return completed ? text("已读取文稿内容", "Manuscript text read") : text("正在阅读文稿", "Reading the manuscript");
    case "investigate_sources":
      return text("正在查阅资料", "Checking sources");
    default:
      return action + " · " + (completed ? text("已完成","Completed") : text("进行中","In progress"));
  }
}

export function AgentToolTrace({ events, asSteps = false, expandedList = false }: { events: AgentSessionState["events"]; asSteps?: boolean; expandedList?: boolean }) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const trace = summarizeToolEvents(events);
  if (!trace.length) return expandedList ? <p>{text("没有可显示的操作记录。", "No activity available.")}</p> : null;
  const label = asSteps ? text(`执行步骤（${trace.length}）`, `Execution steps (${trace.length})`)
    : text(`操作记录（${trace.length}）`, `Activity log (${trace.length})`);
  const list =     <ol>{trace.map(item => {
      const name = Object.hasOwn(TOOL_LABELS,item.toolName) ? text(...TOOL_LABELS[item.toolName]!) : text("其他操作", "Other activity");
      const state = item.state === "completed" ? outcomeDetail(item,text) ?? text("已完成", "Completed")
        : item.state === "started" ? text("已开始", "Started")
        : activityFailure(item,text);
      const checked = item.toolName === "investigate_sources" && item.state === "completed";
      const marker = checked && (!item.investigation || item.investigation.reported < item.investigation.total)
        ? item.investigation ? "incomplete" : "unknown" : item.state;
      return <li key={item.key} data-state={marker}>{checked ? state : name + " · " + state}</li>;
    })}</ol>;
  if (expandedList) return list;
  return <details key={events[0]?.runId} className="agent-turn-trace agent-activity">
    <summary>{label}</summary>
    {list}
  </details>;
}
