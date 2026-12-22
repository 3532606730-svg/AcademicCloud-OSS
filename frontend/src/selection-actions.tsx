import { useLayoutEffect, useRef, useState } from "react";
import type { AiActionsView, AiGatewayApi, AiPresetView } from "./ai-gateway-api.ts";
import { RESEARCH_MESSAGE_CHARS } from "../../backend/src/research-agent/contracts.ts";
import type { AgentTurnInput, AgentSessionApi } from "./agent-session.ts";

type Text = (cn: string, en: string) => string;

function actions(catalog: AiActionsView | null, presets: AiPresetView[], t: Text) {
  const builtin = (id: "translate" | "explain" | "summarize") => catalog?.actions.find(action => action.id === id && action.role === (id === "translate" ? "translation" : "research"));
  return [
    { id:"translate-zh", label:t("译成中文","To Chinese"), instruction:t("把以下选文译成中文，只输出译文。","Translate the selection into Chinese. Return only the translation."), route:builtin("translate") },
    { id:"translate-en", label:t("译成英文","To English"), instruction:t("把以下选文译成英文，只输出译文。","Translate the selection into English. Return only the translation."), route:builtin("translate") },
    { id:"explain", label:t("解释","Explain"), instruction:t("解释以下选文的意思，区分原文与背景知识。","Explain the selection. Distinguish background knowledge from the passage."), route:builtin("explain") },
    { id:"summarize", label:t("总结","Summarize"), instruction:t("只依据选文，用几句话概括内容。","Summarize the selection in a few sentences using only the passage."), route:builtin("summarize") },
    ...presets.filter(p => !p.archivedAt).map(p => ({
      id:"preset:"+p.id, label:p.label, instruction:p.instruction, revision:p.revision,
      route:catalog?.presets.find(item => item.presetId === p.id && item.role === p.role),
    })),
  ];
}

type Action = ReturnType<typeof actions>[number];
function identity(action: Action) {
  const r = action.route, p = r?.profile;
  return JSON.stringify([action.id, action.instruction, "revision" in action && action.revision,
    r?.role, r?.resolvedRole, r?.execution, p?.id, p?.origin, p?.modelId, r?.local?.endpoint]);
}

export function SelectionActions({ catalog, presets, ai, session, localCore, selected, locked, contextKey, t, submit, refresh, thinking }: {
  catalog: AiActionsView | null; presets: AiPresetView[]; ai: AiGatewayApi;
  session: Pick<AgentSessionApi,"thinkingAvailability"> | undefined; localCore: boolean;
  selected: string; locked: boolean; contextKey: string; t: Text;
  thinking?: { profileId:string; mode: NonNullable<AgentTurnInput["thinkingMode"]> | null } | null;
  submit: (input: Pick<AgentTurnInput,"message" | "profileId" | "thinkingMode">) => boolean; refresh: () => void;
}) {
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const checking = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setPending(false);
    return () => { checking.current?.abort(); checking.current = null; };
  }, [ai, session, contextKey, catalog, selected, locked, localCore, thinking]);

  useLayoutEffect(() => setNotice(""), [ai, session, contextKey, selected]);

  async function invoke(action: Action) {
    if (locked || checking.current) return;
    const route = action.route;
    if (!session || !ai.actions || !route?.profile || !route.execution || !route.available || !route.resolvedRole) {
      setNotice(t("所选用途的模型不可用。请检查用途分配、能力测试和许可。","This action's model is unavailable. Check role assignments, capability tests and approval."));
      return;
    }
    if (route.execution === "member_device" && (!localCore || !route.local)) {
      setNotice(t("请在桌面工作站使用绑定的本机模型。","Open the desktop workstation to use the assigned local model."));
      return;
    }
    const message = action.instruction+"\n\n"+selected.split(/\r?\n/u).map(line => "> "+line).join("\n");
    if (message.length > RESEARCH_MESSAGE_CHARS) {
      setNotice(t("选文过长，请缩短后再试。","Please shorten the selection and try again."));
      return;
    }
    const controller = new AbortController(), { signal } = controller;
    checking.current = controller; setPending(true); setNotice("");
    const profileId = route.profile.id;
    const thinkingMode = thinking?.profileId === profileId ? thinking.mode : null;
    try {
      const modes = await session.thinkingAvailability(profileId, signal, true);
      if (signal.aborted) return;
      if (!modes.some(m => m.mode === thinkingMode && m.status === "ready")) {
        setNotice(t("当前思考模式不可用，请检查模型许可和预算，或在「范围与模型」中改选档位。","Check approval, budget and the chosen thinking level under Scope & model."));
        return;
      }
      // A role or preset can change in another window. Never redirect a click to the new target.
      const [latest, saved] = await Promise.all([ai.actions(signal), "revision" in action ? ai.presets?.(signal) : undefined]);
      if (signal.aborted) return;
      const next = actions(latest, saved?.presets ?? [], t).find(item => item.id === action.id);
      if (!next?.route?.available || identity(next) !== identity(action)) {
        setNotice(t("用途或模型已变化，未发送。请核对后重试。","Action or model changed. Nothing sent. Check the updated destination."));
        refresh();
        return;
      }
      if (!submit({ message, profileId, thinkingMode })) setNotice(t("对话暂时不可用，请重试。","Conversation unavailable. Please retry."));
    } catch {
      if (!signal.aborted) setNotice(t("无法确认选文操作的模型，未发送。","Could not verify the action's model. Nothing sent."));
    } finally {
      if (checking.current === controller) { checking.current = null; setPending(false); }
    }
  }

  return <div className="ga-quick-actions" role="group" aria-label={t("对选中的文字","For the selected text")}>
    {actions(catalog,presets,t).map(action => {
      const { profile, execution } = action.route ?? {};
      const target = profile && execution ? (execution === "member_device" ? t("本机","Local") : profile.origin)+" · "+profile.label : t("未分配","Unassigned");
      return <button key={action.id} type="button" disabled={locked || pending} title={target}
        onClick={() => void invoke(action)}>{action.label} · {target}</button>;
    })}
    {(notice || pending) && <small role="status">{notice || t("正在核对模型…","Checking model…")}</small>}
  </div>;
}
