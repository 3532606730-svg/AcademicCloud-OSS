import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { AiBindingView, AiProfileCreateInput, AiProfileView, AiSettingsSnapshot } from "../../backend/src/ai-gateway/public-contracts.ts";
import type { AiGatewayApi } from "./ai-gateway-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { useHistoryDialog } from "./view-context.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { AiModelDiscovery } from "./ai-model-discovery.tsx";
import { AiSetupGuide } from "./ai-setup-guide.tsx";
import { LOCAL_AI_ENDPOINTS } from "./local-ai.ts";
import { AiSavedModelChecks, AiSettingsExtras } from "./ai-settings-sections.tsx";
import { AiRegistrySettingsSession } from "./ai-registry-settings.tsx";
import "./ai-settings.css";

type Draft = AiProfileCreateInput;
interface Props { api: AiGatewayApi; accountId: string; onClose: () => void; onConnected?: () => void; returnFocus?: HTMLElement | null; embedded?: boolean; onChanged?: () => void }
const emptyDraft = (): Draft => ({ config: { label: "", protocol: "openai_compatible", execution: "cloud", baseUrl: "", modelId: "", thinkingControl: null }, enabled: false });
const profileDraft = (profile: AiProfileView): Draft => ({ config: {
  label: profile.label, protocol: profile.protocol, execution: profile.execution, baseUrl: profile.baseUrl, modelId: profile.modelId,
  thinkingControl: profile.thinkingControl ?? null,
}, enabled: profile.enabled });
const revisions = (profile: AiProfileView) => ({ revision: profile.revision, credentialRevision: profile.credentialRevision });

/** An API or account replacement unmounts all drafts, secrets and pending responses. */
export function AiSettingsDialog(props: Props) {
  const scopeKey = useMemo(() => crypto.randomUUID(), [props.api, props.accountId]);
  return props.api.registry ? <AiRegistrySettingsSession key={scopeKey} {...props} registry={props.api.registry} />
    : <AiSettingsSession key={scopeKey} {...props} />;
}

