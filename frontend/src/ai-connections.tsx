import { useEffect, useRef, useState } from "react";
import type { AiSettingsSnapshot } from "../../backend/src/ai-gateway/public-contracts.ts";
import type { ModelProviderView, ModelRegistrySnapshot, ProviderModelView } from "../../backend/src/model-providers/contracts.ts";
import { defaultProviderModelAlias } from "../../backend/src/model-providers/policy.ts";
import type { AiGatewayApi, ModelRegistryApi } from "./ai-gateway-api.ts";
import { AI_SERVICES, aiServiceMessage, type AiService } from "./ai-services.ts";
import { aiRoleNames } from "./ai-settings-sections.tsx";
import { AI_DEFAULT_OUTPUT_CAP } from "./ai-usage-approval.tsx";
import { defaultDeviceAllowance, type DesktopBudgetInput, type DesktopModelAllowance } from "./desktop-host.ts";
import { useLanguage } from "./i18n-react.tsx";
import "./settings-list.css";

type Budget = (input: DesktopBudgetInput) => Promise<{ ok: true; value: DesktopModelAllowance[] } | { ok: false; code: string }>;
type View = { at: "list" } | { at: "services" } | { at: "connect"; service: AiService }
  | { at: "model"; provider: ModelProviderView; found: string[]; problem?: string | undefined } | { at: "edit"; id: string };
type State = { registry: ModelRegistrySnapshot; settings: AiSettingsSnapshot; grants: DesktopModelAllowance[] };
type Choice = { id: string; alias?: string; thinkingControl?: ProviderModelView["thinkingControl"] };
const revisionOf = (provider: ModelProviderView) => ({ providerRevision: provider.revision, credentialRevision: provider.credentialRevision });
const codeOf = (caught: unknown) => (caught as { code?: string } | null)?.code ?? "failed";
const allowed = (grant: DesktopModelAllowance | undefined) => !!grant && (!!grant.unlimited || !grant.needsReauthorization && (grant.expiresAt === null || Date.parse(grant.expiresAt) > Date.now()));

