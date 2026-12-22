import { useEffect, useRef, useState } from "react";
import type { AiBindingView, AiProfileView, AiSettingsSnapshot } from "../../backend/src/ai-gateway/public-contracts.ts";
import type { CreateModelProvider, ModelProtocol, ModelProviderView, ModelRegistrySnapshot, ProviderModelConfig,
  ProviderModelDiscoveryView, ProviderModelView } from "../../backend/src/model-providers/contracts.ts";
import { defaultProviderModelAlias } from "../../backend/src/model-providers/policy.ts";
import type { AiGatewayApi, ModelRegistryApi } from "./ai-gateway-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { useHistoryDialog } from "./view-context.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { AiRoleSelect, AiSavedModelChecks, AiSettingsExtras, type AiCheckBlock } from "./ai-settings-sections.tsx";
import { isNativeProbeDialect, type AiModelCheckProfile } from "./ai-capability-probes.tsx";
import { AiRegistryModelFields } from "./ai-registry-model-fields.tsx";
import { AI_CONNECTION_PRESETS } from "./ai-connection-presets.ts";
import { AI_DEFAULT_OUTPUT_CAP } from "./ai-usage-approval.tsx";
import { LOCAL_AI_ENDPOINTS } from "./local-ai.ts";
import { desktopHost, type DesktopModelAllowance } from "./desktop-host.ts";
import { DesktopModelBudget } from "./desktop-model-budget.tsx";

type ModelDraft = { config: ProviderModelConfig; enabled: boolean };
type Selection = { providerId: string | null; modelId: string | null };
type SettingsView = "connection" | "models";
type SelectionUpdate = Selection & { view?: SettingsView };
type ConnectionPreset = typeof AI_CONNECTION_PRESETS[number];
// A cleared binding is a user decision, even when no destination is selected.
function canInitializeDefault(snapshot: ModelRegistrySnapshot, settings: AiSettingsSnapshot | null) {
  return snapshot.defaultModel.id === null && snapshot.defaultModel.revision === 0 &&
    !!settings && settings.bindings.every(binding => binding.profileId === null && binding.revision === 0);
}
const protocolNames: Record<ModelProtocol, string> = {
  openai_chat: "OpenAI Chat Completions", openai_responses: "OpenAI Responses", anthropic_messages: "Anthropic Messages", google_gemini: "Google Gemini",
};
const supportsReaderActions = (protocol: ModelProtocol) => protocol === "openai_chat" || protocol === "anthropic_messages";
const providerRevision = (provider: ModelProviderView) => ({ providerRevision: provider.revision, credentialRevision: provider.credentialRevision });
const toProviderDraft = (provider?: ModelProviderView | null): CreateModelProvider => provider ? {
  config: { name: provider.name, protocol: provider.protocol, execution: provider.execution, baseUrl: provider.baseUrl }, enabled: provider.enabled,
} : { config: { name: "", protocol: "openai_chat", execution: "cloud", baseUrl: "" }, enabled: true };
const toModelDraft = (model?: ProviderModelView | null): ModelDraft => model ? {
  config: { remoteModelId: model.remoteModelId, alias: model.alias, thinkingControl: model.thinkingControl,
    maxOutputTokens: model.maxOutputTokens, capabilities: model.capabilities, price: model.price }, enabled: model.enabled,
} : { config: { remoteModelId: "", alias: "", thinkingControl: null, maxOutputTokens: null, capabilities: {}, price: null }, enabled: true };

