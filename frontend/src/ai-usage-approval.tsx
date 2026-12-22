import { useEffect, useState } from "react";
import type { AiApprovalView, AiGatewayApi, AiProfileView, AiUsageView } from "./ai-gateway-api.ts";
import { isNativeProbeDialect, type AiModelCheckProfile } from "./ai-capability-probes.tsx";
import { useLanguage } from "./i18n-react.tsx";

type Blocked = "draft" | "saving" | "disabled" | "credential" | "vault";

/** The cap is a ceiling against runaway cost, not a length target. Models that think first (DeepSeek, Kimi) spend part of it reasoning,
 * so new approvals start at the 4,096 maximum (Owner, 1 November: 「不是越详细越好吗」). */
export const AI_DEFAULT_OUTPUT_CAP = 4096;

/** Explicit, revocable permission to use the selected model, with the user's own caps. */
export function AiUsageApproval({ api, profile, approval, chatReady, blockedReason, protocolAvailable = true, onApproval }: {
  api: Required<Pick<AiGatewayApi, "approve" | "revokeApproval">>; profile: AiModelCheckProfile; approval: AiApprovalView | undefined;
  chatReady: boolean; blockedReason?: Blocked | undefined; protocolAvailable?: boolean; onApproval: (approval: AiApprovalView) => void;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const native = isNativeProbeDialect(profile.protocol);
  const title = native ? text("研究助手使用许可", "Research Agent usage approval") : text("使用许可", "Usage approval");
  const [maxOutputTokens, setMaxOutputTokens] = useState(String(approval?.maxOutputTokens ?? AI_DEFAULT_OUTPUT_CAP));
  const [dailyRunLimit, setDailyRunLimit] = useState(String(approval?.dailyRunLimit ?? 50));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "status" | "alert"; text: string } | null>(null);
  useEffect(() => {
    setMaxOutputTokens(String(approval?.maxOutputTokens ?? AI_DEFAULT_OUTPUT_CAP)); setDailyRunLimit(String(approval?.dailyRunLimit ?? 50));
  }, [profile.id, approval?.revision]);
  const tokens = Number(maxOutputTokens), limit = Number(dailyRunLimit);
  const validInput = Number.isInteger(tokens) && tokens >= 64 && tokens <= 4096 && Number.isInteger(limit) && limit >= 1 && limit <= 500;
  const active = approval && approval.revokedAt === null;
  const approvalValid = approval?.valid && approval.profileId === profile.id &&
    approval.profileRevision === profile.revision && approval.credentialRevision === profile.credentialRevision;
  const status = !approval ? text("未开启", "Off") : approval.revokedAt ? text("已撤销", "Revoked")
    : approvalValid ? native ? text("已授权", "Granted") : text("已开启", "On")
    : text("需重新确认：配置或密钥已变更", "Confirm again: the profile or key changed");
  const approveLabel = native ? text("同意并保存许可", "Agree and save approval") : text("同意并开启", "Agree and turn on");
  const origin = new URL(profile.baseUrl).origin;
  const fail = (caught: unknown) => {
    const code = caught && typeof caught === "object" && "code" in caught ? caught.code : null;
    setMessage({ kind: "alert", text: code === "concurrent_change" ? text("许可已在其他位置修改，请重新载入设置。", "The approval changed elsewhere. Reload settings.")
      : code === "invalid_state" ? text("需要已启用、云端兼容并已保存密钥的配置。", "The profile must be enabled, cloud compatible and have a saved key.")
      : text("没有保存成功，请重试。", "Not saved. Try again.") });
  };
  const save = async () => {
    if (busy || blockedReason || !protocolAvailable || !validInput) return;
    setBusy(true); setMessage(null);
    try {
      onApproval(await api.approve(profile.id, { revision: profile.revision, credentialRevision: profile.credentialRevision,
        approvalRevision: approval?.revision ?? 0, maxOutputTokens: tokens, dailyRunLimit: limit }));
      setMessage({ kind: "status", text: text("使用许可已保存。", "Usage approval saved.") });
    } catch (caught) { fail(caught); } finally { setBusy(false); }
  };
  const revoke = async () => {
    if (busy || !approval) return;
    setBusy(true); setMessage(null);
    try { onApproval(await api.revokeApproval(profile.id, approval.revision)); setMessage({ kind: "status", text: text("使用许可已撤销。", "Usage approval revoked.") }); }
    catch (caught) { fail(caught); } finally { setBusy(false); }
  };
  return <section className="ai-usage-approval" aria-label={title}>
    <h4>{title}: {status}</h4>
    {native ? <><p>{text(`此许可授权研究助手使用你保存的密钥调用 ${origin} 的模型 ${profile.modelId}。处理请求时，可能发送你的问题、对话上下文及经授权读取的资料。价格未知，可能计费。`,
      `This approval lets the Research Agent call ${origin} (model ${profile.modelId}) using your saved key. A request may send your question, conversation context and material the Agent is authorized to read. Price unknown; charges may apply.`)}</p>
      <p>{text("此连接的对话和工具能力可在「能力诊断」检查。研究助手的对话保存在你的账户中。", "Check this connection's chat and tool support in Capability diagnostics. Research assistant conversations are saved in your account.")}</p>
    </> : <><p>{text(`开启后，你在阅读器中对选中文字使用「翻译」「解释」「概括」时，会把选中的文字发送到 ${origin}（模型 ${profile.modelId}），使用你保存的密钥。「问这份资料」「问资料库」会发送问题和最多 8 段原文（最多 12,000 字）。研究助手的对话保存在你的账户中。用量记录只包含次数和 tokens。服务商可能收费。`,
      `When on, using Translate, Explain or Summarize on selected text in the reader sends that text to ${origin} (model ${profile.modelId}) with your saved key. Ask this document and Ask the Library send your question and up to 8 passages (at most 12,000 characters). Research assistant conversations are saved in your account. Usage records contain run and token counts. Your provider may charge for requests.`)}</p>
      {!chatReady && <p>{text("此连接的对话还未验证，可展开「能力诊断」检查。", "Chat for this connection is unverified. Open Capability diagnostics to check it.")}</p>}
    </>}
    <fieldset className="ai-usage-approval-fields" disabled={busy || !!blockedReason || !protocolAvailable}>
      <label>{text("单次最多输出 tokens", "Max output tokens per run")}<input type="number" min={64} max={4096} step={64} inputMode="numeric" value={maxOutputTokens} onChange={(event) => setMaxOutputTokens(event.target.value)} /></label>
      <label>{text("每天最多次数", "Max runs per day")}<input type="number" min={1} max={500} step={1} inputMode="numeric" value={dailyRunLimit} onChange={(event) => setDailyRunLimit(event.target.value)} /></label>
    </fieldset>
    {!validInput && <p role="alert">{text("输出上限为64–4096，次数上限为1–500。", "Use 64–4096 tokens and 1–500 runs.")}</p>}
    <div className="ai-settings-actions">
      <button type="button" className="button button--primary" disabled={busy || !!blockedReason || !protocolAvailable || !validInput} onClick={() => void save()}>{approvalValid && active ? text("更新许可", "Update approval") : approveLabel}</button>
      {active && <button type="button" className="button button--quiet" disabled={busy} onClick={() => void revoke()}>{text("撤销许可", "Revoke approval")}</button>}
    </div>
    {message && <p role={message.kind}>{message.text}</p>}
  </section>;
}

