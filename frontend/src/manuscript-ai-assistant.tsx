import { useEffect, useRef, useState } from "react";
import { AgentConversation, useAgentSession } from "./agent-conversation.tsx";
import { AgentReadPages } from "./agent-read-pages.tsx";
import { AgentModelActivity, AgentModelReasoning } from "./agent-model-reasoning.tsx";
import { ThinkingModeControl, type ThinkingChoice } from "./thinking-mode-control.tsx";
import type { ResearchThinkingAvailability } from "../../backend/src/research-agent/contracts.ts";
import { AnswerMarkdown, citationTarget } from "./answer-markdown.tsx";
import type { ReadPageBatch } from "../../backend/src/research-agent/session-service.ts";
import { manuscriptSourceLocation, pdfPageLabel, type ProjectSourceView } from "../../backend/src/contracts/manuscripts.ts";
import type { CitationRequest } from "./manuscript-project-citation.ts";
import type { OpenSourcePageTarget } from "./writing-source-navigation.ts";
import { agentWorkspace, dockSessionId } from "./agent-workspace.ts";
import { browserSessionStorage } from "./assistant-session.ts";
import type { AcademicCloudApi } from "./api.ts";
import { describeRunFailureDetail, FailureReference, submittedOperations } from "./agent-failure.tsx";
import type { Language } from "./i18n.ts";

export type AiWritingAction = "polish" | "verify" | "verify_library" | "expand" | "condense";

/** The editor numbers the note and stores its verified source link separately. */
export function writingFootnote(answer: string, page: ReadPageBatch["pages"][number], title: string, zh: boolean, mappedLocator: string | null = null): string {
  const lines = answer.trim().split(/\r?\n/u);
  const last = lines.at(-1)!.trim();
  const marker = /^(?:(?:>|\^\[\d+\]|\[\^\d+\]:?|\[\d+\](?=\s)|[⁰¹²³⁴⁵⁶⁷⁸⁹]+(?=\s))\s*)+/u;
  if (lines.length > 1 && !marker.test(last)) return "";
  const note = last.replace(/(^|[\s（(，,。:：])(\*{1,3}|_{1,3})(?=\S)([^*_\n]*?\S)\2(?=$|[\s,，.。:：;；)）])/gu, "$1$3")
    .replace(marker, "");
  const parts = note.split(/\[[^\]]*\]\((ac:\/\/page\/[^)]+)\)/gu);
  if (parts.length === 1) return "";
  for (let index = 1; index < parts.length; index += 2) {
    const cited = citationTarget(parts[index]);
    if (cited?.resourceId !== page.resourceId || cited.sourceId !== page.sourceId || cited.physicalPage !== page.physicalPage) return "";
    parts[index] = "";
  }

  const location = manuscriptSourceLocation(page.physicalPage, mappedLocator, zh);
  const stem = title.replace(/\.pdf$/iu, "").trimEnd() || title;
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const citedTitle = stem === title ? escaped : escaped + "(?:\\.[pP][dD][fF])?";
  // Keep a title mentioned in the prose, or a reference to another page. Only an exact
  // title-and-page citation already present in the note can stand in for the link.
  const titlePattern = `(?:《${citedTitle}》|(?<![\\p{L}\\p{N}_])${citedTitle})`;
  const locator = new RegExp(`${titlePattern}\\s*[,，]\\s*(?:(?:(?:PDF )?p\\.|(?:PDF )?physical page)\\s*${page.physicalPage}(?![0-9–-])|(?:PDF\\s*)?第\\s*${page.physicalPage}\\s*页)`, "u");
  if (parts.some(part => part.includes("ac://"))) return "";
  if (!parts.some(part => locator.test(part))) {
    const separator = !zh && /[\p{L}\p{N}.,;:!?"'”’\])}]$/u.test(parts[0]!) ? " " : "";
    const beforeLink = parts[0]!.trimEnd();
    const hasTitle = new RegExp(titlePattern + "[,，]?$", "u").test(beforeLink);
    if (hasTitle) parts[0] = beforeLink.replace(/[,，]$/u, "");
    parts[1] = (hasTitle ? "" : separator + title) + (zh ? "，" : ", ") + location;
  } else if (mappedLocator && !parts.some(part => part.includes(location))) {
    // Preserve the proposed wording and keep the edition label beside the verified PDF position.
    const both = [mappedLocator, pdfPageLabel(page.physicalPage, zh)].join(zh ? "；" : "; ");
    parts[1] = zh ? "（" + both + "）" : "(" + both + ")";
  }
  return parts.join("").trim();
}