/** Choose the model for everyday work and connect a service in one step: choose it, paste the key, allow it. Everything else is folded away. */
export function AiConnections({ api, registry, budget, onChanged, advanced }: {
  api: AiGatewayApi; registry: ModelRegistryApi; budget: Budget; onChanged?: () => void;
  /** The full registry, for people who need roles, manual models or checks. */
  advanced: (changed: () => void) => React.ReactNode;
}) {
  const zh = useLanguage().language === "zh-CN";
  const tr = (cn: string, en: string) => zh ? cn : en;
  const [state, setState] = useState<State>();
  const [view, setView] = useState<View>({ at: "list" });
  const [busy, setBusy] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState("");
  const [removing, setRemoving] = useState<string>();
  const [all, setAll] = useState(false);
  const [more, setMore] = useState(false);
  const alive = useRef(true), request = useRef<AbortController | null>(null);

  async function load(signal?: AbortSignal) {
    const [snapshot, settings, grants] = await Promise.all([registry.snapshot(signal), api.settings(signal), budget({ action: "status" })]);
    if (!alive.current || signal?.aborted) return undefined;
    const next = { registry: snapshot, settings, grants: grants.ok ? grants.value : [] };
    setState(next);
    return next;
  }
  useEffect(() => {
    alive.current = true;
    const opening = new AbortController();
    load(opening.signal).catch(caught => { if (alive.current && !opening.signal.aborted) setProblem(codeOf(caught)); });
    return () => { alive.current = false; opening.abort(); request.current?.abort(); };
  }, [registry]);

  /** One change at a time; whatever happens, the list shows what Core holds now. */
  async function run(id: string, work: (signal: AbortSignal) => Promise<string | void>) {
    if (busy) return;
    const current = request.current = new AbortController();
    setBusy(id); setProblem(undefined); setNotice("");
    try {
      const message = await work(current.signal);
      if (alive.current) setNotice(message ?? "");
    } catch (caught) {
      if (alive.current && !current.signal.aborted) setProblem(codeOf(caught));
    }
    try { await load(); } catch { /* The list keeps what it had. */ }
    if (alive.current) setBusy(undefined);
    onChanged?.();
  }

  /** Research material only leaves after the researcher agreed in the system window. An earlier limit is kept. */
  async function permit(model: ProviderModelView, provider: ModelProviderView) {
    if (provider.execution === "cloud") {
      const status = await budget({ action: "status" });
      if (!status.ok) throw { code: "budget_unavailable" };
      const grant = status.value.find(item => item.profileId === model.id);
      if (!allowed(grant)) {
        const reply = await budget(grant && !grant.unlimited ? { action: "approve", profileId: model.id, maxCalls: grant.maxCalls, maxInputTokens: grant.maxInputTokens,
          maxOutputTokens: grant.maxOutputTokens, maxCostMicros: grant.maxCostMicros, hours: null } : { action: "authorize", profileId: model.id });
        if (!reply.ok || !allowed(reply.value.find(item => item.profileId === model.id))) throw { code: "not_allowed" };
      }
    }
    const { execution } = await api.settings(), approval = execution?.approvals.find(item => item.profileId === model.id);
    if (provider.execution === "cloud" && api.approve && execution && !approval?.valid) await api.approve(model.id, { revision: model.executionRevision,
      credentialRevision: provider.credentialRevision, approvalRevision: approval?.revision ?? 0,
      maxOutputTokens: approval?.maxOutputTokens ?? AI_DEFAULT_OUTPUT_CAP, dailyRunLimit: approval?.dailyRunLimit ?? 500 });
  }
  async function makeUsual(id: string) {
    const { defaultModel } = await registry.snapshot();
    if (defaultModel.id !== id) await registry.setDefault({ modelId: id, revision: defaultModel.revision });
  }
  /** Adds the model, asks for permission and uses it when nothing else is in use yet, or in place of the model being changed. */
  async function adopt(providerId: string, choice: Choice, replaces?: string) {
    const before = await registry.snapshot(), provider = before.providers.find(item => item.id === providerId)!;
    const known = before.models.find(item => item.providerId === providerId && item.remoteModelId === choice.id && !item.archivedAt);
    const saved = known ?? await registry.createModel(providerId, { ...revisionOf(provider), enabled: true, config: { remoteModelId: choice.id,
      alias: choice.alias ?? defaultProviderModelAlias(choice.id), thinkingControl: choice.thinkingControl ?? null, capabilities: {}, price: null, maxOutputTokens: null } });
    if (known && !known.enabled) await registry.updateModel(known.id, { ...revisionOf(provider), modelRevision: known.revision, enabled: true, config: { remoteModelId: known.remoteModelId, alias: known.alias,
      thinkingControl: known.thinkingControl, maxOutputTokens: known.maxOutputTokens, capabilities: known.capabilities, price: known.price } });
    const { models } = await registry.snapshot(), model = models.find(item => item.id === saved.id) ?? saved;
    setView({ at: "list" });
    if (!model.devicePricing) throw { code: "model_unusable" };
    await permit(model, provider);
    const usual = before.models.find(item => item.id === before.defaultModel.id);
    if (usual?.effectiveEnabled && !usual.archivedAt && usual.id !== replaces) return tr(`${model.alias} 已连接。想平时用它，就在列表里选中它。`, `${model.alias} is connected. Select it in the list to use it every day.`);
    await makeUsual(model.id);
    return tr(`${model.alias} 已可以使用。`, `${model.alias} is ready to use.`);
  }

  const models = (state?.registry.models ?? []).filter(item => !item.archivedAt && item.enabled).flatMap(model => {
    const provider = state!.registry.providers.find(item => item.id === model.providerId && !item.archivedAt && item.enabled);
    return provider ? [{ model, provider, grant: state!.grants.find(item => item.profileId === model.id), usual: state!.registry.defaultModel.id === model.id }] : [];
  }).sort((a, b) => Number(b.usual) - Number(a.usual) || Number(!!b.grant) - Number(!!a.grant));
  const shown = all || models.length < 9 ? models : models.slice(0, 7);
  const apart = (state?.settings.bindings ?? []).filter(item => item.role !== "default" && item.profileId && item.profileId !== state!.registry.defaultModel.id);
  const alert = problem && <p role="alert" className="settings-problem">{aiServiceMessage(problem, zh)}</p>;

  if (view.at === "services") return <section className="settings-section">
    <button type="button" className="settings-back" onClick={() => setView({ at: "list" })}>{tr("← 返回", "← Back")}</button>
    <h2>{tr("添加 AI 服务", "Add an AI service")}</h2>
    <p className="settings-lead">{tr("已有哪家的账户就选哪家。以后可以再加，也可以随时换。", "Choose a service where you have an account. You can add more and switch at any time.")}</p>
    <ul className="settings-choices">{AI_SERVICES.map(service => <li key={service.id}>
      <button type="button" onClick={() => { setProblem(undefined); setView({ at: "connect", service }); }}><strong>{service.name[zh ? 0 : 1]}</strong><span>{service.about[zh ? 0 : 1]}</span></button></li>)}</ul>
  </section>;
  if (view.at === "connect") return <ConnectForm key={view.service.id} service={view.service} registry={registry} vault={state?.registry.vaultAvailable ?? true} zh={zh}
    onCancel={() => setView({ at: "services" })} onConnected={(provider, found, missing) => {
      onChanged?.();
      const { model } = view.service;
      if (model && found.includes(model.id)) { setView({ at: "list" }); void run("connect", () => adopt(provider.id, model)); }
      else setView({ at: "model", provider, found, problem: missing });
    }} />;
  if (view.at === "model") return <ModelForm {...view} zh={zh} busy={!!busy} alert={alert} onCancel={() => { setView({ at: "list" }); void load().catch(() => {}); }}
    onChoose={id => void run("connect", () => adopt(view.provider.id, { id }))} />;
  const editing = view.at === "edit" ? models.find(item => item.model.id === view.id) : undefined;
  if (editing) return <EditForm key={editing.model.id} {...editing} zh={zh} busy={!!busy} alert={alert} onCancel={() => setView({ at: "list" })}
    onOther={() => void run(editing.model.id, async signal => {
      const found = await registry.discover(editing.provider.id, revisionOf(editing.provider), signal);
      setView({ at: "model", provider: editing.provider, found: found.models.map(item => item.id) });
    })}
    onRevoke={() => void run(editing.model.id, async () => { await budget({ action: "revoke", profileId: editing.model.id }); setView({ at: "list" }); })}
    onSave={change => void run(editing.model.id, async signal => {
      let { model, provider } = editing;
      if (change.alias !== model.alias) model = await registry.updateModel(model.id, { ...revisionOf(provider), modelRevision: model.revision, enabled: true, config: { remoteModelId: model.remoteModelId,
        alias: change.alias, thinkingControl: model.thinkingControl, maxOutputTokens: model.maxOutputTokens, capabilities: model.capabilities, price: model.price } });
      if (change.key) {
        provider = await registry.replaceCredential(provider.id, { ...revisionOf(provider), secret: change.key });
        await registry.discover(provider.id, revisionOf(provider), signal);
      }
      if (change.limit !== undefined) {
        if (change.limit === null) await budget({ action: "revoke", profileId: model.id });
        const reply = await budget(change.limit === null ? { action: "authorize", profileId: model.id }
          : { action: "approve", profileId: model.id, ...defaultDeviceAllowance, maxCostMicros: Math.round(change.limit * 1e6) });
        if (!reply.ok || !allowed(reply.value.find(item => item.profileId === model.id))) throw { code: "not_allowed" };
      }
      setView({ at: "list" });
      return tr("已保存。", "Saved.");
    })} />;

  return <>
    <section className="settings-section">
      <h2>{tr("平时用哪个模型", "The model for everyday work")}</h2>
      <p className="settings-lead">{tr("助手、划词解释和资料整理都用它，随时可以换。提问时只把回答需要的资料发给选中的服务，并且只在你允许之后。",
        "The assistant, explanations and cataloguing use it, and you can switch at any time. Only the material a question needs goes to the chosen service, and only after you allowed it.")}</p>
      {alert}
      {notice && <p role="status" className="settings-notice">{notice}</p>}
      <ul className="settings-list" aria-busy={!state && !problem}>
        {shown.map(({ model, provider, grant, usual }) => {
          const local = provider.execution === "member_device", keyless = !local && provider.credentialStatus !== "configured", ready = local || !keyless && allowed(grant);
          return <li key={model.id} className="settings-row">
            <label><input type="radio" name="ai-model" checked={usual} disabled={!!busy || keyless}
              onChange={() => void run(model.id, async () => { await permit(model, provider); await makeUsual(model.id); })} />
              <span className="settings-row__text"><strong>{model.alias}</strong><small>{[provider.name === model.alias ? "" : provider.name,
                local ? tr("在这台电脑上运行，免费，资料不外发", "Runs on this computer for free, nothing is sent out") : keyless ? tr("还没有密钥", "Key missing")
                  : !grant ? tr("还没有允许发送资料", "Sending material is not allowed yet") : !allowed(grant) ? tr("需要重新确认", "Needs to be allowed again")
                    : grant.unlimited ? tr("按服务的价格收费，没有设上限", "Charged by the service, no limit set") : tr(`费用上限 ${(grant.maxCostMicros / 1e6).toFixed(2)} 美元`, `Limit USD ${(grant.maxCostMicros / 1e6).toFixed(2)}`),
              ].filter(Boolean).join(" · ")}</small></span></label>
            <span className="settings-row__actions">
              {busy === model.id && <span role="status">{tr("正在处理…", "Working…")}</span>}
              {removing === model.id ? <><span>{tr("移除它？", "Remove it?")}</span>
                <button type="button" className="settings-link settings-link--danger" autoFocus disabled={!!busy} onClick={() => { setRemoving(undefined); void run(model.id, async () => {
                  // The last model of a service takes the connection and its key with it.
                  if (models.some(item => item.provider.id === provider.id && item.model.id !== model.id)) await registry.archiveModel(model.id, { ...revisionOf(provider), modelRevision: model.revision });
                  else await registry.archiveProvider(provider.id, revisionOf(provider));
                  return tr("已移除，保存的密钥也已删除或仍由同一服务的其他模型使用。", "Removed. Its key is deleted, or still used by another model of the same service.");
                }); }}>{tr("移除", "Remove")}</button>
                <button type="button" className="settings-link" onClick={() => setRemoving(undefined)}>{tr("保留", "Keep")}</button></>
              : <>{!local && !keyless && !ready && <button type="button" className="settings-link" disabled={!!busy} onClick={() => void run(model.id, () => permit(model, provider))}>{tr("允许", "Allow")}</button>}
                {!keyless && <button type="button" className="settings-link" disabled={!!busy} onClick={() => void run(model.id, async signal => {
                  const { models: listed } = await registry.discover(provider.id, revisionOf(provider), signal);
                  return listed.some(item => item.id === model.remoteModelId) ? tr(`${provider.name} 连接正常。`, `${provider.name} is connected.`)
                    : tr(`${provider.name} 连接正常，但它现在没有列出 ${model.remoteModelId}。如果提问失败，请在「修改」里换一个模型。`, `${provider.name} is connected but does not list ${model.remoteModelId} now. If questions fail, choose another model under Edit.`);
                })}>{tr("检查连接", "Check")}</button>}
                <button type="button" className="settings-link" disabled={!!busy} onClick={() => { setProblem(undefined); setNotice(""); setView({ at: "edit", id: model.id }); }}>{tr("修改", "Edit")}</button>
                <button type="button" className="settings-link" disabled={!!busy} onClick={() => setRemoving(model.id)}>{tr("移除", "Remove")}</button></>}
            </span></li>;
        })}
        {state && !models.length && <li className="settings-row settings-row--empty">{tr("还没有连接 AI。检索、阅读和写作不受影响，需要助手时再添加。", "No AI is connected yet. Searching, reading and writing work without it.")}</li>}
      </ul>
      {shown.length < models.length && <button type="button" className="settings-link" onClick={() => setAll(true)}>{tr(`显示全部 ${models.length} 个`, `Show all ${models.length}`)}</button>}
      <button type="button" className="settings-add" disabled={!state || !!busy} onClick={() => { setProblem(undefined); setNotice(""); setView({ at: "services" }); }}>{tr("＋ 添加 AI 服务", "+ Add an AI service")}</button>
      {busy === "connect" && <p role="status">{tr("正在完成连接，请在弹出的系统窗口里确认。", "Finishing the connection. Please confirm in the system window.")}</p>}
      {apart.map(item => <p key={item.role} className="settings-lead">{tr(`「${aiRoleNames[item.role][0]}」另外指定了 ${state!.registry.models.find(model => model.id === item.profileId)?.alias ?? "其他模型"}。`,
        `${aiRoleNames[item.role][1]} uses ${state!.registry.models.find(model => model.id === item.profileId)?.alias ?? "another model"}.`)}{" "}
        <button type="button" className="settings-link" disabled={!!busy} onClick={() => void run(item.role, async () => { await api.bindRole(item.role, { profileId: null, revision: item.revision }); })}>{tr("改用平时的模型", "Use the everyday model")}</button></p>)}
    </section>
    <details className="settings-more" onToggle={event => setMore(event.currentTarget.open)}><summary>{tr("高级设置", "Advanced settings")}</summary>
      {more && advanced(() => { void load().catch(() => {}); onChanged?.(); })}</details>
  </>;
}

