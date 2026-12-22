import { useEffect, useLayoutEffect, useState } from "react";
import type { ModelRegistrySnapshot } from "../../backend/src/model-providers/contracts.ts";
import { defaultDeviceAllowance, type DesktopBudgetInput, type DesktopModelAllowance } from "./desktop-host.ts";

type Budget = (input: DesktopBudgetInput) => Promise<{ok:true;value:DesktopModelAllowance[]} | {ok:false;code:string}>;
/** Limits approved with the earlier defaults offer the current ones when they are reviewed again. */
const earlierDefault = (limit: { maxCalls: number; maxInputTokens: number; maxOutputTokens: number }) =>
  limit.maxCalls === 30 && limit.maxInputTokens === 6_000_000 && limit.maxOutputTokens === 245_760;
export function DesktopModelBudget({snapshot,budget,zh,onChanged,onFirstGrant}: {
  snapshot: ModelRegistrySnapshot; budget: Budget; zh: boolean;
  onChanged?: (() => void) | undefined;
  onFirstGrant?: (grant: DesktopModelAllowance) => Promise<void>;
}) {
  const tr = (cn:string,en:string) => zh ? cn : en;
  const [models,setModels] = useState<Array<{id:string;label:string;source:string|null;priced:boolean}>>([]);
  const [selected,setSelected] = useState("");
  const [grants,setGrants] = useState<DesktopModelAllowance[]>([]);
  const [failure,setFailure] = useState(false), [pending,setPending] = useState(false);
  const [routingFailure,setRoutingFailure] = useState(false);
  const [usd,setUsd] = useState((defaultDeviceAllowance.maxCostMicros / 1e6).toFixed(2)), [calls,setCalls] = useState<number>(defaultDeviceAllowance.maxCalls);
  const [input,setInput] = useState<number>(defaultDeviceAllowance.maxInputTokens), [output,setOutput] = useState<number>(defaultDeviceAllowance.maxOutputTokens);

  useEffect(() => {
    const stop = new AbortController();
    setFailure(false);
    void budget({action:"status"}).then(result => {
      if (stop.signal.aborted) return;
      if (!result.ok) {setFailure(true);return;}
      setGrants(result.value);
      const eligible = snapshot.models.flatMap(model => model.devicePricing ? [{ id: model.id,
        label: model.alias === model.remoteModelId ? model.alias : model.alias + " · " + model.remoteModelId, source: model.devicePricing.source,
        priced: !!model.devicePricing.source || model.devicePricing.inputMicrosPerMillion > 0 }] : []);
      setModels(eligible);
      setSelected(prior => eligible.some(m=>m.id===prior) ? prior : eligible[0]?.id ?? "");
    },()=>{if(!stop.signal.aborted)setFailure(true);});
    return () => stop.abort();
  },[snapshot,budget]);

  const current=models.find(model=>model.id===selected), source=current?.source, cloud=!!current && source!==null;
  const grant = grants.find(item => item.profileId === selected);
  const limit = grant && !grant.unlimited && !earlierDefault(grant) ? grant
    : grant && !grant.unlimited ? {...defaultDeviceAllowance, maxCostMicros: grant.maxCostMicros} : defaultDeviceAllowance;
  // The selected model and its editable limits must change in the same frame.
  useLayoutEffect(() => {
    setUsd((limit.maxCostMicros / 1e6).toFixed(2));
    setCalls(limit.maxCalls);
    setInput(limit.maxInputTokens);
    setOutput(limit.maxOutputTokens);
  }, [selected, limit.maxCostMicros, limit.maxCalls, limit.maxInputTokens, limit.maxOutputTokens]);
  useEffect(() => {
    if (!pending) return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [pending]);

  async function save(payload:DesktopBudgetInput) {
    setPending(true); setFailure(false); setRoutingFailure(false);
    try {
      const response = await budget(payload);
      if (!response.ok) { setFailure(true); return; }
      if (!grant && (payload.action === "approve" || payload.action === "authorize")) {
        const saved = response.value.find(item => item.profileId === payload.profileId);
        if (saved && (saved.unlimited || (!saved.needsReauthorization &&
          (saved.expiresAt === null || Date.parse(saved.expiresAt) > Date.now())))) {
          try { await onFirstGrant?.(saved); } catch { setRoutingFailure(true); }
        }
      }
      setGrants(response.value);
      onChanged?.();
    } catch {setFailure(true);}
    finally {setPending(false);}
  }
  return <section className="desktop-pref-card" aria-labelledby="desktop-model-budget-title">
    <h2 id="desktop-model-budget-title">{tr("模型外发授权","Model data sharing")}</h2>
    {pending && <p role="status">{tr("正在更新模型设置，请稍候。","Updating model settings. Please wait.")}</p>}
    {routingFailure && <p role="alert">{tr("授权已保存。请在连接的「管理」中核对默认模型。",
      "Permission saved. Check the default model under Manage for this connection.")}</p>}
    {grants.map(item=><p key={item.profileId}><bdi>{models.find(model=>model.id===item.profileId)?.label ?? item.modelId}</bdi> · {item.unlimited
      ? tr("已授权，未设用量上限","Authorized without a usage limit")
      : <>{item.needsReauthorization && tr("需重新授权 · ","Authorization required · ")}USD {(item.maxCostMicros/1e6).toFixed(2)} · {item.maxCalls} {tr("次","calls")}{item.expiresAt && " · " + new Date(item.expiresAt).toLocaleString()}</>}{" "}
      <button type="button" className="button button--quiet" disabled={pending} onClick={()=>void save({action:"revoke",profileId:item.profileId})}>
        {tr("撤回","Revoke")}</button></p>)}
    {models.length ? <>
      {models.some(model => model.source !== null) && <label>{tr("选择模型","Choose model")} <select disabled={pending} value={selected} onChange={e=>setSelected(e.target.value)}>
        {models.map(m=><option key={m.id} value={m.id}>{m.label}</option>)}</select></label>}
      {source === null && <p>{tr("本机模型可直接提问，服务费用为 0 美元。","Your local model is ready to use at USD 0.")}</p>}
      {cloud && <>
        {!grant && <button type="button" className="button" disabled={pending} onClick={()=>void save({action:"authorize",profileId:selected})}>
          {tr("核对外发授权，不设上限","Review data sharing without a usage limit")}</button>}
        {grant && !grant.unlimited && <p>{tr("如需取消上限，请先撤回授权，再选择不设上限重新授权。",
          "To remove the limit, revoke access first, then authorize data sharing without a limit.")}</p>}
        {!current.priced && <p>{tr("此模型没有内置价格，本机无法核算金额上限。如需控制费用，请在服务商后台设置。",
          "No price is known for this model, so this device cannot enforce a spending limit. Set one with the provider if you need it.")}</p>}
        {current.priced && <details key={selected}><summary>{tr("设置用量上限（可选）","Set usage limits (optional)")}</summary>
        <form onSubmit={event=>{event.preventDefault();void save({action:"approve",profileId:selected,maxCalls:calls,
          maxInputTokens:input,maxOutputTokens:output,maxCostMicros:Math.round(Number(usd)*1_000_000),hours:null});}}>
        <label>{tr("金额上限（美元）","Limit (USD)")} <input type="number" step="0.01" min="0.01" max="1000" required value={usd} onChange={e=>setUsd(e.target.value)}/></label>
        <details><summary>{tr("请求与 Token 限额","Request and token limits")}</summary>
        <label>{tr("最多请求次数","Maximum model calls")} <input type="number" min="1" max="10000" required value={calls} onChange={e=>setCalls(e.target.valueAsNumber||0)}/></label>
        <label>{tr("输入 Token 总量","Total input tokens")} <input type="number" min="1" max="1000000000" required value={input} onChange={e=>setInput(e.target.valueAsNumber||0)}/></label>
        <label>{tr("输出 Token 总量","Total output tokens")} <input type="number" min={64*calls} max="100000000" required value={output} onChange={e=>setOutput(e.target.valueAsNumber||0)}/></label>
        </details>
      <p>{tr("按总额累计，用完即停，可随时撤回。请在系统确认框核对金额和模型地址。","Usage counts toward one total with no automatic renewal. Review the amount and model address in the system dialog.")}</p>
      <button type="submit" className="button" disabled={pending}>{tr("核对并批准预算","Review and authorize")}</button>
        </form></details>}</>}
    </> : <p>{tr("请启用本机模型，或添加 OpenAI、Anthropic 格式的云端模型。","Enable a local model or add a cloud model in the OpenAI or Anthropic format.")}</p>}
    {failure && <p role="alert">{tr("未能读取或保存授权，请核对模型和账户。","Could not read or save permissions. Check the model and account.")}</p>}
    {source && <a href={source} target="_blank" rel="noreferrer">{tr("供应商官方价格","Provider pricing")}</a>}
  </section>;
}