function AiSettingsSession({ api, onClose, returnFocus, onChanged, embedded = false }: Props) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const [snapshot, setSnapshot] = useState<AiSettingsSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [secret, setSecret] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"conflict" | "invalid" | "state" | "limit" | "vault" | "auth" | "unavailable" | "failed" | null>(null);
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<{ action: (() => void) | null } | null>(null);
  const alive = useRef(true), busyRef = useRef(false), readVersion = useRef(0), addressHintId = useId(), thinkingHintId = useId();
  const readController = useRef<AbortController | null>(null);
  const selected = snapshot?.profiles.find((item) => item.id === selectedId) ?? null;
  const baseline = selected ? profileDraft(selected) : emptyDraft();
  const configDirty = JSON.stringify(draft) !== JSON.stringify(baseline);
  const dirty = configDirty || secret.length > 0;
  const archived = selected?.archivedAt !== null && selected !== null;
  const locked = busy || loading;
  const checkBlock = dirty ? { blockedReason: "draft" as const } : locked ? { blockedReason: "saving" as const }
    : !selected?.enabled ? { blockedReason: "disabled" as const } : !snapshot?.vaultAvailable ? { blockedReason: "vault" as const }
    : selected.credential.status !== "configured" ? { blockedReason: "credential" as const } : {};

  function controlledError(caught: unknown) {
    const item = caught && typeof caught === "object" ? caught as { code?: unknown; status?: unknown } : {};
    if (item.code === "concurrent_change") setError("conflict");
    else if (item.code === "invalid_state") setError("state");
    else if (item.code === "profile_limit") setError("limit");
    else if (item.code === "invalid_ai_profile" || item.code === "invalid_input" || item.code === "invalid_request") setError("invalid");
    else if (item.code === "ai_vault_unavailable" || item.code === "vault_unavailable") setError("vault");
    else if (item.status === 401 || item.code === "authentication_required") setError("auth");
    else if (item.status === 404 || item.code === "not_found") setError("unavailable");
    else setError("failed");
  }
  const errorMessage = error === "conflict" ? text("配置已在其他位置修改。你的配置草稿已保留；重新载入后再编辑。密钥需要重新填写。", "Settings changed elsewhere. Your configuration draft is kept; reload before editing again. Re-enter any key.")
    : error === "invalid" ? text("请检查名称、协议、模型及接口地址。云端地址须使用 HTTPS，不能含密钥或查询参数；本机只支持 Ollama（127.0.0.1:11434）或 LM Studio（127.0.0.1:1234）的默认地址。", "Check the name, protocol, model and API address. Cloud addresses require HTTPS, without credentials or query parameters; local profiles support only the Ollama (127.0.0.1:11434) or LM Studio (127.0.0.1:1234) defaults.")
    : error === "state" ? text("此配置已停用、归档或不支持该操作，请重新载入。", "This profile is disabled, archived or does not support that operation. Reload settings.")
    : error === "limit" ? text("已达到100项配置上限（含已归档配置）。", "The limit of 100 profiles, including archived profiles, has been reached.")
    : error === "vault" ? text("密钥保管暂不可用；仍可保存配置、分配用途或撤销密钥。", "Key storage is unavailable. Configuration, role assignments and revocation remain available.")
    : error === "auth" ? text("登录已失效，请重新登录。", "Your session expired. Sign in again.")
    : error === "unavailable" ? text("此配置已不可用，请重新载入。", "This profile is unavailable. Reload settings.")
    : text("操作未完成，请重试或重新载入。", "The operation did not complete. Retry or reload settings.");

  function selectProfile(profile: AiProfileView | null) {
    setSelectedId(profile?.id ?? null);
    setDraft(profile ? profileDraft(profile) : emptyDraft());
    setSecret(""); setPending(null); setError(null); setNotice("");
  }
  function acceptSnapshot(next: AiSettingsSnapshot, preferred: string | null) {
    setSnapshot(next);
    selectProfile(next.profiles.find((profile) => profile.id === preferred) ?? next.profiles.find((profile) => !profile.archivedAt) ?? null);
  }
  async function load(preferred = selectedId) {
    readController.current?.abort();
    const controller = new AbortController(); readController.current = controller;
    const version = ++readVersion.current;
    setLoading(true); setError(null); setSecret(""); setPending(null);
    try {
      const next = await api.settings(controller.signal);
      if (alive.current && !controller.signal.aborted && version === readVersion.current) acceptSnapshot(next, preferred);
    } catch (caught) {
      if (alive.current && !controller.signal.aborted && version === readVersion.current) controlledError(caught);
    } finally {
      if (alive.current && !controller.signal.aborted && version === readVersion.current) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true; void load(null);
    return () => { alive.current = false; readVersion.current++; readController.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!dirty && !busy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, busy]);
  function canLeave() {
    if (busyRef.current) return false;
    if (dirty) { setPending({ action: null }); return false; }
    return true;
  }
  const close = useHistoryDialog(onClose, { canClose: canLeave, enabled: !embedded });
  const dialog = useModalDialog(close, false, returnFocus);
  function guarded(action: () => void) {
    if (busyRef.current) return;
    if (dirty) { setPending({ action }); return; }
    action();
  }
  function discard() {
    if (busyRef.current || !pending) return;
    const action = pending.action;
    setSecret(""); setDraft(baseline); setPending(null);
    if (action) action();
    else close.replaceWith(() => { setSecret(""); });
  }
  async function mutate<T>(work: () => Promise<T>, accept: (next: T) => void, success: string) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(null); setNotice(""); setPending(null);
    try {
      const next = await work();
      onChanged?.();
      if (alive.current) { accept(next); setNotice(success); }
    } catch (caught) { if (alive.current) controlledError(caught); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  }
  function acceptProfile(next: AiProfileView) {
    setSnapshot((current) => current ? { ...current, profiles: [...current.profiles.filter((item) => item.id !== next.id), next] } : current);
    selectProfile(next);
  }
  function changeConfig(config: Partial<Draft["config"]>) {
    // A key draft must never follow an edited origin or execution mode.
    if (secret) setNotice(text("配置已变动；保存配置后请重新填写密钥。", "Configuration changed; save it before re-entering a key."));
    setSecret(""); setDraft((current) => {
      const next = { ...current.config, ...config };
      // Anthropic profiles run in the cloud only; a local server speaks the OpenAI form.
      if (config.protocol === "native_vendor") next.execution = "cloud";
      if (config.execution === "member_device") next.protocol = "openai_compatible";
      if (next.protocol === "native_vendor" || next.execution !== "cloud") next.thinkingControl = null;
      // Switching location swaps the address too: local profiles may only use the admitted loopback endpoints.
      const local = LOCAL_AI_ENDPOINTS.some((item) => item.endpoint === next.baseUrl);
      if (config.execution === "member_device" && !local) next.baseUrl = LOCAL_AI_ENDPOINTS[0].endpoint;
      if (next.execution === "cloud" && local) next.baseUrl = "";
      return { ...current, config: next };
    }); setPending(null);
  }
  function saveConfig() {
    if (archived || !draft.config.label.trim() || !draft.config.baseUrl.trim() || !draft.config.modelId.trim()) return;
    void mutate(() => selected ? api.update(selected.id, { ...draft, ...revisions(selected) }) : api.create(draft), acceptProfile, text("配置已保存。", "Configuration saved."));
  }
  function saveKey() {
    if (!selected || archived || configDirty || !secret.trim() || !snapshot?.vaultAvailable || selected.execution !== "cloud") return;
    // Keys never contain surrounding spaces; a pasted one often does, and the provider then rejects it.
    const input = { ...revisions(selected), secret: secret.trim() }; setSecret("");
    void mutate(() => api.replaceCredential(selected.id, input), acceptProfile, text("密钥已保存。", "Key saved."));
  }
  function lifecycle(restore: boolean) {
    if (!selected) return;
    const profile = selected;
    guarded(() => void mutate(() => restore ? api.restore(profile.id, revisions(profile)) : api.archive(profile.id, revisions(profile)), (next) => {
      setShowArchived(true); acceptSnapshot(next, profile.id);
    }, restore ? text("配置已恢复，仍为停用；请自行启用并分配用途。", "Profile restored and still disabled. Enable it and assign roles when ready.") : text("配置已归档，密钥已撤销，用途分配已清除。", "Profile archived, key revoked and role assignments cleared.")));
  }
  function bindRole(binding: AiBindingView, profileId: string | null) {
    guarded(() => void mutate(() => api.bindRole(binding.role, { profileId, revision: binding.revision }), (next) => {
      setSnapshot((current) => current ? { ...current, bindings: current.bindings.map((item) => item.role === next.role ? next : item) } : current);
    }, text("用途分配已保存。", "Role assignment saved.")));
  }

  const content = <>
    {!embedded && <header className="ai-settings-header"><div><h2 id="ai-settings-title">{text("AI 模型设置", "AI model settings")}</h2><p>{text("仅当前账户使用。", "Private to your account.")}</p></div>
      <button type="button" className="button button--quiet" onClick={() => close()} disabled={busy}>{text("关闭", "Close")}</button></header>}
    <div className="ai-settings-body" aria-busy={locked}>
      {error && <div className="ai-settings-feedback" role="alert"><p>{errorMessage}</p><button type="button" className="button" disabled={locked} onClick={() => guarded(() => void load())}>{text("重新载入", "Reload settings")}</button></div>}
      {notice && <p role="status" className="ai-settings-feedback">{notice}</p>}
      {pending && <div role="alert" className="ai-settings-discard"><p>{text("有未保存的修改，是否舍弃？", "Discard unsaved changes?")}</p><div>
        <button type="button" className="button" onClick={() => setPending(null)}>{text("继续编辑", "Keep editing")}</button>
        <button type="button" className="button" onClick={discard}>{text("舍弃修改", "Discard changes")}</button>
      </div></div>}
      {loading && <p role="status">{text("正在读取配置…", "Loading settings…")}</p>}
      {snapshot && <>
        <AiSetupGuide defaultOpen={!snapshot.profiles.some((profile) => !profile.archivedAt)} />
        <div className="ai-settings-layout">
          <nav className="ai-settings-profiles" aria-label={text("模型配置", "Model profiles")}>
            <button type="button" className="button" disabled={locked} onClick={() => guarded(() => selectProfile(null))}>{text("新建配置", "New profile")}</button>
            <label className="ai-settings-check"><input type="checkbox" checked={showArchived} disabled={locked} onChange={(event) => setShowArchived(event.target.checked)} />{text("显示已归档", "Show archived")}</label>
            <div className="ai-settings-profile-list">{snapshot.profiles.filter((profile) => showArchived || !profile.archivedAt || profile.id === selectedId).map((profile) =>
              <button type="button" key={profile.id} className="ai-settings-profile" aria-pressed={selectedId === profile.id} disabled={locked} onClick={() => { if (profile.id !== selectedId) guarded(() => selectProfile(profile)); }}>
                <strong>{profile.label}</strong><span>{profile.archivedAt ? text("已归档", "Archived") : profile.enabled ? text("已启用", "Enabled") : text("已停用", "Disabled")}</span>
              </button>)}</div>
          </nav>
          <section className="ai-settings-editor" aria-label={text("配置详情", "Profile details")}>
            <h3>{selected ? selected.label : text("新建配置", "New profile")}</h3>
            <form onSubmit={(event) => { event.preventDefault(); saveConfig(); }}>
              <fieldset disabled={locked || archived} className="ai-settings-fields">
                <label>{text("名称", "Name")}<input autoComplete="off" required maxLength={120} value={draft.config.label} onChange={(event) => changeConfig({ label: event.target.value })} /></label>
                <label>{text("模型 ID", "Model ID")}<input autoComplete="off" required maxLength={512} value={draft.config.modelId} onChange={(event) => changeConfig({ modelId: event.target.value })} /></label>
                <label>{text("协议", "Protocol")}<select value={draft.config.protocol} onChange={(event) => changeConfig({ protocol: event.target.value as Draft["config"]["protocol"] })}>
                  <option value="openai_compatible">OpenAI compatible</option><option value="native_vendor">{text("Anthropic（Claude 及兼容服务）", "Anthropic (Claude and compatible)")}</option><option value="custom_compatible">{text("自定义兼容", "Custom compatible")}</option></select></label>
                <label>{text("运行位置", "Execution location")}<select value={draft.config.execution} onChange={(event) => changeConfig({ execution: event.target.value as Draft["config"]["execution"] })}>
                  <option value="cloud">{text("云端", "Cloud")}</option><option value="member_device">{text("我的设备", "My device")}</option></select></label>
                {draft.config.execution === "cloud" && draft.config.protocol !== "native_vendor" && <>
                  <label className="ai-settings-wide">{text("思考模式", "Thinking mode")}<select value={draft.config.thinkingControl ?? ""} aria-describedby={thinkingHintId}
                    onChange={(event) => changeConfig({ thinkingControl: (event.target.value || null) as Exclude<Draft["config"]["thinkingControl"], undefined> })}>
                    <option value="">{text("按服务商默认", "Provider default")}</option>
                    <option value="thinking_disabled">{text("关闭思考：thinking.type = disabled", "Disable thinking: thinking.type = disabled")}</option>
                    <option value="enable_thinking_false">{text("关闭思考：enable_thinking = false", "Disable thinking: enable_thinking = false")}</option>
                    <option value="reasoning_effort_minimal">{text("GLM-5.2：minimal（关闭思考）", "GLM-5.2: minimal (thinking off)")}</option>
                  </select></label>
                  <small id={thinkingHintId} className="ai-settings-wide ai-settings-hint">{text("思考会消耗输出 tokens。按教程选择服务商和模型支持的方式；关闭后可能更快、更省。保存后重新测试对话并开启使用许可。若服务商拒绝，请改回「按服务商默认」；minimal 在其他模型上未必关闭思考。",
                    "Thinking uses output tokens. Choose a mode your provider and model support in the setup guide; disabling it may reduce latency and cost. Save and retest chat. If refused, return to Provider default. On other models minimal may still use thinking.")}</small>
                </>}
                {draft.config.execution === "member_device"
                  ? <label className="ai-settings-wide">{text("本机服务", "Local server")}<select value={draft.config.baseUrl} onChange={(event) => changeConfig({ baseUrl: event.target.value })}>
                    {LOCAL_AI_ENDPOINTS.map((item) => <option key={item.endpoint} value={item.endpoint}>{item.name}（{item.endpoint.replace("http://", "").replace("/v1", "")}）</option>)}</select></label>
                  : <><label className="ai-settings-wide">{text("接口地址", "API address")}<input type="url" autoComplete="off" required maxLength={2048} value={draft.config.baseUrl}
                    placeholder={draft.config.protocol === "native_vendor" ? "https://api.anthropic.com" : "https://api.example.com/v1"}
                    aria-describedby={draft.config.protocol === "native_vendor" ? addressHintId : undefined} onChange={(event) => changeConfig({ baseUrl: event.target.value })} /></label>
                    {draft.config.protocol === "native_vendor" && <small id={addressHintId} className="ai-settings-wide ai-settings-hint">{text("填写服务方给出的基础地址，例如 https://api.anthropic.com；请求会自动加上 /v1/messages。", "Use the base address your provider documents, such as https://api.anthropic.com; requests add /v1/messages.")}</small>}</>}
                <label className="ai-settings-check ai-settings-wide"><input type="checkbox" checked={draft.enabled} onChange={(event) => { setDraft((current) => ({ ...current, enabled: event.target.checked })); setPending(null); }} />{text("启用此配置", "Enable this profile")}</label>
                <div className="ai-settings-wide ai-settings-actions"><button type="submit" className="button button--primary" disabled={!configDirty || !draft.config.label.trim() || !draft.config.modelId.trim() || !draft.config.baseUrl.trim()}>{text("保存配置", "Save configuration")}</button></div>
              </fieldset>
            </form>
            {selected && selected.execution === "cloud" && <section className="ai-settings-credential" aria-label={text("密钥", "API key")}>
              <h4>{text("密钥", "API key")}: {selected.credential.status === "configured" ? text("已保存", "Saved") : selected.credential.status === "revoked" ? text("已撤销", "Revoked") : text("未配置", "Missing")}</h4>
              {selected.execution === "cloud" ? <>
                <p>{snapshot.vaultAvailable ? text("留空保留现有密钥；先保存配置，再单独保存密钥。", "Leave blank to keep the existing key. Save configuration before saving a key separately.") : text("密钥保管暂未启用，配置和用途仍可保存。", "Key storage is not enabled. Configuration and role assignments can still be saved.")}</p>
                {!archived && <><label>{text("新密钥", "New API key")}<input type="password" autoComplete="new-password" spellCheck={false} value={secret} disabled={locked || configDirty || !snapshot.vaultAvailable} onChange={(event) => { setSecret(event.target.value); setPending(null); }} /></label>
                  <div className="ai-settings-actions"><button type="button" className="button" disabled={locked || configDirty || !snapshot.vaultAvailable || !secret.trim()} onClick={saveKey}>{text("保存密钥", "Save key")}</button>
                    {selected.credential.status === "configured" && <button type="button" className="button button--quiet" disabled={locked} onClick={() => { const profile = selected; guarded(() => void mutate(() => api.revokeCredential(profile.id, revisions(profile)), acceptProfile, text("密钥已撤销。", "Key revoked."))); }}>{text("撤销密钥", "Revoke key")}</button>}</div></>}
              </> : null}
            </section>}
            {selected && selected.execution === "cloud" && !archived && <AiModelDiscovery api={api} profile={selected} {...checkBlock} />}
            {selected && <AiSavedModelChecks api={api} profile={selected} snapshot={snapshot} setSnapshot={setSnapshot} configDirty={configDirty} {...checkBlock} />}
            {selected && <div className="ai-settings-lifecycle"><button type="button" className="button button--quiet" disabled={locked} onClick={() => lifecycle(archived)}>{archived ? text("恢复配置", "Restore profile") : text("归档配置", "Archive profile")}</button>
              <small>{archived ? text("恢复后保持停用，不恢复密钥或用途。", "Restoring keeps it disabled and does not restore keys or roles.") : text("归档会停用配置、撤销密钥并清除用途分配。", "Archiving disables the profile, revokes its key and clears role assignments.")}</small></div>}
          </section>
        </div>
        <AiSettingsExtras api={api} snapshot={snapshot} locked={locked} bindRole={bindRole} />
      </>}
    </div>
  </>;
  return embedded ? <section className="ai-settings ai-settings--embedded">{content}</section>
    : <dialog ref={dialog} className="ai-settings" aria-labelledby="ai-settings-title">{content}</dialog>;
}
