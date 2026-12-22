import { OCR_REVIEW_CHECKS, type OcrReviewCheck } from "@academiccloud/compute-contracts";
import { useEffect, useRef, useState } from "react";
import type { ModelRegistryApi } from "./ai-gateway-api.ts";
import { desktopHost } from "./desktop-host.ts";
import type { OcrContribution, OcrContributionsApi, OcrDelegation, OcrReview } from "./local-ocr-api.ts";
import type { PaintedOcrPage } from "./local-ocr-frame.ts";
import { useLanguage } from "./i18n-react.tsx";

type Choice = { profileId:string; modelId:string; label:string };
function eligible(snapshot: Awaited<ReturnType<ModelRegistryApi["snapshot"]>>): Choice[] {
  const devices = new Set(snapshot.providers.filter(p => p.enabled && !p.archivedAt && p.execution === "member_device").map(p => p.id));
  return snapshot.models.filter(m => devices.has(m.providerId) && m.effectiveEnabled &&
    m.capabilities.vision === "declared_supported" && m.capabilities.json !== "disabled" &&
    m.devicePricing?.inputMicrosPerMillion === 0 && m.devicePricing.outputMicrosPerMillion === 0)
    .map(m => ({profileId:m.id, modelId:m.remoteModelId, label:m.alias === m.remoteModelId ? m.alias : m.alias + " · " + m.remoteModelId}));
}
function matches(choice:Choice, policy:OcrDelegation) {
  return choice.profileId === policy.profileId && choice.modelId === policy.modelId;
}
function validLimits(p:OcrDelegation) {
  return Number.isInteger(p.maxChanges) && p.maxChanges >= 1 && p.maxChanges <= 10 &&
    Number.isInteger(p.maxCalls) && p.maxCalls >= 1 && p.maxCalls <= 10_000 &&
    Number.isSafeInteger(p.budgetMicros) && p.budgetMicros >= 0 && p.budgetMicros <= 1_000_000_000;
}
function parseUsd(value:string) {
  if (!/^\d{1,4}(?:\.\d{1,6})?$/u.test(value)) return NaN;
  const [whole, fraction=""] = value.split(".");
  return Number(whole) * 1_000_000 + Number(fraction.padEnd(6,"0"));
}
function validReview(value:unknown): value is OcrReview {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<OcrReview>;
  return typeof r.approved === "boolean" && typeof r.reason === "string" && typeof r.model === "string"
    && Array.isArray(r.risks) && r.risks.every(s => typeof s === "string");
}
const checkLabels: Record<OcrReviewCheck, readonly [string,string]> = {
  characters:["文字与标点","Characters and punctuation"], completeness:["有无增漏","Completeness"],
  order:["阅读顺序","Reading order"], layout:["行列版式","Line and column layout"],
};
function needsManualCheck(result:OcrReview, check:OcrReviewCheck) {
  if (!result.verified?.includes(check)) return true;
  const risks = result.risks.filter(risk => !["manual_scope","revoked","rejected","incomplete"].includes(risk));
  if (!risks.length) return result.verdict !== "match" && result.verified.length === OCR_REVIEW_CHECKS.length;
  return risks.some(risk => {
    if (risk === "omission") return check === "completeness";
    if (risk === "order" || risk === "layout") return check === risk;
    if (["variant","uncertain_character","substitution"].includes(risk)) return check === "characters";
    return true;
  });
}
const riskLabels = new Map<string, readonly [string,string]>([
  ["incomplete", ["模型未能确认所有项目，请对照原页复核", "Some checks remain unconfirmed. Compare with the original page."]],
  ["variant", ["可能存在异体字", "Possible character variant"]],
  ["edition", ["版本可能不同", "Possible edition difference"]],
  ["uncertain_character", ["有疑难字待辨认", "Unclear character"]],
  ["interpretation", ["涉及释读或学术解释", "Interpretation needs review"]],
  ["layout", ["版式需要核对", "Check the page layout"]],
  ["order", ["阅读顺序需要核对", "Check the reading order"]],
  ["omission", ["可能存在漏字", "Possible omission"]],
  ["substitution", ["可能存在错字或替换", "Possible substitution"]],
  ["rejected", ["本页相同录文曾被驳回，需由 Owner 重新审定", "This page text was previously rejected. The Owner must review it again."]],
  ["revoked", ["本页相同录文曾被撤销，需由 Owner 重新审定", "This page text was previously revoked. The Owner must review it again."]],
  ["manual_scope", ["不符合少量标点或空格修改的自动批准条件", "Beyond the authorized punctuation and spacing changes"]],
]);

