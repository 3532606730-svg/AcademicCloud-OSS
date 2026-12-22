import { useEffect, useMemo, useRef, useState } from "react";
import { isOfficialDeepSeekFlash } from "../../backend/src/ai-gateway/contracts.ts";
import { isGeminiModelId } from "../../backend/src/ai-gateway/connection-ports.ts";
import type { AiProfileView } from "../../backend/src/ai-gateway/public-contracts.ts";
import type { AiProbeCapability, AiProbeConsentView, AiProbeProof, AiProbeSettingsView, AiProbeThinkingScope } from "../../backend/src/ai-gateway/probe-contracts.ts";
import { AI_PROBE_THINKING_SCOPES, aiProbeThinkingScope } from "../../backend/src/ai-gateway/probe-contracts.ts";
import type { ProviderModelConfig } from "../../backend/src/model-providers/contracts.ts";
import type { AiGatewayApi } from "./ai-gateway-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { qualifiedThinkingModes } from "./thinking-modes.ts";
import "./ai-capability-probes.css";

type BlockedReason = "draft" | "saving" | "disabled" | "credential" | "vault";
type NativeProbeDialect = "openai_responses" | "google_gemini";
export type AiModelCheckProfile = AiProfileView | (Omit<AiProfileView, "protocol" | "execution"> & Pick<ProviderModelConfig, "capabilities" | "maxOutputTokens"> & {
  protocol: NativeProbeDialect; execution: "cloud";
});
interface Props {
  api: Pick<AiGatewayApi, "prepareProbe" | "runProbe">;
  profile: AiModelCheckProfile;
  probes?: AiProbeSettingsView;
  onProbes: (next: AiProbeSettingsView) => void;
  blockedReason?: BlockedReason;
}
type State = { kind: "idle" | "cancelled" | "finished" } | { kind: "pending"; capability: AiProbeCapability; phase: "prepare" | "run" } | { kind: "error"; code: string };
const capabilities = ["chat", "json", "stream", "tools", "vision", "pdf", "embedding", "reranking"] as const satisfies readonly AiProbeCapability[];
/** The Anthropic Messages API has no embedding or reranking endpoint. */
const anthropicCapabilities = capabilities.filter((capability) => capability !== "embedding" && capability !== "reranking");
const nativeCapabilities = ["chat", "tools", "stream"] as const satisfies readonly AiProbeCapability[];
export const isNativeProbeDialect = (protocol: string): protocol is NativeProbeDialect =>
  protocol === "openai_responses" || protocol === "google_gemini";
/** Results count only under the probe version of the profile's own wire format. */
export const aiProbeDialect = ({ protocol }: Pick<AiModelCheckProfile, "protocol">) =>
  isNativeProbeDialect(protocol) ? protocol : protocol === "native_vendor" ? "anthropic" : "openai";
const labels: Record<AiProbeCapability, { name: [string, string]; action: [string, string]; pending: [string, string] }> = {
  chat: { name: ["对话", "Chat"], action: ["同意并测试对话", "Agree and test chat"], pending: ["正在测试对话…", "Testing chat…"] },
  json: { name: ["结构化 JSON", "Structured JSON"], action: ["同意并测试结构化 JSON", "Agree and test structured JSON"], pending: ["正在测试结构化 JSON…", "Testing structured JSON…"] },
  stream: { name: ["流式响应", "Streaming response"], action: ["同意并测试流式响应", "Agree and test streaming response"], pending: ["正在检查上游流式响应…", "Checking upstream streaming response…"] },
  tools: { name: ["工具调用", "Tool call"], action: ["同意并测试工具调用", "Agree and test tool call"], pending: ["正在检查工具调用格式…", "Checking tool call format…"] },
  vision: { name: ["图像理解", "Vision"], action: ["同意并测试图像理解", "Agree and test vision"], pending: ["正在发送合成图片…", "Sending a synthetic image…"] },
  pdf: { name: ["PDF 文件", "PDF input"], action: ["同意并测试 PDF 文件", "Agree and test PDF input"], pending: ["正在发送一页合成 PDF…", "Sending a one-page synthetic PDF…"] },
  embedding: { name: ["向量", "Embedding"], action: ["同意并测试向量", "Agree and test embedding"], pending: ["正在检查向量结果…", "Checking embedding vectors…"] },
  reranking: { name: ["重排", "Reranking"], action: ["同意并测试重排", "Agree and test reranking"], pending: ["正在检查重排结果…", "Checking the reranked order…"] },
};
function proofAllowsSupport(capability: AiProbeCapability, proof: AiProbeProof | null | undefined, minimumStreamBatches = 1): boolean {
  if (capability === "stream") return proof?.kind === "stream" && proof.earlyContent === true && proof.completed === true
    && Number.isSafeInteger(proof.deltaEventCount) && proof.deltaEventCount > 0 && proof.deltaEventCount <= 256
    && Number.isSafeInteger(proof.deltaArrivalBatches) && proof.deltaArrivalBatches >= minimumStreamBatches && proof.deltaArrivalBatches <= 256
    && proof.deltaArrivalBatches <= proof.deltaEventCount;
  if (capability === "tools") return proof?.kind === "tools" && proof.fixedCallMatched === true && proof.executed === false;
  if (capability === "embedding") return proof?.kind === "embedding" && proof.consistent === true && proof.distinct === true
    && Number.isSafeInteger(proof.dimensions) && proof.dimensions >= 16 && proof.dimensions <= 8192;
  if (capability === "reranking") return proof?.kind === "reranking" && proof.topMatched === true && proof.documents === 4
    && Number.isSafeInteger(proof.results) && proof.results >= 1 && proof.results <= 4;
  return proof == null;
}