export function AiRegistrySettingsSession({ api, registry, onClose, onConnected, onChanged, returnFocus, embedded = false }: {
  api: AiGatewayApi; registry: ModelRegistryApi; onClose: () => void; onConnected?: (() => void) | undefined; returnFocus?: HTMLElement | null; embedded?: boolean; onChanged?: () => void;
}) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const [snapshot, setSnapshot] = useState<ModelRegistrySnapshot | null>(null);
  const [settings, setSettings] = useState<AiSettingsSnapshot | null>(null);
  const [selection, setSelection] = useState<Selection>({ providerId: null, modelId: null });
  const [view, setView] = useState<SettingsView>("connection");
  const [providerDraft, setProviderDraft] = useState(toProviderDraft);
  const [modelDraft, setModelDraft] = useState(toModelDraft);
  const [secret, setSecret] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [adding, setAdding] = useState<"cloud" | "local" | null>(null);
  const [preset, setPreset] = useState<ConnectionPreset>(AI_CONNECTION_PRESETS[0]);
  const [newConnectionId, setNewConnectionId] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState<ProviderModelDiscoveryView | null>(null);
  const [importText, setImportText] = useState("");
  const [selectedImports, setSelectedImports] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [discardAction, setDiscardAction] = useState<{ run: (() => void) | null } | null>(null);
  const alive = useRef(true);
  const writeInProgress = useRef(false);
  const readRequest = useRef<AbortController | null>(null);
  const discoveryRequest = useRef<AbortController | null>(null);
  const discardPrompt = useRef<HTMLDivElement>(null);
  const modelEditor = useRef<HTMLFormElement>(null);

  const provider = snapshot?.providers.find(item => item.id === selection.providerId) ?? null;
  const model = snapshot?.models.find(item => item.id === selection.modelId && item.providerId === provider?.id) ?? null;
  const defaultModel = snapshot?.models.find(item => item.id === snapshot.defaultModel.id);
  const defaultProvider = snapshot?.providers.find(item => item.id === defaultModel?.providerId);
  const providerDirty = JSON.stringify(providerDraft) !== JSON.stringify(toProviderDraft(provider));
  const modelDirty = JSON.stringify(modelDraft) !== JSON.stringify(toModelDraft(model));
  const dirty = providerDirty || modelDirty || secret.length > 0 || importText.length > 0 || selectedImports.length > 0;
  const busy = loading || saving;
  const locked = busy || discardAction !== null;
  const modelRows = snapshot?.models.filter(item => item.providerId === provider?.id) ?? [];
  const profile: AiModelCheckProfile | undefined = provider && model && provider.execution === "cloud" && isNativeProbeDialect(provider.protocol)
    ? { id: model.id, label: model.alias, modelId: model.remoteModelId, protocol: provider.protocol, execution: "cloud", baseUrl: provider.baseUrl,
      enabled: model.effectiveEnabled, revision: model.executionRevision, credentialRevision: provider.credentialRevision,
      capabilities: model.capabilities, maxOutputTokens: model.maxOutputTokens, thinkingControl: model.thinkingControl,
      credential: { status: provider.credentialStatus, custody: provider.credentialStatus === "configured" ? "server_vault" : null },
      createdAt: model.createdAt, updatedAt: model.updatedAt, archivedAt: model.archivedAt ?? provider.archivedAt }
    : settings?.profiles.find(item => item.id === model?.id && item.revision === model.executionRevision
      && item.credentialRevision === provider?.credentialRevision);
  const canTestProtocol = (protocol: ModelProtocol) => supportsReaderActions(protocol)
    || (isNativeProbeDialect(protocol) && !!settings?.probes?.adapterVersions[protocol]);
  const host = desktopHost();
  const desktopBudget = embedded && host?.deviceSettings?.budget;
  async function finishFirstGrant(grant: DesktopModelAllowance) {
    // A user can decline the initial unlimited grant and opt into a limit later.
    // Never restore a deliberately cleared binding or redirect an existing setup.
    if (!alive.current || !snapshot || !canInitializeDefault(snapshot, settings)) return;
    const [current, routing] = await Promise.all([registry.snapshot(), api.settings()]);
    const enabled = current.models.filter(item => item.effectiveEnabled && !item.archivedAt);
    const first = enabled[0];
    if (!alive.current || !canInitializeDefault(current, routing) ||
      enabled.length !== 1 || !first?.devicePricing || first.devicePricing.source === null || first.id !== grant.profileId ||
      first.remoteModelId !== grant.modelId) return;
    const updated = await registry.setDefault({modelId:first.id, revision:current.defaultModel.revision});
    if (alive.current) {
      setSnapshot(updated);
      setNotice(text("已授权并设为默认模型。", "Authorized and set as the default model."));
    }
  }
  const device = host?.deviceSettings ?? host?.localCore;
  const localDiscovery = provider?.execution === "member_device" && !!device;
  const canDiscover = provider?.enabled && !provider.archivedAt && (localDiscovery ||
    provider.execution === "cloud" && provider.credentialStatus === "configured" && snapshot?.vaultAvailable);
  const discoveryHint = provider && !provider.archivedAt && provider.execution === "cloud" && !canDiscover
    ? !provider.enabled ? text("启用供应商后可查找模型。", "Enable the provider to find models.")
      : !snapshot?.vaultAvailable ? text("密钥保管暂不可用。", "Key storage is temporarily unavailable.")
      : text("保存密钥后可查找模型。", "Save the key to find models.") : null;
  const importIds = [...new Set([...selectedImports, ...importText.split(/\r?\n/u).map(value => value.trim()).filter(Boolean)])];

  function errorCode(caught: unknown) {
    const item = caught as { code?: string; status?: number } | null;
    setError(item?.code ?? (item?.status === 401 ? "authentication_required" : "failed"));
  }
  const errors: Record<string, string> = {
    concurrent_change: text("配置已在别处修改。请重新载入后保存。", "Settings changed elsewhere. Reload before saving."),
    invalid_input: text("请检查名称、地址、模型 ID 和限额。", "Check the name, address, model ID and limits."),
    invalid_request: text("请检查填写内容。", "Check the form values."),
    invalid_state: text("当前配置不可用，或模型 ID 已存在。", "This configuration is unavailable or the model ID already exists."),
    authentication_required: text("请重新登录。", "Sign in again."),
    vault_unavailable: text("暂时无法保存或读取密钥。", "Key storage is temporarily unavailable."),
    provider_limit: text("供应商已达 100 项上限。", "The 100-provider limit has been reached."),
    model_limit: text("模型已达 100 项上限（含已归档）。", "The 100-model limit includes archived models."),
    provider_auth_failed: text("供应商拒绝了密钥。", "The provider refused the key."),
    discovery_unavailable: text("此供应商未提供模型列表。可以手动添加模型。", "This provider has no model listing. Add a model manually."),
    local_service_unreachable: text("无法连接本机模型服务。请启动已保存地址上的服务，然后重试查找。", "Could not reach the local model service. Start it at the saved address, then try finding models again."),
    local_service_access_denied: text("本机服务拒绝了免密访问。请选择允许本机免密读取模型列表的服务。", "The local service denied keyless access. Choose a local service that allows its model list to be read without a key."),
    provider_response_invalid: text("模型服务返回的列表无法读取。请检查接口和协议后重试。", "The model list could not be read. Check the service address and protocol, then retry."),
    connection_timeout: text("连接超时。", "Connection timed out."),
    recommended_model_missing: text("这个密钥无法使用推荐模型。请检查服务商账户，或从高级接入中选用其他模型。", "The recommended model is unavailable to this key. Check the provider account or choose another model in advanced settings."),
    egress_denied: text("无法安全连接此地址。请检查供应商接口地址。", "This address could not be reached safely. Check the provider URL."),
    protocol_unavailable: text("此协议暂不可调用。", "This protocol cannot run yet."),
  };

  function stopDiscovery() {
    discoveryRequest.current?.abort();
    discoveryRequest.current = null;
    setDiscovering(false);
  }
  function clearDiscovery() {
    stopDiscovery();
    setDiscovery(null);
    setSelectedImports([]);
  }
  function choose(nextProvider: ModelProviderView | null, nextModel: ProviderModelView | null, preferredView?: SettingsView) {
    setSelection({ providerId: nextProvider?.id ?? null, modelId: nextModel?.id ?? null });
    const hasConnection = nextProvider?.credentialStatus === "configured" || nextProvider?.execution === "member_device";
    setView(nextProvider ? preferredView ?? (nextModel || hasConnection ? "models" : "connection") : "connection");
    setProviderDraft(toProviderDraft(nextProvider));
    setModelDraft(toModelDraft(nextModel));
    setSecret("");
    setImportText("");
    setDiscardAction(null);
    setError(null);
    setNotice("");
    clearDiscovery();
  }
  async function load(preferred?: SelectionUpdate) {
    readRequest.current?.abort();
    const controller = new AbortController();
    readRequest.current = controller;
    setLoading(true);
    setError(null);
    const current = () => alive.current && readRequest.current === controller && !controller.signal.aborted;
    try {
      const [next, nextSettings] = await Promise.all([registry.snapshot(controller.signal), api.settings(controller.signal)]);
      if (!current()) return false;
      const nextProvider = preferred ? next.providers.find(item => item.id === preferred.providerId) ?? null : next.providers.find(item => !item.archivedAt) ?? null;
      const nextModel = next.models.find(item => item.providerId === nextProvider?.id && (preferred ? item.id === preferred.modelId : !item.archivedAt)) ?? null;
      setSnapshot(next);
      setSettings(nextSettings);
      choose(nextProvider, nextModel, preferred?.view);
      return true;
    } catch (caught) {
      if (current()) errorCode(caught);
      return false;
    } finally {
      if (current()) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      readRequest.current?.abort();
      discoveryRequest.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!dirty && !saving) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, saving]);
  useEffect(() => {
    if (!discardAction) return;
    discardPrompt.current?.scrollIntoView({ block: "nearest" });
    discardPrompt.current?.focus({ preventScroll: true });
  }, [discardAction]);

  const close = useHistoryDialog(onClose, { enabled: !embedded, canClose: () => {
    if (writeInProgress.current) return false;
    if (!dirty) return true;
    setDiscardAction({ run: null });
    return false;
  } });
  const dialog = useModalDialog(close, false, returnFocus);
  function guarded(action: () => void) {
    if (writeInProgress.current) return;
    if (dirty) setDiscardAction({ run: action });
    else action();
  }
  function discard() {
    if (!discardAction || writeInProgress.current || loading) return;
    const action = discardAction.run;
    choose(provider, model, view);
    if (action) action();
    else close.replaceWith(() => setSecret(""));
  }
  async function mutate(work: () => Promise<SelectionUpdate | void>, success: string) {
    if (writeInProgress.current) return;
    writeInProgress.current = true;
    setSaving(true);
    setError(null);
    setNotice("");
    stopDiscovery();
    try {
      const preferred = await work();
      onChanged?.();
      if (alive.current && await load({ ...selection, view, ...preferred })) setNotice(success);
    } catch (caught) {
      if (alive.current) errorCode(caught);
    } finally {
      writeInProgress.current = false;
      if (alive.current) setSaving(false);
    }
  }
  function changeProvider(patch: Partial<CreateModelProvider["config"]>) {
    clearDiscovery();
    setProviderDraft(current => {
      const config = { ...current.config, ...patch };
      if (config.execution === "member_device") {
        config.protocol = "openai_chat";
        if (!LOCAL_AI_ENDPOINTS.some(item => item.endpoint === config.baseUrl)) config.baseUrl = LOCAL_AI_ENDPOINTS[0].endpoint;
      } else if (current.config.execution === "member_device" && patch.execution === "cloud") config.baseUrl = "";
      return { ...current, config };
    });
  }
  function saveProvider() {
    if (modelDirty || secret || importIds.length) return;
    void mutate(async () => {
      const saved = provider ? await registry.updateProvider(provider.id, { ...providerDraft, ...providerRevision(provider) })
        : await registry.createProvider(providerDraft);
      return { providerId: saved.id, modelId: selection.modelId, ...(!provider && saved.execution === "member_device" && { view: "models" as const }) };
    }, text("供应商已保存。", "Provider saved."));
  }
  function saveKey() {
    if (!provider || providerDirty || modelDirty || importIds.length || !secret.trim()) return;
    const key = secret.trim();
    setSecret("");
    void mutate(async () => {
      await registry.replaceCredential(provider.id, { ...providerRevision(provider), secret: key });
      return { ...selection, view: "models" };
    }, text("密钥已保存。", "API key saved."));
  }
  async function connect() {
    if (writeInProgress.current || !snapshot?.vaultAvailable || !api.approve || !secret.trim()) return;
    writeInProgress.current = true;
    setSaving(true);
    setError(null);
    setNotice(text("正在检查连接…", "Checking the connection…"));
    const key = secret.trim();
    setSecret("");
    try {
      const latest = await registry.snapshot();
      const pending = latest.providers.find(item => item.id === newConnectionId && !item.archivedAt);
      let connection = pending ?? await registry.createProvider({ config: {
        name: preset.name, protocol: preset.protocol, execution: "cloud", baseUrl: preset.baseUrl,
      }, enabled: true });
      if (!alive.current) return;
      setNewConnectionId(connection.id);
      connection = await registry.replaceCredential(connection.id, { ...providerRevision(connection), secret: key });
      const controller = new AbortController();
      discoveryRequest.current = controller;
      const discovery = await registry.discover(connection.id, providerRevision(connection), controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      if (!discovery.models.some(item => item.id === preset.model)) throw { code: "recommended_model_missing" };
      const saved = latest.models.find(item => item.providerId === connection.id && item.remoteModelId === preset.model && !item.archivedAt)
        ?? await registry.createModel(connection.id, { ...providerRevision(connection), enabled: true, config: {
          remoteModelId: preset.model, alias: preset.alias, thinkingControl: "thinkingControl" in preset ? preset.thinkingControl : null, capabilities: {}, price: null, maxOutputTokens: null,
        } });
      if (!alive.current) return;
      let accessHint = "";
      const deviceBudget = host?.deviceSettings?.budget;
      const pricing = deviceBudget && (await registry.snapshot()).models.find(model => model.id === saved.id)?.devicePricing;
      if (!alive.current) return;
      if (deviceBudget && !pricing) {
        accessHint = text("连接已保存。此模型尚不支持工作站调用，请选择其他模型。",
          "Connection saved. This model is unavailable in the workstation. Choose another model.");
      } else if (deviceBudget && pricing && pricing.source !== null) {
        try {
          const existing = await deviceBudget({ action: "status" });
          if (!alive.current) return;
          if (!existing.ok) throw new Error("budget_status_unavailable");
          const prior = existing.value.find(g => g.profileId === saved.id);
          if (prior && !prior.unlimited && prior.needsReauthorization) {
            accessHint = text("连接已保存。原用量上限仍保留，请在「模型外发授权」中重新确认或撤回。",
              "Connection saved. Review or revoke your previous usage limit under Model data sharing.");
          } else if (!prior) {
            setNotice(text("连接已保存。请在系统对话框中核对资料外发授权。", "Connection saved. Review data sharing in the system dialog."));
            const approved = await deviceBudget({ action: "authorize", profileId: saved.id });
            if (!alive.current) return;
            if (!approved.ok || !approved.value.some(g => g.profileId === saved.id && (g.unlimited || !g.needsReauthorization))) {
              accessHint = text("连接已保存，尚未授权外发。可稍后在「模型外发授权」中确认。",
                "Connection saved without data sharing permission. You can authorize it later under Model data sharing.");
            }
          }
        } catch {
          accessHint = text("连接已保存。暂时无法核对外发授权，请在「模型外发授权」中重试。", "Connection saved. Could not verify permission. Retry under Model data sharing.");
        }
      }
      if (!alive.current) return;
      if (!accessHint) {
        const next = await api.settings();
        if (!alive.current) return;
        const approval = next.execution?.approvals.find(item => item.profileId === saved.id);
        if (!approval?.valid) await api.approve(saved.id, { revision: saved.executionRevision, credentialRevision: connection.credentialRevision,
          approvalRevision: approval?.revision ?? 0, maxOutputTokens: approval?.maxOutputTokens ?? AI_DEFAULT_OUTPUT_CAP,
          dailyRunLimit: approval?.dailyRunLimit ?? 50 });
        if (alive.current && canInitializeDefault(latest, next)) {
          await registry.setDefault({modelId:saved.id, revision:latest.defaultModel.revision});
        }
        // Adding a provider must preserve existing routing, including a local default.
        // The role picker is the explicit way to switch the destination of research material.
      }
      if (!alive.current) return;
      onChanged?.();
      if (!await load({ providerId: connection.id, modelId: saved.id })) { setNotice(""); return; }
      setNotice(accessHint);
      setNewConnectionId(null);
      setAdding(null);
      if (!accessHint) close.replaceWith(() => { setSecret(""); onConnected?.(); });
    } catch (caught) {
      if (alive.current) { setNotice(""); errorCode(caught); }
    } finally {
      discoveryRequest.current = null;
      writeInProgress.current = false;
      if (alive.current) setSaving(false);
    }
  }
  function saveModel() {
    if (!provider || providerDirty || secret || importIds.length) return;
    void mutate(async () => {
      const config = { ...modelDraft.config, alias: modelDraft.config.alias.trim() || defaultProviderModelAlias(modelDraft.config.remoteModelId) };
      const input = { config, enabled: modelDraft.enabled, ...providerRevision(provider) };
      const saved = model ? await registry.updateModel(model.id, { ...input, modelRevision: model.revision }) : await registry.createModel(provider.id, input);
      return { providerId: provider.id, modelId: saved.id };
    }, text("模型已保存。", "Model saved."));
  }
  function addModel() {
    guarded(() => {
      choose(provider, null, "models");
      requestAnimationFrame(() => modelEditor.current?.querySelector("input")?.focus());
    });
  }
  async function connectLocal(endpoint: typeof LOCAL_AI_ENDPOINTS[number]) {
    if (!snapshot || writeInProgress.current) return;
    const existing = snapshot.providers.find(item => item.execution === "member_device" && item.baseUrl === endpoint.endpoint
      && item.enabled && !item.archivedAt);
    if (existing) {
      choose(existing, null);
      await discover(existing);
      return;
    }
    writeInProgress.current = true;
    setSaving(true);
    clearDiscovery();
    setError(null);
    try {
      const saved = await registry.createProvider({ enabled: true, config: { name: endpoint.name, protocol: "openai_chat",
        execution: "member_device", baseUrl: endpoint.endpoint } });
      if (!alive.current) return;
      setSnapshot({ ...snapshot, providers: [...snapshot.providers, saved] });
      choose(saved, null);
      onChanged?.();
      void discover(saved);
    } catch (caught) {
      if (alive.current) errorCode(caught);
    } finally {
      writeInProgress.current = false;
      if (alive.current) setSaving(false);
    }
  }
  async function discover(target: ModelProviderView) {
    clearDiscovery();
    const controller = new AbortController();
    discoveryRequest.current = controller;
    setDiscovering(true);
    setError(null);
    const current = () => alive.current && discoveryRequest.current === controller && !controller.signal.aborted;
    try {
      const result = await registry.discover(target.id, providerRevision(target), controller.signal);
      if (current() && result.providerId === target.id && result.providerRevision === target.revision
        && result.credentialRevision === target.credentialRevision) setDiscovery(result);
    } catch (caught) {
      if (current()) errorCode(caught);
    } finally {
      if (current()) setDiscovering(false);
    }
  }
  function saveImports(ids: string[]) {
    if (!provider || providerDirty || modelDirty || secret || !ids.length || ids.length > 200) return;
    void mutate(async () => {
      const next = await registry.importModels(provider.id, { ...providerRevision(provider), modelIds: ids });
      const selected = ids.length === 1 && next.models.find(item => item.providerId === provider.id && item.remoteModelId === ids[0]);
      if (adding === "local") setAdding(null);
      return { providerId: provider.id, modelId: selected ? selected.id : selection.modelId };
    }, text("模型已导入。", "Models imported."));
  }
  function bindRole(binding: AiBindingView, profileId: string | null) {
    guarded(() => void mutate(async () => { await api.bindRole(binding.role, { profileId, revision: binding.revision }); }, text("用途已保存。", "Role saved.")));
  }
  function labelWithProvider(profile: AiProfileView) {
    const ownerId = snapshot?.models.find(item => item.id === profile.id)?.providerId;
    const owner = snapshot?.providers.find(item => item.id === ownerId);
    return owner ? `${owner.name} · ${profile.label}` : profile.label;
  }
  const checkBlock: AiCheckBlock | undefined = dirty ? "draft" : locked ? "saving" : !profile?.enabled ? "disabled"
    : !snapshot?.vaultAvailable || !settings?.vaultAvailable ? "vault" : profile.credential.status !== "configured" ? "credential" : undefined;

  const content = <>
    {!embedded && <header className="ai-settings-header"><div><h2 id="ai-settings-title">{text("AI 模型设置", "AI model settings")}</h2>
      <p>{defaultModel && defaultProvider ? `${text("默认模型", "Default model")} · ${defaultProvider.name} · ${defaultModel.alias}` : text("设置供应商和模型", "Manage providers and models")}</p></div>
      <button type="button" className="button button--quiet" onClick={() => close()} disabled={saving || discardAction !== null}>{text("关闭", "Close")}</button>
    </header>}
    <div className="ai-settings-body" aria-busy={busy}>
      {error && <div role="alert" className="ai-settings-feedback"><p>{errors[error] ?? text("操作未完成，请重试。", "The operation did not complete. Try again.")}</p>
        <button type="button" className="button" disabled={locked} onClick={() => guarded(() => void load(snapshot ? { ...selection, view } : undefined))}>{text("重新载入", "Reload settings")}</button>
      </div>}
      {notice && <p role="status" className="ai-registry-status">{notice}</p>}
      {discardAction && <div role="alert" ref={discardPrompt} tabIndex={-1} className="ai-settings-discard"><p>{text("舍弃未保存的修改？", "Discard unsaved changes?")}</p><div>
        <button type="button" className="button" disabled={busy} onClick={() => setDiscardAction(null)}>{text("继续编辑", "Keep editing")}</button>
        <button type="button" className="button" disabled={busy} onClick={discard}>{text("舍弃修改", "Discard changes")}</button>
      </div></div>}
      {loading && <p role="status">{text("正在读取配置…", "Loading settings…")}</p>}
      {snapshot && <>
        <section className="ai-connections" aria-label={text("AI 连接", "AI connections")}>
          <div className="ai-settings-actions"><button type="button" className="button button--primary" disabled={locked}
            onClick={() => guarded(() => { choose(provider, model); setAdding(adding ? null : "cloud"); setEditingKey(null); })}>
            {adding ? text("返回连接列表", "Back to connections") : text("添加 AI", "Add AI")}
          </button>
            {device && !adding && <button type="button" className="button" disabled={locked} onClick={() => guarded(() => {
              choose(null, null);
              setEditingKey(null);
              setAdvanced(false);
              setAdding("local");
            })}>{text("连接本机模型", "Connect a local model")}</button>}
          </div>
          {adding === "local" ? <div className="ai-connection-form">
            <div className="ai-settings-actions" role="group" aria-label={text("本机服务", "Local server")}>
              {LOCAL_AI_ENDPOINTS.map(endpoint => <button type="button" className="button" key={endpoint.endpoint}
                disabled={locked || (discovering && provider?.baseUrl === endpoint.endpoint)} aria-pressed={provider?.baseUrl === endpoint.endpoint}
                onClick={() => void connectLocal(endpoint)}>{endpoint.name}</button>)}
            </div>
            {discovering && <p role="status">{text("正在查找模型…", "Finding models…")}</p>}
            {discovery && <div className="ai-registry-discovered">
              {!discovery.models.length && <p>{text("当前服务没有可用模型。请加载模型后重新选择服务。", "Load a model, then select the service again.")}</p>}
              {discovery.models.map(item => {
                const saved = modelRows.find(row => row.remoteModelId === item.id);
                return <button key={item.id} type="button" className="button" disabled={locked} onClick={() => {
                  if (!saved) { saveImports([item.id]); return; }
                  choose(provider, saved);
                  setAdding(null);
                  setAdvanced(true);
                  if (saved.archivedAt) setShowArchived(true);
                }}>{item.id}{saved ? text(" · 管理", " · Manage") : text(" · 启用", " · Enable")}</button>;
              })}
              {discovery.truncated && <p>{text("服务只返回了部分模型。", "The service returned a partial list.")}</p>}
            </div>}
          </div> : adding === "cloud" ? <form className="ai-connection-form" onSubmit={event => { event.preventDefault(); void connect(); }}>
            <label>{text("服务商", "Provider")}<select value={preset.id} disabled={locked} onChange={event => {
              const selected = AI_CONNECTION_PRESETS.find(item => item.id === event.target.value);
              if (!selected) return;
              setPreset(selected); setNewConnectionId(null); setSecret(""); setError(null);
            }}>
              {AI_CONNECTION_PRESETS.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <label>{text("API 密钥", "API key")}<input type="password" autoComplete="off" required maxLength={8192} value={secret}
              disabled={locked || !snapshot.vaultAvailable} onChange={event => setSecret(event.target.value)} /></label>
            <p>{text(`使用 ${preset.alias}。问题会发送给 ${preset.name}，服务商按其价格计费。选择文献时，可把相关原文一并发送。`,
              `Uses ${preset.alias}. Your questions go to ${preset.name}, which bills at its own rates. Choosing a document may also send relevant passages.`)}</p>
            <div className="ai-settings-actions"><button className="button button--primary" disabled={locked || !snapshot.vaultAvailable || !api.approve || !secret.trim()}>
              {!canInitializeDefault(snapshot, settings)
                ? text("保存连接，保留现有模型分配", "Save connection and keep model assignments")
                : text("保存并开始使用", "Save and start using")}
            </button><button type="button" className="button button--quiet" disabled={locked} onClick={() => guarded(() => {
              setAdding(null); setAdvanced(true); choose(null, null);
            })}>{text("自定义或本机接入", "Custom or local connection")}</button></div>
          </form> : <ul className="ai-connection-list">
            {snapshot.providers.filter(item => !item.archivedAt).map(item => {
              const available = snapshot.models.filter(child => child.providerId === item.id && child.effectiveEnabled && !child.archivedAt);
              return <li key={item.id}><div><strong>{item.name}</strong><p>{!item.enabled ? text("已停用", "Disabled")
                : item.execution === "member_device" ? text("本机", "On this device")
                : item.credentialStatus === "configured" ? text("密钥已保存", "Key saved") : text("需要密钥", "Key required")}</p>
                {available.map(child => {
                  const approval = settings?.execution?.approvals.find(item => item.profileId === child.id);
                  const valid = approval?.valid && approval.profileRevision === child.executionRevision && approval.credentialRevision === item.credentialRevision;
                  return <p key={child.id}>{child.alias}{child.id === snapshot.defaultModel.id ? text(" · 默认", " · Default") : ""}
                    {!desktopBudget && item.execution === "cloud" && item.credentialStatus === "configured" && (valid
                      ? text(" · 已允许使用", " · Usage allowed") : text(" · 待确认费用", " · Usage approval needed"))}</p>;
                })}
              </div><div className="ai-settings-actions">
                {item.execution === "cloud" && <button type="button" className="button" disabled={locked} onClick={() => guarded(() => {
                  choose(item, available[0] ?? null); setEditingKey(item.id);
                })}>{item.credentialStatus === "configured" ? text("更换密钥", "Replace key") : text("添加密钥", "Add key")}</button>}
                <button type="button" className="button button--quiet" disabled={locked} onClick={() => guarded(() => {
                  choose(item, available[0] ?? null); setAdvanced(true); setEditingKey(null);
                })}>{text("管理", "Manage")}</button>
                <button type="button" className="button button--quiet" disabled={locked}
                  onClick={() => guarded(() => setRemoving(item.id))}>{text("移除连接", "Remove connection")}</button>
              </div>
              {editingKey === item.id && <form className="ai-connection-form" onSubmit={event => { event.preventDefault(); saveKey(); }}>
                <label>{text("新密钥", "New API key")}<input type="password" autoComplete="off" maxLength={8192} value={secret}
                  disabled={locked || !snapshot.vaultAvailable} onChange={event => setSecret(event.target.value)} /></label>
                <button className="button button--primary" disabled={locked || !secret.trim()}>{text("保存密钥", "Save key")}</button>
              </form>}
              {removing === item.id && <div className="ai-connection-form">
                <p>{text("这会撤销已保存的密钥，并将此连接移到已归档。", "This revokes the saved key and archives this connection.")}</p>
                <div className="ai-settings-actions"><button type="button" className="button" disabled={locked}
                  onClick={() => void mutate(async () => {
                    await registry.archiveProvider(item.id, providerRevision(item));
                    setRemoving(null);
                    return { providerId: null, modelId: null };
                  }, text("连接已移除。", "Connection removed."))}>{text("确认移除", "Confirm removal")}</button>
                <button type="button" className="button button--quiet" onClick={() => setRemoving(null)}>{text("取消", "Cancel")}</button></div>
              </div>}
              </li>;
            })}
          </ul>}
          {embedded && !advanced && !adding && settings && (settings.profiles.filter(p => p.enabled && !p.archivedAt).length > 1 ||
            settings.bindings.some(b => b.role === "research" && b.profileId)) &&
            <AiRoleSelect role="research" title={text("研究默认模型", "Research default model")} snapshot={settings} locked={locked}
              bindRole={bindRole} modelLabel={labelWithProvider} />}
          {!adding && <button type="button" className="button button--quiet" aria-expanded={advanced} disabled={locked} onClick={() => setAdvanced(!advanced)}>
            {text("高级接入与诊断", "Advanced connections and diagnostics")}
          </button>}
        </section>
        {advanced && !adding && <>
        <div className="ai-settings-layout">
          <nav className="ai-settings-profiles" aria-label={text("供应商", "Providers")}>
            <button type="button" className="button" disabled={locked} onClick={() => guarded(() => choose(null, null))}>{text("新建供应商", "New provider")}</button>
            <label className="ai-settings-check"><input type="checkbox" checked={showArchived} disabled={locked} onChange={event => setShowArchived(event.target.checked)} />{text("显示已归档", "Show archived")}</label>
            <div className="ai-settings-profile-list">{snapshot.providers.filter(item => showArchived || !item.archivedAt || item.id === provider?.id).map(item =>
              <button key={item.id} type="button" className="ai-settings-profile" aria-pressed={item.id === provider?.id} disabled={locked}
                onClick={() => item.id !== provider?.id && guarded(() => choose(item, snapshot.models.find(child => child.providerId === item.id && !child.archivedAt) ?? null))}>
                <strong>{item.name}</strong><span>{item.archivedAt ? text("已归档", "Archived") : !item.enabled ? text("已停用", "Disabled") : protocolNames[item.protocol]}</span>
              </button>)}</div>
          </nav>
          <section className="ai-registry-main" aria-label={text("连接与模型", "Connection and models")}>
            <h3>{provider?.name ?? text("新建供应商", "New provider")}</h3>
            {provider && <div className="ai-settings-actions ai-registry-views" role="group" aria-label={text("供应商设置分区", "Provider settings section")}>
              <button type="button" className="button" aria-pressed={view === "models"} disabled={locked}
                onClick={() => view !== "models" && guarded(() => setView("models"))}>{text("模型", "Models")}</button>
              <button type="button" className="button" aria-pressed={view === "connection"} disabled={locked}
                onClick={() => view !== "connection" && guarded(() => { clearDiscovery(); setView("connection"); })}>{text("连接", "Connection")}</button>
            </div>}
            {view === "connection" && <><form onSubmit={event => { event.preventDefault(); saveProvider(); }}>
              <fieldset className="ai-settings-fields" disabled={locked || !!provider?.archivedAt || modelDirty || !!secret || importIds.length > 0}>
                <label>{text("供应商名称", "Provider name")}<input required maxLength={120} value={providerDraft.config.name} onChange={event => changeProvider({ name: event.target.value })} /></label>
                <label>{text("协议", "Protocol")}<select value={providerDraft.config.protocol} disabled={providerDraft.config.execution === "member_device"}
                  onChange={event => changeProvider({ protocol: event.target.value as ModelProtocol })}>
                  {Object.entries(protocolNames).map(([value, name]) => <option key={value} value={value}>{name}{!canTestProtocol(value as ModelProtocol) ? text("（暂不支持能力测试）", " (tests unavailable)") : ""}</option>)}
                </select></label>
                <label>{text("运行位置", "Execution location")}<select value={providerDraft.config.execution} onChange={event => changeProvider({ execution: event.target.value as CreateModelProvider["config"]["execution"] })}>
                  <option value="cloud">{text("云端", "Cloud")}</option><option value="member_device">{text("我的设备", "My device")}</option>
                </select></label>
                {providerDraft.config.execution === "member_device" ? <label>{text("本机服务", "Local server")}<select value={providerDraft.config.baseUrl} onChange={event => changeProvider({ baseUrl: event.target.value })}>
                  {LOCAL_AI_ENDPOINTS.map(item => <option key={item.endpoint} value={item.endpoint}>{item.name}</option>)}
                </select></label> : <label className="ai-settings-wide">{text("API 地址", "API base URL")}<input required type="url" maxLength={2048} placeholder="https://…" value={providerDraft.config.baseUrl}
                  onChange={event => changeProvider({ baseUrl: event.target.value })} /></label>}
                <label className="ai-settings-check ai-settings-wide"><input type="checkbox" checked={providerDraft.enabled} onChange={event => setProviderDraft(current => ({ ...current, enabled: event.target.checked }))} />{text("启用供应商", "Enable provider")}</label>
                <div className="ai-settings-actions ai-settings-wide"><button className="button button--primary" disabled={!providerDirty || modelDirty || !!secret || importIds.length > 0}>{text("保存供应商", "Save provider")}</button></div>
              </fieldset>
            </form>
            {provider && <>
              <div className="ai-settings-actions ai-registry-lifecycle"><button type="button" className="button button--quiet" disabled={locked} onClick={() => guarded(() => void mutate(async () => {
                if (provider.archivedAt) await registry.restoreProvider(provider.id, providerRevision(provider));
                else await registry.archiveProvider(provider.id, providerRevision(provider));
              }, provider.archivedAt ? text("供应商已恢复，仍为停用。", "Provider restored and disabled.") : text("供应商已归档，密钥已撤销。", "Provider archived and key revoked.")))}>
                {provider.archivedAt ? text("恢复供应商", "Restore provider") : text("归档供应商", "Archive provider")}</button></div>
              {provider.execution === "cloud" && !provider.archivedAt && <section className="ai-settings-credential" aria-label={text("密钥", "API key")}>
                <h4>{text("密钥", "API key")} · {provider.credentialStatus === "configured" ? text("已保存", "Saved") : provider.credentialStatus === "revoked" ? text("已撤销", "Revoked") : text("未配置", "Missing")}</h4>
                <form className="ai-registry-key" onSubmit={event => { event.preventDefault(); saveKey(); }}>
                  <label>{text("新密钥", "New API key")}<input type="password" autoComplete="off" maxLength={8192} value={secret} disabled={locked || providerDirty || modelDirty || importIds.length > 0 || !snapshot.vaultAvailable} onChange={event => setSecret(event.target.value)} /></label>
                  <div className="ai-settings-actions"><button className="button" disabled={locked || providerDirty || modelDirty || !secret.trim() || !snapshot.vaultAvailable || importIds.length > 0}>{text("保存密钥", "Save key")}</button>
                    {provider.credentialStatus === "configured" && <button type="button" className="button button--quiet" disabled={locked} onClick={() => guarded(() => void mutate(async () => {
                      await registry.revokeCredential(provider.id, providerRevision(provider));
                    }, text("密钥已撤销。", "API key revoked.")))}>{text("撤销密钥", "Revoke key")}</button>}</div>
                </form>
              </section>}
            </>}
            </>}
            {provider && view === "models" && <section className="ai-registry-models" aria-label={text("模型管理", "Model management")}>
                {!canTestProtocol(provider.protocol) && <p className="ai-registry-muted">{text("此服务暂不支持该协议的能力测试。", "Capability tests for this protocol are unavailable on this server.")}</p>}
                <div className="ai-settings-actions">
                  <button type="button" className="button" disabled={locked || !!provider.archivedAt} onClick={addModel}>{text("添加模型", "Add model")}</button>
                  {(localDiscovery || provider.execution === "cloud") && <button type="button" className="button" disabled={locked || (!discovering && (!canDiscover || dirty))}
                    onClick={() => discovering ? clearDiscovery() : void discover(provider)}>{discovering ? text("停止查找", "Stop discovery") : text("查找模型", "Find models")}</button>}
                </div>
                {discoveryHint && <p className="ai-registry-muted">{discoveryHint}</p>}
                {localDiscovery && <p className="ai-registry-muted">{text(`从 ${provider.baseUrl} 读取已安装的模型 ID。`, `Read the installed model IDs from ${provider.baseUrl}.`)}</p>}
                {discovering && <p role="status">{text("正在查找模型…", "Finding models…")}</p>}
                <div className="ai-registry-model-list" aria-label={text("已保存模型", "Saved models")}>{modelRows.filter(item => showArchived || !item.archivedAt || item.id === model?.id).map(item =>
                  <button type="button" key={item.id} className="ai-settings-profile" aria-pressed={item.id === model?.id} disabled={locked} onClick={() => item.id !== model?.id && guarded(() => choose(provider, item))}>
                    <strong>{item.alias}{item.id === snapshot.defaultModel.id ? text(" · 默认", " · Default") : ""}</strong>
                    <span>{item.remoteModelId}{item.archivedAt ? text(" · 已归档", " · Archived") : !item.effectiveEnabled ? text(" · 已停用", " · Disabled") : ""}</span>
                  </button>)}</div>
                {!provider.archivedAt && <details className="ai-registry-options" open={discovery !== null ? true : undefined}>
                  <summary>{text("导入模型", "Import models")}</summary>
                  {discovery && <><p className="ai-registry-muted">{discovery.truncated ? text("已显示供应商返回的部分模型。", "Showing part of the provider's model list.")
                    : text(`找到 ${discovery.models.length} 个模型。`, `Found ${discovery.models.length} models.`)}</p>
                    <div className="ai-registry-discovered">{discovery.models.map(item => {
                      const saved = modelRows.some(row => row.remoteModelId === item.id);
                      return <label className="ai-settings-check" key={item.id}><input type="checkbox" disabled={locked || saved || providerDirty || modelDirty || !!secret} checked={saved || selectedImports.includes(item.id)}
                        onChange={event => setSelectedImports(current => event.target.checked ? [...current, item.id] : current.filter(value => value !== item.id))} />{item.id}</label>;
                    })}</div></>}
                  <label>{text("模型 ID（每行一个）", "Model IDs, one per line")}<textarea rows={3} maxLength={102600} value={importText} disabled={locked || providerDirty || modelDirty || !!secret} onChange={event => setImportText(event.target.value)} /></label>
                  <button type="button" className="button" disabled={locked || providerDirty || modelDirty || !!secret || importIds.length === 0 || importIds.length > 200} onClick={() => saveImports(importIds)}>{text("导入所选模型", "Import selected models")}</button>
                </details>}
                {(model || !provider.archivedAt) && <form ref={modelEditor} className="ai-registry-model-editor" onSubmit={event => { event.preventDefault(); saveModel(); }}>
                  <h4>{model?.alias ?? text("新模型", "New model")}</h4>
                  <fieldset className="ai-settings-fields" disabled={locked || !!provider.archivedAt || !!model?.archivedAt || providerDirty || !!secret || importIds.length > 0}>
                    <AiRegistryModelFields config={modelDraft.config} onChange={patch => setModelDraft(current => ({ ...current, config: { ...current.config, ...patch } }))} />
                    <label className="ai-settings-check ai-settings-wide"><input type="checkbox" checked={modelDraft.enabled} onChange={event => setModelDraft(current => ({ ...current, enabled: event.target.checked }))} />{text("启用模型", "Enable model")}</label>
                    <div className="ai-settings-actions ai-settings-wide"><button className="button button--primary" disabled={!modelDirty || !!secret || importIds.length > 0}>{text("保存模型", "Save model")}</button></div>
                  </fieldset>
                </form>}
                {model && <div className="ai-settings-actions ai-registry-lifecycle">
                  {model.effectiveEnabled && supportsReaderActions(provider.protocol) && model.id !== snapshot.defaultModel.id && <button type="button" className="button" disabled={locked}
                    onClick={() => guarded(() => void mutate(async () => { await registry.setDefault({ modelId: model.id, revision: snapshot.defaultModel.revision }); }, text("默认模型已设置。", "Default model set.")))}>{text("设为默认", "Set as default")}</button>}
                  {model.id === snapshot.defaultModel.id && <button type="button" className="button button--quiet" disabled={locked}
                    onClick={() => guarded(() => void mutate(async () => { await registry.setDefault({ modelId: null, revision: snapshot.defaultModel.revision }); }, text("默认模型已清除。", "Default model cleared.")))}>{text("取消默认", "Clear default")}</button>}
                  <button type="button" className="button button--quiet" disabled={locked || !!provider.archivedAt} onClick={() => guarded(() => void mutate(async () => {
                    const revision = { ...providerRevision(provider), modelRevision: model.revision };
                    if (model.archivedAt) await registry.restoreModel(model.id, revision);
                    else await registry.archiveModel(model.id, revision);
                  }, model.archivedAt ? text("模型已恢复，仍为停用。", "Model restored and disabled.") : text("模型已归档。", "Model archived.")))}>{model.archivedAt ? text("恢复模型", "Restore model") : text("归档模型", "Archive model")}</button>
                </div>}
                {profile && settings && <AiSavedModelChecks key={profile.id} api={api} profile={profile} snapshot={settings} setSnapshot={setSettings}
                  configDirty={dirty} {...(checkBlock ? { blockedReason: checkBlock } : {})} />}
            </section>}
          </section>
        </div>
        {settings && <AiSettingsExtras api={api} snapshot={settings} locked={locked} bindRole={bindRole} modelLabel={labelWithProvider} hideDefault />}
        </>}
      </>}
    </div>
  </>;
  return embedded ? <>
    {desktopBudget && snapshot && <DesktopModelBudget snapshot={snapshot} budget={desktopBudget}
      zh={language === "zh-CN"} onChanged={onChanged} onFirstGrant={finishFirstGrant} />}
    <section className="ai-settings ai-settings--embedded">{content}</section>
  </>
    : <dialog ref={dialog} className="ai-settings" aria-labelledby="ai-settings-title">{content}</dialog>;
}
