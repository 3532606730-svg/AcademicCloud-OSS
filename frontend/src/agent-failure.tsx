import { ERROR_MESSAGES } from "./i18n.ts";
import { TERMINAL_AGENT_STATES, type AgentRunView } from "./agent-session.ts";
import type { RunFailureDetail, lastToolFailure } from "../../backend/src/research-agent/contracts.ts";

export const FAILURE: Record<string, [string, string]> = {
  attachment_resource_unavailable: ["当前可用内存或存储空间不足，附件未发出。请关闭闲置程序或释放空间后重试。", "Not enough memory or storage. Free space or close unused apps and retry."],
  attachment_part_unconfirmed: ["附件有部分未传到，尚未提交给模型。请检查连接和工作站版本，重新发送。", "The file transfer is incomplete. Check your connection and workstation version, then resend."],
  attachment_too_large: ["附件超过服务端接收上限，请分批发送。", "The server rejected the file size. Split it into smaller files."],
  attachment_invalid: ["未能提交附件。请核对文件格式、内容和对话范围，或更新工作站。", "Attachment rejected. Check the format, contents and scope, or update the workstation."],
  attachment_tools: ["读取附件需要支持工具调用的模型，请在「范围与模型」中切换。", "Choose a model with tool support under Scope & model to read files."],
  egress_denied: ["这一步未通过发送前检查，系统已拦截本次模型请求。请核对本轮资料和已完成的操作。", "The local check blocked this model request. Review the sources and any actions already completed."],
  tool_not_allowed: ["此操作在当前资料范围内不可用。", "This action is unavailable within the selected scope."],
  not_found_or_forbidden: ["当前账户无法访问这份资料。", "This account cannot access the requested source."],
  approval_required: ["请在模型设置里确认该连接的使用许可。", "Confirm usage for this connection in model settings."],
  device_model_budget_required: ["这个模型还没有得到你的允许。请在「设置 › AI 与模型」里点「允许」，再继续。", "You have not allowed this model yet. Choose Allow under Settings › AI & Models, then continue."],
  device_core_unavailable: ["本机研究引擎暂时未就绪，请稍候片刻重试或重启应用。", "The local research engine is temporarily unavailable. Retry shortly or restart the app."],
  device_upgrade_in_progress: [ERROR_MESSAGES["zh-CN"].device_upgrade_in_progress, ERROR_MESSAGES.en.device_upgrade_in_progress],
  device_upgrade_backup_failed: [ERROR_MESSAGES["zh-CN"].device_upgrade_backup_failed, ERROR_MESSAGES.en.device_upgrade_backup_failed],
  device_upgrade_space: [ERROR_MESSAGES["zh-CN"].device_upgrade_space, ERROR_MESSAGES.en.device_upgrade_space],
  device_upgrade_temp_space: [ERROR_MESSAGES["zh-CN"].device_upgrade_temp_space, ERROR_MESSAGES.en.device_upgrade_temp_space],
  device_core_busy: ["本机研究引擎正在处理上一项请求，请稍候再试。", "The local research engine is busy with another request. Try again shortly."],
  device_operation_unavailable: ["当前桌面版本不支持此操作，请检查更新或模型设置。", "This operation is unavailable in the desktop runtime. Check updates or model settings."],
  not_authenticated: ["登录状态已过期，请重新登录后再试。", "Your session expired. Sign in again and retry."],
  not_authorized: ["当前账户会话未授权，请重新登录后再试。", "This account session is not authorized. Sign in again and retry."],
  decision_check_unavailable: ["暂时无法核对这项操作。请检查连接，确认待处理的内容后重试。", "Could not verify this action. Check your connection and review the pending change before retrying."],
  capability_unavailable: ["这个模型或思考档位现在用不了。可以换一个档位，或在模型设置里检查连接。", "This model or thinking level can't run right now. Try another level or check the connection in model settings."],
  server_upgrade_required: [ERROR_MESSAGES["zh-CN"].server_upgrade_required, ERROR_MESSAGES.en.server_upgrade_required],
  budget_exhausted: ["本轮达到步数上限或可用预算不足。请检查模型预算，或缩小研究范围。", "This run reached its step limit or had insufficient budget. Check the model budget or narrow the question."],
  output_limit: ["回答达到输出上限。可以缩小问题范围后重试。", "The answer reached its output limit. Try asking a narrower question."],
  no_progress: ["重复尝试后仍无进展，本轮已停止。可以换个问法或缩小资料范围后重试。", "This run stopped after repeated attempts made no progress. Try rephrasing your question or narrowing the source selection."],
  timeout: ["这次请求超时，本轮已停止。", "The request timed out and this run stopped."],
  outcome_unknown: ["与模型的连接中断了，这一步结果未知。可以重试。", "The connection to the model dropped. Try again."],
  invalid_provider_output: ["模型返回了无法读取的内容。可以重试。", "The model returned something that couldn't be read. Try again."],
  lease_lost: ["这次运行被打断了。可以重试。", "This run was interrupted. Try again."],
  cancelled: ["已停止", "Stopped"],
  no_evidence: ["此范围没有可用原文。", "No source text is available in this scope."],
  source_changed: ["未能确认资料与上次读取时一致，请重新查询。", "Could not confirm the sources still match the earlier read. Run the query again."],
  original_not_cached: ["本机没有可用的当前版本原件。请在工作站缓存原件后重新提议。", "The current original is not cached. Save it on this device and request OCR again."],
  approval_mismatch: ["执行设备或批准记录已变化。请在当前客户端重新提议。", "The device or approval changed. Request OCR again from this app."],
  approval_unavailable: ["未能确认本机识别状态。请检查连接并重试。", "Device OCR status could not be confirmed. Check the connection and try again."],
  language_unavailable: ["本机未安装选定的识别语言。", "The selected OCR language is not installed on this device."],
  engine_unavailable: ["本机 OCR 引擎暂不可用。", "The device OCR engine is unavailable."],
  context_unavailable: ["所选范围暂不可用。请核对原文并重新选择范围。", "The selected scope is unavailable. Check the source and select the scope again."],
  context_conflict: ["工作区在提问过程中发生了变化，请重试。", "The workspace changed while asking. Try again."],
  invalid_input: ["无法处理本轮输入或资料，请核对选取的内容。", "This input or source could not be processed. Check the selected material."],
  provider_failure: ["模型服务这次没有完成请求。可以重试；如果反复出现，请检查模型设置和网络。", "The model service didn't complete this request. Try again; if it keeps happening, check model settings and the network."],
  connection_cancelled: ["已停止", "Stopped"],
  conversation_open_failed: ["暂时无法打开所选会话。请稍后重试。", "Could not open the selected conversation. Try again."],
  conversation_create_failed: ["暂时无法打开新会话。请检查连接后重试。", "Could not open a new conversation. Check your connection and try again."],
};

