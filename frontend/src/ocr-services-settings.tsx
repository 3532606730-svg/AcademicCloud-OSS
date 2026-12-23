import { useEffect, useRef, useState } from "react";
import { ocrServiceChoice, type OcrServiceConfig, type OcrServiceView } from "@academiccloud/compute-contracts";
import { foldHan } from "@academiccloud/compute-contracts/han-fold";
import type { ModelProviderView } from "../../backend/src/model-providers/contracts.ts";
import type { ModelRegistryApi } from "./ai-gateway-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { OCR_SERVICE_PRESETS, ocrServiceMessage, ocrServiceRate, type OcrServicePreset } from "./ocr-service-text.ts";
import type { OcrServicesApi, OcrServiceTrial } from "./ocr-services-api.ts";
import { useUsualOcrEngine } from "./use-ocr-services.ts";
import "./settings-list.css";

type Trial = { id: string; state: "running" } | { id: string; state: "done"; value: OcrServiceTrial } | { id: string; state: "failed"; code: string; detail?: string | undefined };
type Editing = { preset: OcrServicePreset; service: OcrServiceView | null };
const failureOf = (caught: unknown) => {
  const { code = "request_failed", detail } = (caught ?? {}) as { code?: string; detail?: string };
  return { code, detail };
};
/** A PaddleOCR server somewhere else is edited like one of the researcher's own: by its address. */
const presetOf = (service: OcrServiceView): OcrServicePreset => OCR_SERVICE_PRESETS.find(item => item.kind === service.kind && (!item.baseUrl || new URL(item.baseUrl).host === service.host))
  ?? OCR_SERVICE_PRESETS.find(item => item.kind === service.kind)!;

