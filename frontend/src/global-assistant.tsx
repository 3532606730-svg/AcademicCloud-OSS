import { LOCAL_AI_ENDPOINTS } from "./local-ai.ts";
import { hasSearchableOcrPage } from "@academiccloud/compute-contracts";
import { isImeKey } from "./ime-key.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { aiDialect } from "../../backend/src/ai-gateway/contracts.ts";
import { devicePageExcerpt } from "./device-text-receipt.ts";
import { RESEARCH_MESSAGE_CHARS, type ExplicitScope, type ResearchThinkingAvailability } from "../../backend/src/research-agent/contracts.ts";
import { isDeviceCoreBusy, retryBusyDeviceRead, type AcademicCloudApi, type DerivedMetadataJob } from "./api.ts";
import type { AiActionsView, AiSettingsSnapshot } from "./ai-gateway-api.ts";
import type { ResearchSourcesSnapshot } from "./research-sources-api.ts";
import type { AiPresetView } from "../../backend/src/ai-gateway/execution-contracts.ts";
import { useAssistantBroker, assistantSessionKey, type AssistantRequest } from "./assistant-context.tsx";
import { AgentOperations } from "./agent-operations.tsx";
import { TOOL_LABELS } from "./agent-tool-labels.ts";
import { ASSISTANT_SESSION_DRAFT_CHARS, browserSessionStorage, persistAssistantDraft, restoreAssistantDraft } from "./assistant-session.ts";
import type { ResearchSkillRecord } from "./scholarly-v2-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { ArrowLeftIcon, CloseIcon, GlobeIcon, PanelRightIcon, PlusIcon, SparklesIcon } from "./icons.tsx";
import { ResearchTitle } from "./research-title.tsx";
import type { AgentTurnInput } from "./agent-session.ts";
import { useAssistantAttachment } from "./assistant-attachment-input.tsx";
import type { ExtractedTable } from "./catalogue-table.ts";
import { CatalogueTableImport } from "./catalogue-table-import.tsx";
import { AgentConversation, useAgentSession } from "./agent-conversation.tsx";
import { AgentConversationList } from "./agent-conversation-list.tsx";
import { AgentToolTrace } from "./agent-turn-view.tsx";
import { agentWorkspace, dockSessionId } from "./agent-workspace.ts";
import { desktopHost } from "./desktop-host.ts";
import { ThinkingModeControl, type ThinkingChoice } from "./thinking-mode-control.tsx";
import "./global-assistant.css";

type ComposerScope = "savedSearch" | "task" | "discussion" | "auto" | "general" | "page" | "selection" | "library" | "project" | "writingProject";
type ScopeChoice = { value: ComposerScope; target?: string | null; search?: AssistantRequest["savedSearch"] };
type AssistantMode = "auto" | NonNullable<AgentTurnInput["workspace"]["assistantMode"]>;
type PageOcrAttachment = { contextKey: string; accountId: string } & (
  | { kind: "retained"; id: string }
  | { kind: "device"; page: NonNullable<AssistantRequest["devicePageOcr"]> }
);

/** Why the research model cannot run, in words a researcher can act on. */
const UNAVAILABLE: Record<string, [string, string]> = {
  not_configured: ["还没有可用的模型。请在模型设置里添加一个。", "No model yet. Add one in model settings."],
  disabled: ["这个模型已停用。请在模型设置里启用或换一个。", "This model is turned off. Turn it on or choose another in model settings."],
  profile_unsupported: ["这个模型还不能使用。请在模型设置里检查地址和密钥。", "This model can't be used yet. Check its address and key in model settings."],
  vault_unavailable: ["密钥保管暂时不可用，请稍后再试。", "Key storage is unavailable. Try again later."],
  approval_required: ["此模型尚未获得使用许可。", "This model is not authorized yet."],
  capability_untested: ["请先在模型设置里测试一次这个模型。", "Test this model once in model settings first."],
  capability_unsupported: ["这个模型没有通过测试。请在模型设置里换一个。", "This model didn't pass the test. Choose another in model settings."],
  temporary_failure: ["上次测试没有成功，请稍后在模型设置里重新测试。", "The last test didn't succeed. Test again later in model settings."],
  daily_limit: ["今天的次数已用完，可以在模型设置里调整上限。", "Today's runs are used up. You can raise the limit in model settings."],
};
import { setDirectWriting, useDirectWriting } from "./direct-writing.ts";
import { SelectionActions } from "./selection-actions.tsx";
import { SelectedTaskStatus } from "./shared-project-tasks.tsx";
import { DiscussionLocator } from "./agent-discussion-locator.tsx";

function SkillPicker({api, zh, insert}: {
  api: NonNullable<AcademicCloudApi["scholarlyV2"]>; zh:boolean; insert:(text:string)=>void;
}) {
  const [skills, setSkills] = useState<ResearchSkillRecord[] | "failed" | null>(null);
  useEffect(() => {
    let current = true;
    void api.listSkills(true).then(items => {
      if (current) setSkills(items.filter(item => item.enabled && item.systemGuidance?.trim()));
    }).catch(() => { if (current) setSkills("failed"); });
    return () => { current = false; };
  }, [api]);
  const t = (cn:string, en:string) => zh ? cn : en;
  return <div className="ga-skills-popover" role="menu" aria-label={t("选择研究技能", "Choose research skill")}>
    {skills === null ? <small role="status">{t("正在加载技能…", "Loading skills…")}</small>
      : skills === "failed" ? <small role="alert">{t("未能读取技能，请重新打开菜单重试。", "Could not load skills. Reopen this menu to retry.")}</small>
      : !skills.length ? <small>{t("没有已启用的技能。", "No enabled skills.")}</small>
      : <>
        <small>{t("选择后，技能内容会加入当前消息。发送前可编辑或删除，工具仍受原有权限限制。",
          "The skill text will be added to this message. Edit or remove it before sending. Tool permissions stay the same.")}</small>
        {skills.map(skill => <button key={skill.id} type="button" role="menuitem" onClick={() => {
          const actions = (skill.recommendedTools ?? []).flatMap(name =>
            typeof name === "string" && Object.hasOwn(TOOL_LABELS, name) ? [TOOL_LABELS[name]![zh ? 0 : 1]] : []);
          insert([
            t("本次研究要求", "For this request") + " · " + skill.title,
            skill.systemGuidance.trim(),
            actions.length ? t("建议步骤", "Suggested steps") + "\n" + [...new Set(actions)].join(zh ? "、" : ", ") : "",
            skill.outputTemplate?.trim() && t("建议输出格式", "Suggested format") + "\n" + skill.outputTemplate.trim(),
          ].filter(Boolean).join("\n\n"));
        }}><span>{skill.title}</span>{skill.description && <small>{skill.description}</small>}</button>)}
      </>}
  </div>;
}