type AppliedSuggestion = { ok: true } | { ok: false; reason: string };
export type ApplyWritingSuggestion = (blockId: string, original: string,
  suggestion: string | { request: CitationRequest; signal: AbortSignal; formatNote?: (locator: string | null) => string }) => AppliedSuggestion | Promise<AppliedSuggestion>;

interface Props {
  visible?: boolean;
  api: AcademicCloudApi;
  language: Language;
  activeBlockId: string;
  activeBlockIndex: number;
  selectedText: string;
  projectTitle: string;
  projectId?: string;
  manuscriptId?: string;
  defaultLibraryId?: string | null;
  sources: readonly ProjectSourceView[];
  onOpenSourcePage?: ((target: OpenSourcePageTarget) => void) | undefined;
  onApplySuggestion: ApplyWritingSuggestion;
}

const ACTION_PROMPTS: Record<AiWritingAction, { zh: string; en: string; promptZh: string; promptEn: string; useLibrary?: boolean }> = {
  polish: {
    zh: "润色学术表达",
    en: "Polish academic tone",
    promptZh: "请润色以下学术段落的表达，保持原意、史实与学术规范，直接给出修改后的段落文本：",
    promptEn: "Polish the academic tone and clarity of the following paragraph while preserving its meaning and scholarly rigor. Return the revised paragraph directly:",
  },
  verify: {
    zh: "核查论证逻辑",
    en: "Review argument",
    promptZh: "请审阅以下学术段落的论证逻辑、史料衔接与潜在薄弱点，给出简明修改建议：",
    promptEn: "Review the following scholarly paragraph for logical coherence, evidence alignment, and gaps, and provide concise suggestions:",
  },
  verify_library: {
    zh: "查库核证与建议脚注",
    en: "Verify with Library & suggest footnotes",
    promptZh: "请只检索当前课题的文献与证据卡片，核查以下段落的史实与表述是否准确，并给出带真实页码出处的脚注建议：",
    promptEn: "Search only this project's documents and evidence cards to verify the claims in the paragraph below, and propose grounded footnotes with real page references:",
    useLibrary: true,
  },
  expand: {
    zh: "扩写深化论证",
    en: "Expand analysis",
    promptZh: "请在保持学术严谨的前提下，适度扩写深化以下段落的分析层次，直接给出扩写后的段落文本：",
    promptEn: "Expand the analytical depth of the following scholarly paragraph without inventing citations. Return the expanded paragraph directly:",
  },
  condense: {
    zh: "精简凝练篇幅",
    en: "Condense text",
    promptZh: "请在不丢失核心论点与关键事实的前提下精简以下学术段落，直接给出精简后的段落文本：",
    promptEn: "Condense the following scholarly paragraph while keeping its core claims and facts. Return the condensed paragraph directly:",
  },
};

async function writingProfile(api: AcademicCloudApi, signal: AbortSignal) {
  if (!api.aiGateway) return;
  const gateway = api.aiGateway;
  const research = await gateway.actions?.(signal).then(actions => actions.research);
  signal.throwIfAborted();
  // Older runtimes expose only saved bindings. Never substitute an arbitrary enabled model.
  let profileId = research?.profile?.id;
  if (!research) {
    if (gateway.registry) profileId = (await gateway.registry.snapshot(signal)).defaultModel.id ?? undefined;
    else {
      const settings = await gateway.settings(signal);
      const bound = settings.bindings.find(binding => binding.role === "research")?.profileId
        ?? settings.bindings.find(binding => binding.role === "default")?.profileId;
      profileId = settings.profiles.find(profile => profile.id === bound && profile.enabled && !profile.archivedAt)?.id;
    }
  }
  signal.throwIfAborted();
  return research?.available === false ? undefined : profileId;
}