const stages: Partial<Record<RunFailureDetail["stage"], [string,string]>> = {
  model_auth: ["模型服务拒绝了当前密钥。请在模型连接中更新密钥。", "The model service rejected the saved key. Update it in model settings."],
  model_billing: ["模型账户余额或可用额度不足。请核对余额或切换模型。", "The model account has insufficient credit or quota. Check the balance or switch models."],
  model_rate_limit: ["模型服务暂时限制了请求频率。请稍后重试。", "The model service is limiting requests. Try again shortly."],
  model_request: ["模型服务拒绝了当前请求。请核对模型名称或切换思考档位。", "The model service declined the request. Check the model name or change the thinking level."],
  model_upstream: ["模型服务暂时不可用。请稍后重试。", "The model service is temporarily unavailable. Try again shortly."],
  model_output: FAILURE.invalid_provider_output!,
  network: ["与模型服务的连接中断。请检查连接后重试。", "The connection to the model service dropped. Check the connection and try again."],
  timeout: ["本轮请求超时。", "This run timed out."],
  budget: FAILURE.budget_exhausted!,
  tool_execution: ["这一步未能完成。请核对所选资料后重试。", "This step could not finish. Check the selected sources and try again."],
};

export function manuscriptProposalFailure(item: ReturnType<typeof lastToolFailure>): [string, string] | null {
  if (item?.code !== "invalid_input" || !["propose_manuscript_patch", "propose_shared_manuscript_patch"].includes(item.toolName)) return null;
  return ["这次文稿修改未通过检查，未提交。请核对修改位置和内容。",
    "This manuscript change failed validation and was not submitted. Check the location and content of the edit."];
}