/** Each quoted consent and pending request belongs to one saved configuration. */
export function AiCapabilityProbes(props: Props) {
  const key = useMemo(() => crypto.randomUUID(), [props.api, props.profile.id, props.profile.revision, props.profile.credentialRevision, props.profile.protocol,
    props.probes?.adapterVersions[aiProbeDialect(props.profile)]]);
  return <ProbeSession key={key} {...props} />;
}

function ProbeSession({ api, profile, probes, onProbes, blockedReason }: Props) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const [state, setState] = useState<State>({ kind: "idle" });
  const [showActions, setShowActions] = useState(false);
  // ADR-073: a probe qualifies one request shape. The saved shape is the default; the others are named here.
  const savedScope = useMemo(() => aiProbeThinkingScope(profile.thinkingControl ?? null), [profile.thinkingControl]);
  const [scope, setScope] = useState<AiProbeThinkingScope>(savedScope);
  const shapeNames: Record<AiProbeThinkingScope, [string, string]> = { provider_default: ["不发送思考字段", "No thinking fields"], thinking_disabled: ["关闭思考", "Thinking off"],
    enable_thinking_false: ["enable_thinking=false", "enable_thinking=false"], reasoning_effort_minimal: ["minimal 思考", "minimal effort"],
    thinking_enabled_low: ["思考 Low", "Thinking Low"], thinking_enabled_high: ["思考 High", "Thinking High"], thinking_enabled_max: ["思考 Max", "Thinking Max"] };

  const [now, setNow] = useState(Date.now);
  const controller = useRef<AbortController | null>(null), sequence = useRef(0), alive = useRef(true);
  const dialect = aiProbeDialect(profile), adapterVersion = probes?.adapterVersions[dialect];
  const native = isNativeProbeDialect(dialect);
  // ADR-073: only the Anthropic wire can carry the enabling shapes, so only it offers a choice.
  const shapeChoices = dialect === "anthropic" ? AI_PROBE_THINKING_SCOPES : null;
  const nativeModel = "capabilities" in profile ? profile : null;
  function abort() { sequence.current++; controller.current?.abort(); controller.current = null; }
  useEffect(() => { alive.current = true; return () => { alive.current = false; abort(); }; }, []);
  useEffect(() => { if (blockedReason || !probes) { abort(); setState({ kind: "idle" }); } }, [blockedReason, !!probes]);
  // Expiry updates display only; it never prepares consent or calls a provider.
  useEffect(() => {
    const current = Date.now();
    const expiry = probes?.observations.filter((item) => item.profileId === profile.id && item.profileRevision === profile.revision
      && item.credentialRevision === profile.credentialRevision && item.adapterVersion === adapterVersion && item.valid)
      .map((item) => Date.parse(item.expiresAt)).filter((value) => Number.isFinite(value) && value > current).sort((a, b) => a - b)[0];
    if (expiry === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, expiry - current + 1));
    return () => clearTimeout(timer);
  }, [probes, profile.id, profile.revision, profile.credentialRevision, adapterVersion, now]);

  const blocked = !probes || !adapterVersion ? text("此服务暂未提供能力测试，仍可管理模型配置。", "Capability tests are unavailable on this server. Model settings remain available.")
    : blockedReason === "draft" ? text("先保存配置及密钥修改，再测试能力。", "Save configuration and key changes before testing capabilities.")
    : blockedReason === "saving" ? text("正在保存设置，请稍后测试。", "Wait for settings to finish saving.")
    : blockedReason === "disabled" ? text("先启用并保存此配置，再测试能力。", "Enable and save this profile before testing capabilities.")
    : blockedReason === "credential" ? text("先保存此配置的密钥，再测试能力。", "Save this profile's key before testing capabilities.")
    : blockedReason === "vault" ? text("密钥保管暂不可用，暂时无法测试。", "Key storage is unavailable; tests cannot run.")
    : nativeModel?.thinkingControl ? text("测试需要使用供应商的默认思考模式。", "Tests require the provider’s default thinking mode.")
    : nativeModel?.maxOutputTokens != null && nativeModel.maxOutputTokens < 128
      ? text("测试需要至少 128 tokens 的模型输出上限。", "Tests require a model output limit of at least 128 tokens.")
    : dialect === "google_gemini" && !isGeminiModelId(profile.modelId)
      ? text("请输入 Gemini 模型 ID，如 gemini-2.5-flash。", "Enter a Gemini model ID such as gemini-2.5-flash.") : null;
  function controlledMessage(code: string) {
    if (["concurrent_change", "source_changed", "not_found", "invalid_state"].includes(code)) return text("配置已变更或不可用，请重新载入设置。", "The profile changed or is unavailable. Reload settings.");
    if (["consent_expired", "consent_used", "invalid_consent", "consent_required"].includes(code)) return text("本次授权已失效；重新点击测试会请求一次新授权。", "This consent is no longer usable. Click the test again to approve a new attempt.");
    if (code === "provider_auth_failed") return text("服务方未接受已保存的密钥或账户（例如余额不足），请检查后重试。", "The provider refused the saved key or account (for example, insufficient balance). Check it and retry.");
    if (code === "connection_timeout") return text("本次测试超时；已发送请求仍可能计费。", "The test timed out. A sent request may still incur charges.");
    if (["provider_rate_limited", "connection_busy"].includes(code)) return text("测试暂受限，请稍后重新点击测试。", "Testing is temporarily limited. Try another explicit test later.");
    if (["egress_denied", "provider_redirect_refused"].includes(code)) return text("接口地址未通过安全检查，请核对公共 HTTPS 地址。", "The endpoint did not pass the connection checks. Check its public HTTPS address.");
    if (["vault_unavailable", "ai_vault_unavailable"].includes(code)) return text("密钥保管暂不可用，请稍后重试。", "Key storage is unavailable. Retry later.");
    if (code === "authentication_required") return text("登录已失效，请重新登录。", "Your session expired. Sign in again.");
    if (code === "stream_not_observed") return text("本次未观察到响应结束前分段到达，可另行同意重新测试。", "This test did not observe content arriving before the response ended. A new test requires another approval.");
    if (native && code === "provider_response_invalid") return text(
      "返回的模型身份、响应格式或用量未通过校验。请核对供应商返回的具体模型 ID。",
      "The returned model identity, response, or token counts failed verification. Check the provider’s exact model ID.",
    );
    if (code === "probe_proof_missing") return text("未获得本项测试的有效证明，请重新载入设置。", "No valid proof was received for this test. Reload settings.");
    if (["probe_mismatch", "incomplete_output", "refused"].includes(code)) return text("本次固定测试未通过，不代表其他模型能力。", "The fixed test did not pass; this does not determine other capabilities.");
    return text("本次测试未完成，请重新载入设置查看已记录状态。", "The test did not complete. Reload settings to see any recorded state.");
  }
  function sameScope(item: { profileId: string; profileRevision: number; credentialRevision: number; adapterVersion: string }) {
    return item.profileId === profile.id && item.profileRevision === profile.revision
      && item.credentialRevision === profile.credentialRevision && item.adapterVersion === adapterVersion;
  }
  /** The probe ceiling follows the saved thinking shape, so the quote carries it and a fixed 128 would reject a valid thinking quote. */
  const allowedCeilings: readonly number[] = [128, 4096];
  function validConsent(quote: AiProbeConsentView, capability: AiProbeCapability) {
    return sameScope(quote) && quote.capability === capability && quote.thinkingControl === scope && allowedCeilings.includes(quote.maxOutputTokens) && quote.price === "unknown"
      && typeof quote.consentId === "string" && quote.consentId.length > 0 && Number.isFinite(Date.parse(quote.expiresAt)) && Date.parse(quote.expiresAt) > Date.now();
  }
  async function test(capability: AiProbeCapability) {
    if (blocked || !probes || !adapterVersion || controller.current || nativeModel?.capabilities[capability] === "disabled") return;
    const request = new AbortController(); controller.current = request;
    const version = ++sequence.current;
    const current = () => alive.current && !request.signal.aborted && version === sequence.current;
    setState({ kind: "pending", capability, phase: "prepare" });
    try {
      // Omitting the shape means the saved one, so only a deliberately different shape travels.
      const quote = await api.prepareProbe(profile.id, { revision: profile.revision, credentialRevision: profile.credentialRevision, capability, adapterVersion,
        ...(scope === savedScope ? {} : { thinkingControl: scope }) }, request.signal);
      if (!current()) return;
      if (!validConsent(quote, capability)) { setState({ kind: "error", code: "invalid_consent" }); return; }
      setState({ kind: "pending", capability, phase: "run" });
      const next = await api.runProbe(profile.id, { consentId: quote.consentId, approved: true, acceptUnknownPrice: true }, request.signal);
      if (!current()) return;
      if (!sameScope(next.attempt) || next.attempt.id !== quote.consentId || next.attempt.capability !== capability || next.attempt.thinkingControl !== scope
        || next.attempt.maxOutputTokens !== quote.maxOutputTokens || next.attempt.price !== "unknown"
        || next.probes.adapterVersions[dialect] !== adapterVersion) { setState({ kind: "error", code: "source_changed" }); return; }
      if (next.attempt.state === "stale") {
        onProbes(next.probes);
        setState({ kind: "error", code: "source_changed" });
        return;
      }
      if (next.attempt.outcome === "supported" && !proofAllowsSupport(capability, next.attempt.proof,native ? 2 : 1)) { setState({ kind: "error", code: "probe_proof_missing" }); return; }
      onProbes(next.probes); setNow(Date.now()); setState({ kind: "finished" });
    } catch (caught) {
      if (!current()) return;
      const code = caught && typeof caught === "object" && "code" in caught ? caught.code : undefined;
      setState(code === "connection_cancelled" ? { kind: "cancelled" } : { kind: "error", code: typeof code === "string" ? code : "connection_failed" });
    } finally { if (controller.current === request) controller.current = null; }
  }
  const pending = state.kind === "pending" && !blocked;
  /** The consent copy names the ceiling this profile's shape actually asks for. */
  const deepSeekChat = dialect === "openai" && isOfficialDeepSeekFlash(dialect, profile.baseUrl, profile.modelId);
  // The Flash chat URL is not an embedding, reranking or native PDF endpoint.
  const notApplicable = (capability: AiProbeCapability) => deepSeekChat && (capability === "embedding" || capability === "reranking" || capability === "pdf");
  const ceiling = scope.startsWith("thinking_enabled") ? 4096 : 128;
  const displayNow = Math.max(now, Date.now());
  const formatTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(language === "zh-CN" ? "zh-CN" : "en") : text("时间未知", "Time unavailable");
  return <section className="ai-capability-probes" aria-label={text("能力测试", "Capability tests")}>
    <h4>{text("能力测试", "Capability tests")}</h4>
    <p>{text("测试对象", "Test target")}: {profile.modelId} · {profile.baseUrl}</p>
    <p>{native
      ? text(`每项测试只发送固定的合成文字，最多输出 ${ceiling} 个 tokens。价格未知，可能计费。`, `Each test sends fixed synthetic text with an output limit of ${ceiling} tokens. Price is unknown; charges may apply.`)
      : text(`每项测试只发送固定的合成内容（文字、一张图片或一页 PDF），不含你的文献或笔记；对话类测试最多输出 ${ceiling} 个 tokens。价格未知，可能计费。`, `Each test sends fixed synthetic content (text, one image or a one-page PDF), never your documents or notes; chat-style tests output at most ${ceiling} tokens. Price is unknown; charges may apply.`)}</p>
    <details className="ai-capability-probe-notes"><summary>{text("各项测试检查什么", "What each test checks")}</summary><ul>
      {!native && <li>{deepSeekChat
        ? text("JSON 对象测试检查固定的键和值。", "The JSON object test checks a fixed key and value.")
        : text("结构化 JSON 测试检查固定 Schema。", "The structured JSON test checks one fixed schema.")}</li>}
      <li>{text("流式响应检查上游是否分段到达；工具调用只核对固定合成调用，不执行函数。", "Streaming checks that the upstream reply arrives in parts; the tool test checks one fixed synthetic call and executes nothing.")}</li>
      {!native && <>
        <li>{text("图像理解与 PDF 文件检查模型原生输入能否读出随机验证码；PDF.js/OCR 提取文献是独立能力，不由此测试判断。", "Vision and PDF input test native model input using a random code; AcademicCloud PDF.js/OCR extraction is separate and is not assessed here.")}</li>
        <li>{text("向量检查相同文本结果一致、不同文本可以区分；重排检查相关段落是否排在首位。向量与重排模型通常需要单独建一个配置。", "Embedding checks that identical text agrees and different text separates; reranking checks that the relevant passage ranks first. Embedding and reranking models usually need their own profile.")}</li>
      </>}
      {dialect === "anthropic" && <li>{text("Anthropic 接口没有向量和重排；需要时请为向量或重排模型另建一个 OpenAI 兼容配置。", "The Anthropic API has no embedding or reranking; add an OpenAI-compatible profile for those models.")}</li>}
    </ul></details>
    {shapeChoices && <label className="ai-capability-probe-shape">{text("测试形状", "Tested shape")}
      <select value={scope} disabled={!!pending} onChange={(event) => { abort(); setState({ kind: "idle" }); setScope(event.target.value as AiProbeThinkingScope); }}>
        {shapeChoices.map((choice) => <option key={choice} value={choice}>{text(...shapeNames[choice])}</option>)}
      </select></label>}
    {shapeChoices && <p className="ai-capability-probe-qualified">{text("已合格的思考模式", "Qualified thinking modes")}: {(() => {
      const qualified = qualifiedThinkingModes(probes, profile, adapterVersion, dialect, displayNow);
      const names: Record<string, [string, string]> = { off: ["关闭", "Off"], low: ["Low", "Low"], high: ["High", "High"], max: ["Max", "Max"] };
      return qualified.length ? qualified.map((mode) => text(...names[mode]!)).join(" · ") : text("尚无（每个模式需要自己的对话与工具测试）", "None yet (each mode needs its own chat and tool evidence)");
    })()}</p>}
    {blocked && <p>{blocked}</p>}
    <button type="button" className="button button--quiet" aria-expanded={showActions} onClick={() => setShowActions(!showActions)}>
      {showActions ? text("隐藏测试操作", "Hide test actions") : text("显示测试操作", "Show test actions")}
    </button>
    <div className="ai-capability-probe-list">{(native ? nativeCapabilities : dialect === "anthropic" ? anthropicCapabilities : capabilities).map((capability) => {
      const disabled = nativeModel?.capabilities[capability] === "disabled";
      const inapplicable = notApplicable(capability);
      const candidate = disabled || inapplicable ? undefined : probes?.observations.filter((item) => item.capability === capability && item.thinkingControl === scope && sameScope(item) && item.evidence === "probe" && item.valid
        && Number.isFinite(Date.parse(item.expiresAt)) && Date.parse(item.expiresAt) > displayNow).sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0];
      const invalidProof = candidate?.status === "supported" && !proofAllowsSupport(capability, candidate.proof,native ? 2 : 1);
      const observation = invalidProof ? undefined : candidate;
      const lastAttempt = probes?.recentAttempts.filter((item) => item.profileId === profile.id && item.capability === capability).sort((a, b) => Date.parse(b.quotedAt) - Date.parse(a.quotedAt))[0];
      const status = observation?.status ?? "untested";
      const label = capability === "json" && deepSeekChat
        ? { name: ["JSON 对象", "JSON object"] as const, action: ["同意并测试 JSON 对象", "Agree and test JSON object"] as const }
        : labels[capability];
      return <section key={capability} className="ai-capability-probe" aria-label={text(`${label.name[0]}测试`, `${label.name[1]} test`)}>
        <div className="ai-capability-probe-heading"><h5>{text(label.name[0], label.name[1])}</h5>
          <span className={`ai-capability-probe-state ai-capability-probe-state--${status}`} role="status">{inapplicable ? text("不适用", "Not applicable") : disabled ? text("此模型已停用该能力", "Disabled for this model")
            : status === "supported" ? text("支持（本项测试通过）", "Supported by this test")
            : status === "unsupported" ? text("本项测试未通过", "This test did not pass") : status === "temporary_failure" ? text("暂时失败", "Temporary failure") : text("未测试", "Untested")}</span></div>
        {observation && <p>{text("有效至", "Valid until")} {formatTime(observation.expiresAt)}{observation.reasonCode ? ` · ${controlledMessage(observation.reasonCode)}` : ""}</p>}
        {capability === "stream" && candidate?.proof?.kind === "stream" && proofAllowsSupport("stream", candidate.proof,native ? 2 : 1) && <p>{text("分段在上游响应结束前到达，响应已完整结束。", "Content arrived in batches before the upstream response ended, and the response completed.")}</p>}
        {capability === "stream" && candidate?.proof?.kind === "stream" && candidate.proof.completed && !candidate.proof.earlyContent && <p>{text("内容与结束信号在同一批到达。", "Content and the completion signal arrived in the same batch.")}</p>}
        {capability === "tools" && candidate?.proof?.kind === "tools" && candidate.proof.executed === false && <p>{candidate.proof.fixedCallMatched ? text("固定合成调用已匹配；函数未执行。", "The fixed synthetic call matched; the function was not executed.") : text("固定合成调用未匹配；函数未执行。", "The fixed synthetic call did not match; the function was not executed.")}</p>}
        {capability === "embedding" && candidate?.proof?.kind === "embedding" && <p>{text(`向量维度 ${candidate.proof.dimensions}；`, `${candidate.proof.dimensions} dimensions; `)}{candidate.proof.consistent
          ? text("相同文本结果一致", "identical text agreed") : text("相同文本结果不一致", "identical text disagreed")}{text("，", ", ")}{candidate.proof.distinct
          ? text("不同文本可以区分。", "different text separated.") : text("不同文本未能区分。", "different text did not separate.")}</p>}
        {capability === "reranking" && candidate?.proof?.kind === "reranking" && <p>{candidate.proof.topMatched
          ? text("相关段落排在首位（共 4 段）。", "The relevant passage ranked first of 4.") : text("相关段落未单独排在首位。", "The relevant passage did not rank first on its own.")}</p>}
        {invalidProof && <p>{controlledMessage("probe_proof_missing")}</p>}
        {!disabled && !inapplicable && !candidate && probes?.observations.some((item) => item.profileId === profile.id && item.capability === capability && item.thinkingControl === scope) && <p>{text("先前结果已失效，需重新测试。", "The earlier result is no longer valid. Test again.")}</p>}
        {lastAttempt && <p>{text("上次记录", "Last attempt")}: {formatTime(lastAttempt.finishedAt ?? lastAttempt.consentedAt ?? lastAttempt.quotedAt)} · {text("价格未知", "Price unknown")}</p>}
        {showActions && !inapplicable && <button type="button" className="button" disabled={!!blocked || !!pending || disabled} onClick={() => void test(capability)}>{text(label.action[0], label.action[1])}</button>}
      </section>;
    })}</div>
    {dialect === "anthropic" && <p>{text("向量与重排：此接口不适用；请为相应模型使用支持这些操作的接口。", "Embedding and reranking: Not applicable to this API; use an endpoint that supports those operations for the respective models.")}</p>}
    {pending && <div className="ai-capability-probe-pending"><p role="status">{state.kind === "pending" && state.phase === "prepare" ? text("正在准备本次测试授权…", "Preparing consent for this test…")
      : state.kind === "pending" ? text(...labels[state.capability].pending) : ""}</p>
      <button type="button" className="button button--quiet" onClick={() => { abort(); setState({ kind: "cancelled" }); }}>{text("取消测试", "Cancel test")}</button></div>}
    {!blocked && state.kind === "cancelled" && <p role="status">{text("已取消；已发送的请求仍可能计费。关闭后重开设置可查看已记录状态。", "Cancelled. A sent request may still incur charges. Close and reopen settings to see any recorded state.")}</p>}
    {!blocked && state.kind === "error" && <p role="alert">{controlledMessage(state.code)}</p>}
    {!blocked && state.kind === "finished" && <p role="status">{text("测试记录已更新；价格未知。", "Test records updated; price unknown.")}</p>}
  </section>;
}