export function ReviewRecord({result,item}: {result:OcrReview; item?:OcrContribution}) {
  const {language} = useLanguage();
  const zh = language === "zh-CN";
  const closed = item && item.state !== "pending";
  const unavailable = result.risks.includes("unavailable");
  const {grant} = result;
  const heading = closed
    ? result.approved ? (zh ? "当时由本机核验批准" : "Originally approved by local review")
      : (zh ? "当时转交人工审核" : "Referred for manual review")
    : result.approved ? (zh ? "本机核验已批准" : "Approved by local review")
      : (zh ? "请人工审核" : "Manual review needed");
  return <div className="ocr-review-record">
    <strong>{heading}</strong>
    {!closed && result.autoApprove === false && <p>{zh ? "本次仅核验，公开须由 Owner 决定。" : "Advice only. Publication requires the Owner’s decision."}</p>}
    {unavailable ? <p>{zh ? "程序未取得模型核验结果。" : "The application received no model assessment."}</p> : <>
      <p><bdi>{result.model}</bdi> · {result.reason}</p>
      {Array.isArray(result.verified) && <details>
        <summary>{zh ? "逐项核验" : "Page checks"}</summary>
        <ul>{OCR_REVIEW_CHECKS.map(check => <li key={check}>{checkLabels[check][zh ? 0 : 1]} · {
          needsManualCheck(result,check) ? (zh ? "待人工核对" : "Needs manual review") : (zh ? "模型已确认" : "Confirmed by model")
        }</li>)}</ul>
      </details>}
      {result.risks.length > 0 && <ul>{result.risks.map((risk,i) => <li key={i}>{riskLabels.get(risk)?.[zh ? 0 : 1] ?? (zh ? "其他内容需要对照原页核验" : "Other details need checking against the original")}</li>)}</ul>}
    </>}
    {grant && <details>
      <summary>{zh ? "核验时的授权" : "Delegation at review time"}</summary>
      <p>{unavailable && <><bdi>{result.model}</bdi> · </>}{new Date(grant.startedAt).toLocaleString(language)}</p>
      <p>{result.autoApprove
        ? (zh ? "允许自动批准，最多改动 " + grant.maxChanges + " 个字符" : "Automatic approval allowed for up to " + grant.maxChanges + (grant.maxChanges===1 ? " changed character" : " changed characters"))
        : (zh ? "仅核验" : "Advice only")}</p>
      <p>{zh ? "本册上限 " + grant.maxCalls + " 次" : "Book limit of " + grant.maxCalls + (grant.maxCalls===1 ? " call" : " calls")} · USD {grant.budgetMicros/1_000_000}</p>
    </details>}
  </div>;
}