/** Loaded only when opened; shows counts and tokens, never text. */
export function AiUsageRecords({ api, profiles, modelLabel }: {
  api: Required<Pick<AiGatewayApi, "usage">>; profiles: AiProfileView[]; modelLabel?: (profile: AiProfileView) => string;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const [usage, setUsage] = useState<AiUsageView | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const load = async () => {
    setState("loading");
    try { setUsage(await api.usage()); setState("idle"); } catch { setState("failed"); }
  };
  const label = (id: string) => {
    const profile = profiles.find(item => item.id === id);
    return profile ? (modelLabel?.(profile) ?? profile.label) : text("已删除的配置", "Removed profile");
  };
  const actionName = (run: AiUsageView["recentRuns"][number]) => run.action === "preset"
    ? `${text("自定义操作", "Custom action")} · ${run.presetId ?? "?"} · ${text("版本", "revision")} ${run.presetRevision ?? "?"}`
    : run.action === "ask" ? text("问这份资料", "Ask this document") : run.action === "ask_library" ? text("问资料库", "Ask the Library") : run.action === "research" ? text("历史研究助手", "Research assistant") : run.action === "translate" ? text("翻译", "Translate") : run.action === "explain" ? text("解释", "Explain") : text("概括", "Summarize");
  const stateName = (value: string) => value === "completed" ? text("完成", "Completed") : value === "cancelled" ? text("已停止", "Stopped")
    : value === "pending" ? text("进行中", "Running") : value === "interrupted" ? text("中断", "Interrupted") : text("失败", "Failed");
  const formatTime = (value: string) => new Date(value).toLocaleString(zh ? "zh-CN" : "en");
  return <details className="ai-usage-records" onToggle={(event) => { if (event.currentTarget.open && !usage && state !== "loading") void load(); }}>
    <summary>{text("用量记录", "Usage records")}</summary>
    {state === "loading" && <p role="status">{text("正在读取…", "Loading…")}</p>}
    {state === "failed" && <p role="alert">{text("用量记录暂时无法读取。", "Usage records could not be loaded.")} <button type="button" className="button button--quiet" onClick={() => void load()}>{text("重试", "Retry")}</button></p>}
    {usage && <>
      <p>{text("最近30天；价格未知，只显示服务方报告的 tokens。不保存文字或回复。", "Last 30 days. Price unknown; tokens are as reported by the provider. No text or replies are kept.")}</p>
      {!usage.totals.length ? <p>{text("还没有 AI 操作记录。", "No AI action runs yet.")}</p> : <table className="ai-usage-table">
        <thead><tr><th>{text("配置", "Profile")}</th><th>{text("次数", "Runs")}</th><th>{text("输入 tokens", "Input tokens")}</th><th>{text("输出 tokens", "Output tokens")}</th></tr></thead>
        <tbody>{usage.totals.map((total) => <tr key={total.profileId}><td>{label(total.profileId)}</td><td>{total.runs}</td><td>{total.inputTokens}</td><td>{total.outputTokens}</td></tr>)}</tbody>
      </table>}
      {!!usage.recentRuns.length && <ol className="ai-usage-runs">{usage.recentRuns.slice(0, 20).map((run) => <li key={run.id}>
        <span>{formatTime(run.startedAt)}</span><span>{actionName(run)} · {label(run.profileId)} · {run.modelId}</span>
        <span>{stateName(run.state)}{run.finish === "length" ? text("（达到上限）", " (hit cap)") : ""}{run.outputTokens !== null ? ` · ${run.inputTokens ?? "?"}/${run.outputTokens} tokens` : ""}</span>
      </li>)}</ol>}
    </>}
  </details>;
}
