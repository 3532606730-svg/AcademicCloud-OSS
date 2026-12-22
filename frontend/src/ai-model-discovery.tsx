import { useEffect, useMemo, useRef, useState } from "react";
import type { AiModelDiscoveryView, AiProfileView } from "../../backend/src/ai-gateway/public-contracts.ts";
import type { AiGatewayApi } from "./ai-gateway-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import "./ai-model-discovery.css";

type BlockedReason = "draft" | "saving" | "disabled" | "credential" | "vault";
interface Props { api: Pick<AiGatewayApi, "discoverModels">; profile: AiProfileView; blockedReason?: BlockedReason }
type State = { kind: "idle" | "pending" | "cancelled" } | { kind: "success"; result: AiModelDiscoveryView } | { kind: "error"; code: string };

/** Replacing the API, profile or either revision disposes every in-flight result. */
export function AiModelDiscovery(props: Props) {
  const key = useMemo(() => crypto.randomUUID(), [props.api, props.profile.id, props.profile.revision, props.profile.credentialRevision]);
  return <DiscoverySession key={key} {...props} />;
}

function DiscoverySession({ api, profile, blockedReason }: Props) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const [state, setState] = useState<State>({ kind: "idle" });
  const controller = useRef<AbortController | null>(null), sequence = useRef(0), alive = useRef(true);
  function abort() { sequence.current++; controller.current?.abort(); controller.current = null; }
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; abort(); };
  }, []);
  useEffect(() => {
    if (blockedReason) { abort(); setState({ kind: "idle" }); }
  }, [blockedReason]);

  const blocked = blockedReason === "draft" ? text("先保存配置及密钥修改，再检查模型列表。", "Save configuration and key changes before checking models.")
    : blockedReason === "saving" ? text("正在保存设置，请稍后检查。", "Wait for settings to finish saving.")
    : blockedReason === "disabled" ? text("先启用并保存此配置，再检查模型列表。", "Enable and save this profile before checking models.")
    : blockedReason === "credential" ? text("先保存此配置的密钥，再检查模型列表。", "Save this profile's key before checking models.")
    : blockedReason === "vault" ? text("密钥保管暂不可用，暂时无法检查模型列表。", "Key storage is unavailable; model discovery cannot run.") : null;
  function errorMessage(code: string) {
    if (code === "provider_auth_failed") return text("服务方未接受已保存的密钥或账户（例如余额不足），请检查后重试。", "The provider refused the saved key or account (for example, insufficient balance). Check it and retry.");
    if (code === "discovery_unavailable") return text("此接口未提供模型列表，可继续手动填写模型 ID。", "This endpoint does not provide a model list. You can still enter a model ID manually.");
    if (code === "provider_rate_limited" || code === "connection_busy") return text("检查暂受限，请稍后重试。", "The check is temporarily limited. Retry later.");
    if (code === "connection_timeout") return text("读取模型列表超时，请重试。", "Reading the model list timed out. Retry.");
    if (code === "egress_denied" || code === "provider_redirect_refused") return text("接口地址未通过安全检查，请核对公共 HTTPS 地址。", "The endpoint did not pass the connection checks. Check its public HTTPS address.");
    if (code === "concurrent_change" || code === "not_found" || code === "invalid_state") return text("配置已变更或不可用，请重新载入设置。", "The profile changed or is unavailable. Reload settings.");
    if (code === "ai_vault_unavailable" || code === "vault_unavailable") return text("密钥保管暂不可用，请稍后重试。", "Key storage is unavailable. Retry later.");
    if (code === "authentication_required") return text("登录已失效，请重新登录。", "Your session expired. Sign in again.");
    if (code === "provider_response_invalid") return text("服务方返回的模型列表格式无效。", "The provider returned an invalid model list.");
    return text("未能读取模型列表，请稍后重试。", "The model list could not be read. Retry later.");
  }
  async function discover() {
    if (blockedReason || controller.current) return;
    const request = new AbortController(); controller.current = request;
    const version = ++sequence.current;
    setState({ kind: "pending" });
    try {
      const result = await api.discoverModels(profile.id, { revision: profile.revision, credentialRevision: profile.credentialRevision }, request.signal);
      if (!alive.current || request.signal.aborted || version !== sequence.current) return;
      if (result.profileId !== profile.id || result.profileRevision !== profile.revision || result.credentialRevision !== profile.credentialRevision) {
        setState({ kind: "error", code: "concurrent_change" }); return;
      }
      setState({ kind: "success", result });
    } catch (caught) {
      if (!alive.current || request.signal.aborted || version !== sequence.current) return;
      const code = caught && typeof caught === "object" && "code" in caught ? caught.code : undefined;
      setState(code === "connection_cancelled" ? { kind: "cancelled" } : { kind: "error", code: typeof code === "string" ? code : "connection_failed" });
    } finally { if (controller.current === request) controller.current = null; }
  }
  const result = !blockedReason && state.kind === "success" ? state.result : null;
  return <section className="ai-model-discovery" aria-label={text("模型列表", "Model list")}>
    <h4>{text("模型列表", "Model list")}</h4>
    <p>{text("读取服务方提供的模型列表；不发送文献。", "Reads the provider's model list. No documents are sent.")}</p>
    {blocked && <p>{blocked}</p>}
    <div className="ai-settings-actions">
      <button type="button" className="button" disabled={!!blockedReason || state.kind === "pending"} onClick={() => void discover()}>{text("检查模型列表", "Check model list")}</button>
      {state.kind === "pending" && !blockedReason && <button type="button" className="button button--quiet" onClick={() => { abort(); setState({ kind: "cancelled" }); }}>{text("取消检查", "Cancel check")}</button>}
    </div>
    {!blockedReason && state.kind === "pending" && <p role="status">{text("正在读取模型列表…", "Reading model list…")}</p>}
    {!blockedReason && state.kind === "cancelled" && <p role="status">{text("已取消读取模型列表。", "Model discovery cancelled.")}</p>}
    {!blockedReason && state.kind === "error" && <p role="alert">{errorMessage(state.code)}</p>}
    {result && <>
      <p role="status">{text("模型列表读取成功；能力未测试，价格未知。", "Model list read successfully; capabilities untested, price unknown.")}</p>
      {result.models.length > 0 ? <ul className="ai-model-discovery-list" tabIndex={0} aria-label={text("服务方模型 ID", "Provider model IDs")}>{result.models.slice(0, 200).map((model, index) => <li key={`${index}:${model.id}`}><code>{model.id}</code></li>)}</ul> : <p>{text("服务方未返回模型 ID，可继续手动填写。", "The provider returned no model IDs. You can still enter one manually.")}</p>}
      {(result.truncated || result.models.length > 200) && <p>{text("列表已截断，最多显示200项。", "The list is truncated to at most 200 models.")}</p>}
    </>}
  </section>;
}