function ConnectForm({ service, registry, vault, zh, onConnected, onCancel }: { service: AiService; registry: ModelRegistryApi; vault: boolean; zh: boolean;
  onConnected(provider: ModelProviderView, found: string[], problem?: string): void; onCancel(): void }) {
  const tr = (cn: string, en: string) => zh ? cn : en, at = zh ? 0 : 1;
  const own = !service.baseUrl, local = service.execution === "member_device";
  const [key, setKey] = useState(""), [address, setAddress] = useState(""), [name, setName] = useState(""), [protocol, setProtocol] = useState(service.protocol);
  const [saving, setSaving] = useState(false), [problem, setProblem] = useState<string>();
  /** A refused key leaves the connection in place, so the next try only replaces the key. */
  const pending = useRef<ModelProviderView | null>(null), request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const complete = local || key.trim() && (!own || address.trim());
  async function connect() {
    if (saving || !complete) return;
    const current = request.current = new AbortController();
    setSaving(true); setProblem(undefined);
    try {
      const config = { name: own ? name.trim() || (URL.parse(address.trim())?.host ?? address.trim()) : service.name[at].replace(/^本机 | on this computer$/gu, ""),
        protocol, execution: service.execution, baseUrl: own ? address.trim().replace(/\/(chat\/completions|messages)?\/?$/u, "") : service.baseUrl };
      const same = local ? (await registry.snapshot(current.signal)).providers.find(item => item.execution === "member_device" && item.baseUrl === config.baseUrl && item.enabled && !item.archivedAt) : undefined;
      let provider = same ?? pending.current;
      if (!provider) provider = await registry.createProvider({ config, enabled: true });
      else if (provider === pending.current && (provider.baseUrl !== config.baseUrl || provider.protocol !== config.protocol || provider.name !== config.name)) provider = await registry.updateProvider(provider.id, { config, enabled: true, ...revisionOf(provider) });
      if (!local) { pending.current = provider; provider = pending.current = await registry.replaceCredential(provider.id, { ...revisionOf(provider), secret: key.trim() }); }
      try {
        const { models } = await registry.discover(provider.id, revisionOf(provider), current.signal);
        if (!current.signal.aborted) onConnected(provider, models.map(item => item.id));
      } catch (caught) {
        // Some services have no list of models. Then the name of the model has to be entered.
        if (!own || !["discovery_unavailable", "provider_response_invalid"].includes(codeOf(caught))) throw caught;
        if (!current.signal.aborted) onConnected(provider, [], "discovery_unavailable");
      }
    } catch (caught) { if (!current.signal.aborted) { setProblem(codeOf(caught)); setSaving(false); } }
  }
  function cancel() {
    request.current?.abort();
    if (pending.current) void registry.archiveProvider(pending.current.id, revisionOf(pending.current)).catch(() => {});
    onCancel();
  }
  return <form className="settings-section settings-form" onSubmit={event => { event.preventDefault(); void connect(); }}>
    <button type="button" className="settings-back" onClick={cancel}>{tr("← 返回", "← Back")}</button>
    <h2>{service.name[at]}</h2>
    <p className="settings-lead">{service.about[at]}</p>
    {own && <><label className="settings-field"><span>{tr("服务地址", "Service address")}</span>
      <input value={address} disabled={saving} spellCheck={false} inputMode="url" placeholder="https://api.example.com/v1" onChange={event => setAddress(event.target.value)} />
      <small>{tr("服务说明里的「接口地址」或「Base URL」，通常以 /v1 结尾。", "The “base URL” from the service’s documentation. It usually ends with /v1.")}</small></label></>}
    {!local && <label className="settings-field"><span>{tr("密钥", "Key")}</span>
      <input type="password" autoComplete="off" value={key} disabled={saving || !vault} onChange={event => setKey(event.target.value)} />
      <small>{service.keyPage && <><a href={service.keyPage} target="_blank" rel="noreferrer">{tr("到服务网站登录后创建并复制", "Sign in on the service’s website, create one and copy it")}</a>{" · "}</>}
        {tr("加密保存，不会再显示出来。", "Stored encrypted and never shown again.")}</small></label>}
    {local && <p className="settings-lead"><a href={service.id === "ollama" ? "https://ollama.com/download" : "https://lmstudio.ai/download"} target="_blank" rel="noreferrer">{tr("还没有安装？到官网下载", "Not installed yet? Get it from its website")}</a></p>}
    {!vault && <p role="alert" className="settings-problem">{aiServiceMessage("vault_unavailable", zh)}</p>}
    {own && <details className="settings-more"><summary>{tr("其他设置", "Other settings")}</summary>
      <label className="settings-field"><span>{tr("显示名称", "Name")}</span><input value={name} maxLength={120} disabled={saving} onChange={event => setName(event.target.value)} /></label>
      <label className="settings-field"><span>{tr("接口格式", "Interface format")}</span><select value={protocol} disabled={saving} onChange={event => setProtocol(event.target.value as typeof protocol)}>
        <option value="openai_chat">{tr("OpenAI 兼容（多数服务）", "OpenAI compatible (most services)")}</option><option value="anthropic_messages">{tr("Anthropic 兼容", "Anthropic compatible")}</option></select></label></details>}
    {problem && <p role="alert" className="settings-problem">{aiServiceMessage(problem, zh)}</p>}
    <div className="settings-actions"><button type="submit" className="button button--primary" disabled={saving || !complete || !vault}>{saving ? tr("正在连接…", "Connecting…") : local ? tr("查找本机模型", "Find local models") : tr("连接", "Connect")}</button></div>
    {!local && <p className="settings-lead">{tr("连接后会弹出一个系统窗口，请你确认可以把提问用到的资料发给这个服务。费用由服务按你的账户收取。", "Next, a system window asks whether material used in your questions may go to this service. The service charges your account.")}</p>}
  </form>;
}