/** Choose how scanned pages are read, and connect a service in one step: choose it, paste the key, see a sample page being read. */
export function OcrServicesSettings({ api, registry, accountId, languages, onChanged, onAiSettings }: {
  api: OcrServicesApi; registry?: ModelRegistryApi | undefined; accountId: string;
  /** Languages this computer reads by itself; undefined while they are being looked up. */
  languages?: string | undefined;
  onChanged?: () => void; onAiSettings?: () => void;
}) {
  const zh = useLanguage().language === "zh-CN";
  const tr = (cn: string, en: string) => zh ? cn : en;
  const [services, setServices] = useState<OcrServiceView[]>();
  const [vault, setVault] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<string>();
  const [trial, setTrial] = useState<Trial>();
  const [usual, setUsual] = useUsualOcrEngine(accountId);
  const running = useRef<AbortController | null>(null);
  const alive = useRef(true);

  async function load(signal?: AbortSignal) {
    try {
      const value = await api.list(signal);
      if (!alive.current || signal?.aborted) return;
      setServices(value.services);
      setVault(value.vaultAvailable);
      setFailure(undefined);
    } catch (caught) {
      if (alive.current && !signal?.aborted) setFailure(failureOf(caught).code);
    }
  }
  useEffect(() => {
    alive.current = true;
    const opening = new AbortController();
    void load(opening.signal);
    return () => { alive.current = false; opening.abort(); running.current?.abort(); };
  }, [api]);

  async function test(service: OcrServiceView) {
    running.current?.abort();
    const request = running.current = new AbortController();
    setTrial({ id: service.id, state: "running" });
    try {
      const value = await api.test(service.id, request.signal);
      if (!request.signal.aborted) setTrial({ id: service.id, state: "done", value });
    } catch (caught) {
      if (!request.signal.aborted) setTrial({ id: service.id, state: "failed", ...failureOf(caught) });
    }
  }
  async function remove(service: OcrServiceView) {
    try {
      await api.remove(service.id, service.revision);
      if (usual === ocrServiceChoice(service.id)) setUsual("auto");
      onChanged?.();
    } catch (caught) { if (alive.current) setFailure(failureOf(caught).code); }
    if (!alive.current) return;
    setRemoving(undefined);
    await load();
  }
  const problem = failure && <p role="alert" className="settings-problem">{ocrServiceMessage(failure, zh) ?? tr("暂时无法读取识别服务，请重试。", "The recognition services could not be loaded. Try again.")}{" "}
    <button type="button" className="settings-link" onClick={() => void load()}>{tr("重试", "Retry")}</button></p>;

  if (editing) return <OcrServiceForm key={editing.service?.id ?? editing.preset.id} {...editing} api={api} registry={registry} zh={zh} vault={vault}
    onAiSettings={onAiSettings} onCancel={() => { setEditing(null); setChoosing(false); }}
    onSaved={service => {
      onChanged?.();
      setEditing(null);
      setChoosing(false);
      // The first service somebody adds is the one they want to use.
      if (!editing.service && !services?.length) setUsual(ocrServiceChoice(service.id));
      void load();
      if (service.ready) void test(service);
    }} />;
  if (choosing) return <section className="settings-section">
    <button type="button" className="settings-back" onClick={() => setChoosing(false)}>{tr("← 返回", "← Back")}</button>
    <h2>{tr("添加识别服务", "Add a recognition service")}</h2>
    <ul className="settings-choices">{OCR_SERVICE_PRESETS.map(preset => <li key={preset.id}>
      <button type="button" onClick={() => setEditing({ preset, service: null })}><strong>{preset.name[zh ? 0 : 1]}</strong><span>{preset.about[zh ? 0 : 1]}</span></button>
    </li>)}</ul>
  </section>;

  const option = (value: "auto" | `service:${string}`, title: string, meta: string, ready: boolean, more?: React.ReactNode) => <li key={value} className="settings-row">
    <label><input type="radio" name="ocr-engine" checked={usual === value} disabled={!ready} onChange={() => setUsual(value)} />
      <span className="settings-row__text"><strong>{title}</strong><small>{meta}</small></span></label>
    {more}
  </li>;
  return <section className="settings-section">
    <h2>{tr("平时用哪种方式识别", "How pages are normally read")}</h2>
    <p className="settings-lead">{tr("扫描件和图片要先识别出文字，才能检索、引用和提问。竖排、古籍、表格较多，或者本机识别得不好时，可以换成在线服务。",
      "Scans and images need text recognition before they can be searched, cited or asked about. Use an online service for vertical text, old prints and tables, or when this computer reads them poorly.")}</p>
    {problem}
    <ul className="settings-list" aria-busy={!services && !failure}>
      {option("auto", tr("本机识别", "This computer"), [tr("免费，不联网", "Free, works offline"), languages].filter(Boolean).join(" · "), true)}
      {services?.map(service => option(ocrServiceChoice(service.id), service.name,
        [!service.ready ? tr("还没有密钥", "Key missing") : service.local ? tr("书页不出你的网络", "Pages stay in your network") : ocrServiceRate(service.price, zh),
          service.host, service.model].filter(Boolean).join(" · "), service.ready,
        <span className="settings-row__actions">
          {service.ready && <button type="button" className="settings-link" disabled={trial?.state === "running" && trial.id === service.id} onClick={() => void test(service)}>{tr("试读", "Try")}</button>}
          {service.automatic ? onAiSettings && <button type="button" className="settings-link" onClick={onAiSettings}>{tr("在 AI 设置里管理", "Manage under AI")}</button>
            : removing === service.id ? <><span>{tr("移除并删除密钥？", "Remove it and its key?")}</span>
              <button type="button" className="settings-link settings-link--danger" autoFocus onClick={() => void remove(service)}>{tr("移除", "Remove")}</button>
              <button type="button" className="settings-link" onClick={() => setRemoving(undefined)}>{tr("保留", "Keep")}</button></>
            : <><button type="button" className="settings-link" onClick={() => setEditing({ preset: presetOf(service), service })}>{tr("修改", "Edit")}</button>
              <button type="button" className="settings-link" onClick={() => setRemoving(service.id)}>{tr("移除", "Remove")}</button></>}
        </span>))}
    </ul>
    <button type="button" className="settings-add" disabled={!services} onClick={() => setChoosing(true)}>{tr("＋ 添加识别服务", "+ Add a recognition service")}</button>
    {trial && <OcrTrial trial={trial} name={services?.find(service => service.id === trial.id)?.name ?? ""} zh={zh}
      onClose={() => { running.current?.abort(); setTrial(undefined); }} />}
  </section>;
}