export function catalogueReadFailure(code: string | null, last: ReturnType<typeof lastToolFailure>, zh: boolean) {
  if (last?.toolName !== "discover_uncatalogued_library_pdfs" || last.code !== "context_unavailable" ||
      (code !== "source_changed" && code !== "context_unavailable")) return null;
  return zh ? "未能核对完整的未编目清单。请检查与资料库的连接，再问一次。"
    : "Could not verify the full list of uncatalogued PDFs. Check the Library connection and ask again.";
}

export function describeRunFailureDetail(detail: RunFailureDetail, zh: boolean, paused = false, lastFailure: ReturnType<typeof lastToolFailure> = null) {
  const code = detail.diagnosticCode;
  const catalogue = catalogueReadFailure(code, lastFailure, zh);
  if (catalogue) return catalogue;
  if (code === "registry_retired") return zh
    ? "更新后，旧版任务已停止，历史记录已保留。请先核对已完成的操作，再发起新任务。"
    : "This task stopped after an update. Its history is saved. Check completed actions before starting a new task.";
  if (paused && code==="decision_check_unavailable") return zh
    ? "暂时无法复核已确认的操作。请检查连接后继续。"
    : "Could not recheck the approved action. Check your connection before continuing.";
  if (!detail.stepId && !detail.httpStatus && (code==="capability_unavailable" || code==="invalid_input")) {
    const proposal = manuscriptProposalFailure(lastFailure);
    if (proposal) return proposal[zh ? 0 : 1];
    if (code==="capability_unavailable") return zh ? "这一步暂时无法继续。请查看操作记录。" : "This step is unavailable. Review the activity log.";
  }
  if (!detail.stepId && code==="outcome_unknown") return zh
    ? "尚未确认操作结果。请先核对最新记录，避免重复提交。"
    : "The result is unconfirmed. Check the latest records before submitting again.";
  if (paused && detail.stage==="model_output")
    return zh ? "无法读取模型回复。" : "The model reply could not be read.";
  if (code === "invalid_input" || code === "egress_denied") return FAILURE[code]![zh ? 0 : 1];
  if (detail.stage === "network" && code === "device_response_interrupted") {
    if (paused) return zh
      ? "本机模型回复时连接中断。请确认本机模型服务仍在运行。"
      : "The local model disconnected while replying. Check that it is still running.";
    return zh
      ? "本机模型开始返回回答后连接中断。请确认本机模型服务仍在运行，再重新发送问题。"
      : "The local model disconnected while replying. Check that it is running and send the question again.";
  }
  if (detail.stage === "network" && code === "provider_redirect_refused") return zh
    ? "模型服务地址已跳转。请在模型连接中填写服务商提供的直连地址。"
    : "The model service redirected the request. Use its direct address in model settings.";
  if (detail.stage === "timeout" && code === "connection_timeout") return zh ? "连接模型服务超时。" : "The connection to the model service timed out.";
  const message = detail.stage === "tool_execution" && Object.hasOwn(FAILURE, code) ? FAILURE[code] : stages[detail.stage];
  return message?.[zh ? 0 : 1] ?? null;
}

export function submittedOperations(run: Pick<AgentRunView, "status" | "completedOperationReceiptIds">, zh: boolean) {
  const count = new Set(run.completedOperationReceiptIds).size;
  if (!count || run.status === "completed" || (run.status !== "paused" && !TERMINAL_AGENT_STATES.has(run.status))) return null;
  return zh ? `本轮已提交 ${count} 项操作。请先核对结果，避免重复提交。`
    : `${count} ${count === 1 ? "action was" : "actions were"} submitted. Check the results before submitting again.`;
}

export function FailureReference({zh,detail,run}: {zh:boolean; detail?:RunFailureDetail | null | undefined; run?:{runId:string;requestId?:string | null} | undefined}) {
  const source = detail ?? run;
  if (!source) return null;
  const request = source.requestId?.slice(0,8);
  const id = source.runId.replace(/^run_/u, "").slice(0,8);
  return <details className="agent-dock-note">
    <summary>{zh ? "诊断信息" : "Diagnostics"}</summary>
    {detail?.httpStatus && <span>HTTP {detail.httpStatus} · </span>}
    {detail && <span>{detail.diagnosticCode} · </span>}
    <bdi>{request ? request + " / " + id : id}</bdi>
  </details>;
}