function ModelForm({ provider, found, problem, zh, busy, alert, onChoose, onCancel }: { provider: ModelProviderView; found: string[]; problem?: string | undefined; zh: boolean; busy: boolean; alert: React.ReactNode;
  onChoose(id: string): void; onCancel(): void }) {
  const tr = (cn: string, en: string) => zh ? cn : en;
  const [search, setSearch] = useState(""), [chosen, setChosen] = useState(found.length === 1 ? found[0]! : "");
  const matching = found.filter(id => id.toLowerCase().includes(search.trim().toLowerCase()));
  return <form className="settings-section settings-form" onSubmit={event => { event.preventDefault(); if (chosen.trim()) onChoose(chosen.trim()); }}>
    <button type="button" className="settings-back" disabled={busy} onClick={onCancel}>{tr("← 返回", "← Back")}</button>
    <h2>{tr(`选择 ${provider.name} 的模型`, `Choose a ${provider.name} model`)}</h2>
    <p className="settings-lead">{problem || !found.length ? provider.execution === "member_device" ? tr("程序已连上，但里面还没有模型。请先在程序里下载一个。", "Connected, but the program has no model yet. Download one there first.")
      : tr("已连上。这个服务没有提供模型列表，请从它的说明里抄下模型名称。", "Connected. The service does not list its models, so copy the model name from its documentation.")
      : tr(`已连上，共有 ${found.length} 个模型。不确定时，选服务说明里推荐用于对话的那个。`, `Connected, ${found.length} models found. If unsure, use the one the service recommends for chat.`)}</p>
    {found.length > 8 && <label className="settings-field"><span>{tr("查找", "Find")}</span><input type="search" value={search} onChange={event => setSearch(event.target.value)} /></label>}
    {found.length > 0 && <ul className="settings-list settings-list--scroll">{matching.slice(0, 200).map(id => <li key={id} className="settings-row"><label>
      <input type="radio" name="ai-found-model" checked={chosen === id} disabled={busy} onChange={() => setChosen(id)} /><span className="settings-row__text"><strong>{defaultProviderModelAlias(id)}</strong>{defaultProviderModelAlias(id) !== id && <small>{id}</small>}</span></label></li>)}</ul>}
    {provider.execution === "cloud" && <label className="settings-field settings-field--after"><span>{found.length ? tr("没有列出？填写模型名称", "Not listed? Enter the model name") : tr("模型名称", "Model name")}</span>
      <input value={found.includes(chosen) ? "" : chosen} disabled={busy} spellCheck={false} onChange={event => setChosen(event.target.value)} /></label>}
    {alert}
    <div className="settings-actions"><button type="submit" className="button button--primary" disabled={busy || !chosen.trim()}>{busy ? tr("正在处理…", "Working…") : tr("使用这个模型", "Use this model")}</button></div>
  </form>;
}