export default function GlobalAssistant({ accountId, api, applyWidth }: { accountId: string; api: AcademicCloudApi; applyWidth: (width: number) => () => void }) {
  const broker = useAssistantBroker()!, { language } = useLanguage();
  const zh = language === "zh-CN", t = (cn: string, en: string) => zh ? cn : en;
  const { context, presentation, setPresentation } = broker, ai = api.aiGateway!;
  const key = assistantSessionKey(accountId), directWriting = useDirectWriting(accountId);
  const [savedDraft, setDraft] = useState(() => restoreAssistantDraft(browserSessionStorage(), key));
  const [review,setReview]=useState<{message:string; grant:NonNullable<import("./assistant-context.tsx").AssistantRequest["reviewDraft"]>; consent?:string} | null>(null);
  const checkingReview=useRef(false);
  const [deviceDraft, setDeviceDraft] = useState("");
  const dockOpen = presentation !== "closed";
  const configRequest = useMemo(() => ({ api, accountId, dockOpen, revision: broker.settingsRevision }), [api, accountId, dockOpen, broker.settingsRevision]);
  const [failedConfig, setFailedConfig] = useState<{request:typeof configRequest; busy:boolean} | null>(null);
  const [config, setConfig] = useState<{ request: typeof configRequest; catalog: AiActionsView | null; settings: AiSettingsSnapshot; presets: AiPresetView[]; externalSources: ResearchSourcesSnapshot | null } | null>(null);
  const catalog = config?.request === configRequest ? config.catalog : null;
  const settings = config?.request === configRequest ? config.settings : null;
  const presets = config?.request === configRequest ? config.presets : [];
  const externalSources = config?.request === configRequest ? config.externalSources : null;
  const [namedTask,setNamedTask]=useState<import("../../backend/src/contracts/shared-projects.ts").NamedTaskSelection|null>(null);
  const [discussion,setDiscussion] = useState<{selection:import("../../backend/src/contracts/shared-projects.ts").NamedDiscussion;resourceId:string;originContext:string}|null>(null);
  const clearCommittedDraft = useCallback((message: string) => {
    setDraft(current => current.trim() === message ? "" : current);
  }, []);
  const firstRequest = useRef(broker.request);
  const agent = useAgentSession(api, accountId, !!api.agentSession, clearCommittedDraft, firstRequest.current?.conversationId);
  const [selectedScope, setScopeChoice] = useState<ScopeChoice | null>(null);
  // A manual scope (including removing a search) wins until the user switches conversations.
  const restoredSearch = agent.state?.run?.savedSearch;
  const scopeChoice: ScopeChoice = selectedScope ?? (restoredSearch === undefined
    ? {value:"auto"} : {value:"savedSearch", search:restoredSearch ?? undefined});
  const [modeChoice, setMode] = useState<{ mode: AssistantMode; source: "user" | "savedSearch" } | null>(null);
  const [excludeSelection, setExcludeSelection] = useState(false);
  const [webEnabled, setWebEnabled] = useState(false);
  const [pageOcr, setPageOcr] = useState<PageOcrAttachment | null>(null);
  const clearPageOcr = useCallback(() => { setPageOcr(null); setDeviceDraft(""); }, []);
  const expanded = presentation === "expanded";
  const [dockHistoryOpen, setHistoryOpen] = useState(false);
  const historyOpen = !expanded && dockHistoryOpen;
  // Reopening from a document must lead back to its composer, even after browsing history.
  useLayoutEffect(() => { if (!dockOpen) setHistoryOpen(false); }, [dockOpen]);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const options = useRef<HTMLDetailsElement>(null);
  const [preferredWidth, setPreferredWidth] = useState<number>();
  const [narrow, setNarrow] = useState(()=>window.innerWidth<=1050);
  useEffect(()=>{
    const resize=()=>setNarrow(window.innerWidth<=1050);
    window.addEventListener("resize",resize);
    return ()=>window.removeEventListener("resize",resize);
  },[]);
  const width = preferredWidth ?? (narrow || context.splitWriting || (context.module === "reader" && context.manuscriptId) ? 420 : 480);
  const [notice, setNotice] = useState("");
  const scope = scopeChoice.value;
  const savedSearch = scopeChoice.search;
  const [searchDrafts, setSearchDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const searchDraft = savedSearch ? searchDrafts.get(savedSearch.id) ?? "" : "";
  const setSearchDraft = (change: string | ((current: string) => string)) => {
    if (!savedSearch) return;
    setSearchDrafts(drafts => new Map(drafts).set(savedSearch.id, typeof change === "string" ? change : change(drafts.get(savedSearch.id) ?? "")));
  };
  // ADR-073: the per-question thinking mode. Null is the provider default: the profile's own saved shape governs the request.
  const [agentThinking, setAgentThinking] = useState<{ profileId: string; mode: ThinkingChoice } | null>(null);
  const dockClient = useRef(dockSessionId(browserSessionStorage())), workspaceRevision = useRef(0);
  const [modelBusy, setModelBusy] = useState(false);
  const [job, setJob] = useState<{ source: string; value: DerivedMetadataJob | null } | null>(null), [diagnosing, setDiagnosing] = useState(false);
  const diagnostic = useRef<AbortController | null>(null), mounted = useRef(true);
  const modelRequest = useRef<AbortController | null>(null);
  const previousOwner = useRef({ api, accountId }), activeContext = useRef(context); activeContext.current = context;
  const contextGeneration = useRef(0), temporaryViewGeneration = useRef(0), readingDeviceReport = useRef(false);
  const [readingDeviceOcr, setReadingDeviceOcr] = useState(false);
  const deviceReadInFlight = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const focusOrigin = useRef<{manuscriptId?:string; reader?:HTMLElement; sourceId?:string;
    field?:HTMLElement; contextKey?:string} | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null), end = useRef<HTMLDivElement>(null), nearEnd = useRef(true);
  const pageRetries = useRef<HTMLDetailsElement>(null);
  const contextKey = `${context.module}:${context.resourceId ?? ""}:${context.sourceId ?? ""}:${context.page ?? ""}:${context.collectionId ?? ""}:${context.projectId ?? ""}:${context.manuscriptId ?? ""}:${context.libraryId ?? ""}:${context.word?.editionId ?? ""}`;
  const searchKey = JSON.stringify([context.search, context.selectedHoldings]);
  const sourceKey = `${context.libraryId ?? ""}:${context.resourceId ?? ""}:${context.sourceId ?? ""}`;
  const physicalPage = context.page;
  const hasPhysicalPage = physicalPage !== undefined && Number.isSafeInteger(physicalPage) && physicalPage > 0;
  const hasReaderPage = context.module === "reader" && !!context.resourceId && !!context.sourceId && hasPhysicalPage;
  const scopeTarget = (value: ComposerScope) => {
    if (value === "discussion" && discussion && context.module==="reader" && context.resourceId===discussion.resourceId &&
        context.sourceId===discussion.selection.sourceId) return discussion.originContext;
    if (value === "discussion" || value === "task") return contextKey;
    if (value === "selection") return `${contextKey}\u0000${context.selection ?? ""}`;
    if (value === "library") return context.libraryId ?? "";
    if (value === "project") return context.collectionId ?? "";
    if (value === "writingProject") return context.projectId ?? "";
    return undefined;
  };
  useLayoutEffect(() => { setExcludeSelection(false); }, [accountId, contextKey, context.selection, dockOpen, scope]);
  const scopeChanged = scope === "savedSearch" ? !savedSearch : scope === "page" ? !hasReaderPage : scopeChoice.target !== scopeTarget(scope);
  const ocrForTurn = scope === "page" && pageOcr?.contextKey === contextKey && pageOcr.accountId === accountId ? pageOcr : null;
  const retainedForTurn = ocrForTurn?.kind === "retained" ? ocrForTurn : null;
  const deviceForTurn = ocrForTurn?.kind === "device" && ocrForTurn.page.handle === context.deviceOcrHandle ? ocrForTurn : null;
  const draft = review ? review.message : savedSearch ? searchDraft : deviceForTurn ? deviceDraft : savedDraft;
  const composerLimit = deviceForTurn ? 4000 : RESEARCH_MESSAGE_CHARS;
  const editDraft = review ? (message:string)=>setReview({grant:review.grant,message}) : savedSearch ? setSearchDraft : deviceForTurn ? setDeviceDraft : setDraft;
  const noDocument = scope === "general";
  const writingScope=scope==="auto" || scope==="writingProject";
  const catalogIssue = scope === "auto" ? context.catalogSelectionIssue : undefined;
  const wordPending=writingScope && !!context.wordPending;
  const word=context.word;
  const wordKey=JSON.stringify([contextKey,word,wordPending,context.wordSelectionUnavailable]);
  const [excludedPosition,setExcludedPosition]=useState<string>();
  const usingPosition=excludedPosition!==wordKey;
  const invalidRange=writingScope && !!context.wordSelectionUnavailable && usingPosition;
  const pageNotReady = hasReaderPage && (scope === "page" || scope === "auto" || scope === "selection") && context.pageReady === false;
  const selectionUnavailable = scope === "selection" && (!context.selection?.trim() || !context.textReady || !hasReaderPage);
  const semanticScope = (savedSearch && !savedSearch.projectId) || scope === "auto" || scope === "library" || scope === "selection";
  const webScopeAllowed = !review && scope !== "task" && scope !== "discussion" && scope !== "page" && scope !== "selection";
  useLayoutEffect(() => { if (!webScopeAllowed) setWebEnabled(false); }, [webScopeAllowed]);
  const aiAllowedSources = useMemo(() => {
    if (!externalSources) return [];
    const definitions = new Map(externalSources.definitions.map(def => [def.id, def]));
    return externalSources.accounts.filter(account => {
      if (!account.enabled || account.archivedAt !== null) return false;
      if (account.credentialStatus !== "none" && account.credentialStatus !== "configured") return false;
      const definition = definitions.get(account.definitionId);
      return !!definition && definition.archivedAt === null && definition.manifest.licence.aiProcessing === "allowed";
    });
  }, [externalSources]);
  // Public research uses the Core gateway without a saved database connection.
  const publicResearch = !!(api.researchSources?.readPublicWebpage || api.researchSources?.federatedSearch);
  const hasExternalSources = publicResearch || aiAllowedSources.length > 0;
  const effectiveWebEnabled = webEnabled && webScopeAllowed && hasExternalSources;
  const hasCatalogueStatus = !!(context.libraryId && context.resourceId && api.getLatestLibraryMetadataSuggestionJob);
  const current = catalog?.research;
  const profiles = settings?.profiles.filter((p) => p.enabled && !p.archivedAt) ?? [];
  const researchBinding = settings?.bindings.find((b) => b.role === "research");
  const activeProfile = profiles.find(({ id }) => id === current?.profile?.id);
  const reviewLocal=activeProfile?.execution==="member_device" && LOCAL_AI_ENDPOINTS.some(item=>item.endpoint===activeProfile.baseUrl);
  const reviewDestination=activeProfile && current?.profile?.modelId===activeProfile.modelId &&
    current.profile.origin===new URL(activeProfile.baseUrl).origin && activeProfile.execution===current.execution
    ? JSON.stringify([activeProfile.id,activeProfile.baseUrl,activeProfile.modelId,activeProfile.revision,activeProfile.credentialRevision,broker.settingsRevision]) : null;
  const deviceModelReady = activeProfile && aiDialect(activeProfile.protocol) === "openai";
  const mode = modeChoice?.mode ?? agent.state?.run?.assistantMode ?? "auto";
  const running = agent.running || agent.busy;
  const conversationTitle = agent.state?.conversation.messages.find(message => message.role === "user")?.content.trim()
    .slice(0, 120) ?? "";
  const startNewConversation = async () => {
    contextGeneration.current++;
    if (await agent.reset()) {
      setReview(null);
      clearPageOcr();
      agent.clearTemporaryRun();
      setWebEnabled(false);
      setDiscussion(null);
      setMode(choice => choice?.source === "user" ? choice : null);
      setScopeChoice(null);
      setHistoryOpen(false);
      setNotice("");
    }
  };
  const [catalogueBusy,setCatalogueBusy] = useState(false);
  const composerLocked = running || agent.recovery !== null || catalogueBusy;
  const attachment = useAssistantAttachment({
    zh, local: !!desktopHost()?.localCore, server: api, owner: accountId, request: broker.request?.id, notify: setNotice,
    conversation: agent.state?.conversation.conversationId, destination: reviewDestination,
    model: activeProfile ? `${activeProfile.label} (${new URL(activeProfile.baseUrl).origin})` : null,
    allowed: !review && !savedSearch && ["auto","general","library","project","writingProject"].includes(scope),
    locked: composerLocked || modelBusy || readingDeviceOcr, limit: composerLimit,
  });
  const tableContext = JSON.stringify([accountId, agent.state?.conversation.conversationId, context.module,
    context.libraryId, context.selectedHoldings, scope, searchKey, !!context.catalogueApplied, broker.request?.id]);
  const [tableReport, setTableReport] = useState<{key:string; file:ExtractedTable;
    summary:{matched:number;ready:number;flagged:number;notices:number}} | null>(null);
  const [sentTable,setSentTable] = useState<{key:string;file:ExtractedTable} | null>(null);
  useLayoutEffect(() => { setTableReport(null); setSentTable(null); }, [tableContext]);
  useLayoutEffect(() => { if (attachment.draft) setSentTable(null); }, [attachment.draft]);
  const table = attachment.table ?? (!attachment.draft && sentTable?.key === tableContext ? sentTable.file : undefined);
  const canMatch = !review && !savedSearch && !scopeChanged && (scope === "auto" || scope === "library") &&
    context.module === "library" && context.libraryId && context.catalogueApplied && !context.catalogSelectionIssue &&
    context.selectedHoldings?.length !== 0 && api.previewCatalogueTable && api.discoverLibraryCatalogue && api.applyCatalogBatchResults;
  const localMatch = canMatch && tableReport?.key === tableContext && tableReport.file === attachment.table ? tableReport.summary : undefined;
  const toolFree = noDocument && !effectiveWebEnabled && !attachment.draft;
  const reviewBlocked=!!review && (!reviewDestination || !toolFree || review.grant.signal.aborted ||
    (!reviewLocal && review.consent!==reviewDestination));
  useLayoutEffect(() => {
    if (!dockOpen || historyOpen || composerLocked || readingDeviceOcr) setSkillsOpen(false);
  }, [dockOpen, historyOpen, composerLocked, readingDeviceOcr]);
  const conversationLocked = agent.busy || agent.recovery !== null;
  const deviceAgent = !!desktopHost()?.localCore && current?.execution === "member_device";
  const agentProfileId = api.agentSession && (current?.execution === "cloud" || deviceAgent) ? current?.profile?.id ?? null : null;
  const thinkingPreference = agentThinking?.profileId === agentProfileId ? agentThinking.mode : null;
  const [thinkingRevision, setThinkingRevision] = useState(0);
  const thinkingRequest = useMemo(() => ({ configRequest, profileId: agentProfileId, revision: thinkingRevision, noDocument: toolFree }),
    [configRequest, agentProfileId, thinkingRevision, toolFree]);
  const [thinking, setThinking] = useState<{ request: typeof thinkingRequest; modes: ResearchThinkingAvailability[] | null } | null>(null);
  const availability = thinking?.request === thinkingRequest ? thinking : null;
  // A scope or settings change must not authorize a different mode.
  const thinkingMode = thinkingPreference;
  const modeStatus = availability?.modes?.find(({ mode }) => mode === thinkingMode)?.status;
  const thinkingReady = modeStatus === "ready";
  const activeRunId = agent.state?.pointer.activeRunId ?? null;

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; modelRequest.current?.abort(); modelRequest.current = null; diagnostic.current?.abort(); }; }, [api, accountId]);
  useLayoutEffect(() => () => { contextGeneration.current++; },
    [contextKey, wordKey, usingPosition, searchKey, context.pageReady, context.deviceOcrHandle, context.selection, excludeSelection, context.textReady, effectiveWebEnabled, presentation, thinkingRequest, thinkingMode, modelBusy, mode]);
  useLayoutEffect(()=>{ contextGeneration.current++; },[review,reviewDestination,attachment.draft,attachment.full,api]);
  useLayoutEffect(()=>{
    if(!review) return;
    const {signal}=review.grant;
    const discard=()=>setReview(null);
    if(signal.aborted || !dockOpen || historyOpen) { discard(); return; }
    signal.addEventListener("abort",discard,{once:true});
    return ()=>signal.removeEventListener("abort",discard);
  },[review,dockOpen,historyOpen]);
  const clearTemporaryRun = agent.clearTemporaryRun;
  useLayoutEffect(() => {
    temporaryViewGeneration.current++;
    clearTemporaryRun();
  }, [accountId, contextKey, context.deviceOcrHandle, dockOpen, historyOpen, clearTemporaryRun]);
  useLayoutEffect(() => {
    if (agent.state?.temporaryUntil && !broker.sourceLocator) clearTemporaryRun();
  }, [agent.state?.temporaryUntil, broker.sourceLocator, clearTemporaryRun]);
  useEffect(() => {
    if (!dockOpen || !agent.state?.temporaryUntil) return;
    const timer = window.setInterval(() => { void broker.resolveSource(); }, 2000);
    return () => window.clearInterval(timer);
  }, [dockOpen, agent.state?.temporaryUntil, broker.resolveSource]);
  useLayoutEffect(() => {
    if (scope !== "savedSearch" && scope !== "page" && scope !== "discussion" && scope !== "task" && scopeChanged && scopeChoice.target !== null) setScopeChoice({ value: scope, target: null });
  }, [scope, scopeChanged, scopeChoice.target]);
  useLayoutEffect(() => {
    const previous = previousOwner.current;
    if (previous.api === api && previous.accountId === accountId) return;
    previousOwner.current = { api, accountId };
    setSkillsOpen(false);
    setSearchDrafts(new Map());
    modelRequest.current?.abort(); modelRequest.current = null; setModelBusy(false);
    diagnostic.current?.abort();
    setReview(null);
    setDraft(restoreAssistantDraft(browserSessionStorage(), assistantSessionKey(accountId))); setScopeChoice(null); setMode(null); setDiscussion(null); setWebEnabled(false); clearPageOcr(); setJob(null); setHistoryOpen(false);
    if (previous.accountId !== accountId) setAgentThinking(null);
  }, [api, accountId, clearPageOcr]);
  useEffect(() => {
    if (!dockOpen) return;
    const controller = new AbortController();
    const { signal } = controller;
    // Rapidly reopening the dock can fill the device queue with reads from
    // the previous view. Retry only a rejected read, never a model turn.
    const read = <T,>(load:()=>Promise<T>) => retryBusyDeviceRead(load, signal);
    const actions = ai.actions && read(()=>ai.actions!(signal));
    const settings = read(()=>ai.settings(signal));
    const presets = ai.presets ? read(()=>ai.presets!(signal)).then(value => value.presets.filter(preset => !preset.archivedAt), () => []) : Promise.resolve([]);
    const sources = api.researchSources ? read(()=>api.researchSources!.settings(signal)).catch(() => null) : Promise.resolve(null);
    void Promise.all([actions, settings, presets, sources]).then(([actions, snapshot, saved, sourceSnapshot]) => {
      if (!signal.aborted) setConfig({ request: configRequest, catalog: actions ?? null, settings: snapshot, presets: saved, externalSources: sourceSnapshot });
    }).catch(error => {
      if (!signal.aborted) setFailedConfig({request:configRequest, busy:isDeviceCoreBusy(error)});
    });
    return () => controller.abort();
  }, [ai, api.researchSources, configRequest, dockOpen]);
  useEffect(() => {
    const agentApi = api.agentSession, { profileId } = thinkingRequest;
    if (!dockOpen || !profileId || !agentApi) return;
    const controller = new AbortController();
    const check = thinkingRequest.noDocument
      ? agentApi.thinkingAvailability(profileId, controller.signal, true)
      : agentApi.thinkingAvailability(profileId, controller.signal);
    void check.then((modes) => {
      if (!controller.signal.aborted) setThinking({ request: thinkingRequest, modes });
    }).catch(() => { if (!controller.signal.aborted) setThinking({ request: thinkingRequest, modes: null }); });
    return () => controller.abort();
  }, [api.agentSession, dockOpen, thinkingRequest]);
  useLayoutEffect(() => {
    if (agent.error === "approval_required" || agent.error === "capability_unavailable" || agent.error === "budget_exhausted" || agent.error === "device_model_budget_required") {
      setThinkingRevision((revision) => revision + 1);
    }
  }, [agent.error]);
  useEffect(() => {
    if (!dockOpen || !desktopHost()?.localCore) return;
    const onFocus = () => setThinkingRevision((revision) => revision + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [dockOpen]);
  const previousActiveRun = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!activeRunId && agent.state?.run?.runId === previousActiveRun.current)
      setThinkingRevision((revision) => revision + 1);
    previousActiveRun.current = activeRunId;
  }, [activeRunId, agent.state?.run?.runId]);
  useEffect(() => {
    const persist = () => persistAssistantDraft(browserSessionStorage(), key, savedDraft);
    const timer = window.setTimeout(persist, 300);
    window.addEventListener("pagehide", persist);
    return () => { window.clearTimeout(timer); window.removeEventListener("pagehide", persist); };
  }, [savedDraft, key]);
  useEffect(() => {
    setJob(null); diagnostic.current?.abort(); setDiagnosing(false);
  }, [contextKey]);
  useLayoutEffect(() => applyWidth(width), [applyWidth, width]);
  useEffect(() => { if (nearEnd.current && presentation !== "closed") end.current?.scrollIntoView?.({ block: "nearest" }); },
    [agent.state?.conversation.messages, agent.state?.output, agent.state?.draft, agent.decisions, agent.recovery, historyOpen, presentation]);
  useEffect(() => { const input = composer.current; if (input) { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 176)}px`; } }, [draft]);
  useEffect(() => {
    const launcher = document.querySelector<HTMLButtonElement>(".ga-launcher");
    const dialog = panel.current?.closest("dialog[open], .shared-writing-layout");
    const current = activeContext.current;
    if (presentation !== "closed" && !focusOrigin.current) {
      const origin = document.activeElement;
      const viewport = origin?.closest<HTMLElement>(".pdf-reader__viewport");
      if (origin instanceof HTMLElement && !panel.current?.contains(origin) &&
          origin.matches('textarea, input:is([type="text"], [type="search"], :not([type]))')) {
        focusOrigin.current = {field:origin, contextKey};
      } else {
        focusOrigin.current = origin?.closest(".tt-word-shell") && current.manuscriptId
          ? {manuscriptId:current.manuscriptId}
          : viewport && current.sourceId ? {reader:viewport,sourceId:current.sourceId} : {};
      }
    }
    if (presentation === "closed") {
      if (options.current?.open) options.current.open = false;
      const origin = focusOrigin.current;
      focusOrigin.current = null;
      const field = origin?.field;
      if (field?.isConnected && origin?.contextKey === contextKey && !field.matches(":disabled") &&
          !field.closest("[hidden], [inert]") && field.closest("dialog[open]") === (panel.current?.closest("dialog[open]") ?? null)) {
        field.focus({preventScroll:true});
        if (document.activeElement === field) return;
      }
      if (!dialog?.matches("dialog")) {
        if (current.focusWriting && (current.module !== "reader" || (origin?.manuscriptId && current.manuscriptId===origin.manuscriptId))) {
          current.focusWriting();
          return;
        }
        if (origin?.reader?.isConnected && current.module==="reader" && current.sourceId===origin.sourceId && !origin.reader.closest("[hidden], [inert]")) {
          origin.reader.focus({preventScroll:true});
          return;
        }
      }
    }
    const reader = dialog?.querySelector<HTMLElement>("[data-assistant-return]") ?? dialog?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    const trigger = reader ?? (launcher?.getClientRects().length ? launcher
      : document.querySelector<HTMLButtonElement>('.workstation-titlebar [data-destination="assistant"], .app-shell:not([hidden]) .primary-navigation [data-destination="assistant"]') ?? launcher);
    (presentation === "closed" ? trigger : composer.current)?.focus({ preventScroll: true });
  }, [presentation]);
  useLayoutEffect(() => { clearPageOcr(); }, [accountId, contextKey, context.deviceOcrHandle, dockOpen, historyOpen, clearPageOcr]);
  const pendingContext = JSON.stringify([contextKey, searchKey, context.selection, wordKey, usingPosition]);
  const [pendingSend, setPendingSend] = useState<{ id: number; contextKey: string; message: string } | null>(null);
  const handledRequest = useRef<number | null>(null);
  async function openConversation(conversationId: string) {
    contextGeneration.current++;
    if (await agent.open(conversationId)) {
      if (agent.state?.conversation.conversationId !== conversationId) {
        setReview(null);
        clearPageOcr();
        setDiscussion(null);
        setScopeChoice(null);
        setMode(null);
        setWebEnabled(false);
        setNotice("");
      }
      setHistoryOpen(false);
    }
  }
  useEffect(() => {
    const request = broker.request;
    if (!request || handledRequest.current === request.id) return;
    if (request.focusOnly) {
      // History unmounts the composer. Wait for its return without changing the draft or scope.
      if (historyOpen) { setHistoryOpen(false); return; }
      handledRequest.current = request.id;
      if (request.aboutSelection) {
        setExcludeSelection(false);
        // An earlier question may have been limited to a library or collection, or to a page since left.
        // Asking about a marked passage reads that passage; it never widens the earlier limit.
        if (scopeChanged || !["auto", "selection", "page"].includes(scope)) selectScope("selection");
      }
      if (context.manuscriptId) focusOrigin.current = {manuscriptId:context.manuscriptId};
      composer.current?.focus({preventScroll:true});
      return;
    }
    if (request.conversationId) {
      setPendingSend(null);
      if (agent.recovery === "checking" || agent.recovery === "retrying" || agent.busy) return;
      if (!agent.state && request.id === firstRequest.current?.id) {
        if (agent.error) handledRequest.current = request.id;
        return;
      }
      handledRequest.current = request.id;
      if (conversationLocked) setNotice(t("当前对话正在处理，请稍后再切换。", "Finish the current request before switching conversations."));
      else void openConversation(request.conversationId);
      return;
    }
    handledRequest.current = request.id;
    setHistoryOpen(false);
    setWebEnabled(false);
    setReview(null);
    if(request.reviewDraft){
      setPendingSend(null);
      selectScope("general");
      if(request.message && !request.reviewDraft.signal.aborted) setReview({message:request.message,grant:request.reviewDraft});
      composer.current?.focus({preventScroll:true});
      return;
    }
    const retained = request.retainedDesktopOcr, device = request.devicePageOcr, ocr = device ?? retained;
    clearPageOcr();
    if (ocr && (!hasReaderPage || ocr.resourceId !== context.resourceId || ocr.sourceId !== context.sourceId ||
      ocr.physicalPage !== context.page || (device && device.handle !== context.deviceOcrHandle))) {
      setPendingSend(null);
      setNotice(t("识别页已切换，请从当前页重新选择 OCR 结果。", "The page changed. Choose the OCR result from the current page."));
      return;
    }
    if (request.savedSearch) {
      setPendingSend(null);
      setMode({ mode: "deep", source: "savedSearch" });
      selectScope("savedSearch");
      setScopeChoice({ value: "savedSearch", search: request.savedSearch });
      const id = request.savedSearch.id;
      const prompt = t("请继续研究这个问题，查阅原件并核对证据。", "Continue this research. Read the original sources and verify the evidence.");
      setSearchDrafts(drafts => drafts.get(id) ? drafts : new Map(drafts).set(id, prompt));
      composer.current?.focus({ preventScroll: true });
      return;
    }
    if (request.scope) selectScope(request.scope);
    if(request.scope==="task" && request.namedTask){setNamedTask(request.namedTask);setScopeChoice({value:"task",target:contextKey});}
    if (request.scope==="discussion" && request.namedDiscussion) {
      setDiscussion({...request.namedDiscussion,originContext:contextKey});
      setScopeChoice({value:"discussion",target:contextKey});
    }
    if (device) setPageOcr({ kind: "device", page: device, contextKey, accountId });
    else if (retained) setPageOcr({ kind: "retained", id: retained.id, contextKey, accountId });
    else if (request.message !== undefined) setDraft(request.message);
    // Wait for the handed-off draft and scope to render before considering submission.
    setPendingSend(!ocr && request.send && request.message
      ? { id: request.id, contextKey: pendingContext, message: request.message } : null);
    composer.current?.focus({ preventScroll: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a request is consumed once, by id
  }, [broker.request, historyOpen, agent.state?.conversation.conversationId, agent.error, agent.busy, agent.recovery]);
  useEffect(() => {
    if (!pendingSend || pendingSend.id !== broker.request?.id) return;
    if (pendingSend.contextKey !== pendingContext || historyOpen || draft !== pendingSend.message || effectiveWebEnabled) {
      setPendingSend(null);
      return;
    }
    if (availability && !thinkingReady) { setPendingSend(null); return; }
    if (canSendNow && !attachment.draft) {
      setPendingSend(null);
      void send();
    }
  });

  function stop() {
    const run = agent.state?.run;
    if (agent.running && run) void agent.cancel(run.runId, run.revision);
  }

  function selectScope(value: ComposerScope) {
    setDiscussion(null);
    contextGeneration.current++;
    clearPageOcr();
    const target = scopeTarget(value);
    setScopeChoice(target === undefined ? { value } : { value, target });
    setNotice("");
  }

  const citationRequest = useRef<AbortController | null>(null);
  function citationSignal() {
    citationRequest.current?.abort();
    citationRequest.current = new AbortController();
    return citationRequest.current.signal;
  }
  useLayoutEffect(() => () => citationRequest.current?.abort(), [api, accountId, contextKey, presentation, historyOpen, agent.state?.conversation.conversationId]);
  const textReview = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => textReview.current?.abort(), [accountId, contextKey, context.deviceOcrHandle, agent.state?.run?.runId, broker.sourceLocator?.source.sourceId]);
  async function openCitedPage(runId: string, resourceId: string, sourceId: string, physicalPage: number) {
    const generation = contextGeneration.current, signal = citationSignal();
    const page = await api.agentSession?.resolveCitation?.(runId, { resourceId, sourceId, physicalPage }, signal).catch(() => null);
    if (!mounted.current || generation !== contextGeneration.current || signal.aborted) return;
    if (!page || page.resourceId !== resourceId || page.sourceId !== sourceId || page.physicalPage !== physicalPage) {
      setNotice(t("此引用无法核验。资料可能已变更，或本轮没有读取该页。", "This citation could not be verified. The source may have changed, or this page was not read."));
      return;
    }
    setNotice("");
    navigateCitedPage(resourceId, sourceId, physicalPage);
  }

  function navigateCitedPage(resourceId: string, sourceId: string, physicalPage: number) {
    const current = activeContext.current;
    if (current.resourceId === resourceId && current.sourceId === sourceId && current.goToPage) current.goToPage(physicalPage);
    else if (current.openSource) current.openSource(resourceId, sourceId, physicalPage);
    else {
      setNotice(t("请在资料库里打开这本书后再点页码。", "Open this book from the library, then select the page again."));
      return;
    }
    if (window.matchMedia("(max-width: 600px)").matches) setPresentation("closed");
    else if (expanded) setPresentation("dock");
  }

  async function openDiscussionPage(runId:string) {
    const generation=contextGeneration.current, signal=citationSignal();
    const page=await api.agentSession?.resolveDiscussion?.(runId,signal).catch(()=>null);
    if (!mounted.current || generation!==contextGeneration.current || signal.aborted) return;
    if (!page) {
      setNotice(t("当前无法核实这条批注的原页。","The annotation’s original page could not be verified."));
      return;
    }
    setNotice("");navigateCitedPage(page.resourceId,page.sourceId,page.physicalPage);
  }

  async function openVerifiedPage(runId: string, reviewText = false) {
    const run = agent.state?.run, sessionApi = api.agentSession;
    if (run?.runId !== runId || !sessionApi) return;
    const generation = contextGeneration.current, signal = citationSignal();
    textReview.current?.abort();
    const temporaryPage = run.transient ? agent.state?.verifiedReaderPage : undefined;
    const page = run.transient
      ? temporaryPage && await sessionApi.resolveCitation?.(runId, temporaryPage, signal).catch(() => null)
      : await sessionApi.runSnapshot(runId, run.lastEventSequence, signal).then(snapshot => snapshot.run.runId === runId ? snapshot.verifiedReaderPage : null, () => null);
    if (!mounted.current || generation !== contextGeneration.current || signal.aborted) return;
    if (!page || temporaryPage && (page.sourceId !== temporaryPage.sourceId || page.resourceId !== temporaryPage.resourceId ||
        page.physicalPage !== temporaryPage.physicalPage || page.deviceText?.contentSha256 !== temporaryPage.deviceText?.contentSha256 ||
        page.deviceText?.correctionRevision !== temporaryPage.deviceText?.correctionRevision || page.deviceText?.truncated !== temporaryPage.deviceText?.truncated)) {
      if (run.transient) clearTemporaryRun();
      setNotice(t("此页的证据目前无法核验。", "This page evidence could not be verified."));
      return;
    }
    if (reviewText) {
      const remaining = Date.parse(agent.state?.temporaryUntil ?? "") - Date.now();
      if (!(remaining > 0)) { clearTemporaryRun(); return; }
      const controller = new AbortController(); textReview.current = controller;
      const lifetime = AbortSignal.any([controller.signal, AbortSignal.timeout(remaining)]);
      if (!activeContext.current.reviewDeviceText?.(page, lifetime)) {
        setNotice(t("请在当前文献的对应页查看这份文字。", "Open the corresponding page in this document to review its text."));
        return;
      }
      setNotice("");
      if (window.matchMedia("(max-width: 600px)").matches) setPresentation("closed");
      else if (expanded) setPresentation("dock");
    } else { setNotice(""); navigateCitedPage(page.resourceId, page.sourceId, page.physicalPage); }
  }

  function submitTurn(...args: Parameters<typeof agent.send>) {
    const accepted = agent.send(...args);
    if (accepted) setWebEnabled(false);
    return accepted;
  }
  async function send(message?: string) {
    const asked = (message ?? draft).trim();
    if (historyOpen || reviewBlocked || checkingReview.current || (review && message!==undefined) || attachment.blocked) return;
    if (catalogIssue || wordPending || invalidRange || !asked || asked.length > RESEARCH_MESSAGE_CHARS || !agent.state || !agentProfileId || !thinkingReady || composerLocked ||
      modelBusy || modelRequest.current || readingDeviceReport.current || scopeChanged || pageNotReady || selectionUnavailable ||
      (retainedForTurn && !activeProfile) || (deviceForTurn && (!deviceModelReady || !!message || deviceReadInFlight.current))) return;
    const readerOnly = scope === "page" || scope === "selection";
    const wantsReader = !savedSearch && !noDocument && scope !== "task" && scope !== "discussion" && scope !== "library" && scope !== "project" && scope !== "writingProject" && hasReaderPage;
    if ((readerOnly && !wantsReader) || (scope==="discussion" && !discussion) || (scope==="task" && !namedTask)) return;
    const generation = contextGeneration.current;
    if(review){
      checkingReview.current=true;
      let valid=false;
      try {valid=await review.grant.verify();} catch { /* fail closed on network loss */ }
      finally {checkingReview.current=false;}
      if(!mounted.current || generation!==contextGeneration.current || review.grant.signal.aborted) return;
      if(!valid){
        setReview(null);
        setNotice(t("投稿状态已变化或无法核实，请重新打开审核。","Submission changed or unavailable. Reopen the review."));
        return;
      }
    }
    const answerGeneration = temporaryViewGeneration.current;
    const { libraryId, collectionId } = context;
    if (scope === "library" && !libraryId || scope === "project" && !collectionId || scope === "writingProject" && !context.projectId) return;
    const validLocator = wantsReader ? await broker.resolveSource() : null;
    if (!mounted.current || generation !== contextGeneration.current || modelRequest.current) return;
    if (wantsReader && !validLocator) {
      setNotice(t("当前页尚未核对完成，请稍后重试。", "The current page is not verified yet. Try again in a moment."));
      return;
    }
    workspaceRevision.current += 1;
    if (scope === "savedSearch" && !savedSearch) return;
    const frozen = agentWorkspace(savedSearch ? {
      module: "research", savedSearchId: savedSearch.id, researchProjectId: savedSearch.projectId ?? undefined,
      locator: null, clientSessionId: dockClient.current, revision: workspaceRevision.current,
    } : { module: scope === "library" ? "library" : scope === "writingProject" ? "research" : context.module,
      libraryId: noDocument || scope === "project" || scope === "writingProject" ? undefined : libraryId,
      researchProjectId: scope === "auto" || scope === "writingProject" ? context.projectId : undefined,
      manuscriptId: writingScope ? context.manuscriptId : undefined,
      word:writingScope && word ? usingPosition ? word : {revision:word.revision,
        ...(word.editionId && {editionId:word.editionId}),...(word.sharedId && {sharedId:word.sharedId})} : undefined,
      selectedHoldings: scope === "auto" && context.module === "library" ? context.selectedHoldings : undefined,
      search: scope === "auto" && (context.module === "library" || context.module === "search") ? context.search : undefined,
      collectionId: scope === "auto" || scope === "project" || (readerOnly && validLocator?.libraryId === null) ? collectionId : undefined,
      page: validLocator ? physicalPage : undefined, locator: validLocator,
      textReady: !noDocument && context.textReady, clientSessionId: dockClient.current, revision: workspaceRevision.current });
    const explicit: ExplicitScope = savedSearch?.projectId ? { kind: "project", projectId: savedSearch.projectId } : scope==="task" && namedTask ? {kind:"shared_task",...namedTask} : scope==="discussion" && discussion ? {kind:"shared_page",...discussion.selection} : noDocument ? { kind: "none" } : scope === "page" ? { kind: "reader_page" }
      : scope === "selection" ? { kind: "reader_selection" } : scope === "library" && libraryId ? { kind: "library", libraryId }
      : scope === "writingProject" && context.projectId ? { kind: "project", projectId: context.projectId }
      : scope === "project" && collectionId ? { kind: "project", projectId: collectionId } : { kind: "auto" };
    const selectionText = ((scope === "auto" && !excludeSelection) || scope === "selection") && validLocator ? context.selection?.trim() : undefined;
    if (selectionText && validLocator?.libraryId === null) {
      setNotice(scope === "auto"
        ? t("请移除无法核验的选区后重试，当前页会保留。", "Exclude the unverifiable selection and retry. The current page will stay attached.")
        : t("此原件无法核验选区，请改选当前页。", "This original cannot verify a selection. Choose Current page."));
      return;
    }
    const automatic = semanticScope ? (selectionText ? { selectionText } : {}) : undefined;
    let devicePageOcr: AgentTurnInput["devicePageOcr"];
    if (deviceForTurn && activeProfile) {
      if (deviceReadInFlight.current) return;
      const read = desktopHost()?.compute?.readPageOcr;
      const { handle, sourceId, physicalPage: claimedPage } = deviceForTurn.page;
      deviceReadInFlight.current = true;
      setReadingDeviceOcr(true);
      try {
        const result = await read?.(handle, claimedPage);
        if (!mounted.current || generation !== contextGeneration.current) return;
        if (result?.state !== "ready" || result.physicalPage !== claimedPage) {
          setNotice(t("本机 OCR 已不可读，请从当前页重新选择。", "On-device OCR is unavailable. Select it again from the current page."));
          return;
        }
        const correction = deviceForTurn.page.correctionRevision;
        if ((typeof result.correctedText === "string" ? result.revision : undefined) !== correction) {
          setNotice(t("校订版本已更改，请在阅读器重新选择。","The correction has changed. Select it again in the reader."));
          return;
        }
        const excerpt = devicePageExcerpt(result, correction);
        if (!excerpt?.text.trim() || !hasSearchableOcrPage(result)) {
          setNotice(t("当前页没有可发送的识别文字。", "This page has no recognized text to send."));
          return;
        }
        devicePageOcr = { sourceId, physicalPage: claimedPage, profileRevision: activeProfile.revision, ...excerpt, ...(correction && {correctionRevision:correction}) };
      } catch {
        if (mounted.current && generation === contextGeneration.current) setNotice(t("读取本机 OCR 失败，请重试。", "Could not read on-device OCR. Try again."));
        return;
      } finally {
        deviceReadInFlight.current = false;
        if (mounted.current) setReadingDeviceOcr(false);
      }
    }
    const compute = !noDocument && scope!=="task" && scope!=="discussion" && !readerOnly ? desktopHost()?.compute : undefined;
    let deviceReport;
    if (compute?.agentOcrReport && !attachment.contents) {
      if (readingDeviceReport.current) return;
      readingDeviceReport.current = true;
      try {
        const preferred = (frozen.navigation.selectedHoldings ?? []).map(source => ({ ...source, libraryId: frozen.navigation.libraryId }));
        if (frozen.reader) preferred.unshift({ ...frozen.reader.source, libraryId: validLocator?.libraryId ?? null });
        deviceReport = await compute.agentOcrReport(preferred);
      }
      catch { /* local compute is unavailable for this turn */ }
      finally { readingDeviceReport.current = false; }
    }
    if (!mounted.current || generation !== contextGeneration.current || modelRequest.current) return;
    setNotice("");
    if (mode !== "auto") frozen.assistantMode = mode;
    const accepted = submitTurn({ message: asked, workspace: frozen, scope: explicit, profileId: agentProfileId, thinkingMode,
      ...(attachment.contents && activeProfile ? { attachment: { ...attachment.contents, ...(localMatch && {cataloguePreview:localMatch}),
        profileRevision: activeProfile.revision, credentialRevision: activeProfile.credentialRevision } } : {}),
      ...(automatic ? { automatic } : {}), ...(effectiveWebEnabled ? { webEnabled: true } : {}),
      ...(review && activeProfile ? {submissionReview:{profileRevision:activeProfile.revision,credentialRevision:activeProfile.credentialRevision}} : {}),
      ...(deviceReport ? { desktopOcr: deviceReport } : {}),
      ...(retainedForTurn && activeProfile ? { retainedDesktopOcr: { id: retainedForTurn.id, profileRevision: activeProfile.revision } } : {}),
      ...(devicePageOcr ? { devicePageOcr } : {}) }, () => {
      if (attachment.contents) {
        if (attachment.table && localMatch) setSentTable({key:tableContext,file:attachment.table});
        attachment.clear();
      }
      if (review) setReview(current=>current===review?null:current);
      else if (savedSearch) setSearchDraft(current => current.trim() === asked ? "" : current);
      else if (!deviceForTurn) clearCommittedDraft(asked);
      setPageOcr(current => current === retainedForTurn ? null : current);
    }, devicePageOcr ? () => temporaryViewGeneration.current === answerGeneration : undefined);
    if (accepted && devicePageOcr) clearPageOcr();
    if (accepted && attachment.contents) attachment.revoke();
  }
  async function selectModel(profileId: string) {
    if (composerLocked || modelBusy || modelRequest.current || !researchBinding) return;
    setModelBusy(true); setNotice(""); const c = new AbortController();
    modelRequest.current = c;
    const current = () => !c.signal.aborted && mounted.current && modelRequest.current === c;
    try { await ai.bindRole("research", { profileId: profileId || null, revision: researchBinding.revision }); }
    catch { if (current()) setNotice(t("模型分配未完成，请重新读取设置。", "The model assignment failed. Reload settings.")); }
    finally { if (current()) { modelRequest.current = null; broker.settingsChanged(); setModelBusy(false); } }
  }
  async function diagnose() {
    if (!context.libraryId || !context.resourceId || !api.getLatestLibraryMetadataSuggestionJob) return;
    const c = new AbortController(); diagnostic.current?.abort(); diagnostic.current = c; setDiagnosing(true);
    try { const value = await api.getLatestLibraryMetadataSuggestionJob(context.libraryId, context.resourceId, c.signal);
      if (!c.signal.aborted && mounted.current) setJob({ source: sourceKey, value });
    } catch { if (!c.signal.aborted && mounted.current) setNotice(t("无法读取此文献的编目状态。", "Could not read this document's cataloguing status.")); }
    finally { if (!c.signal.aborted && mounted.current) setDiagnosing(false); }
  }
  function showPageRetries() {
    const details = pageRetries.current;
    if (!details) return;
    details.open = true;
    details.querySelector("summary")?.focus();
  }
  const unavailable = !agentProfileId && current && !current.available ? UNAVAILABLE[current.reason ?? ""] : null;
  const nativeMenu = desktopHost()?.workstation?.kind === "workspace";
  const needsModel = nativeMenu && current?.reason === "not_configured" && !!unavailable;
  function closeOptions() {
    if (!options.current?.open) return;
    options.current.open = false;
    options.current.querySelector("summary")?.focus();
  }
  const modes = availability?.modes ?? null;
  // Approval and quota have their own wording in the thinking control; this covers a model that cannot serve the chosen scope at all.
  const needsAuthorization = modeStatus === "approval_required";
  const modelNotice = !modes || modes.some(({ status }) => status === "ready" || status === "approval_required" || status === "budget_exhausted") ? null
    : toolFree ? t("这个模型暂时无法对话，请在模型设置里检查连接。", "This model can't chat right now. Check its connection in model settings.")
    : t("当前模型无法使用研究工具，请在模型设置里检查工具调用能力。",
      "Research tools are unavailable for this model. Check tool support in model settings.");
  const canSend = !attachment.blocked && !reviewBlocked && !!agent.state && !!agentProfileId && thinkingReady;
  const canSendNow = canSend && !catalogIssue && !wordPending && !invalidRange && draft.trim().length <= RESEARCH_MESSAGE_CHARS && !composerLocked && !modelBusy && !scopeChanged && !pageNotReady && !selectionUnavailable && !!draft.trim();
  const selected = (scope === "auto" && !excludeSelection) || scope === "selection" || scope === "page" ? context.selection?.trim() ?? "" : "";
  const approvalVersion = agent.running ? agent.state?.run?.pendingApprovalIds.join(",") ?? "" : "";
  const scopeNotice = draft.trim().length > RESEARCH_MESSAGE_CHARS ? t(`问题超过 ${RESEARCH_MESSAGE_CHARS} 字符，请缩短后发送。`, `Shorten the question to ${RESEARCH_MESSAGE_CHARS.toLocaleString("en")} characters before sending.`) : scopeChanged ? (scope === "page"
    ? t("文献或页码已变化，请重新选取范围。", "The source or page changed. Select the scope again.")
    : t("资料范围已变化，请重新选择。", "The source or scope changed. Select the scope again."))
    : catalogIssue ? catalogIssue
    : wordPending ? t("文稿有未保存的修改或正在核对权限。保存或提交后再使用当前文稿。","Save or submit pending edits and wait for access verification before using this manuscript.")
    : invalidRange ? t("无法准确定位这段选区，请重新选择或移除定位。","This selection cannot be located reliably. Select again or remove the position.")
    : pageNotReady ? t("当前页仍在打开，请等页面加载完成。", "The current page is still opening. Wait for it to load.")
    : selectionUnavailable ? t("请重新选中文字。", "Select the text again.")
    : !api.agentSession ? t("研究助手暂时不可用。", "The research assistant is unavailable.")
    : current?.execution === "member_device" && !deviceAgent ? t("助手只能使用在线模型。请在模型设置里选择一个在线模型。", "The assistant uses online models only. Choose an online model in model settings.")
    : modelNotice ?? notice;
  const defaultProfileId = settings?.bindings.find(binding => binding.role === "default")?.profileId;
  const defaultModel = profiles.find(profile => profile.id === defaultProfileId);
  const state = agent.state;
  const run = state?.run;
  const activeOcr = agent.activeOcr?.runId === run?.runId ? agent.activeOcr : null;
  const pendingCount = run?.pendingApprovalIds.filter(id => id !== activeOcr?.approvalId).length ?? 0;
  const task = expanded && run && (run.pendingApprovalIds.length || state?.events.some(event => event.type === "tool_state")) ? run : null;
  const detailsOpen = !!task && openTaskId === task.runId;
  const stopInComposer = agent.running && !agent.recovery && (run?.status === "running" || run?.status === "queued");
  const activeMode = activeRunId && run?.runId === activeRunId ? run.assistantMode ?? "auto" : mode;
  return <aside ref={panel} onDragOver={attachment.events.onDragOver} onDrop={attachment.events.onDrop} className={`global-assistant${expanded ? " global-assistant--expanded" : ""}`} data-mode={activeMode} data-busy={running || modelBusy ? "true" : "false"} hidden={presentation === "closed"} aria-label={t("研究助手", "Research assistant")}
    onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeKey(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      if (options.current?.open) closeOptions();
      else if (historyOpen) setHistoryOpen(false);
      else setPresentation("closed");
    }}>
    <div className="ga-resizer" role="separator" aria-label={t("调整助手宽度", "Resize assistant")} aria-orientation="vertical" tabIndex={0} aria-valuemin={420} aria-valuemax={520} aria-valuenow={width}
      onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); setPreferredWidth(Math.min(520, Math.max(420, width + (e.key === "ArrowLeft" ? 20 : -20)))); } }}
      onPointerDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setPreferredWidth(Math.max(420, Math.min(520, window.innerWidth - e.clientX))); }}
      onPointerUp={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }} />
    <header className="ga-header"><div className="ga-identity"><SparklesIcon size={17}/>
      <select aria-label={t("助手模式", "Assistant mode")} value={activeMode} disabled={composerLocked}
        onChange={event => { setMode({ mode: event.target.value as AssistantMode, source: "user" }); setHistoryOpen(false); setPendingSend(null); }}
        title={activeMode === "auto" ? t("根据问题选择研究深度和工具", "Choose depth and tools for each question")
          : activeMode === "chat" ? t("直接回答，按需使用工具", "Answer directly and use tools as needed")
          : t("核验资料并撰写研究报告", "Verify sources and prepare a research report")}>
        <option value="auto">{t("自动", "Auto")}</option>
        <option value="chat">{t("普通对话", "Chat")}</option>
        <option value="deep">Deep Research</option>
      </select>
      {conversationTitle && <h2 dir="auto">{conversationTitle}</h2>}</div>
      <div className="ga-header-actions">
        {task && <button type="button" className="ga-task-toggle" aria-expanded={detailsOpen} onClick={() => setOpenTaskId(detailsOpen ? null : task.runId)}>{t("任务详情", "Task details")}</button>}
        <button type="button" aria-label={expanded ? t("停靠侧栏", "Dock panel") : t("展开工作区", "Expand workspace")} title={expanded ? t("停靠侧栏", "Dock panel") : t("展开工作区", "Expand workspace")} onClick={() => { setHistoryOpen(false); setPresentation(expanded ? "dock" : "expanded"); }}><PanelRightIcon /></button>
        <button type="button" aria-label={t("收起助手", "Collapse assistant")} title={t("收起助手", "Collapse assistant")} onClick={() => setPresentation("closed")}><CloseIcon /></button></div></header>
    <div className="ga-thread-rail"><div className="ga-conversation-actions">
      {!expanded && <button type="button" className="ga-history-toggle" aria-expanded={historyOpen} disabled={!agent.state || !api.agentSession}
        onClick={() => setHistoryOpen(open => !open)}>{historyOpen ? t("返回对话", "Back to conversation") : t("会话列表", "Conversations")}</button>}
      <button type="button" className="ga-new-chat" disabled={conversationLocked || (!agent.state && !agent.error)} onClick={() => void startNewConversation()}>{t("新建对话", "New conversation")}</button>
      {(expanded || activeMode === "deep") && context.openResearchTasks && <button type="button" onClick={context.openResearchTasks}>{t("专题检索", "Saved searches")}</button>}
    </div>
    {(historyOpen || expanded) && (agent.state || agent.error) && api.agentSession &&
      <AgentConversationList api={api.agentSession} currentId={agent.state?.conversation.conversationId ?? null} revision={agent.state?.conversation.revision ?? 0} currentStatus={activeOcr ? "running" : run?.status ?? null} disabled={conversationLocked}
        operationError={agent.error === "conversation_open_failed" || agent.error === "conversation_create_failed"}
        onOpen={openConversation} />}</div>
    {!historyOpen && <div className="ga-messages" role="log" aria-label={t("会话消息", "Conversation messages")} onScroll={(e) => { const el = e.currentTarget; nearEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        {state && !run && !agent.error && !state.conversation.messages.length && !running &&
          <div className="ga-welcome">
            <h3>{activeMode === "deep" ? t("想深入研究什么问题？", "What would you like to investigate?")
              : activeMode === "chat" ? t("想聊点什么？", "What’s on your mind?")
              : t("今天想研究什么？", "What would you like to explore?")}</h3>
            {activeMode === "deep" && <p>{t("说明研究问题和资料范围，便于核对原文、比较证据并整理报告。", "Describe your question and sources to guide verification, comparison and reporting.")}</p>}
          </div>}
        <AgentConversation api={api} dock={agent} wordContext={context} visible={dockOpen} separateTaskDetails={!!task} {...(!stopInComposer && { onCancel: agent.cancel })} onResume={agent.resume} onDecide={agent.decide} directWriting={directWriting} onOpenHistory={context.openChangeHistory}
          onOpenVerifiedPage={openVerifiedPage} {...(context.reviewDeviceText && { onReviewDeviceText: (id: string) => void openVerifiedPage(id, true) })} onOpenDiscussionPage={openDiscussionPage} onOpenSource={openCitedPage}
          onOpenSettings={context.openSettings}
          {...(api.agentOperations && api.localOcr ? { onPageRetry: showPageRetries } : {})} /><div ref={end} /></div>}
    {!historyOpen && <div className="ga-footer">
      {scope === "savedSearch" && <div className="ga-context"><span>{savedSearch ? <>{savedSearch.projectId ? t("仅此课题", "This project only") : t("已存检索", "Saved search")} · {savedSearch.topic}</> : t("原检索已不可用，请移除或重新选择范围。", "Saved search unavailable. Remove it or select another scope.")}</span>
        <button type="button" disabled={composerLocked} aria-label={t("移除检索记录", "Remove saved search")} onClick={() => selectScope("auto")}>×</button></div>}
      {scope==="task" && !scopeChanged && namedTask && api.manuscripts?.shared && <SelectedTaskStatus key={JSON.stringify([accountId,namedTask])} api={api.manuscripts.shared} selection={namedTask} account={accountId} zh={zh}/>}
      {scope==="discussion" && !scopeChanged && discussion && <DiscussionLocator account={accountId} selection={discussion.selection} api={api} zh={zh} openSource={navigateCitedPage} navigationKey={contextKey}
        {...(context.module==="reader" && context.resourceId===discussion.resourceId && context.sourceId===discussion.selection.sourceId && context.page && {readingPage:context.page})}/>}
      <div className="ga-attached">
      {context.title && !scopeChanged && (scope === "auto" || scope === "selection" || scope === "page") && <div className="ga-context"><span><ResearchTitle value={context.title} workbench />{context.page ? ` · p.${context.page}` : ""}</span><button type="button" disabled={composerLocked} aria-label={t("移除上下文范围", "Remove context scope")} onClick={() => selectScope("general")}>×</button></div>}
      {(word || context.wordPending) && (!writingScope || scopeChanged) && !savedSearch && <div className="ga-disclosure">
        <span>{t("当前范围未包含文稿","Manuscript outside the current scope")}</span>
        <button type="button" className="button button--quiet" disabled={composerLocked} onClick={()=>{
          setPendingSend(null);
          setWebEnabled(false);
          selectScope("auto");
          composer.current?.focus({preventScroll:true});
        }}>{t("切回自动范围","Use automatic scope")}</button>
      </div>}
      {writingScope && !scopeChanged && context.splitManuscriptTitle &&
        <p className="ga-context"><span title={context.splitManuscriptTitle}><ResearchTitle value={context.splitManuscriptTitle} workbench /></span></p>}
      {writingScope && !scopeChanged && word && <div className="ga-disclosure">
        <span>{word.editionId ? t("协作稿","Shared manuscript") : t("文稿","Manuscript")} · v{word.revision}
          {usingPosition && (word.reviewId ? t(" · 当前审阅"," · Current review") :
            word.anchor?.row!==undefined && word.anchor.column!==undefined && !word.anchor.endBlockId
              ? t(` · 第 ${word.anchor.row+1} 行第 ${word.anchor.column+1} 格`,` · Row ${word.anchor.row+1}, cell ${word.anchor.column+1}`) :
            word.anchor ? word.anchor.endBlockId || word.anchor.start!==word.anchor.end ? t(" · 正文选区"," · Selected passage") :
              t(" · 光标位置"," · Cursor position") : word.blockId ? t(" · 当前内容"," · Current block") : "")}</span>
        {(word.blockId || word.reviewId || context.wordSelectionUnavailable) &&
          <button type="button" disabled={composerLocked} onClick={()=>setExcludedPosition(usingPosition ? wordKey : undefined)}
            {...(usingPosition && { title: t("移除定位","Remove position"), "aria-label": t("移除定位","Remove position") })}>
            {usingPosition ? "×" : t("恢复定位","Include position")}
          </button>}
      </div>}
      {!scopeChanged && writingScope && (context.projectId || (word?.sharedId && context.projectTitle)) &&
        <p className="ga-context"><span title={context.projectTitle}>{word?.sharedId && t("共享课题 · ","Shared project · ")}{context.projectTitle ?? t("当前写作项目", "Current writing project")}</span></p>}
      {context.collectionId && (scope === "auto" || scope === "project") && <p className="ga-context">{context.collectionName ?? t("当前收藏集", "Current collection")}</p>}
      {(scope === "library" || (scope === "auto" && context.module === "library" && context.libraryId && (!!context.selectedHoldings?.length || context.search?.query))) && <p className="ga-context">{scope==="auto" ? t("自动范围 · 当前馆藏", "Automatic scope · Current Library") : t("仅当前馆藏", "Current Library only")}{scope === "auto" && !!context.selectedHoldings?.length && t(` · 已选 ${context.selectedHoldings.length} 份`, ` · ${context.selectedHoldings.length} selected`)}{scope === "auto" && context.search?.query && ` · ${context.search.query}`}</p>}
      </div>
      {api.agentOperations && api.localOcr && <AgentOperations operations={api.agentOperations} ocr={api.localOcr} accountId={accountId}
        context={noDocument || savedSearch ? { module: "none" } : context} visible={presentation !== "closed"} zh={zh} detailsRef={pageRetries} approvalVersion={approvalVersion} />}
      {!savedSearch && !noDocument && hasCatalogueStatus && <details className="ga-tools"><summary>{t("编目状态", "Cataloguing status")}</summary>
        <button type="button" disabled={diagnosing} onClick={() => void diagnose()}>{diagnosing ? t("读取中…", "Loading…") : t("读取编目状态", "Read cataloguing status")}</button>
        {job?.source === sourceKey && <div className="ga-task-card">{job.value ? <><strong>{t("编目任务", "Cataloguing job")}</strong><dl><dt>{t("状态", "State")}</dt><dd>{job.value.state}</dd><dt>{t("进度", "Progress")}</dt><dd>{job.value.progress}%</dd><dt>{t("尝试次数", "Attempts")}</dt><dd>{job.value.attempts}</dd>{job.value.errorCode && <><dt>{t("错误", "Error")}</dt><dd>{job.value.errorCode}</dd></>}</dl></> : t("没有可访问的编目任务。", "No accessible cataloguing job.")}</div>}</details>}
      {review && <div className="ga-context ga-context--disclosure">
        {reviewLocal ? <span>{t("审核草稿 · 发送到本机模型","Review draft · Send to local model")}</span>
          : reviewDestination && activeProfile ? <label><input type="checkbox" checked={review.consent===reviewDestination}
              onChange={e=>setReview(e.target.checked?{...review,consent:reviewDestination}:{message:review.message,grant:review.grant})}/>
            {t(`我有权并同意本次将审核材料发送给 ${activeProfile.label}（${new URL(activeProfile.baseUrl).origin}）`,
              `I am authorized and agree to send this review to ${activeProfile.label} at ${new URL(activeProfile.baseUrl).origin} once.`)}</label>
          : <span>{t("审核草稿 · 请先核对模型设置","Review draft · Check model settings first")}</span>}
        <button type="button" aria-label={t("移除审核草稿","Remove review draft")} onClick={()=>setReview(null)}>×</button>
      </div>}
      {savedSearch && current?.execution === "cloud" && activeProfile && <div className="ga-context ga-context--disclosure">
        <span>{t(`发送后，${new URL(activeProfile.baseUrl).origin} 可接收本次检索的问题、检索式、题录及回答所需的原文。`,
          `Sending shares this search’s question, queries, records and relevant passages with ${new URL(activeProfile.baseUrl).origin}.`)}</span>
      </div>}
      {retainedForTurn && <div className="ga-context ga-context--disclosure">
        <span>{activeProfile
          ? t(`发送问题时，将把本页私有 OCR 文字发给 ${new URL(activeProfile.baseUrl).origin}。`, `Sending this question shares this page's private OCR text with ${new URL(activeProfile.baseUrl).origin}.`)
          : nativeMenu ? t("已选本页的识别文字。请先连接一个 AI。",
            "This page's recognised text is selected. Connect an AI first.")
          : t("已选本页私有 OCR。请先选择模型。", "Private OCR selected. Choose a model first.")}</span>
        <button type="button" disabled={composerLocked} aria-label={t("移除私有 OCR", "Remove private OCR")}
          onClick={() => { contextGeneration.current++; clearPageOcr(); }}>×</button>
      </div>}
      {deviceForTurn && <div className="ga-context ga-context--disclosure">
        <span>{deviceModelReady
          ? deviceForTurn.page.correctionRevision ? t(`发送后，${new URL(activeProfile.baseUrl).origin} 可读取我的校订稿（第 ${deviceForTurn.page.correctionRevision} 版），仅限本轮。`,
            `Sending lets ${new URL(activeProfile.baseUrl).origin} read your correction (revision ${deviceForTurn.page.correctionRevision}) for this turn.`) :
            t(`发送后，${new URL(activeProfile.baseUrl).origin} 可读取本页识别文字。问题和回答不会进入 AcademicCloud 历史。`,
            `Sending allows ${new URL(activeProfile.baseUrl).origin} to read this page's OCR. AcademicCloud does not save this question or answer in history.`)
          : nativeMenu ? t("要用本机识别的文字提问，请先连接一个 AI。",
            "To ask about text recognised on this computer, connect an AI first.")
          : desktopHost()?.localCore ? t("使用本机 OCR 提问需要兼容的模型，请在「范围与模型」中选择。", "Choose a compatible model under Scope & model to ask with on-device OCR.")
          : t("使用本机 OCR 提问需要兼容的在线模型，请在「范围与模型」中选择。", "Choose a compatible online model under Scope & model to ask with on-device OCR.")}</span>
        <button type="button" disabled={composerLocked} aria-label={t("移除本机 OCR", "Remove on-device OCR")}
          onClick={() => { contextGeneration.current++; clearPageOcr(); }}>×</button>
      </div>}
      {scopeNotice && <p role="status" className="ga-notice">{scopeNotice}</p>}
      {failedConfig?.request === configRequest && !settings && <p role="status" className="ga-notice">
        {failedConfig.busy ? t("本机繁忙，暂时无法读取模型设置。","The workstation is busy. Model settings could not be loaded.")
          : t("暂时无法读取模型设置。", "Model settings could not be loaded.")}{" "}
        <button type="button" onClick={broker.settingsChanged}>{t("重新读取", "Retry loading settings")}</button>
      </p>}
      {unavailable && <p className="ga-notice" data-setup={needsModel && !!context.openSettings || undefined}>{needsModel
        ? t("还没有连接 AI。选一个服务、贴上密钥就能提问。", "No AI connected yet. Choose a service and paste its key to start asking.") : t(...unavailable)}
        {needsModel && context.openSettings && <>{" "}<button type="button" className="button button--small" onClick={() => context.openSettings?.()}>{t("连接 AI", "Connect an AI")}</button></>}</p>}
      {scope === "auto" && hasReaderPage && context.selection?.trim() && <div className="ga-disclosure">
        <span>{excludeSelection ? t("本页选区已移除", "Page selection excluded")
          : context.libraryId === null ? t("此原件无法核验选区。可移除选区后继续提问。", "This original cannot verify a selection. Exclude it to continue.")
          : t("已附上本页选区", "Page selection included")}</span>
        <button type="button" className="button button--quiet" disabled={composerLocked} onClick={() => { setNotice(""); setExcludeSelection(value => !value); }}>
          {excludeSelection ? t("恢复选区", "Include selection") : t("移除选区", "Exclude selection")}
        </button>
      </div>}
      {selected && !ocrForTurn && <SelectionActions catalog={catalog} presets={presets} ai={ai} session={api.agentSession}
        localCore={!!desktopHost()?.localCore} selected={selected} t={t} thinking={agentThinking}
        contextKey={JSON.stringify([accountId,contextKey,scope,agent.state?.conversation.conversationId])}
        locked={!agent.state || conversationLocked || composerLocked || modelBusy || scopeChanged || pageNotReady || historyOpen || !dockOpen}
        refresh={broker.settingsChanged} submit={input => submitTurn({ ...input, scope:{kind:"none"},
          workspace:agentWorkspace({ module:"reader", locator:null, clientSessionId:dockClient.current, revision:++workspaceRevision.current }) }, () => {})} />}
      {agentProfileId && needsAuthorization && <div className="ga-notice" role="status">
        <span>{desktopHost()?.localCore
          ? t("请检查模型使用许可和资料外发授权。", "Check model access and data sharing permission.")
          : t(...UNAVAILABLE.approval_required!)}</span>
        {context.openSettings && <>{" "}<button type="button" className="button button--small" onClick={() => context.openSettings?.()}>
          {t("打开模型设置", "Open model settings")}
        </button></>}
      </div>}
      {agentProfileId && !thinkingReady && !needsAuthorization && draft.trim() && <small className="ga-notice" role="status">
        {modes?.some(mode => mode.status === "ready")
          ? t("所选思考模式当前不可用。请打开「范围与模型」，选择可用档位后发送。","Selected thinking mode unavailable. Choose an available level under Scope & model before sending.")
          : availability ? t("打开「范围与模型」查看模型状态。", "Open Scope & model to check model availability.")
          : t("正在核对模型可用性…", "Checking model availability…")}
      </small>}
      <div className="ga-composer">
        {table && canMatch && context.libraryId && context.catalogueApplied &&
          <CatalogueTableImport key={tableContext} attachment={table}
            api={api} libraryId={context.libraryId} selected={context.selectedHoldings} zh={zh}
            onPreview={(file,summary)=>setTableReport(summary ? {key:tableContext,file,summary} : null)}
            {...(!attachment.table && {onDismiss:()=>{ setSentTable(null); setTableReport(null); }})}
            busy={composerLocked || modelBusy || readingDeviceOcr} onBusy={setCatalogueBusy} onApplied={context.catalogueApplied}/>}
        {attachment.card}
        <textarea onPaste={attachment.events.onPaste} dir="auto" ref={composer} aria-label={t("给研究助手的消息", "Message the research assistant")} rows={2} maxLength={composerLimit} placeholder={activeMode === "deep"
          ? t("输入研究问题、时间范围或待核对的观点…", "Enter a research question, period or claim to verify…")
          : t("询问文献、研究问题，或交给我一项任务…", "Ask about sources or your research…")} value={draft} readOnly={readingDeviceOcr} onChange={e => editDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !isImeKey(e.nativeEvent)) { e.preventDefault(); void send(); } }} />
        <div className="ga-composer-controls">
          {attachment.button}
          <details className="ga-composer-options" ref={options}>
            <summary title={t("资料范围、模型与思考强度", "Sources, model and thinking level")}>
              <span>{t("范围与模型", "Scope & model")}</span>
              {scope !== "auto" && <span className="ga-scope-dot" aria-hidden="true" />}
              {current?.profile && <bdi className="ga-composer-model" title={nativeMenu && profiles.length > 1
                ? t(`${current.profile.label} · 在「设置 › AI 与模型」里切换`,
                  `${current.profile.label} · Switch under Settings › AI & Models`)
                : current.profile.label}>{current.profile.label}</bdi>}
            </summary>
            <div className="ga-composer-options-panel">
          {needsModel && context.openSettings && <div className="ga-model-row">
            <span>{t("尚未设置研究模型", "No research model configured")}</span>
            <button type="button" className="button button--small" onClick={() => {
              closeOptions();
              context.openSettings?.();
            }}>{t("添加模型", "Add a model")}</button>
          </div>}
          <label className="ga-scope-row">{t("资料范围", "Sources")}
            <select aria-label={t("上下文范围", "Context scope")} value={scopeChanged ? "page_changed" : scope} disabled={composerLocked || !!review} onChange={e => selectScope(e.target.value as ComposerScope)}>
              {savedSearch && <option value="savedSearch">{t("已存检索", "Saved search")}</option>}
              {scope==="task" && <option value="task">{t("所选共同任务", "Selected shared task")}</option>}
              {scope==="discussion" && <option value="discussion">{t("所选共享批注的原页", "Original page of selected annotation")}</option>}
              <option value="auto">{t("自动判断范围", "Automatic scope")}</option>
              <option value="general">{t("不读取文献", "No document")}</option>
              {scopeChanged && <option value="page_changed" disabled>{t("请重新选择范围", "Select the scope again")}</option>}
              {hasReaderPage && <option value="page" disabled={context.pageReady === false}>{t("当前页", "Current page")} · p.{physicalPage}</option>}
              {context.selection && <option value="selection" disabled={!context.textReady}>{t("选中文字", "Selected text")}</option>}
              {context.libraryId && api.agentSession && <option value="library">{t("经授权的资料库", "Authorized Library")}</option>}
              {context.projectId && <option value="writingProject">{t("仅当前写作项目", "Only the current writing project")}</option>}
              {context.collectionId && <option value="project">{t("仅当前收藏集", "Only the current collection")}</option>}
            </select>
          </label>
          {(scope === "library" || scope === "auto") && <small className="ga-disclosure">{desktopHost()?.localCore
            ? t("所选模型可按问题读取你有权访问的资料，包括你在这台电脑上识别或校订过的页面。", "The model can read materials you have access to as needed for your question, including pages you recognised or corrected on this computer.")
            : t("所选模型可按问题读取你有权访问的资料。", "The model can read materials you have access to as needed for your question.")} {t("盘点未编目馆藏时，可分批读取题名、来源和识别状态。", "An inventory can read uncatalogued titles, source references and processing states in batches.")}</small>}
          {scope === "auto" && context.projectId && <small className="ga-disclosure">{t("自动范围会向所选模型提供当前写作项目的记忆摘要。", "Automatic scope shares a memory summary of the current writing project with the selected model.")}</small>}
        {agentProfileId && (availability?.modes ? <ThinkingModeControl options={availability.modes} value={thinkingMode} disabled={composerLocked || modelBusy}
          onChange={mode => setAgentThinking({ profileId: agentProfileId, mode })} {...(context.openSettings ? { onSettings: context.openSettings } : {})}
          />
          : <div className="thinking-mode"><small className="thinking-mode-hint" role="status">{availability
            ? t("无法读取思考模式的可用状态。", "Thinking availability could not be loaded.")
            : t("正在核对思考模式…", "Checking thinking availability…")}</small>
            {availability && <button type="button" disabled={composerLocked || modelBusy} onClick={() => setThinkingRevision((revision) => revision + 1)}>{t("重试核对", "Retry availability check")}</button>}</div>)}
          {!nativeMenu && <div className="ga-model-row"><label>{t("研究默认模型", "Research default model")}
            <select disabled={composerLocked || modelBusy || !settings} value={researchBinding?.profileId ?? ""} onChange={e => void selectModel(e.target.value)}>
              <option value="">{t("默认", "Default")}{defaultModel ? ` · ${defaultModel.label}` : ""}</option>
              {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
            </select>
          </label>{context.openSettings && <button type="button" onClick={() => context.openSettings?.()}>{t("模型设置", "Model settings")}</button>}</div>}
          {api.researchSources && (!nativeMenu || effectiveWebEnabled) && <div className="ga-model-row">
            <span>{publicResearch ? t("公开网页、学术数据库及已授权的来源", "Public webpages, academic databases and authorized sources")
              : hasExternalSources ? t(`外部学术来源 · ${aiAllowedSources.length} 个可用`, `External sources · ${aiAllowedSources.length} ready`)
              : t("外部学术来源 · 未启用", "External sources · none ready")}</span>
            {!nativeMenu && context.openResearchSources && <button type="button" onClick={() => context.openResearchSources?.()}>{t("学术来源", "Research sources")}</button>}
          </div>}
          {api.agentSession && <div className="ga-model-row"><label className="ga-direct-writing"><input type="checkbox" checked={directWriting} onChange={event => setDirectWriting(accountId, event.target.checked)}/>
            <span>{t("直接写入我的文稿和笔记", "Write into my drafts and notes directly")}<small>{t("打开后不再逐条询问，写完可以撤销。协作稿、资料库书目、外发和付费操作仍会先问你。",
              "No question for each change, and every change can be undone. Shared drafts, Library records, sending and paid work still ask first.")}</small></span></label></div>}
          {current?.profile && <small className="ga-disclosure">{t(`发送到 ${current.profile.origin}`, `Sent to ${current.profile.origin}`)}</small>}
            </div>
          </details>
          {api.scholarlyV2 && <div className="ga-skills-menu">
            <button type="button" className="ga-web-toggle" aria-expanded={skillsOpen} disabled={composerLocked || readingDeviceOcr}
              onClick={() => setSkillsOpen(open => !open)}><PlusIcon size={15}/>{t("技能", "Skills")}</button>
            {skillsOpen && !composerLocked && !readingDeviceOcr && <SkillPicker api={api.scholarlyV2} zh={zh} insert={text => {
              const next = draft.trim() ? draft + "\n\n" + text : text + "\n\n";
              setSkillsOpen(false);
              if (next.length > composerLimit) {
                setNotice(t(`加入技能后超过 ${composerLimit} 字符，已保留原稿。请缩短消息或技能内容。`,
                  `Adding this skill exceeds ${composerLimit} characters. Shorten the message or skill. Your draft is unchanged.`));
              } else {
                editDraft(next);
                setNotice(!deviceForTurn && !savedSearch && next.length > ASSISTANT_SESSION_DRAFT_CHARS
                  ? t(`请在发送前核对技能内容。刷新后只能恢复草稿的前 ${ASSISTANT_SESSION_DRAFT_CHARS} 个字符。`,
                    `Review the skill text before sending. Only the first ${ASSISTANT_SESSION_DRAFT_CHARS.toLocaleString("en")} draft characters can be recovered after a reload.`)
                  : t("已加入当前消息，请在发送前核对技能内容。", "Review the skill text in your message before sending."));
              }
              composer.current?.focus();
            }}/>}
          </div>}
          {api.researchSources && <button type="button" className="ga-web-toggle" aria-pressed={effectiveWebEnabled}
            data-unavailable={!hasExternalSources ? "true" : undefined}
            disabled={composerLocked || !webScopeAllowed}
            title={!webScopeAllowed ? t("当前范围不使用外部学术来源", "External sources are unavailable for this scope")
              : !hasExternalSources ? t("请先在学术来源中启用允许 AI 检索的来源（如 Crossref、OpenAlex）", "Enable an AI-permitted external academic source (such as Crossref or OpenAlex) in Research sources first")
              : publicResearch ? (effectiveWebEnabled
                ? t("本轮已允许向公开网站、学术数据库及已授权的来源发送查询，点击关闭", "Online queries allowed for this turn. Click to turn off.")
                : t("仅本轮允许向公开网站、学术数据库及已授权的来源发送查询", "Allow queries to public websites, academic databases and authorized sources for this turn only"))
              : effectiveWebEnabled ? t(`已允许检索 ${aiAllowedSources.length} 个外部学术来源`, `External academic search enabled (${aiAllowedSources.length} ready)`)
              : t("允许本轮检索已配置的外部学术来源", "Allow searching configured external academic sources for this turn")}
            onClick={() => {
              if (!hasExternalSources) {
                if (nativeMenu) setNotice(t("请在「研究 → 研究资源库」中启用允许 AI 检索的来源。",
                  "Enable an AI-permitted source under Research → Research sources."));
                else if (context.openResearchSources) context.openResearchSources();
                else setNotice(t("还没有可用于助手的外部学术来源。请在「学术来源」中启用 Crossref 或 OpenAlex。",
                  "No external academic sources are enabled for the assistant yet. Enable Crossref or OpenAlex in Research sources."));
                return;
              }
              setNotice("");
              setWebEnabled(enabled => !enabled);
            }}><GlobeIcon size={15}/>{t("外部来源", "External")}</button>}
          {stopInComposer
            ? <button type="button" className="ga-send" aria-label={t("停止生成", "Stop generating")} disabled={agent.busy} onClick={stop}>■</button>
            : <button type="button" className="ga-send" aria-label={t("发送消息", "Send message")}
              disabled={!!catalogIssue || wordPending || invalidRange || composerLocked || !draft.trim() || scopeChanged || pageNotReady || selectionUnavailable || !canSend || modelBusy || readingDeviceOcr ||
                (!!retainedForTurn && !activeProfile) || (!!deviceForTurn && !deviceModelReady)}
              onClick={() => void send()}><ArrowLeftIcon size={19}/></button>}
        </div>
      </div>
    </div>}
    {detailsOpen && task && state && <aside className="ga-task-details" aria-label={t("任务详情", "Task details")}>
      <h3>{t("任务详情", "Task details")}</h3>
      {!!pendingCount && <p role="status">{t(`等待确认的操作 · ${pendingCount}`, `Operations awaiting approval · ${pendingCount}`)}</p>}
      <AgentToolTrace events={state.events} asSteps />
    </aside>}
  </aside>;
}