export function ManuscriptAiAssistant({
  visible = true,
  api,
  language,
  activeBlockId,
  activeBlockIndex,
  selectedText,
  projectTitle,
  projectId,
  manuscriptId,
  defaultLibraryId = null,
  sources,
  onOpenSourcePage,
  onApplySuggestion,
}: Props) {
  const zh = language === "zh-CN";
  const agent = useAgentSession(api, null, !!api.agentSession);
  const [preparing, setPreparing] = useState(false);
  const [thinking, setThinking] = useState<{profileId:string; modes:ResearchThinkingAvailability[]; tools:boolean} | null>(null);
  const [choice, setChoice] = useState<{profileId:string; mode:ThinkingChoice} | null>(null);
  const preview = useRef<AbortController | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    setThinking(null);
    setChoice(null);
  }, [api, manuscriptId, projectId]);
  useEffect(() => {
    if (!visible || !api.agentSession || !api.aiGateway || pending.current) return;
    const controller = new AbortController();
    preview.current = controller;
    setThinking(null);
    const {signal} = controller;
    const session = api.agentSession;
    void writingProfile(api,signal).then(async profileId => {
      if (!profileId || signal.aborted) return;
      const modes = await session.thinkingAvailability(profileId,signal,true);
      if (!signal.aborted) setThinking({profileId,modes,tools:false});
    }).catch(() => { if (!signal.aborted) setThinking(null); });
    return () => controller.abort();
  }, [api, visible, projectId, manuscriptId]);
  const busy = preparing || agent.busy || agent.running || !!agent.recovery;
  const [verifyScope, setVerifyScope] = useState<"project" | "library">(projectId ? "project" : "library");
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [target, setTarget] = useState<{
    action: AiWritingAction;
    targetBlockId: string;
    targetBlockIndex: number;
    original: string;
  } | null>(null);
  const result = target && !busy ? agent.state : null;
  const suggestion = result?.run?.status === "completed" ? result.output.trim() : "";
  const proposal = target && suggestion ? { ...target, suggestion } : null;
  const failure = result && !proposal && !agent.error
    ? result.run?.status === "cancelled" ? (zh ? "已停止写作建议。" : "Writing suggestion stopped.")
      : result.failureDetail ? describeRunFailureDetail(result.failureDetail, zh)
      : (zh ? "本次写作建议未完成。请在任务进度中查看详情。" : "The writing suggestion was incomplete. Check Task progress for details.")
    : null;

  useEffect(() => {
    setPreparing(false);
    setVerifyScope(projectId ? "project" : "library");
    setStatusNote(null);
    setTarget(null);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [api, manuscriptId, projectId]);

  async function runAction(action: AiWritingAction) {
    const trimmed = selectedText.trim();
    const capturedBlockId = activeBlockId;
    const capturedBlockIndex = activeBlockIndex;
    const capturedRawText = selectedText;
    if (!trimmed || !capturedBlockId) {
      setStatusNote(zh ? "请先在文稿中选中或聚焦一个有文字的段落。" : "Select or focus a paragraph with text first.");
      return;
    }
    if (!api.agentSession || !api.aiGateway) {
      setStatusNote(
        zh
          ? "当前未启用 AI 辅助；您仍可正常编辑、管理脚注与导出 Word / PDF。"
          : "AI writing assistance is unavailable; full editing, footnotes, and Word/PDF export remain available.",
      );
      return;
    }
    if (busy || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const {signal} = controller;
    setPreparing(true);
    setStatusNote(zh ? "正在准备 AI 写作建议…" : "Preparing AI writing suggestion…");
    preview.current?.abort();
    try {
      const profileId = await writingProfile(api,signal);
      signal.throwIfAborted();
      if (!profileId) {
        setThinking(null);
        setStatusNote(zh ? "请在「设置 → AI 与模型」中检查研究所用的模型和使用许可。"
          : "Check the research model and its usage approval in Settings → AI & Models.");
        return;
      }
      const useLibrary = Boolean(ACTION_PROMPTS[action].useLibrary);
      const modes = useLibrary ? await api.agentSession.thinkingAvailability(profileId,signal)
        : await api.agentSession.thinkingAvailability(profileId,signal,true);
      signal.throwIfAborted();
      setThinking({profileId,modes,tools:useLibrary});
      if ((thinking && thinking.profileId !== profileId) || (choice && choice.profileId !== profileId)) {
        setChoice(null);
        setStatusNote(zh ? "研究模型已更换，请确认思考档位再试。" : "The research model changed. Check the thinking level and retry.");
        return;
      }
      const thinkingMode = choice?.mode ?? null;
      if (!modes.some(item => item.mode === thinkingMode && item.status === "ready")) {
        setStatusNote(zh ? "此操作无法使用所选档位，请检查许可和预算，或另选可用档位。" : "This action cannot use that level. Check approval and budget or choose another level.");
        return;
      }
      const projectOnly = useLibrary && verifyScope === "project" && !!projectId;
      if (useLibrary && !projectOnly && !defaultLibraryId) {
        setStatusNote(zh ? "资料库暂时无法访问。请重新打开资料库后重试。" : "The library is unavailable. Reopen it and try again.");
        return;
      }
      setTarget(null);
      const created = await agent.reset();
      signal.throwIfAborted();
      if (!created) throw new Error("conversation_create_failed");
      const spec = ACTION_PROMPTS[action];
      const sourceTitles = sources.filter(item => item.sourceStatus === "current").map(item => item.displayTitle);
      const refsLine =
        projectOnly && sourceTitles.length > 0
          ? (zh ? `\n\n当前项目文献参考：${sourceTitles.slice(0, 8).join("；")}` : `\n\nProject sources: ${sourceTitles.slice(0, 8).join("; ")}`)
          : "";
      const project = projectOnly ? projectTitle + refsLine + "\n\n" : "";
      const instruction = action === "verify_library" && !projectOnly
        ? (zh ? "请仅用资料库文献核查以下段落，并给出有原文页码依据的脚注建议。" : "Check this paragraph against Library documents only. Suggest footnotes supported by verified pages.")
        : zh ? spec.promptZh : spec.promptEn;
      const format = useLibrary ? (zh ? "请先读取原文。逐项回应作者的核查要求，逐字引出相关原文，包括所要求的具体细节。最后用一行 Markdown 引用（> ）给出带原页链接的建议脚注。证据不足时说明缺口。"
        : " Read the original first. Address each verification request in the paragraph, quoting the exact words and any specific details requested by the author. End with a proposed footnote on one Markdown blockquote line (> ) with its page link. If evidence is insufficient, explain the gap.") : "";
      const message = instruction + format + "\n\n" + project + trimmed;

      const runScope = !useLibrary
        ? ({ kind: "none" } as const)
        : projectOnly
          ? ({ kind: "project", projectId } as const)
          : ({ kind: "library", libraryId: defaultLibraryId! } as const);
      const sent = agent.send({
        message,
        profileId, thinkingMode,
        scope: runScope,
        workspace: agentWorkspace({ module:"research", locator:null, revision:1,
          clientSessionId: dockSessionId(browserSessionStorage()), libraryId: useLibrary ? defaultLibraryId : null,
          researchProjectId: projectOnly ? projectId : undefined,
          manuscriptId: projectOnly ? manuscriptId : undefined }),
      }, () => {});
      if (!sent) throw new Error("turn_unavailable");
      setTarget({action, targetBlockId:capturedBlockId, targetBlockIndex:capturedBlockIndex, original:capturedRawText});
      setStatusNote(null);
    } catch {
      if (signal.aborted) return;
      setStatusNote(
        zh
          ? "无法调用 AI 模型（可能未授权用量或连接离线）。写作与导出不受影响。"
          : "Unable to invoke AI model (check approval or connectivity). Editing and export are unaffected.",
      );
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setPreparing(false);
      }
    }
  }

  async function checkPage(page: ReadPageBatch["pages"][number], insert: boolean, single = false) {
    const resolve = api.agentSession?.resolveCitation;
    if (!resolve || !result?.run || !proposal || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setStatusNote(null);
    try {
      const verified = await resolve(result.run.runId, page, request.signal);
      if (request.signal.aborted) return;
      if (verified.resourceId !== page.resourceId || verified.sourceId !== page.sourceId || verified.physicalPage !== page.physicalPage) throw new Error("source_changed");
      if (!insert) { onOpenSourcePage?.(verified); return; }
      const source = sources.find(item => item.sourceStatus === "current" && item.fileId === page.resourceId && item.sourceId === page.sourceId);
      const title = page.title ?? source?.displayTitle;
      const libraryId = source?.libraryId ?? defaultLibraryId;
      if (!title || !libraryId) throw new Error("source_changed");
      const formatNote = (locator: string | null) => writingFootnote(proposal.suggestion, page, title, zh, locator);
      const citation: CitationRequest = source ? {source, page:page.physicalPage} : {
        action:"cite", libraryId, fileId:page.resourceId, sourceId:page.sourceId, page:page.physicalPage,
      };
      const applied = await onApplySuggestion(proposal.targetBlockId, proposal.original, {request:citation, signal:request.signal, ...(single && {formatNote})});
      if (request.signal.aborted) return;
      if (!applied.ok) { setStatusNote(applied.reason); return; }
      setTarget(null);
      setStatusNote(zh ? "已在原段落插入脚注。" : "Footnote inserted in the original paragraph.");
    } catch {
      if (!request.signal.aborted) setStatusNote(zh ? "无法核验这条引文，请检查原件和页码。" : "Could not verify this citation. Check the original and page number.");
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  return (
    <div className="ms-ai-panel">
      {projectId && (
        <div className="ms-ai-scope-row" role="group" aria-label={zh ? "查库核证范围" : "Verification scope"}>
          <span className="ms-mini-meta">{zh ? "核证范围：" : "Verify scope:"}</span>
          <button
            type="button"
            className={`ms-fmt-btn${verifyScope === "project" ? " ms-fmt-btn--accent" : ""}`}
            onClick={() => setVerifyScope("project")}
          >
            {zh ? "仅当前课题" : "Project only"}
          </button>
          <button
            type="button"
            className={`ms-fmt-btn${verifyScope === "library" ? " ms-fmt-btn--accent" : ""}`}
            onClick={() => setVerifyScope("library")}
          >
            {zh ? "全部馆藏" : "Whole library"}
          </button>
        </div>
      )}
      {thinking && <ThinkingModeControl options={thinking.modes} disabled={busy}
        value={choice?.profileId === thinking.profileId ? choice.mode : null}
        hint={thinking.tools ? (zh ? "查库核证的可用档位" : "Levels for source verification")
          : (zh ? "段落写作的可用档位，查库时另行核对。" : "Writing levels. Source verification is checked separately.")}
        onChange={mode => { setChoice({profileId:thinking.profileId,mode}); setStatusNote(null); }} />}
      <div className="ms-ai-actions">
        {(["verify_library", "polish", "verify", "expand", "condense"] as const).map((action) => (
          <button
            key={action}
            type="button"
            className={action === "verify_library" ? "button ms-ai-btn" : "button button--quiet ms-ai-btn"}
            disabled={busy}
            onClick={() => void runAction(action)}
          >
            {zh ? ACTION_PROMPTS[action].zh : ACTION_PROMPTS[action].en}
          </button>
        ))}
      </div>
      {target && (busy || (agent.error && !result?.run)) && <AgentConversation dock={agent} api={api} visible={visible} showTranscript={false}
        onCancel={agent.cancel} onResume={agent.resume} onDecide={agent.decide} />}
      {(statusNote || failure) && <p className="ms-muted-note" role="status">{failure && result?.run && submittedOperations(result.run, zh)}{" "}{statusNote ?? failure}</p>}
      {failure && result?.failureDetail && <FailureReference zh={zh} detail={result.failureDetail}/>}
      {visible && result?.run && !result.run.transient && <>
        {!!result.modelActivitySteps && api.agentSession?.modelActivity &&
          <AgentModelActivity key={"activity-"+result.run.runId} runId={result.run.runId} count={result.modelActivitySteps}
            status={result.run.status} draft={result.draft} answer={result.output} lookup={api.agentSession.modelActivity} />}
        {!!result.modelReasoningSteps && api.agentSession?.modelReasoning &&
          <AgentModelReasoning key={result.run.runId} runId={result.run.runId} count={result.modelReasoningSteps} lookup={api.agentSession.modelReasoning} />}
      </>}
      {proposal && (
        <div className="ms-ai-diff-card">
          <div className="ms-ai-diff-head">
            <strong>
              {zh
                ? `第 ${proposal.targetBlockIndex} 段的修改建议`
                : `Suggestion for paragraph ${proposal.targetBlockIndex}`}
            </strong>
          </div>
          <div className="ms-ai-diff-box ms-ai-diff-before">
            <small>{zh ? "原始段落" : "Original paragraph"}</small>
            <p>{proposal.original}</p>
          </div>
          <div className="ms-ai-diff-box ms-ai-diff-after">
            <small>{zh ? "建议内容" : "Suggested text"}</small>
            {proposal.action === "verify_library" ? <AnswerMarkdown text={proposal.suggestion} approvedExternalUrls={[]}
              onOpenSource={onOpenSourcePage && ((resourceId, sourceId, physicalPage) => void checkPage({resourceId, sourceId, physicalPage}, false))}/>
              : <p>{proposal.suggestion}</p>}
          </div>
          {proposal.action === "verify_library" && result?.run && api.agentSession?.readPages && api.agentSession.resolveCitation &&
            <AgentReadPages key={result.run.runId} runId={result.run.runId} load={api.agentSession.readPages}
              openPage={(_, resourceId, sourceId, physicalPage) => void checkPage({resourceId, sourceId, physicalPage}, false)}
              citePage={(page, single) => void checkPage(page, true, single)}/>}
          <div className="ms-ai-diff-actions">
            {proposal.action !== "verify" && proposal.action !== "verify_library" && <button type="button" className="button" onClick={async () => {
              const result = await onApplySuggestion(proposal.targetBlockId, proposal.original, proposal.suggestion);
              if (!result.ok) { setStatusNote(result.reason); return; }
              setTarget(null);
              setStatusNote(null);
            }}>
              {zh ? "采纳替换" : "Accept replacement"}
            </button>}
            <button type="button" className="button button--quiet" onClick={() => { pending.current?.abort(); pending.current = null; setTarget(null); setStatusNote(null); }}>
              {zh ? "放弃建议" : "Dismiss"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