export function DelegationPanel({api, item, registry, frame, busy, onBusy, onReview, onDisabled}: {
  api:OcrContributionsApi; item:OcrContribution; registry:ModelRegistryApi | undefined;
  frame:PaintedOcrPage | null; busy:boolean; onBusy:(busy:boolean)=>void; onReview:(result:OcrReview, disableFailed?:boolean)=>void;
  onDisabled:()=>void;
}) {
  const zh = useLanguage().language === "zh-CN";
  const [policy,setPolicy] = useState<OcrDelegation>();
  const [draft,setDraft] = useState<OcrDelegation>();
  const [used,setUsed] = useState<number>();
  const exhausted = policy?.enabled && used !== undefined && used >= policy.maxCalls;
  const [usd,setUsd] = useState("0");
  const [choices,setChoices] = useState<Choice[]>([]);
  const [error,setError] = useState("");
  const [running,setRunning] = useState(false);
  const [saving,setSaving] = useState(false);
  const attempted = useRef<number | null>(null);
  const capture = useRef<AbortController | null>(null);
  const alive = useRef(false);
  const callbacks = useRef({onBusy,onReview,onDisabled});
  callbacks.current = {onBusy,onReview,onDisabled};
  const disabling = useRef<"idle"|"pending"|"failed">("idle");
  const [disableFailed,setDisableFailed] = useState(false);
  const completed = useRef<OcrReview | null>(null);
  const core = desktopHost()?.localCore;
  useEffect(() => {
    alive.current = true;
    const abort = new AbortController();
    if (api.delegation) void api.delegation(item.id,abort.signal).then(({usedCalls,...p}) => {
      if (!abort.signal.aborted) { setUsed(usedCalls); setPolicy(p); setDraft(p); setUsd(String(p.budgetMicros/1_000_000)); }
    }).catch(() => { if (!abort.signal.aborted) setError(zh ? "无法读取本册授权，请人工审核。" : "Could not load delegation. Review manually."); });
    if (core && registry) void registry.snapshot(abort.signal).then(snapshot => {
      if (!abort.signal.aborted) setChoices(eligible(snapshot));
    }).catch(() => { if (!abort.signal.aborted) setChoices([]); });
    return () => { alive.current = false; abort.abort(); capture.current?.abort(); };
  }, [api, item.id, registry, core, zh]);

  useEffect(() => {
    if (!core || !policy?.enabled || !frame || item.state !== "pending" || item.aiReview || item.reviewReserved ||
        exhausted || !validLimits(policy) ||
        !choices.some(choice => matches(choice,policy)) || attempted.current === policy.revision ||
        !frame.isCurrent() || busy || saving || running || draft !== policy) return;
    const abort = new AbortController();
    const run = async () => {
      if (abort.signal.aborted || !frame.isCurrent()) return;
      capture.current = abort;
      attempted.current = policy.revision;
      setRunning(true); callbacks.current.onBusy(true); setError("");
      try {
        const image = await frame.capture(abort.signal);
        if (!alive.current || abort.signal.aborted || !frame.isCurrent() || desktopHost()?.localCore !== core ||
            !Number.isSafeInteger(image.imageWidth) || !Number.isSafeInteger(image.imageHeight) ||
            Math.min(image.imageWidth,image.imageHeight) < 768 || image.imageBase64.length > 4*1024*1024 ||
            !image.imageBase64.startsWith("iVBORw0KGgo")) throw new Error("unavailable_frame");
        const reply = await core.request({method:"POST", path:"/api/ai-gateway/ocr-review", body:{
          id:item.id, sourceId:item.sourceId, physicalPage:item.physicalPage, digest:item.digest,
          revision:policy.revision, imageBase64:image.imageBase64,
        }});
        if (reply.ok && reply.value.statusCode===429 && (reply.value.body as {error?:string}|null)?.error==="limit_exceeded") {
          if (alive.current && !abort.signal.aborted) setUsed(policy.maxCalls);
          return;
        }
        if (!reply.ok || reply.value.statusCode !== 200 || !validReview(reply.value.body)) throw new Error("review_failed");
        if (alive.current && !abort.signal.aborted) completed.current = reply.value.body;
      } catch {
        if (alive.current && !abort.signal.aborted) setError(zh ? "无法确认本机核验结果。请刷新记录，核对原页后人工处理。" : "Local review unconfirmed. Refresh records and compare the original manually.");
      } finally {
        if (alive.current && !abort.signal.aborted) {
          capture.current = null;
          if (disabling.current !== "pending") finishReview(disabling.current === "failed");
        }
      }
    };
    // Defer capture until the committed view is stable, including React's development effect replay.
    const timer = window.setTimeout(() => void run(), 0);
    return () => { window.clearTimeout(timer); };
  }, [api, item, frame, core, choices, policy, draft, exhausted, busy, running, saving, zh]);

  function finishReview(failed = false) {
    setRunning(false);
    callbacks.current.onBusy(false);
    if (completed.current) {
      if (failed) callbacks.current.onReview(completed.current,true);
      else callbacks.current.onReview(completed.current);
      completed.current = null;
    }
  }

  async function disableDuringReview() {
    if (!policy?.enabled || !running || disabling.current === "pending" || !api.saveDelegation) return;
    disabling.current = "pending";
    setSaving(true); setDisableFailed(false);
    try {
      const saved = await api.saveDelegation(item.id,{...policy,enabled:false,autoApprove:false});
      if (!alive.current) return;
      if (saved.enabled !== false || saved.autoApprove !== false || saved.revision !== policy.revision+1) throw new Error("unconfirmed");
      capture.current?.abort();
      setRunning(false);
      callbacks.current.onBusy(false);
      callbacks.current.onDisabled();
    } catch {
      disabling.current = "failed";
      if (!alive.current) return;
      setSaving(false); setDisableFailed(true);
      if (!capture.current) finishReview(true);
    }
  }

  async function save() {
    if (!policy || !draft || !api.saveDelegation || busy || saving || running) return;
    disabling.current = "idle";
    setSaving(true); onBusy(true); setError(""); setDisableFailed(false);
    try {
      const {usedCalls,...saved} = await api.saveDelegation(item.id, draft.enabled ? draft : {...policy,enabled:false,autoApprove:false});
      if (alive.current) { setUsed(usedCalls); setDraft(saved); setPolicy(saved); setUsd(String(saved.budgetMicros/1_000_000)); }
    } catch {
      if (alive.current) setError(zh ? "授权未确认，请刷新核对。" : "Delegation unconfirmed. Refresh to check.");
    } finally {
      if (alive.current) { setSaving(false); callbacks.current.onBusy(false); }
    }
  }
  if (!draft || !policy) return error ? <p role="alert">{error}</p> : null;
  const supported = choices.some(choice => matches(choice,draft));
  const valid = !draft.enabled || (supported && validLimits(draft));
  return <>
    <details className="ocr-delegation"><summary>{zh ? "本册委托审核" : "Delegated review for this book"} · {exhausted ? (zh ? "次数已用完" : "No calls left") : policy.enabled ? (policy.autoApprove ? (zh ? "已开启自动批准" : "On · Automatic approval") : (zh ? "仅核验" : "On · Advice only")) : (zh ? "已关闭" : "Off")}</summary>
    <fieldset disabled={busy || running || saving}>
    {policy.enabled && used !== undefined && <p>{zh
      ? "本次授权已用 " + used + " 次，剩余 " + Math.max(0,policy.maxCalls-used) + " 次。中断或未得出结论也计入用量。"
      : used + (used===1 ? " call used, " : " calls used, ") + Math.max(0,policy.maxCalls-used) + " remaining. Interrupted or inconclusive checks count toward this limit."}</p>}
    <p>{zh ? "仅使用免费本机视觉模型。设置费用上限不会启用付费模型或外发页图。展开待审投稿时核验一次。默认由 Owner 决定是否公开。"
      : "Only free local vision models are used. Setting a cost limit does not enable paid models or send page images off this device. Opening a pending submission runs one free local check. By default, the Owner decides whether to publish."}</p>
    <label><input type="checkbox" checked={draft.enabled} onChange={e => setDraft({...draft,enabled:e.target.checked,autoApprove:false,maxChanges:policy.maxChanges})}/>{zh ? "授权本册自动核验" : "Enable automatic review for this book"}</label>
    {draft.enabled && <>
      <label>{zh ? "本机视觉模型" : "Local vision model"}
        <select value={supported ? draft.profileId : ""} onChange={e => {
          const choice = choices.find(c => c.profileId === e.target.value);
          if (choice) setDraft({...draft,profileId:choice.profileId,modelId:choice.modelId});
        }}>
          <option value="" disabled>{zh ? "选择模型" : "Choose model"}</option>
          {choices.map(c => <option key={c.profileId} value={c.profileId}>{c.label}</option>)}
        </select>
      </label>
      <label><input type="checkbox" checked={draft.autoApprove} onChange={e => setDraft({...draft,autoApprove:e.target.checked,maxChanges:e.target.checked ? draft.maxChanges : policy.maxChanges})}/>
        {zh ? "允许自动批准并公开低风险校订" : "Allow automatic approval and publication of low-risk edits"}</label>
      {draft.autoApprove && <>
      <p>{zh ? "仅限模型确认与原页相符、无疑点的标点或空格全半角替换，最多占本页字符的 5%。数字之间的分隔符和中英文句号互换须人工审核。" : "Only punctuation or space width changes affecting up to 5% of the page qualify, with no concerns from the model. Changes between numbers or between a period and a Chinese full stop require manual review."}</p>
      <label>{zh ? "最多调整字符数" : "Maximum changed characters"}<input type="number" min="1" max="10" step="1" value={draft.maxChanges || ""}
        onChange={e => setDraft({...draft,maxChanges:Number(e.target.value)})}/></label>
      </>}
      <label>{zh ? "本次授权最多调用次数" : "Maximum calls per grant"}<input type="number" min="1" max="10000" step="1" value={draft.maxCalls || ""}
        onChange={e => setDraft({...draft,maxCalls:Number(e.target.value)})}/></label>
      <label>{zh ? "总费用上限（美元）" : "Total cost limit (USD)"}<input type="text" inputMode="decimal" value={usd}
        aria-invalid={!Number.isSafeInteger(draft.budgetMicros) || draft.budgetMicros > 1_000_000_000}
        onChange={e => { setUsd(e.target.value); setDraft({...draft,budgetMicros:parseUsd(e.target.value)}); }}/></label>
      <p>{zh ? "允许 1 至 10,000 次调用，费用上限 0 至 1,000 美元，可填六位小数。每次保存开启状态都按新版本重新授予全部额度。"
        : "Allow 1–10,000 calls and USD 0–1,000 with up to six decimal places. Each save with review enabled grants these limits anew for the new revision."}</p>
      {!choices.length && <p>{zh ? "未找到符合条件的本机模型。请在「AI 与模型」中核对本机模型是否支持图像输入和结构化输出，或改由人工审核。" : "No eligible local model. Check vision and structured output under AI & Models or review manually."}</p>}
    </>}
    <button type="button" disabled={!valid || (draft === policy && !exhausted)} onClick={() => void save()}>{policy.enabled && !draft.enabled ? (zh ? "关闭本册委托" : "Disable book delegation") : exhausted && draft.enabled
        ? (zh ? "重新授权本册核验 " + draft.maxCalls + " 次" : "Renew delegation for " + draft.maxCalls + (draft.maxCalls===1 ? " call" : " calls"))
        : (zh ? "保存本册授权" : "Save book delegation")}</button>
    </fieldset></details>
    {item.reviewReserved && <p role="status">{zh ? "本稿已登记核验，尚未收到结果。请稍后刷新记录，或对照原页人工审核。"
      : "A check is already registered for this submission. Refresh later for the result or review the original manually."}</p>}
    {exhausted && !item.reviewReserved && item.state==="pending" && !item.aiReview && <p role="status">{zh
      ? "本册核验次数已用完。请人工审核，或在本册委托审核中重新授权。"
      : "No review calls left for this book. Review manually or renew the delegation."}</p>}
    {running && <>
      <p role="status">{saving ? (zh ? "正在关闭本册委托…" : "Disabling book delegation…") : (zh ? "正在本机对照原页…" : "Comparing the original locally…")}</p>
      <button type="button" disabled={saving} onClick={() => void disableDuringReview()}>{zh ? "关闭本册委托" : "Disable book delegation"}</button>
    </>}
    {disableFailed && <p role="alert">{zh ? "无法确认本册委托已关闭，核验仍可能完成。请重试或刷新核对。" : "Could not confirm deactivation. Review may still finish. Retry or refresh to check."}</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}