function EditForm({ model, provider, grant, zh, busy, alert, onSave, onOther, onRevoke, onCancel }: { model: ProviderModelView; provider: ModelProviderView; grant: DesktopModelAllowance | undefined; zh: boolean; busy: boolean; alert: React.ReactNode;
  onSave(change: { alias: string; key: string; limit?: number | null }): void; onOther(): void; onRevoke(): void; onCancel(): void }) {
  const tr = (cn: string, en: string) => zh ? cn : en;
  const cloud = provider.execution === "cloud", priced = cloud && !!model.devicePricing && (!!model.devicePricing.source || model.devicePricing.inputMicrosPerMillion > 0);
  const former = grant && !grant.unlimited ? (grant.maxCostMicros / 1e6).toFixed(2) : "";
  const [alias, setAlias] = useState(model.alias), [key, setKey] = useState(""), [limit, setLimit] = useState(former);
  return <form className="settings-section settings-form" onSubmit={event => { event.preventDefault();
    onSave({ alias: alias.trim() || model.alias, key: key.trim(), ...(limit.trim() !== former && { limit: limit.trim() ? Number(limit) : null }) }); }}>
    <button type="button" className="settings-back" disabled={busy} onClick={onCancel}>{tr("← 返回", "← Back")}</button>
    <h2>{model.alias}</h2>
    <p className="settings-lead">{provider.name} · {model.remoteModelId} <button type="button" className="settings-link" disabled={busy} onClick={onOther}>{tr("换一个模型", "Choose another model")}</button></p>
    {cloud && <label className="settings-field"><span>{tr("更换密钥", "Replace the key")}</span><input type="password" autoComplete="off" value={key} disabled={busy} placeholder={tr("已保存，不改就留空", "Saved. Leave empty to keep it")} onChange={event => setKey(event.target.value)} /></label>}
    {priced && <label className="settings-field"><span>{tr("费用上限（美元，可以不填）", "Spending limit (USD, optional)")}</span>
      <input type="number" min="0.01" max="1000" step="0.01" value={limit} disabled={busy} placeholder={tr("不设上限", "No limit")} onChange={event => setLimit(event.target.value)} />
      <small>{tr("累计用到这个数就停下，随时可以调整。实际扣费以服务的账单为准。", "Use stops once the total reaches this amount. The service’s bill is what counts.")}{" "}
        {model.devicePricing?.source && <a href={model.devicePricing.source} target="_blank" rel="noreferrer">{tr("查看服务的价格", "See the service’s prices")}</a>}</small></label>}
    {cloud && !priced && <p className="settings-lead">{tr("这个模型的价格客户端还不知道，无法替你控制费用。需要时请到服务网站设置上限。", "The app does not know this model’s price and cannot limit its cost. Set a limit on the service’s website if you need one.")}</p>}
    <label className="settings-field"><span>{tr("显示名称", "Name")}</span><input value={alias} maxLength={120} disabled={busy} onChange={event => setAlias(event.target.value)} /></label>
    {alert}
    <div className="settings-actions"><button type="submit" className="button button--primary" disabled={busy}>{busy ? tr("正在保存…", "Saving…") : tr("保存", "Save")}</button>
      {cloud && grant && <button type="button" className="button button--quiet" disabled={busy} onClick={onRevoke}>{tr("不再允许发送资料", "Stop sending material")}</button>}</div>
  </form>;
}
