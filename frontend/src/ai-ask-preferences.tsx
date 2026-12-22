import { useEffect, useId, useState } from "react";
import { AI_ASK_PREFERENCES_LIMITS, type AiAskPreferencesView } from "../../backend/src/ai-gateway/execution-contracts.ts";
import type { AiGatewayApi } from "./ai-gateway-api.ts";
import { ApiError } from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";

type Api = Required<Pick<AiGatewayApi, "askPreferences" | "updateAskPreferences">>;
type Status = "idle" | "saving" | "saved" | "conflict" | "failed" | "load_failed";

/** 问答偏好 (ADR-061): the member's own notes that adjust the default historical-research approach of every question feature. */
export function AiAskPreferences({ api }: { api: Api }) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en, titleId = useId();
  const [saved, setSaved] = useState<AiAskPreferencesView | null>(null);
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const load = (signal?: AbortSignal) => api.askPreferences(signal).then(
    (view) => { if (!signal?.aborted) { setSaved(view); setDraft(view.text); } },
    () => { if (!signal?.aborted) setStatus("load_failed"); });
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [api]);
  const length = draft.trim().length, tooLong = length > AI_ASK_PREFERENCES_LIMITS.textChars;
  const save = async () => {
    if (!saved || tooLong) return;
    setStatus("saving");
    try {
      const view = await api.updateAskPreferences({ text: draft, revision: saved.revision });
      setSaved(view); setDraft(view.text); setStatus("saved");
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) { setStatus("conflict"); await load(); }
      else setStatus("failed");
    }
  };
  return <section className="ai-settings-roles ai-settings-preferences" aria-labelledby={titleId}>
    <h3 id={titleId}>{text("问答偏好", "Question preferences")}</h3>
    <p className="ai-settings-hint">{text("问答默认按通用的历史学研究方式进行。在这里写下你的研究方向和偏好，可以调整回答的方式和详略；只依据原文、标注出处等规则不会改变。",
      "Questions are answered with a general historical-research approach by default. Describe your field and preferences to adjust the approach and level of detail; the rules on sources and citations stay.")}</p>
    <label>{text("我的偏好", "My preferences")}
      <textarea rows={4} value={draft} maxLength={2 * AI_ASK_PREFERENCES_LIMITS.textChars} disabled={!saved}
        placeholder={text("例：我研究元代制度史；人名首次出现时附原文；先给结论，再分点列证据。",
          "For example: I study Yuan institutions; give names in the original on first mention; conclusion first, then the evidence point by point.")}
        onChange={(event) => { setDraft(event.target.value); setStatus("idle"); }} /></label>
    <p className="ai-settings-hint" aria-live="polite">{tooLong ? text(`${length} / ${AI_ASK_PREFERENCES_LIMITS.textChars} 字，超出上限`, `${length} / ${AI_ASK_PREFERENCES_LIMITS.textChars} characters, over the limit`)
      : `${length} / ${AI_ASK_PREFERENCES_LIMITS.textChars}`}</p>
    <p className="ai-settings-hint">{text("用于「问这份资料」「问资料库」和「历史研究助手」，也用于助手中的选文操作；保存后对之后的提问生效。",
      "Used by Ask this document, Ask the Library and the Research assistant, including selection actions in the assistant; applies to questions asked after saving.")}</p>
    <div className="ai-settings-actions">
      <button className="button" type="button" disabled={!saved || tooLong || status === "saving" || draft === saved.text} onClick={() => void save()}>
        {text("保存偏好", "Save preferences")}</button>
    </div>
    {status === "saved" && <p className="ai-settings-feedback" role="status">{text("偏好已保存。", "Preferences saved.")}</p>}
    {status === "conflict" && <p className="ai-settings-feedback" role="alert">{text("偏好已在别处更改，已载入最新内容。", "Your preferences changed elsewhere; the latest version is loaded.")}</p>}
    {status === "failed" && <p className="ai-settings-feedback" role="alert">{text("保存失败，请重试。", "Saving failed. Try again.")}</p>}
    {status === "load_failed" && <p className="ai-settings-feedback" role="alert">{text("偏好读取失败。", "Could not load your preferences.")}</p>}
  </section>;
}