function OcrTrial({ trial, name, zh, onClose }: { trial: Trial; name: string; zh: boolean; onClose(): void }) {
  const tr = (cn: string, en: string) => zh ? cn : en;
  const [sample, setSample] = useState<{ png: string; expected: readonly string[] }>();
  useEffect(() => { void import("../../backend/src/ocr-services/sample-page.ts").then(({ SAMPLE_PAGE }) => setSample(SAMPLE_PAGE), () => {}); }, []);
  const text = trial.state === "done" ? trial.value.page.lines.map(line => line.text).join("\n") : "";
  // 黄 for 黃 is the same character in another form, so it counts as read.
  const compact = (value: string) => foldHan(value.normalize("NFKC")).replace(/\s+/gu, "").toLowerCase();
  const missed = sample?.expected.filter(part => !compact(text).includes(compact(part))) ?? [];
  return <section className="settings-trial" aria-label={tr("试读结果", "Trial result")}>
    <header><strong>{tr(`${name} · 试读示例页`, `${name} · sample page`)}</strong>
      <button type="button" className="settings-link" onClick={onClose}>{trial.state === "running" ? tr("取消", "Cancel") : tr("收起", "Close")}</button></header>
    {trial.state === "running" && <p role="status">{tr("正在把示例页交给服务识别…", "The service is reading the sample page…")}</p>}
    {trial.state === "failed" && <><p role="alert" className="settings-problem">{ocrServiceMessage(trial.code, zh) ?? tr("试读没有完成，请重试。", "The trial did not finish. Try again.")}</p>
      {trial.detail && <p className="settings-lead">{tr("服务的原话：", "The service said: ")}<q>{trial.detail}</q></p>}</>}
    {trial.state === "done" && <><p role="status">{!missed.length ? tr("读对了，可以使用。", "Read correctly. Ready to use.")
      : tr(`连接成功，但没有读出：${missed.join("、")}。遇到这类文字时请对照原页。`, `Connected, but these were not read: ${missed.join(", ")}. Check such text against the page.`)}{" "}
      <small>{tr(`用时 ${(trial.value.elapsedMs / 1000).toFixed(1)} 秒，按 1 页计。`, `${(trial.value.elapsedMs / 1000).toFixed(1)} s, counted as one page.`)}</small></p>
      <div className="settings-trial__pages">
        {sample && <img src={"data:image/png;base64," + sample.png} alt={tr("示例页：标题、中英文各一行、两列竖排", "Sample page: heading, one Chinese and one English line, two vertical columns")} />}
        <pre dir="auto">{text || tr("没有返回文字。", "No text was returned.")}</pre>
      </div></>}
  </section>;
}

function OcrServiceForm({ preset, service, api, registry, zh, vault, onSaved, onCancel, onAiSettings }: Editing & {
  api: OcrServicesApi; registry: ModelRegistryApi | undefined; zh: boolean; vault: boolean; onSaved(service: OcrServiceView): void; onCancel(): void; onAiSettings: (() => void) | undefined;
}) {
  const tr = (cn: string, en: string) => zh ? cn : en;
  const at = zh ? 0 : 1;
  const [config, setConfig] = useState<OcrServiceConfig>(() => service ? { name: service.name, kind: service.kind, baseUrl: service.baseUrl, model: service.model, providerId: service.providerId, price: service.price }
    : { name: preset.name[at], kind: preset.kind, baseUrl: preset.baseUrl, model: preset.models[0]?.id ?? "", providerId: null, price: preset.price });
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<{ code: string; detail?: string | undefined }>();
  const [connections, setConnections] = useState<ModelProviderView[]>();
  const change = (patch: Partial<OcrServiceConfig>) => setConfig(current => ({ ...current, ...patch }));
  const vision = preset.kind === "vision_model", own = !preset.baseUrl;
  const moved = service && service.baseUrl !== config.baseUrl;

  useEffect(() => {
    if (!vision) return;
    if (!registry) { setConnections([]); return; }
    const request = new AbortController();
    void registry.snapshot(request.signal).then(({ providers }) => {
      if (request.signal.aborted) return;
      const usable = providers.filter(item => !item.archivedAt && item.enabled && (item.credentialStatus === "configured" || item.execution === "member_device") && ["openai_chat", "anthropic_messages"].includes(item.protocol));
      setConnections(usable);
      if (!service && usable[0]) change({ providerId: usable[0].id, baseUrl: usable[0].baseUrl });
    }, () => { if (!request.signal.aborted) setConnections([]); });
    return () => request.abort();
  }, [vision, registry]);

  const borrowed = vision && config.providerId !== null;
  const keyNeeded = !borrowed && !!preset.baseUrl && (!service?.hasKey || !!moved);
  const complete = config.name.trim() && (borrowed || config.baseUrl.trim()) && (!vision || config.model.trim()) && (!keyNeeded || key.trim());
  async function save() {
    if (saving || !complete) return;
    setSaving(true);
    setFailure(undefined);
    const secret = key.trim();
    const input = { config: { ...config, name: config.name.trim(), model: config.model.trim(), baseUrl: config.baseUrl.trim() }, ...(secret && !borrowed && { secret }) };
    try {
      const saved = service ? await api.update(service.id, { ...input, revision: service.revision }) : await api.create(input);
      setKey("");
      onSaved(saved);
    } catch (caught) { setFailure(failureOf(caught)); setSaving(false); }
  }
  return <form className="settings-section settings-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <button type="button" className="settings-back" disabled={saving} onClick={onCancel}>{tr("← 返回", "← Back")}</button>
    <h2>{service ? service.name : preset.name[at]}</h2>
    <p className="settings-lead">{preset.about[at]}</p>
    {vision && <label className="settings-field"><span>{tr("使用哪个 AI 服务", "Which AI service")}</span>
      <select value={config.providerId ?? ""} disabled={saving || !connections} onChange={event => {
        const chosen = connections?.find(item => item.id === event.target.value);
        change(chosen ? { providerId: chosen.id, baseUrl: chosen.baseUrl } : { providerId: null, baseUrl: "" });
      }}>
        {connections?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        <option value="">{tr("另外填写地址和密钥", "Enter another address and key")}</option>
      </select>
      {connections && !connections.length && onAiSettings && <small>{tr("还没有已连接的 AI 服务。", "No AI service is connected yet.")}{" "}<button type="button" className="settings-link" onClick={onAiSettings}>{tr("去连接", "Connect one")}</button></small>}
    </label>}
    {vision && <label className="settings-field"><span>{tr("模型名称", "Model name")}</span>
      <input value={config.model} disabled={saving} spellCheck={false} placeholder={tr("例如 qwen-vl-max、gpt-4o", "For example qwen-vl-max, gpt-4o")} onChange={event => change({ model: event.target.value })} />
      <small>{tr("必须是能看图的模型。文字以外的内容不会被改写，但模型可能读错，重要引文请对照原页。", "Choose a model that accepts images. A model can misread, so check important quotations against the page.")}</small></label>}
    {own && !borrowed && <label className="settings-field"><span>{tr("服务地址", "Service address")}</span>
      <input value={config.baseUrl} disabled={saving} spellCheck={false} inputMode="url" placeholder={vision ? "https://api.example.com/v1" : "http://192.168.1.20:8080"} onChange={event => change({ baseUrl: event.target.value })} />
      {!vision && <small>{tr("直接粘贴服务启动后显示的地址，/ocr 和 /layout-parsing 都可以。", "Paste the address the server shows after starting. Both /ocr and /layout-parsing work.")}</small>}</label>}
    {!borrowed && <label className="settings-field"><span>{own ? tr("密钥（没有可不填）", "Key (if there is one)") : preset.key[at]}</span>
      <input type="password" autoComplete="off" value={key} disabled={saving || !vault} placeholder={service?.hasKey && !moved ? tr("已保存，不改就留空", "Saved. Leave empty to keep it") : ""} onChange={event => setKey(event.target.value)} />
      <small>{preset.keyPage && <><a href={preset.keyPage} target="_blank" rel="noreferrer">{tr("到服务网站登录后复制", "Sign in on the service’s website and copy it")}</a>{" · "}</>}
        {tr("加密保存在这台电脑上，不会显示出来。", "Stored encrypted on this computer and never shown.")}</small></label>}
    {!vault && <p role="alert" className="settings-problem">{ocrServiceMessage("vault_unavailable", zh)}</p>}
    {preset.models.length > 1 && preset.models.some(item => item.id === config.model) && <fieldset className="settings-field" disabled={saving}><legend>{tr("主要识别什么", "What it mostly reads")}</legend>
      {preset.models.map(item => <label key={item.id} className="settings-radio"><input type="radio" name="ocr-model" checked={config.model === item.id} onChange={() => change({ model: item.id })} />{item.label[at]}</label>)}</fieldset>}
    <details className="settings-more"><summary>{tr("其他设置", "Other settings")}</summary>
      <label className="settings-field"><span>{tr("显示名称", "Name")}</span><input value={config.name} maxLength={120} disabled={saving} onChange={event => change({ name: event.target.value })} /></label>
      {!own && <label className="settings-field"><span>{tr("服务地址", "Service address")}</span><input value={config.baseUrl} spellCheck={false} disabled={saving} onChange={event => change({ baseUrl: event.target.value })} /></label>}
      {!vision && <label className="settings-field"><span>{tr("模型名称", "Model name")}</span><input value={config.model} spellCheck={false} disabled={saving} placeholder={tr("由服务决定", "Decided by the service")} onChange={event => change({ model: event.target.value })} /></label>}
      <div className="settings-field"><span>{tr("每千页价格，用来估算费用", "Price per 1,000 pages, for the estimate")}</span><span className="settings-inline">
        <input type="number" min={0} step="0.01" aria-label={tr("每千页价格", "Price per 1,000 pages")} value={config.price?.perThousandPages ?? ""} disabled={saving} onChange={event => change({ price: event.target.value === "" ? null : { perThousandPages: Number(event.target.value), currency: config.price?.currency ?? "CNY" } })} />
        <select aria-label={tr("币种", "Currency")} value={config.price?.currency ?? "CNY"} disabled={saving || !config.price} onChange={event => change({ price: { perThousandPages: config.price!.perThousandPages, currency: event.target.value === "USD" ? "USD" : "CNY" } })}><option value="CNY">{tr("元", "CNY")}</option><option value="USD">{tr("美元", "USD")}</option></select>
      </span></div>
    </details>
    {failure && <p role="alert" className="settings-problem">{ocrServiceMessage(failure.code, zh) ?? tr("没有保存成功，请重试。", "It was not saved. Try again.")}</p>}
    <div className="settings-actions"><button type="submit" className="button button--primary" disabled={saving || !complete}>{saving ? tr("正在保存…", "Saving…") : tr("保存并试读一页", "Save and read a sample page")}</button></div>
    <p className="settings-lead">{tr("以后识别时只发送你选的书页图片，不发送文件名和其他资料；费用由服务网站按你的账户收取。", "Only images of the pages you choose are sent, without file names or other material. The service charges your own account.")}</p>
  </form>;
}
