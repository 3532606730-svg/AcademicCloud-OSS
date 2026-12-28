// The dock on Core's session client (AR4). Synthetic API objects only: no server, model, key or network.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationContext, ResearchThinkingAvailability, WorkspaceContext } from "../../backend/src/research-agent/contracts.ts";
import type { AiSettingsSnapshot } from "./ai-gateway-api.ts";
import type { AiActionsView } from "../../backend/src/ai-gateway/execution-contracts.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { restoreAgentPointer, type AgentDecision, type AgentRunSnapshot, type AgentSessionApi, type AgentTurnResult } from "./agent-session.ts";
import type { AgentOperationsApi } from "./agent-operations-api.ts";
import { DesktopPageOcrPanel } from "./desktop-page-ocr.tsx";
import type { DesktopPageOcr } from "./desktop-host.ts";
import { GlobalAssistantProvider, useAssistantBroker, usePublishAssistantContext, type AssistantContextData } from "./assistant-context.tsx";
import { LanguageProvider } from "./i18n-react.tsx";
import { ScholarlyStudioDialog } from "./scholarly-studio-dialog.tsx";
import { TiptapWordEditor } from "./tiptap-word-editor.tsx";
import { AssistantButton } from "./assistant-button.tsx";
import { DEFAULT_MANUSCRIPT_PAGE_SETTINGS } from "@academiccloud/compute-contracts/manuscript-types";
import type { Editor } from "@tiptap/core";
import { ManuscriptAiAssistant } from "./manuscript-ai-assistant.tsx";
import { AgentReadPages } from "./agent-read-pages.tsx";
import { OCR_FRAME, OCR_JOB, ocrApi } from "./local-ocr-test-fixture.ts";
import { ThemeProvider } from "./theme.tsx";

const conversation = (revision = 1): ConversationContext => ({ contractVersion: 1, conversationId: "conversation-1", revision, accountId: "member-one",
  messages: [{ id: "message-1", turnId: "turn-1", role: "user", content: "EARLIER QUESTION", state: "complete", referencedObjectIds: [], runId: null }], objects: [] });
const run = (status: string, revision = 3) => ({ runId: "run-1", turnId: "turn-1", conversationId: "conversation-1", status, revision, lastEventSequence: 0,
  pendingApprovalIds: [], completedOperationReceiptIds: [], deadline: "2099-01-01T00:00:00.000Z" });
const snapshot = (status: string, output: string, draft?: string): AgentRunSnapshot => ({ run: run(status),
  output: { turnId: "turn-1", content: output, state: status === "running" ? "running" : "complete" },
  ...(draft === undefined ? {} : { draft: { stepId: "step-1", text: draft } }), events: [] });
const waitingApproval = (approvalId: string) => ({ ...snapshot("waiting_approval", ""), run: { ...run("waiting_approval"), pendingApprovalIds: [approvalId] } });

const profile = { id: "profile-1", label: "DeepSeek", origin: "https://synthetic.example", modelId: "synthetic-model" };
const settings = {
  vaultAvailable: true,
  profiles: [{ id: "profile-1", label: "DeepSeek", modelId: "synthetic-model", baseUrl: "https://synthetic.example/anthropic", protocol: "native_vendor" as const,
    execution: "cloud" as const, thinkingControl: "thinking_enabled_high" as const, revision: 3, credentialRevision: 2, enabled: true,
    credential: { custody: "server_vault" as const, status: "configured" as const }, createdAt: "2026-11-09", updatedAt: "2026-11-09", archivedAt: null }],
  bindings: [{ role: "research" as const, profileId: "profile-1", revision: 4 }],
  probes: { adapterVersions: { openai: "probe-v1", anthropic: "anthropic-probe-v1" },
    observations: (["thinking_enabled_high"] as const).flatMap((shape) => (["chat", "tools"] as const).map((capability) => ({
      profileId: "profile-1", capability, profileRevision: 3, credentialRevision: 2, adapterVersion: "anthropic-probe-v1", thinkingControl: shape,
      attemptId: `${capability}-${shape}`, evidence: "probe" as const, status: "supported" as const, reasonCode: null,
      checkedAt: "2026-11-09T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z", valid: true,
      proof: capability === "tools" ? { kind: "tools" as const, fixedCallMatched: true, executed: false as const } : null }))),
    recentAttempts: [] },
};
const actions = { actions: [], presets: [], research: { id: "research", role: "research" as const, resolvedRole: "research" as const, available: true, reason: null,
  profile, streaming: true, maxOutputTokens: 4096, runsLeftToday: 20, execution: "cloud" as const, local: null } } satisfies AiActionsView;
const readyModes = [
  { mode: null, status: "ready" }, { mode: "off", status: "needs_probe" }, { mode: "low", status: "needs_probe" },
  { mode: "high", status: "ready" }, { mode: "max", status: "needs_probe" },
] satisfies ResearchThinkingAvailability[];

function sessionApi(overrides: Partial<AgentSessionApi> = {}) {
  const api: AgentSessionApi = {
    createConversation: vi.fn(async () => conversation(99)),
    listConversations: vi.fn(async () => ({ conversations: [] })),
    getConversation: vi.fn(async () => conversation()),
    thinkingAvailability: vi.fn(async () => readyModes),
    startTurn: vi.fn(async () => ({ conversation: conversation(2), run: run("running"), dropped: null })),
    getTurn: vi.fn(async () => { throw new ApiError(404, "not_found_or_forbidden"); }),
    runSnapshot: vi.fn(async () => snapshot("completed", "CORE ANSWER")),
    cancelRun: vi.fn(async () => run("cancelled")),
    resumeRun: vi.fn(async () => run("running")),
    runDecisions: vi.fn(async () => [] as AgentDecision[]),
    confirmDecision: vi.fn(async () => ({})),
    revokeDecision: vi.fn(async () => ({})),
    historicalEvidence: vi.fn(async () => []),
    ...overrides,
  };
  return api;
}
function fixture(session: AgentSessionApi, extras: Partial<AcademicCloudApi> = {}, actionCatalog: AiActionsView = actions) {
  const aiGateway = { actions: vi.fn(async () => actionCatalog), settings: vi.fn(async (): Promise<AiSettingsSnapshot> => settings), bindRole: vi.fn(async () => ({ role: "research", profileId: "profile-1", revision: 5 })),
    research: vi.fn(), ask: vi.fn(), askLibrary: vi.fn() };
  return { aiGateway, api: { aiGateway, agentSession: session, ...extras } as unknown as AcademicCloudApi };
}
function Publisher({ value }: { value: AssistantContextData }) { usePublishAssistantContext(value, 10); return null; }
function SettingsChange() {
  const broker = useAssistantBroker()!;
  return <><button type="button" onClick={broker.settingsChanged}>Settings changed</button>
    <button type="button" onClick={() => broker.ask({ conversationId: "conversation-2", send: false })}>Open task conversation</button></>;
}
const tree = (api: AcademicCloudApi, context: AssistantContextData) => <LanguageProvider><ThemeProvider>
  <GlobalAssistantProvider key="member-one" accountId="member-one" api={api}><main>workspace</main><Publisher value={context} /><SettingsChange /></GlobalAssistantProvider></ThemeProvider></LanguageProvider>;
async function openDock(expectModelControls = true) {
  // The launcher appears once the provider has read the account's actions; a full parallel suite can take a while to get there.
  const launcher = await screen.findByRole("button", { name: /Research assistant/u }, { timeout: 15_000 });
  await act(async () => { fireEvent.click(launcher); await import("./global-assistant.tsx"); });
  await screen.findByRole("textbox", { name: "Message the research assistant" }, { timeout: 15_000 });
  if (expectModelControls) {
    fireEvent.click(screen.getByText("Scope & model"));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Research default model" })).toBeEnabled());
  }
}
beforeEach(() => {
  sessionStorage.clear(); localStorage.clear(); localStorage.setItem("academiccloud.language", "en");
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("matches a 3145-row attachment and applies it after one confirmation without a model turn", async () => {
  const session = sessionApi(), catalogueApplied = vi.fn();
  const hash = "a".repeat(64);
  const files = Array.from({ length:3145 }, (_,i)=>({file:{id:String(i),displayName:i+".pdf",sizeBytes:42,mediaType:"application/pdf"}}));
  const discoverLibraryCatalogue = vi.fn(async (_library:string,_filter:string,cursor:string|null) => {
    const start=Number(cursor);
    return {entries: files.slice(start,start+100).map(holding=>({holding,sourceId:"source-"+holding.file.id})),
      nextCursor:start+100<files.length ? String(start+100) : null};
  });
  const previewCatalogueTable = vi.fn(async (_lib:string,rows: {resourceId:string;filename:string;title:string}[]) => ({
    skipped:[],preview:{planId:"plan",items:rows.map(row=>({resourceId:row.resourceId, currentFilename:row.filename,proposedFilename:row.filename,canonicalTitle:row.title,
      category:"review",identityMatch:true,requiresAcknowledgement:{clear:false,humanConflict:false},previewVersion:"v"}))},
  }));
  const applyCatalogBatchResults = vi.fn(async (_lib:string,_plan:string,items:{resourceId:string}[])=>({
    results:items.map(item=>({resourceId:item.resourceId,status:"applied"})),
  }));
  const {api}=fixture(session,{discoverLibraryCatalogue,previewCatalogueTable,applyCatalogBatchResults} as unknown as Partial<AcademicCloudApi>);
  render(tree(api,{module:"library",libraryId:"library",catalogueApplied}));
  await openDock();
  const table = "文件名,题名,作者,译者,校者,刊名,年,卷,期,页,原卷期,DOI,核对提示,字节数,SHA256\n"+
    files.map(({file})=>file.displayName+",示例,甲,乙,丙,示例刊,2008,4,2,11-12,原期,10.1234/example,请核实,42,"+hash).join("\n");
  fireEvent.drop(screen.getByRole("complementary",{name:"Research assistant"}),{dataTransfer:{files:[new File([table],"books.csv")]}});
  // A recognized bibliography should already be matching, without a second request.
  // The full list belongs in the manual importer. Chat offers one action, not 63 pages of checkboxes.
  const save = await screen.findByText("Confirm saving 3145");
  expect(screen.queryByText(/^0.pdf →/)).toBeNull();
  expect(screen.queryByText("Select all again")).toBeNull();
  expect(screen.queryByText("Next page")).toBeNull();
  expect(previewCatalogueTable).not.toHaveBeenCalled();
  expect(applyCatalogBatchResults).not.toHaveBeenCalled();
  fireEvent.click(save);
  await screen.findByText(/3145 saved/);
  expect(discoverLibraryCatalogue).toHaveBeenCalledTimes(32);
  expect(applyCatalogBatchResults).toHaveBeenCalledTimes(7);
  expect(previewCatalogueTable.mock.calls[0]![1][0]).toMatchObject({translator:"乙",collator:"丙",journal:"示例刊",year:"2008",volume:"4",
    issue:"2",pages:"11-12",originalIssue:"原期",doi:"10.1234/example",reviewNote:"请核实",expectedBytes:42,sha256:hash,materialType:"article"});
  expect(session.startTurn).not.toHaveBeenCalled();
  expect(catalogueApplied).toHaveBeenCalled();
});

it("keeps the matched table in this conversation after a question and sends only counts with authorized text", async () => {
  const session=sessionApi();
  const api=fixture(session,{discoverLibraryCatalogue:vi.fn(async()=>({entries:[{sourceId:"s",holding:{
    file:{id:"r",displayName:"one.pdf",mediaType:"application/pdf"}}}],nextCursor:null})),
    previewCatalogueTable:vi.fn(),applyCatalogBatchResults:vi.fn()} as unknown as Partial<AcademicCloudApi>).api;
  render(tree(api,{module:"library",libraryId:"lib",catalogueApplied:vi.fn()}));
  await openDock();
  fireEvent.change(screen.getByLabelText("Choose assistant attachment"),{target:{files:[
    new File(["文件名,题名,刊名,核对提示\none.pdf,一,示例,待查\ntwo.pdf,二,示例,"],"my.csv")]}});
  await screen.findByText("Confirm saving 1");
  const input=screen.getByRole("textbox",{name:"Message the research assistant"});
  fireEvent.change(input,{target:{value:"按这份表帮我编目"}});
  fireEvent.click(screen.getByRole("button",{name:"Allow once"}));
  fireEvent.click(screen.getByRole("button",{name:"Send message"}));
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  expect(vi.mocked(session.startTurn).mock.calls[0]![1].attachment?.cataloguePreview).toEqual({matched:1,ready:1,flagged:1,notices:1});
  await screen.findByRole("button",{name:"Dismiss cataloguing"});
  expect(screen.getByText("Confirm saving 1")).toBeVisible();
  expect(api.discoverLibraryCatalogue).toHaveBeenCalledOnce();
  expect(api.applyCatalogBatchResults).not.toHaveBeenCalled();
});

it("limits attachment matching to checked editions and clears the preview when selection is invalidated", async () => {
  const session = sessionApi();
  const selectedHoldings = [{resourceId:"a",artifactId:"art",artifactVersionId:"v",sourceId:"source"}];
  const context = {module:"library",libraryId:"lib",catalogueApplied:vi.fn(),selectedHoldings};
  const discoverLibraryCatalogue = vi.fn(async () => ({entries:["a","b"].map(id=>({sourceId:"source",holding:{
    artifactId:"art",versionId:"v",file:{id,displayName:id+".pdf",mediaType:"application/pdf"}}})),nextCursor:null}));
  const applyCatalogBatchResults = vi.fn();
  const {api}=fixture(session,{discoverLibraryCatalogue,previewCatalogueTable:vi.fn(),applyCatalogBatchResults} as unknown as Partial<AcademicCloudApi>);
  const view=render(tree(api,context));
  await openDock();
  fireEvent.change(screen.getByLabelText("Choose assistant attachment"),{target:{files:[new File(["Title,Type\na,book\nb,book"],"table.csv")]}});
  // A recognized bibliography should already be matching, without a second request.
  await screen.findByText("Confirm saving 1");
  expect(screen.queryByText(/^a.pdf →/)).toBeNull();
  view.rerender(tree(api,{...context,selectedHoldings:[]}));
  await waitFor(()=>expect(screen.queryByText(/Confirm saving/)).toBeNull());
  expect(screen.queryByText("Match entire table and preview")).toBeNull();
  expect(applyCatalogBatchResults).not.toHaveBeenCalled();
  expect(session.startTurn).not.toHaveBeenCalled();
});

it("accepts file drops on the conversation panel without uploading to the library or sending", async () => {
  const session = sessionApi();
  render(tree(fixture(session).api, { module: "library" }));
  await openDock();
  const dock = screen.getByRole("complementary", {name:"Research assistant"});
  const outside = vi.fn();
  document.addEventListener("drop", outside);
  try {
    const dataTransfer = {types:["Files"],files:[new File(["Title,Year\nExample,1901"], "catalogue.csv")],dropEffect:"none"};
    expect(fireEvent.dragOver(dock,{dataTransfer})).toBe(false);
    expect(dataTransfer.dropEffect).toBe("copy");
    expect(fireEvent.drop(dock,{dataTransfer})).toBe(false);
    await screen.findByRole("button",{name:"Allow once"});
    expect(outside).not.toHaveBeenCalled();
    expect(session.startTurn).not.toHaveBeenCalled();
  } finally { document.removeEventListener("drop",outside); }
});

it("sends 3000 Chinese citations only after per-turn consent, without storing or transmitting the filename", async () => {
  const session = sessionApi();
  render(tree(fixture(session).api, { module: "library" }));
  await openDock();
  const text = Array.from({length:3000}, (_,i) => `张三,${i},中国学术史研究中的档案史料与图书馆编目问题及其他参考资料的使用情况与整理方法,2025`).join("\r\n");
  const input = screen.getByRole("textbox", {name:"Message the research assistant"});
  fireEvent.change(input, {target:{value:"Count records"}});
  fireEvent.change(screen.getByLabelText("Choose assistant attachment"), { target:{files:[new File([text], "private-name.csv")]} });
  const consent = await screen.findByRole("button",{name:"Allow once"});
  const send = screen.getByRole("button", {name:"Send message"});
  expect(send).toBeDisabled();
  fireEvent.keyDown(input,{key:"Enter"});
  expect(session.startTurn).not.toHaveBeenCalled();
  fireEvent.click(consent);
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(() => expect(session.startTurn).toHaveBeenCalledOnce());
  const sent = vi.mocked(session.startTurn).mock.calls[0]![1];
  expect(sent.message).toBe("Count records");
  expect(sent.attachment).toEqual({format:"csv",text,profileRevision:3,credentialRevision:2});
  expect(JSON.stringify(sent)).not.toContain("private-name.csv");
  expect(JSON.stringify(sessionStorage)).not.toContain("中国学术史");
  await waitFor(() => expect(screen.queryByText("private-name.csv")).toBeNull());
});

it("intercepts long paste before truncation and retains the attachment after refusal", async () => {
  const session = sessionApi({startTurn:vi.fn(async()=>{throw new ApiError(413,"limit");})});
  render(tree(fixture(session).api, { module: "library" }));
  await openDock();
  const text = "题录".repeat(80000);
  const input = screen.getByRole("textbox", {name:"Message the research assistant"});
  fireEvent.change(input, {target:{value:"Count records"}});
  expect(fireEvent.paste(input, {clipboardData:{files:[],getData:()=>text}})).toBe(false);
  fireEvent.click(await screen.findByRole("button",{name:"Allow once"}));
  const send = screen.getByRole("button", {name:"Send message"});
  await waitFor(() => expect(send).toBeEnabled());
  fireEvent.click(send);
  expect(await screen.findByText(/server rejected the file size/)).toBeVisible();
  expect(vi.mocked(session.startTurn).mock.calls[0]![1].attachment?.text).toBe(text);
  expect(input).toHaveValue("Count records");
  expect(screen.getByRole("button",{name:"Allow once"})).toHaveAttribute("aria-pressed","false");
  fireEvent.click(screen.getByRole("button", {name:"Remove attachment"}));
  expect(screen.queryByText("Pasted text")).toBeNull();
});

it("keeps writing on its own turn through a lost submission response, disconnection, pause and resume", async () => {
  const saved = JSON.stringify({ conversationId: "unrelated" });
  localStorage.setItem("academiccloud.agent-session.member-one", saved);
  const session = sessionApi({
    startTurn: vi.fn(async () => { throw new TypeError("lost reply"); }),
    getTurn: vi.fn(async () => ({ conversation: conversation(2), run: run("running"), dropped: null })),
    runSnapshot: vi.fn(async () => snapshot("completed", "Final text"))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(snapshot("paused", "Draft")),
  });
  const { api } = fixture(session);
  const apply = vi.fn(() => ({ ok: true as const }));
  render(<LanguageProvider><ManuscriptAiAssistant api={api} language="en" activeBlockId="p2" activeBlockIndex={2}
    selectedText="Original" projectTitle="Project" sources={[]} onApplySuggestion={apply} /></LanguageProvider>);
  const polish = screen.getByRole("button", { name: "Polish academic tone" });
  fireEvent.click(polish);
  expect(await screen.findByText(/Reconnecting to the task/u)).toBeVisible();
  expect(polish).toBeDisabled();
  const resume = await screen.findByRole("button", { name: "Continue" }, { timeout: 3000 });
  expect(screen.queryByText("Accept replacement")).toBeNull();
  fireEvent.click(resume);
  fireEvent.click(await screen.findByRole("button", { name: "Accept replacement" }));
  expect(apply).toHaveBeenCalledWith("p2", "Original", "Final text");
  expect(session.resumeRun).toHaveBeenCalledWith("run-1", 3);
  expect(session.startTurn).toHaveBeenCalledOnce();
  expect(session.getTurn).toHaveBeenCalledWith("conversation-1", vi.mocked(session.startTurn).mock.calls[0]![1].requestId, expect.any(AbortSignal));
  expect(session.historicalEvidence).not.toHaveBeenCalled();
  expect(localStorage.getItem("academiccloud.agent-session.member-one")).toBe(saved);
});

it("stops a waiting writing task and never offers cancelled or empty output for insertion", async () => {
  const session = sessionApi({ runSnapshot: vi.fn(async () => snapshot("completed", "   "))
    .mockResolvedValueOnce(waitingApproval("approval-1"))
    .mockResolvedValueOnce(snapshot("cancelled", "Draft")) });
  const { api } = fixture(session);
  render(<LanguageProvider><ManuscriptAiAssistant api={api} language="en" activeBlockId="p2" activeBlockIndex={2}
    selectedText="Original" projectTitle="Project" sources={[]} onApplySuggestion={vi.fn()} /></LanguageProvider>);
  const polish = screen.getByRole("button", { name: "Polish academic tone" });
  fireEvent.click(polish);
  await screen.findByText(/Waiting for your approval/u);
  expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(await screen.findByText("Writing suggestion stopped.")).toBeVisible();
  expect(session.cancelRun).toHaveBeenCalledWith("run-1", 3);
  expect(screen.queryByText("Accept replacement")).toBeNull();
  fireEvent.click(polish);
  expect(await screen.findByText(/writing suggestion was incomplete/u)).toBeVisible();
  expect(screen.queryByText("Accept replacement")).toBeNull();
});

const reader = (overrides: Partial<AssistantContextData> = {}): AssistantContextData => ({ module: "reader", title: "A register", resourceId: "resource-1", sourceId: "source-1",
  libraryId: "library-1", page: 3, pageReady: true, textReady: true, ...overrides });
const locator = { libraryId: "library-1", source: { resourceId: "resource-1", artifactId: "artifact-1", artifactVersionId: "version-1", sourceId: "source-1" } };

describe("the dock on Core's session client", { timeout: 30_000 }, () => {
  it.each([false, true])("opens a task directly on cold start, recovering a pending submission first if present (%s)", async pending => {
    const target = { ...conversation(), conversationId: "conversation-2", messages: [{ ...conversation().messages[0]!, content: "Task question" }] };
    if (pending) sessionStorage.setItem("academiccloud.agent-submission.member-one", JSON.stringify({ conversationId: "conversation-1", requestId: "saved-request" }));
    const session = sessionApi({
      getConversation: vi.fn(async id => id === target.conversationId ? target : conversation()),
      getTurn: vi.fn(async () => ({ conversation: conversation(), run: run("completed"), dropped: null })),
    });
    render(tree(fixture(session).api, { module: "library" }));
    fireEvent.click(screen.getByRole("button", { name: "Open task conversation" }));
    await waitFor(() => expect(screen.getByRole("log")).toHaveTextContent("Task question"), { timeout: 15000 });
    expect(session.getConversation).toHaveBeenCalledTimes(pending ? 2 : 1);
    expect(session.getTurn).toHaveBeenCalledTimes(pending ? 1 : 0);
    expect(session.createConversation).not.toHaveBeenCalled();
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(restoreAgentPointer(localStorage, "member-one").conversationId).toBe(target.conversationId);
  });

  it("recovers from an unavailable task using another conversation without creating a blank one", async () => {
    const session = sessionApi({
      getConversation: vi.fn().mockRejectedValueOnce(new ApiError(404, "not_found_or_forbidden")).mockResolvedValue(conversation()),
      listConversations: vi.fn(async () => ({ conversations: [{ conversationId: "conversation-1", revision: 1, preview: "Older reading", messageCount: 1, updatedAt: "2026-11-22T00:00:00Z" }] })),
    });
    render(tree(fixture(session).api, { module: "library" }));
    fireEvent.click(screen.getByRole("button", { name: "Open task conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: /Older reading/u }));
    await waitFor(() => expect(screen.getByRole("log")).toHaveTextContent("EARLIER QUESTION"));
    expect(session.createConversation).not.toHaveBeenCalled();
    expect(session.getConversation).toHaveBeenCalledTimes(2);
  });
  it("shows the current model on desktop without persisting account changes from the composer", async () => {
    vi.stubGlobal("__AC_DESKTOP__", { workstation: { kind: "workspace" } });
    const { api, aiGateway } = fixture(sessionApi());
    render(tree(api, { module:"library", libraryId:"library-1" }));
    await openDock(false);
    const summary = screen.getByText("Scope & model");
    await waitFor(() => expect(summary.closest("summary")).toHaveTextContent("DeepSeek"));
    fireEvent.click(summary);
    expect(screen.queryByRole("combobox", {name:"Research default model", hidden:true})).toBeNull();
    expect(screen.queryByText(/Automatic scope · Current Library/u)).toBeNull();
    fireEvent.click(await screen.findByRole("radio", {name:"High"}));
    expect(screen.getByRole("radio", {name:"High"})).toHaveAttribute("aria-checked","true");
    const editor = screen.getByRole("textbox", {name:"Message the research assistant"});
    fireEvent.change(editor,{target:{value:"Check this quotation"}});
    const toggle = () => fireEvent.keyDown(window,{altKey:true,code:"KeyJ",key:"j"});
    expect(summary.closest("details")).toHaveAttribute("open");
    toggle();
    expect(editor).not.toBeVisible();
    toggle();
    expect(editor).toBeVisible();
    expect(editor).toHaveValue("Check this quotation");
    expect(summary.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(summary);
    expect(await screen.findByRole("radio", {name:"High"})).toHaveAttribute("aria-checked","true");
    expect(aiGateway.bindRole).not.toHaveBeenCalled();
  });
  it("keeps sources by the answer and opens recorded tool steps only on request in the workspace", async () => {
    const saved = conversation();
    saved.messages[0]!.runId = "run-1";
    const answer = { ...saved.messages[0]!, id: "answer-1", role: "assistant" as const, content: "Research result", hasExternalSearch:true as const };
    saved.messages.push(answer);
    const completed = { ...snapshot("completed", "Research result"), verifiedReaderPage: { resourceId: "resource-1", sourceId: "source-1", physicalPage: 3 } };
    completed.run.lastEventSequence = 1;
    completed.events = [{ contractVersion: 1, runId: "run-1", turnId: "turn-1", clientSessionId: "tab",
      workspaceRevision: 1, leaseEpoch: 1, sequence: 1, type: "tool_state",
      payload: { toolCallId: "search-1", toolName: "search_indexed_passages", state: "completed" } }];
    const session = sessionApi({ externalSearch: vi.fn(), createConversation: vi.fn(async () => saved), getConversation: vi.fn(async () => saved),
      runSnapshot: vi.fn(async () => completed) });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock(false);
    const activity = await screen.findByText("Activity log (1)");
    expect(activity.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(activity);
    expect(screen.getByText("Find pages containing keywords · Completed")).toBeVisible();
    const editor = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(editor, { target: { value: "Follow up" } });
    fireEvent.click(screen.getByRole("button", { name: "Expand workspace" }));
    expect(await screen.findByRole("navigation", { name: "Conversations" })).toBeVisible();
    expect(screen.queryByRole("complementary", { name: "Task details" })).toBeNull();
    const toggle=screen.getByRole("button", { name: "Task details" });
    expect(toggle).toHaveAttribute("aria-expanded","false");
    const sources = screen.getByRole("button", { name: "Sources from this search" });
    expect(sources).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Open verified PDF page 3" })).toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded","true");
    expect(screen.getByRole("button", { name: "Sources from this search" })).toBe(sources);
    expect(session.externalSearch).not.toHaveBeenCalled();
    const details = screen.getByRole("complementary", { name: "Task details" });
    const steps = screen.getByText("Execution steps (1)");
    expect(steps.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(steps);
    expect(details).toHaveTextContent("Find pages containing keywords · Completed");
    expect(screen.queryByText("Activity log (1)")).toBeNull();
    expect(screen.getByRole("log")).toHaveTextContent("Research result");
    fireEvent.click(screen.getByRole("button", { name: "Task details" }));
    expect(screen.queryByRole("complementary", { name: "Task details" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dock panel" }));
    expect(screen.getByText("Activity log (1)")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message the research assistant" })).toBe(editor);
    expect(editor).toHaveValue("Follow up");
    expect(session.createConversation).toHaveBeenCalledOnce();
    expect(session.startTurn).not.toHaveBeenCalled();
  });
  it("switches away from an open task and follows its existing run again", async () => {
    const active = conversation();
    active.messages[0]!.runId = "run-1";
    const deepRun = snapshot("running", "");
    deepRun.run.assistantMode = "deep";
    const other = { ...conversation(), conversationId: "conversation-2",
      messages: [{ ...conversation().messages[0]!, content: "Other question" }] };
    const session = sessionApi({
      createConversation: vi.fn(async () => active),
      getConversation: vi.fn(async id => id === active.conversationId ? active : other),
      runSnapshot: vi.fn(async () => deepRun),
      listConversations: vi.fn(async () => ({ conversations: [active, other].map(row => ({
        conversationId: row.conversationId, revision: row.revision, preview: row.messages[0]!.content,
        messageCount: 1, updatedAt: "2026-12-01T00:00:00Z", activeStatus: row === active ? "running" as const : null,
      })) })),
    });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock(false);
    fireEvent.click(screen.getByRole("button", { name: "Expand workspace" }));
    expect(await screen.findByRole("heading", { name: "Open tasks" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Recent conversations" })).toBeVisible();
    const mode = screen.getByRole("combobox", { name: "Assistant mode" });
    await waitFor(() => expect(mode).toHaveValue("deep"));
    expect(mode).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Other question/u }));
    await waitFor(() => expect(screen.getByRole("log")).toHaveTextContent("Other question"));
    expect(mode).toHaveValue("auto");
    expect(mode).toBeEnabled();
    fireEvent.change(mode, { target: { value: "chat" } });
    fireEvent.click(screen.getByRole("button", { name: /EARLIER QUESTION.*Running/u }));
    await waitFor(() => expect(screen.getByRole("log")).toHaveTextContent("EARLIER QUESTION"));
    await waitFor(() => expect(mode).toHaveValue("deep"));
    expect(mode).toBeDisabled();
    expect(screen.getByRole("button", { name: "New conversation" })).toBeEnabled();
    expect(session.getConversation).toHaveBeenLastCalledWith("conversation-1", expect.any(AbortSignal));
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(session.cancelRun).not.toHaveBeenCalled();
    expect(session.resumeRun).not.toHaveBeenCalled();
  });
  it("rechecks a historical shared task when opened and clears the last status when access closes",async()=>{
    const historical=conversation(3);
    historical.messages.push({id:"task-answer",turnId:"task-turn",role:"assistant",state:"complete",content:"Shared task checked.",
      referencedObjectIds:[],runId:"task-run",hasSharedTask:true});
    const resolve=vi.fn().mockResolvedValueOnce({status:"claimed",revision:2}).mockRejectedValue(new Error("not_found"));
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical),resolveSharedTask:resolve}));
    render(tree(api,reader()));await openDock(false);
    const summary=await screen.findByText("Recheck task status");
    fireEvent.click(summary);await screen.findByText("Task status · In progress · v2");
    fireEvent(window,new Event("focus"));await screen.findByText("Cannot currently verify the selected task.");
    expect(screen.queryByText("Task status · In progress · v2")).toBeNull();expect(resolve.mock.calls.every(call=>call[0]==="task-run")).toBe(true);
  });
  it("offers review export only while the verified shared edition is active and saved",async()=>{
    vi.stubGlobal("__AC_DESKTOP__", {saveManuscriptDocx:vi.fn()});
    const shared={id:"shared-1",revision:3,shared:true,sharedId:"group"};
    const messages=conversation(4);
    messages.messages.push({id:"read",turnId:"turn-1",role:"assistant",state:"complete",content:"Reviewed",
      referencedObjectIds:[],runId:"read-1",readWord:shared});
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>messages)}));
    const saveReviewCopy=vi.fn();
    const word={editionId:shared.id,revision:3,sharedId:"group"};
    const context={module:"research",word,saveReviewCopy};
    const view=render(tree(api,context));
    await openDock(false);
    const label=await screen.findByText(/Export current manuscript/);
    expect(saveReviewCopy).not.toHaveBeenCalled();
    fireEvent.click(label);
    expect(screen.getByText(/copy includes the latest discussion/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"Export Word review copy"}));
    expect(saveReviewCopy).toHaveBeenCalledOnce();
    for (const update of [{wordPending:true},{word:{...word,revision:4}},{word:{...word,sharedId:"other"}},
      {word:{...word,editionId:"other"}},{word:{revision:3},manuscriptId:shared.id}]) {
      view.rerender(tree(api,{...context,...update}));
      await waitFor(()=>expect(screen.queryByText(/Export current manuscript/)).toBeNull());
    }
  });
  it("previews only the latest committed change on the open saved draft and cancels on edits",async()=>{
    const historical=conversation(3);
    historical.messages.push({id:"edited",turnId:"approved",role:"assistant",state:"complete",content:"Updated.",
      referencedObjectIds:[],runId:"approved-run",manuscriptResults:[{manuscriptId:"m",title:"History",revision:6}]});
    const compare=vi.fn(async()=>({fromRevision:5,toRevision:6,diffs:[
      {blockId:"hidden-id",status:"modified",beforeText:"Earlier",afterText:"Later[脚注 fn-secret: Note]"}],
      nonTextChanges:{review:true,blocks:1,order:false,pageSettings:false}}));
    const restoreWordChange=vi.fn();
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical)}),{
      manuscripts:{} as NonNullable<AcademicCloudApi["manuscripts"]>,
      v1Workstation:{diffManuscriptRevisions:compare} as unknown as NonNullable<AcademicCloudApi["v1Workstation"]>,
    });
    const ctx={module:"research",manuscriptId:"m",word:{revision:6},restoreWordChange};
    const view=render(tree(api,ctx));
    await openDock(false);
    const undo=()=>screen.findByRole("button",{name:"Review and undo this change"});
    const confirm=()=>screen.findByRole("button",{name:"Confirm restore"});
    fireEvent.click(await undo());
    await confirm();
    expect(compare).toHaveBeenCalledWith("m",5,6);
    expect(screen.getByRole("group",{name:"Review manuscript changes"})).toHaveFocus();
    expect(screen.getByText(/Earlier/)).toBeVisible();
    expect(screen.getByText(/Formatting or structure/)).toBeVisible();
    expect(screen.queryByText(/fn-secret/)).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
    expect(await undo()).toHaveFocus();
    fireEvent.click(await undo());
    await confirm();
    for(const update of [{wordPending:true},{manuscriptId:"other"},{word:{revision:7}},{word:{revision:6,editionId:"shared"}}]){
      view.rerender(tree(api,{...ctx,...update}));
      await waitFor(()=>expect(screen.queryByText(/Confirm restore|Review and undo/)).toBeNull());
    }
    expect(restoreWordChange).not.toHaveBeenCalled();
    view.rerender(tree(api,ctx));
    fireEvent.click(await undo());
    fireEvent.click(await confirm());
    expect(restoreWordChange).toHaveBeenCalledExactlyOnceWith("m",6);
  });
  it("offers only the committed manuscript result, even if the final reply failed", async () => {
    vi.stubGlobal("__AC_DESKTOP__", { saveManuscriptDocx: vi.fn(), saveManuscriptPdf: vi.fn() });
    const historical = conversation(3);
    historical.messages.push(
      { id:"unverified", turnId:"earlier", role:"assistant", state:"complete", content:"I exported the manuscript.",
        referencedObjectIds:[], runId:"earlier-run" },
      { id:"edited", turnId:"approved", role:"assistant", state:"failed", content:"",
        referencedObjectIds:[], runId:"approved-run", manuscriptResults:[{ manuscriptId:"internal-id", title:"History", revision:6 }] });
    const getManuscript = vi.fn().mockResolvedValue({ id:"internal-id", revision:7, archivedAt:null });
    const { api } = fixture(sessionApi({ createConversation:vi.fn(async () => historical) }), {
      manuscripts: { getManuscript } as unknown as NonNullable<AcademicCloudApi["manuscripts"]>,
    });
    render(tree(api,reader()));
    await openDock(false);
    const save = await screen.findByRole("button", { name:"Export .docx" });
    expect(save.closest("article")).toHaveTextContent("History · Revision 6");
    expect(screen.getByRole("button", { name:"Save PDF" })).toBeEnabled();
    expect(screen.queryByText(/internal-id/u)).toBeNull();
    expect(getManuscript).not.toHaveBeenCalled();
    fireEvent.click(save);
    await screen.findByText(/manuscript has changed/u);
    expect(getManuscript).toHaveBeenCalledExactlyOnceWith("internal-id", expect.any(AbortSignal));
    expect(window.__AC_DESKTOP__?.saveManuscriptDocx).not.toHaveBeenCalled();
  });
  it("reopens a catalogue request in the original Library without asking for a batch identifier",async()=>{
    const historical=conversation(3);
    const batch={libraryId:"original-library",batchId:"c".repeat(64)};
    historical.messages.push({id:"catalogue-answer",turnId:"catalogue-turn",role:"assistant",state:"complete",content:"I started cataloguing.",
      referencedObjectIds:[],runId:"catalogue-run",cataloguingBatches:[batch]});
    const lookup=vi.fn().mockResolvedValue({...batch,state:"submitted",scanned:2,queued:2,retried:0,
      progress:{queued:0,running:0,succeeded:1,failed:1,stopped:0,detached:0,
        outcomes:{suggestions:0,autoApplied:0,noBibliography:1,unverified:0}}});
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical)}),{libraryCataloguingStatus:lookup});
    render(tree(api,reader()));await openDock(false);
    const progress = await screen.findByText("View background cataloguing");
    expect(lookup).not.toHaveBeenCalled();
    fireEvent.click(progress);
    await screen.findByText("Checked 2 · No AI record generated for 1 · 1 failed");
    expect(lookup).toHaveBeenCalledExactlyOnceWith(batch.libraryId,batch.batchId,expect.any(AbortSignal));
    expect(screen.queryByText(batch.batchId,{exact:false})).toBeNull();
  });
  it("rechecks the original OCR batch and keeps failed, unavailable and empty books separate", async () => {
    const historical = conversation(3);
    const batch = {libraryId:"original-library", batchId:"a".repeat(64)};
    historical.messages.push({id:"ocr-answer",turnId:"ocr-turn",role:"assistant",state:"complete",content:"Processing PDFs.",
      referencedObjectIds:[],runId:"ocr-run",ocrBatches:[batch]});
    const lookup = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({...batch,total:7,
      automaticRetry:{count:1,earliestAt:"2020-12-01T10:00:00Z"},
      counts:{queued:2,running:1,ready:1,failed:1,no_text:1,unavailable:1}});
    const {api} = fixture(sessionApi({createConversation:vi.fn(async()=>historical)}),{libraryOcrStatus:lookup});
    render(tree(api,reader()));
    await openDock(false);
    fireEvent.click(await screen.findByRole("button",{name:"Refresh progress"}));
    await screen.findByText("OCR · 7 PDFs · 1 queued · 1 awaiting automatic retry · 1 in progress · 1 searchable · 1 with no text · 1 failed · 1 unavailable");
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenLastCalledWith(batch.libraryId,batch.batchId,expect.any(AbortSignal));
    expect(screen.queryByText(batch.batchId,{exact:false})).toBeNull();
  });
  it("rechecks page-bound AI translation history and undo after reopening a conversation", async () => {
    const historical = conversation(3);
    historical.messages.push({ id:"old-answer", turnId:"old-turn", role:"assistant", state:"complete", content:"Saved.",
      referencedObjectIds:[], runId:"old-run", hasReadPages:true });
    const locator = { resourceId:"resource-1", sourceId:"source-1", physicalPage:4 };
    const readPages = vi.fn().mockResolvedValue({ pages:[{ ...locator, title:"Paper" }], nextOffset:null, previousOffset:null });
    const resolveCitation = vi.fn().mockResolvedValue(locator);
    const saved = { id:"translation-1", fileId:"resource-1", sourceId:"source-1", physicalPage:4, sourceText:"A river", translatedText:"一条河" };
    const entry = { id:"change-1", entityId:saved.id, actorKind:"agent", entityType:"translation", actionKind:"create",
      createdAt:"2026-12-13T01:00:00.000Z", reversible:true, after:saved };
    let undoneAt: string | null = null;
    const listChangeHistory = vi.fn(async () => ({entries:[{ ...entry, undoneAt },
      { ...entry, id:"wrong-source", after:{ ...saved, sourceId:"prior", translatedText:"Old edition" } },
      { ...entry, id:"wrong-page", after:{ ...saved, physicalPage:2, translatedText:"Other page" } },
      { ...entry, id:"human", actorKind:"human", after:{ ...saved, translatedText:"Manual translation" } }]}));
    const undoChange = vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementation(async () => { undoneAt = "2026-12-13T01:05:00Z"; });
    const go = vi.fn();
    const {api} = fixture(sessionApi({ createConversation:vi.fn(async () => historical), getConversation:vi.fn(async () => historical), readPages, resolveCitation }), {
      v1Workstation:{ listChangeHistory, undoChange } as unknown as NonNullable<AcademicCloudApi["v1Workstation"]>,
    });
    const open = async () => {
      const view = render(tree(api, reader({page:5, goToPage:go})));
      await openDock(false);
      fireEvent.click(await screen.findByText("PDF pages read in this answer"));
      fireEvent.click(await screen.findByText("AI translation history on page 4"));
      await screen.findByText("一条河");
      return view;
    };
    const view = await open();
    expect(listChangeHistory).toHaveBeenCalledWith(200, "translation", locator);
    expect(screen.getByText("A river")).toBeVisible();
    expect(screen.queryByText(/Old edition|Other page|Manual translation/u)).toBeNull();
    fireEvent.click(screen.getByText("Paper · PDF p. 4"));
    await waitFor(() => expect(go).toHaveBeenCalledWith(4));
    fireEvent.click(screen.getByText("Undo saving this translation"));
    await screen.findByText(/Undo was not confirmed/u);
    fireEvent.click(await screen.findByText("Undo saving this translation"));
    await screen.findByText(/· Undone/u);
    expect(undoChange.mock.calls).toEqual([["change-1"], ["change-1"]]);
    view.unmount();
    await open();
    expect(screen.getByText(/· Undone/u)).toBeVisible();
    expect(screen.queryByText("Undo saving this translation")).toBeNull();
  });

  it("routes a verified page from edition details to the reader and ignores a late result after switching editions", async () => {
    const historical=conversation(3);
    historical.messages.push({id:"answer",turnId:"previous",role:"assistant",state:"complete",content:"See page 4.",
      referencedObjectIds:[],runId:"previous-run",hasReadPages:true});
    const locator={resourceId:"resource-1",sourceId:"source-1",physicalPage:4};
    const pending=Promise.withResolvers<typeof locator>();
    const resolveCitation=vi.fn().mockResolvedValueOnce(locator).mockReturnValueOnce(pending.promise).mockRejectedValue(new Error("revoked"));
    const readPages=vi.fn().mockResolvedValue({pages:[{...locator,title:"Source"}],nextOffset:null,previousOffset:null});
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical),readPages,resolveCitation}));
    const openSource=vi.fn(), goToPage=vi.fn();
    const view=render(tree(api,{module:"library",resourceId:"resource-1",sourceId:"source-1",libraryId:"library-1",openSource}));
    await openDock(false);
    fireEvent.click(await screen.findByRole("button",{name:"PDF pages read in this answer"}));
    const original=await screen.findByRole("button",{name:"Source · PDF p. 4"});
    await act(async()=>{ fireEvent.click(original); });
    expect(openSource.mock.calls).toEqual([["resource-1","source-1",4]]);
    fireEvent.click(original);
    expect(resolveCitation).toHaveBeenCalledTimes(2);
    view.rerender(tree(api,reader({page:2,sourceId:"source-2",goToPage,openSource})));
    await act(async()=>{pending.resolve(locator);});
    expect(goToPage).not.toHaveBeenCalled();
    expect(openSource).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole("button",{name:"Source · PDF p. 4"}));
    await screen.findByText(/This citation could not be verified/u);
    expect(goToPage).not.toHaveBeenCalled();
    expect(openSource).toHaveBeenCalledTimes(1);
  });

  it("keeps missing investigation reports visible outside historical answers and collapsed traces", async () => {
    const historical=conversation(3);
    historical.messages.push({id:"answer",turnId:"previous",role:"assistant",state:"complete",
      content:"East quay only.",incompleteChecks:{missing:1,total:2},
      referencedObjectIds:[],runId:"previous-run",hasToolActivity:true});
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical)}));
    render(tree(api,reader({page:5})));
    await openDock(false);
    const note=await screen.findByText("Source checks without a report this turn: 1 of 2.");
    expect(note.closest("details, .agent-dock-body")).toBeNull();
    expect(note.closest("article")).toHaveTextContent("East quay only.");
  });

  it("shows an order warning outside a historical answer and revalidates the link only on click", async () => {
    const historical=conversation(3);
    historical.messages.push({id:"answer",turnId:"previous",role:"assistant",state:"complete",
      content:"Original quotation [PDF p. 4](ac://page/resource-1/source-1/4)",reversedQuotePage:4,
      referencedObjectIds:[],runId:"previous-run",hasReadPages:true});
    const locator={resourceId:"resource-1",sourceId:"source-1",physicalPage:4};
    const resolveCitation=vi.fn().mockResolvedValue(locator), go=vi.fn();
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical),resolveCitation}));
    render(tree(api,reader({page:5,goToPage:go})));
    await openDock(false);
    const notice=await screen.findByText(/page 4 appear in reverse order/u);
    expect(notice.closest(".ga-markdown")).toBeNull();
    expect(resolveCitation).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button",{name:"PDF p. 4"}));
    await waitFor(()=>expect(go).toHaveBeenCalledWith(4));
  });

  it("names same-page links across batches using only the exact approved edition and checks again on click", async () => {
    const historical = conversation(3);
    historical.messages.push({id:"answer",turnId:"old-turn",role:"assistant",state:"complete",
      content:"[PDF p. 1](ac://page/resource-1/source-1/1) [PDF p. 1](ac://page/resource-2/source-2/1) [PDF p. 1](ac://page/resource-1/retired/1)",
      referencedObjectIds:[],runId:"old-run",hasReadPages:true});
    const first = {resourceId:"resource-1",sourceId:"source-1",physicalPage:1};
    const second = {resourceId:"resource-2",sourceId:"source-2",physicalPage:1};
    const readPages = vi.fn().mockResolvedValueOnce({pages:[{...first,title:"P15-1017.pdf"}],nextOffset:8,previousOffset:null})
      .mockResolvedValueOnce({pages:[{...second,title:"P15-1022.pdf"},{...first,sourceId:"retired",physicalPage:2,title:"Wrong page"}],nextOffset:null,previousOffset:0});
    const resolveCitation = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockRejectedValue(new Error("revoked"));
    const {api} = fixture(sessionApi({createConversation:vi.fn(async()=>historical),readPages,resolveCitation}));
    const goToPage = vi.fn(), openSource = vi.fn();
    render(tree(api,reader({goToPage,openSource})));
    await openDock(false);
    const a = await screen.findByRole("button",{name:"P15-1017.pdf · PDF p. 1"});
    expect(readPages.mock.calls.map(([id,offset]) => [id,offset])).toEqual([["old-run",0],["old-run",8]]);
    expect(resolveCitation).not.toHaveBeenCalled();
    expect(screen.queryByText("Wrong page")).toBeNull();
    fireEvent.click(a);
    await waitFor(()=>expect(goToPage).toHaveBeenCalledWith(1));
    fireEvent.click(screen.getByRole("button",{name:"P15-1022.pdf · PDF p. 1"}));
    await waitFor(()=>expect(openSource).toHaveBeenCalledWith("resource-2","source-2",1));
    fireEvent.click(screen.getByRole("button",{name:"PDF p. 1"}));
    await screen.findByText(/This citation could not be verified/u);
    expect(openSource).toHaveBeenCalledTimes(1);
    expect(goToPage).toHaveBeenCalledTimes(1);
  });

  it("opens verified pages even when the answer only contains plain-text citations", async () => {
    const historical=conversation(3);
    historical.messages.push({id:"old-answer",turnId:"old-turn",role:"assistant",state:"complete",content:"See the PDF on p. 4.",
      referencedObjectIds:[],runId:"old-run",hasReadPages:true});
    const locator={resourceId:"resource-1",sourceId:"source-1",physicalPage:4};
    const readPages=vi.fn().mockResolvedValueOnce({pages:[{...locator,title:"Dunhuang manuscript"}],nextOffset:null,previousOffset:null})
      .mockResolvedValue({pages:[],nextOffset:null,previousOffset:null});
    const resolveCitation=vi.fn().mockResolvedValueOnce(locator).mockRejectedValue(new Error("not_found"));
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical),readPages,resolveCitation})),go=vi.fn();
    render(tree(api,reader({page:5,goToPage:go})));
    await openDock(false);
    const list=await screen.findByRole("button",{name:"PDF pages read in this answer"});
    expect(readPages).not.toHaveBeenCalled();
    fireEvent.click(list);
    const original=await screen.findByRole("button",{name:"Dunhuang manuscript · PDF p. 4"});
    fireEvent.click(original);
    await waitFor(()=>expect(go).toHaveBeenCalledWith(4));
    fireEvent.click(original);
    await screen.findByText(/This citation could not be verified/u);
    expect(go).toHaveBeenCalledTimes(1);
    fireEvent.click(list);
    fireEvent.click(list);
    await screen.findByText("These pages could not be verified.");
    expect(screen.queryByRole("button",{name:"Dunhuang manuscript · PDF p. 4"})).toBeNull();
  });

  it("separates identically titled editions and keeps a rechecked boundary page for comparison only", async () => {
    const page = (sourceId: string, physicalPage: number) => ({resourceId:"paper",sourceId,physicalPage,title:"Proceedings"});
    const previous = page("second",2), next = page("second",3);
    const load = vi.fn().mockResolvedValueOnce({pages:[page("first",1),page("second",1),previous],previousOffset:null,nextOffset:8})
      .mockResolvedValueOnce({pages:[next],precedingPage:previous,previousOffset:0,nextOffset:null});
    const openPage = vi.fn(), citePage = vi.fn();
    render(<LanguageProvider><AgentReadPages runId="compare" load={load} openPage={openPage} citePage={citePage}/></LanguageProvider>);
    fireEvent.click(await screen.findByRole("button",{name:"Proceedings · Source 1 · PDF p. 1"}));
    expect(openPage).toHaveBeenCalledWith("compare","paper","first",1);
    fireEvent.click(screen.getByRole("button",{name:"Proceedings · Source 2 · PDF p. 1"}));
    expect(openPage).toHaveBeenCalledWith("compare","paper","second",1);
    fireEvent.click(screen.getByRole("button",{name:"Next pages"}));
    fireEvent.click(await screen.findByRole("button",{name:"Compare page 2 from the previous group"}));
    expect(openPage).toHaveBeenLastCalledWith("compare","paper","second",2);
    expect(citePage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"Insert as footnote"}));
    expect(citePage).toHaveBeenCalledWith(next,false);
    expect(load.mock.calls.map(([,offset]) => offset)).toEqual([0,8]);
  });

  it("reopens the original page of an older named discussion only on fresh authorization",async()=>{
    const historical=conversation(3);
    historical.messages.push({id:"old-answer",turnId:"old-turn",role:"assistant",state:"complete",content:"PDF · p. 4",
      referencedObjectIds:[],runId:"old-discussion",hasDiscussionPage:true});
    const resolve=vi.fn().mockResolvedValueOnce({resourceId:"resource-1",sourceId:"source-1",physicalPage:4}).mockRejectedValueOnce(new Error("not_found"));
    const {api}=fixture(sessionApi({createConversation:vi.fn(async()=>historical),resolveDiscussion:resolve})),go=vi.fn();
    render(tree(api,reader({page:5,goToPage:go})));
    await openDock(false);
    const button=await screen.findByRole("button",{name:"Verify and reopen the annotation page"});
    fireEvent.click(button);await waitFor(()=>expect(go).toHaveBeenCalledWith(4));
    fireEvent.click(button);
    await screen.findByText("The annotation’s original page could not be verified.");
    expect(go).toHaveBeenCalledTimes(1);expect(resolve.mock.calls.map(c=>c[0])).toEqual(["old-discussion","old-discussion"]);
  });

  it("opens a later history page, preserves draft on failure, and restores the successful choice on reload", async () => {
    const later = { ...conversation(), conversationId: "conversation-2",
      messages: [{ ...conversation().messages[0]!, content: "SAVED RESEARCH QUESTION" }] };
    const session = sessionApi({
      listConversations: vi.fn(async cursor => ({ nextCursor: cursor ? null : "older", conversations: [{
        conversationId: cursor ? later.conversationId : "conversation-1", revision: 1, preview: cursor ? "Earlier reading" : "Current reading",
        messageCount: 1, updatedAt: "2026-11-22T00:00:00Z" }] })),
      getConversation: vi.fn().mockRejectedValueOnce(new ApiError(404, "not_found_or_forbidden")).mockResolvedValue(later),
    });
    const { api } = fixture(session);
    const view = render(tree(api, { module: "library" }));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Keep this draft" } });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByText("Earlier reading");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(session.listConversations).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    await screen.findByText("Current reading");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(session.listConversations).toHaveBeenCalledTimes(4);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Earlier reading");
    vi.useRealTimers();
    expect(screen.queryByText("Current reading")).toBeNull();
    expect(session.listConversations).toHaveBeenLastCalledWith("older", expect.any(AbortSignal));
    expect(session.getConversation).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: /Earlier reading/u }));
    expect(await screen.findByText("The conversation could not be changed. Try again.")).toBeVisible();
    expect(restoreAgentPointer(localStorage, "member-one").conversationId).toBe("conversation-1");
    expect(session.createConversation).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: /Earlier reading/u }));
    expect(await screen.findByRole("log")).toHaveTextContent("SAVED RESEARCH QUESTION");
    expect(screen.getByRole("textbox", { name: "Message the research assistant" })).toHaveValue("Keep this draft");
    view.unmount();
    render(tree(api, { module: "library" }));
    await openDock(false);
    expect(await screen.findByRole("log")).toHaveTextContent("SAVED RESEARCH QUESTION");
    expect(session.startTurn).not.toHaveBeenCalled();
  });

  it("does not send a question still waiting for the reader locator into a new conversation", async () => {
    const pending = Promise.withResolvers<typeof locator>();
    const next = { ...conversation(), conversationId: "conversation-2", messages: [] };
    const session = sessionApi({ createConversation: vi.fn().mockResolvedValueOnce(conversation()).mockResolvedValueOnce(next) });
    const { api } = fixture(session, { agentContext: { source: vi.fn(() => pending.promise) } });
    render(tree(api, reader()));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Old question" } });
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    fireEvent.click(screen.getByRole("button", { name: /^New conversation$/u }));
    await screen.findByText("This conversation has no messages yet.");
    expect(screen.getByRole("textbox", { name: "Message the research assistant" })).toHaveValue("Old question");
    await act(async () => { pending.resolve(locator); await new Promise(resolve => setTimeout(resolve, 150)); });
    expect(session.startTurn).not.toHaveBeenCalled();
  });

  it("cancels a retained OCR send waiting on the locator and binds a later explicit send to the shown provider", async () => {
    const pending = Promise.withResolvers<typeof locator>();
    const session = sessionApi();
    const { api } = fixture(session, { agentContext: { source: vi.fn(() => pending.promise) } });
    function OpenFromOcr() {
      const assistant = useAssistantBroker()!;
      return <button type="button" onClick={() => assistant.ask({ message: "", scope: "page", send: false,
        retainedDesktopOcr: { id: "retained-record", resourceId: "resource-1", sourceId: "source-1", physicalPage: 3 },
      })}>Use the retained OCR</button>;
    }
    render(<LanguageProvider><ThemeProvider><GlobalAssistantProvider accountId="member-one" api={api}>
      <Publisher value={reader()} /><OpenFromOcr />
    </GlobalAssistantProvider></ThemeProvider></LanguageProvider>);
    await openDock();
    const handoff = screen.getByRole("button", { name: "Use the retained OCR" });
    fireEvent.click(handoff);
    expect(await screen.findByText(/shares this page's private OCR text with https:\/\/synthetic.example/u)).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Read the OCR" } });
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    expect(session.startTurn).not.toHaveBeenCalled();
    fireEvent.click(send);
    fireEvent.click(screen.getByRole("button", { name: "Remove private OCR" }));
    await act(async () => { pending.resolve(locator); await new Promise(resolve => setTimeout(resolve, 150)); });
    expect(session.startTurn).not.toHaveBeenCalled();

    fireEvent.click(handoff);
    await screen.findByRole("button", { name: "Remove private OCR" });
    fireEvent.click(send);
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledOnce());
    expect(session.startTurn).toHaveBeenCalledWith("conversation-1", expect.objectContaining({
      scope: { kind: "reader_page" }, retainedDesktopOcr: { id: "retained-record", profileRevision: 3 }, profileId: "profile-1",
    }), expect.any(AbortSignal));
  });

  it("keeps raw punctuation visible for review and only offers a corrected page to the assistant", async () => {
    const raw = { state: "ready", physicalPage: 3, text: "...", language: "und", engineVersion: "test", truncated: false } as const;
    const panel = (page: DesktopPageOcr) => <DesktopPageOcrPanel askOnce handle="local" physicalPage={3} read={async () => page} zh={false} onAsk={vi.fn()} />;
    const view = render(panel(raw));
    expect(await screen.findByText(/No searchable text was recognized/)).toBeVisible();
    expect(screen.getByText("...")).toBeVisible();
    expect(screen.queryByRole("button", {name:"Ask once with this text"})).toBeNull();
    view.rerender(panel({...raw, correctedText:"校訂", revision:2}));
    expect(await screen.findByRole("button", {name:"Ask once with my correction"})).toBeVisible();
  });

  it("sends device OCR once with consent, bounds the text and removes the answer when the source page changes", async () => {
    const session = sessionApi(), answer = "Temporary machine transcription";
    const ocr: DesktopPageOcr = { state: "ready", physicalPage: 3, text: "𠮷".repeat(3001), language: "zh-CN", engineVersion: "test", truncated: false };
    const read = vi.fn(async (): Promise<DesktopPageOcr> => ocr);
    vi.stubGlobal("__AC_DESKTOP__", { compute: { readPageOcr: read } });
    const { api, aiGateway } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    aiGateway.settings.mockResolvedValue({ ...settings, profiles: settings.profiles.map(value => ({ ...value, protocol: "openai_compatible" })) });
    vi.mocked(session.startTurn).mockResolvedValue({ conversation: conversation(2), run: { ...run("running"), transient: true }, dropped: null });
    vi.mocked(session.runSnapshot).mockResolvedValue({ ...snapshot("completed", answer), run: { ...run("completed"), transient: true },
      temporaryUntil: new Date(Date.now() + 60_000).toISOString(),
      verifiedReaderPage: { resourceId: "resource-1", sourceId: "source-1", physicalPage: 3 } });
    function Source({ physicalPage }: { physicalPage: number }) {
      const assistant = useAssistantBroker()!;
      usePublishAssistantContext(reader({ page: physicalPage, deviceOcrHandle: "local-handle" }), 10);
      return <DesktopPageOcrPanel askOnce key={physicalPage} handle="local-handle" physicalPage={physicalPage} read={read} zh={false}
        onAsk={() => assistant.ask({ message: "", scope: "page", send: false,
          devicePageOcr: { handle: "local-handle", resourceId: "resource-1", sourceId: "source-1", physicalPage } })} />;
    }
    const viewAt = (page: number) => <LanguageProvider><ThemeProvider><GlobalAssistantProvider accountId="member-one" api={api}>
      <Source physicalPage={page} />
    </GlobalAssistantProvider></ThemeProvider></LanguageProvider>;
    const view = render(viewAt(3));
    const handoff = await screen.findByRole("button", { name: "Ask once with this text" });
    await act(async () => { fireEvent.click(handoff); await import("./global-assistant.tsx"); });
    const input = await screen.findByRole("textbox", { name: "Message the research assistant" });
    await screen.findByText(/Sending allows https:\/\/synthetic.example/u);
    fireEvent.change(input, { target: { value: "TEMPORARY PRIVATE QUESTION" } });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
    expect(JSON.stringify(sessionStorage)).not.toContain("TEMPORARY PRIVATE QUESTION");
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    read.mockResolvedValueOnce({...ocr, text:"..."});
    fireEvent.click(send);
    expect(await screen.findByText("This page has no recognized text to send.")).toBeVisible();
    expect(session.startTurn).not.toHaveBeenCalled();
    const delayedRead = Promise.withResolvers<DesktopPageOcr>();
    read.mockImplementationOnce(() => delayedRead.promise);
    fireEvent.click(send);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("button", { name: "Remove on-device OCR" }));
    await act(async () => delayedRead.resolve(ocr));
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(input).toHaveValue("");
    fireEvent.click(handoff);
    fireEvent.change(input, { target: { value: "TEMPORARY PRIVATE QUESTION" } });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    expect(await screen.findByText(answer)).toBeVisible();
    expect(session.startTurn).toHaveBeenCalledOnce();
    expect(session.startTurn).toHaveBeenCalledWith("conversation-1", expect.objectContaining({
      scope: { kind: "reader_page" }, profileId: "profile-1", message: "TEMPORARY PRIVATE QUESTION",
      devicePageOcr: { sourceId: "source-1", physicalPage: 3, profileRevision: 3, text: "𠮷".repeat(3000), truncated: true },
    }), expect.any(AbortSignal));
    expect(session.runSnapshot).toHaveBeenCalledWith("run-1", 0, expect.any(AbortSignal), true);
    view.rerender(viewAt(4));
    await waitFor(() => expect(screen.queryByText(answer)).toBeNull());
    expect(screen.queryByRole("button", { name: "Open verified PDF page 3" })).toBeNull();
    view.rerender(viewAt(3));
    expect(screen.queryByText(answer)).toBeNull();
  });

  it("shows the conversation Core recorded, not a local transcript", async () => {
    const session = sessionApi();
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    expect(await screen.findByRole("log")).toHaveTextContent("EARLIER QUESTION");
    // No stored pointer in this browser, so Core issued a conversation and the dock shows exactly that one.
    expect(session.createConversation).toHaveBeenCalledTimes(1);
    expect(session.getConversation).not.toHaveBeenCalled();
  });

  it("reopens the same conversation after a network error and does not start a turn", async () => {
    localStorage.setItem("academiccloud.agent-session.member-one", JSON.stringify({ conversationId: "conversation-1" }));
    const getConversation = vi.fn().mockRejectedValueOnce(new TypeError("Network unavailable")).mockResolvedValueOnce(conversation());
    const session = sessionApi({ getConversation });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    await screen.findByText("Could not open the conversation. Check your connection and try again.");
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(screen.getByRole("log")).toHaveTextContent("EARLIER QUESTION"));
    expect(getConversation).toHaveBeenCalledTimes(2);
    expect(session.createConversation).not.toHaveBeenCalled();
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(screen.queryByText("Could not open the conversation. Check your connection and try again.")).toBeNull();
  });

  it("locks a restored ambiguous submission without replaying a payload from browser storage", async () => {
    sessionStorage.setItem("academiccloud.agent-submission.member-one", JSON.stringify({ conversationId: "conversation-1", requestId: "saved-request" }));
    const session = sessionApi();
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock(false);
    await screen.findByText("We couldn’t confirm whether your message was saved.");
    expect(screen.getByRole("combobox", { name: "Research default model" })).toBeDisabled();
    expect(session.getTurn).toHaveBeenCalledWith("conversation-1", "saved-request", expect.any(AbortSignal));
    expect(session.createConversation).not.toHaveBeenCalled();
    expect(session.startTurn).not.toHaveBeenCalled();
    const input = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(input, { target: { value: "Keep the user's new draft" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Retry original submission" })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(session.startTurn).not.toHaveBeenCalled();
  });

  it.each(["deep","chat"])("keeps an explicit %s mode in a new conversation without carrying scope", async mode => {
    const next = {...conversation(),conversationId:"conversation-2",messages:[]};
    const session = sessionApi({createConversation:vi.fn().mockResolvedValueOnce(conversation()).mockResolvedValueOnce(next)});
    render(tree(fixture(session).api,{module:"library"}));
    await openDock();
    const choice=screen.getByRole("combobox",{name:"Assistant mode"});
    fireEvent.change(choice,{target:{value:mode}});
    fireEvent.change(screen.getByRole("combobox",{name:"Context scope"}),{target:{value:"general"}});
    fireEvent.click(screen.getByRole("button",{name:"New conversation"}));
    await waitFor(()=>expect(restoreAgentPointer(localStorage,"member-one").conversationId).toBe("conversation-2"));
    expect(choice).toHaveValue(mode);
    expect(session.startTurn).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"New question"}});
    const send=screen.getByRole("button",{name:"Send message"});
    await waitFor(()=>expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
    const [id,turn]=vi.mocked(session.startTurn).mock.calls[0]!;
    expect(id).toBe("conversation-2");
    expect(turn.workspace.assistantMode).toBe(mode);
    expect(turn.scope).toEqual({kind:"auto"});
    expect(turn.webEnabled).not.toBe(true);
  });

  it("reopens the conversation selected by New conversation after the dock reloads", async () => {
    const next = { ...conversation(), conversationId: "conversation-2", messages: [] };
    const createConversation = vi.fn().mockResolvedValueOnce(conversation()).mockResolvedValueOnce(next);
    const session = sessionApi({ createConversation, getConversation: vi.fn(async () => next) });
    const { api } = fixture(session);
    const view = render(tree(api, { module: "library" }));
    await openDock();
    expect(await screen.findByRole("log")).toHaveTextContent("EARLIER QUESTION");
    fireEvent.click(screen.getByRole("button", { name: /^New conversation$/u }));
    await screen.findByText("This conversation has no messages yet.");
    expect(restoreAgentPointer(localStorage, "member-one").conversationId).toBe("conversation-2");

    view.unmount();
    render(tree(api, { module: "library" }));
    await openDock();
    await screen.findByText("This conversation has no messages yet.");
    expect(session.getConversation).toHaveBeenCalledWith("conversation-2", expect.any(AbortSignal));
    expect(createConversation).toHaveBeenCalledTimes(2);
  });

  it("sends one turn with the frozen workspace, the scope, the profile and the chosen mode", async () => {
    const session = sessionApi();
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    // The High mode is qualified on this profile revision, so the control offers it as an execution choice.
    fireEvent.click(await screen.findByRole("radio", { name: "High" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Where is the granary entry?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledTimes(1));
    const [conversationId, input] = (session.startTurn as unknown as { mock: { calls: [string, { message: string; workspace: WorkspaceContext; scope: unknown; profileId: string; thinkingMode: string }][] } }).mock.calls[0]!;
    expect(conversationId).toBe("conversation-1");
    expect(input.message).toBe("Where is the granary entry?");
    expect(input.profileId).toBe("profile-1");
    expect(input.thinkingMode).toBe("high");
    expect(input.scope).toEqual({ kind: "auto" });
    expect(input.workspace.navigation.libraryId).toBe("library-1");
    expect(input.workspace.reader).toMatchObject({ physicalPage: 3, selections: [], nativeTextAvailable: true, source: locator.source });
  });

  it("names the open collection, and never shows its id while the name is not known", async () => {
    const { api } = fixture(sessionApi(), { agentContext: { source: vi.fn(async () => locator) } });
    const view = render(tree(api, { module: "research", libraryId: "library-1", collectionId: "collection-1", collectionName: "A collection" }));
    await openDock();
    expect(screen.getByText("A collection")).toBeInTheDocument();
    view.rerender(tree(api, { module: "research", libraryId: "library-1", collectionId: "collection-1" }));
    expect(screen.getByText("Current collection")).toBeInTheDocument();
    expect(screen.queryByText("collection-1")).not.toBeInTheDocument();
  });

  it.each(["auto","library","general"].flatMap(scope=>["library","search"].map(module=>({scope,module}))))(
    "attaches the current $module search only in automatic scope ($scope)", async ({scope,module}) => {
    const session = sessionApi(), { api } = fixture(session);
    const search = module==="library" ? {query:"manuscripts",filters:{year:["1900"]}} : { query:"chronicles",filters:{mode:["exact"],kinds:["manuscript"]} };
    render(tree(api, { module,...(module==="search" && {title:"Manuscript · chronicles"}),libraryId:"library-1",search }));
    await openDock();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: scope } });
    expect(!!screen.queryByText(module==="search" ? /Manuscript · chronicles/u : /Automatic scope · Current Library/u)).toBe(scope==="auto");
    expect(!!screen.queryByText("Current Library only")).toBe(scope==="library");
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Which editions are these?" } });
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledWith("conversation-1", expect.objectContaining({
      workspace: expect.objectContaining({ navigation: expect.objectContaining({ search: scope === "auto" ? search : {query:"",filters:{}} }) }),
    }), expect.any(AbortSignal)));
  });

  it.each([
    { context: reader({ collectionId: "collection-1" }), removeChip: true },
    { context: { module: "research", libraryId: "library-1", projectId: "writing-a", collectionId: "collection-1", collectionName: "A collection" }, removeChip: false },
  ])("sends No document from $context.module with no document hints", async ({ context, removeChip }) => {
    const session = sessionApi();
    const { api, aiGateway } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, context));
    await openDock();
    if (removeChip) fireEvent.click(screen.getByRole("button", { name: "Remove context scope" }));
    else fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "general" } });
    expect(screen.getByRole("combobox", { name: "Context scope" })).toHaveValue("general");
    expect(screen.queryByText(removeChip ? "A register" : "A collection")).not.toBeInTheDocument();
    const question = "Find evidence in the library";
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: question } });
    // A tool-free turn has its own availability check; the composer waits for it.
    await waitFor(() => expect(session.thinkingAvailability).toHaveBeenLastCalledWith("profile-1", expect.any(AbortSignal), true));
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({
      message: question, scope: { kind: "none" }, workspace: expect.objectContaining({ reader: null, tasks: [],
        navigation: { module: context.module, libraryId: null, collectionId: null, projectId: null, search: { query: "", filters: {} } },
      }),
    }), expect.any(AbortSignal)));
    expect(aiGateway.research).not.toHaveBeenCalled();
    expect(aiGateway.askLibrary).not.toHaveBeenCalled();
  });

  it("sends Current page with the verified source version and physical page, even without browser text", async () => {
    const session = sessionApi();
    const { api, aiGateway } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader({ textReady: false, collectionId: "collection-1" })));
    await openDock();
    expect(screen.getByRole("option", { name: "Current page · p.3" })).toBeEnabled();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "page" } });
    const question = "What evidence is in the library?";
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: question } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({
      message: question, scope: { kind: "reader_page" }, workspace: expect.objectContaining({
        reader: { source: locator.source, physicalPage: 3, selections: [], nativeTextAvailable: false, ocrResultId: null },
        navigation: expect.objectContaining({ module: "reader", libraryId: "library-1", collectionId: null }),
      }),
    }), expect.any(AbortSignal)));
    expect(aiGateway.ask).not.toHaveBeenCalled();
    expect(aiGateway.askLibrary).not.toHaveBeenCalled();
  });

  it("carries an active private collection hint for an account-owned Current page", async () => {
    const session = sessionApi();
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => ({ ...locator, libraryId: null })) } });
    render(tree(api, reader({ libraryId: null, collectionId: "private-collection" })));
    await openDock();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "page" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "What does the page say?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({
      scope: { kind: "reader_page" }, workspace: expect.objectContaining({
        navigation: expect.objectContaining({ libraryId: null, collectionId: "private-collection" }),
        reader: expect.objectContaining({ source: locator.source, physicalPage: 3 }),
      }),
    }), expect.any(AbortSignal)));
  });

  it.each(["auto", "page"])("keeps the %s draft when its source has no verified locator", async (scope) => {
    const session = sessionApi();
    const { api, aiGateway } = fixture(session);
    render(tree(api, reader()));
    await openDock();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: scope } });
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "What does the page say?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText("The current page is not verified yet. Try again in a moment.", {}, { timeout: 6_000 })).toBeInTheDocument();
    expect(composer).toHaveValue("What does the page say?");
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(aiGateway.ask).not.toHaveBeenCalled();
  });

  it.each(["auto", "page"])("waits for the visible page to settle in %s scope", async (scope) => {
    const session = sessionApi();
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    const view = render(tree(api, reader()));
    await openDock();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: scope } });
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "What does the page say?" } });
    view.rerender(tree(api, reader({ pageReady: false, textReady: true })));
    expect(screen.getByText("The current page is still opening. Wait for it to load.")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Current page · p.3" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(composer).toHaveValue("What does the page say?");
  });

  it.each(["auto", "page"])("follows the open page in %s scope without another selection", async (choice) => {
    const session = sessionApi();
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    const view = render(tree(api, reader()));
    await openDock();
    const scope = screen.getByRole("combobox", { name: "Context scope" });
    fireEvent.change(scope, { target: { value: choice } });
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "What does the page say?" } });
    view.rerender(tree(api, reader({ page: 7 })));
    expect(scope).toHaveValue(choice);
    expect(composer).toHaveValue("What does the page say?");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({
      scope: { kind: choice === "page" ? "reader_page" : "auto" }, workspace: expect.objectContaining({
        reader: expect.objectContaining({ source: locator.source, physicalPage: 7 }),
      }),
    }), expect.any(AbortSignal)));
  });

  it("does not send a question to a member-device model and says the assistant needs an online model", async () => {
    const session = sessionApi();
    const endpoint = "http://127.0.0.1:11434/v1";
    const research = { ...actions.research, execution: "member_device" as const, local: { endpoint, modelId: "local-model", maxOutputTokens: 512,
      instructions: { "zh-CN": "按原文回答。", en: "Answer from the passage." }, streaming: false } };
    const { api, aiGateway } = fixture(session, {}, { ...actions, research });
    const fetchLocal = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchLocal);
    render(tree(api, reader()));
    await openDock();
    expect(screen.getByText("The assistant uses online models only. Choose an online model in model settings.")).toBeInTheDocument();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "What does the page say?" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveValue("What does the page say?");
    expect(fetchLocal).not.toHaveBeenCalled();
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(aiGateway.ask).not.toHaveBeenCalled();
    expect(aiGateway.research).not.toHaveBeenCalled();
  });

  it("submits the selected member-device model through the installed Agent session", async () => {
    vi.stubGlobal("__AC_DESKTOP__", { localCore: {} });
    const fetchLocal = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchLocal);
    const session = sessionApi();
    const baseUrl = "http://127.0.0.1:1234/v1";
    const research = { ...actions.research, execution: "member_device" as const, streaming: false, local: { endpoint: baseUrl, modelId: "local-model", maxOutputTokens: 512,
      instructions: { "zh-CN": "仅使用授权范围。", en: "Use the selected scope." }, streaming: false } };
    const { api, aiGateway } = fixture(session, {}, { ...actions, research });
    aiGateway.settings.mockResolvedValue({ ...settings, profiles: [{ ...settings.profiles[0]!, execution: "member_device", protocol: "custom_compatible",
      baseUrl, modelId: "local-model", credentialRevision: 0, thinkingControl: null }] });
    render(tree(api, { module: "research" }));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Check my chronology." } });
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledWith("conversation-1",
      expect.objectContaining({ profileId: profile.id, message: "Check my chronology." }), expect.any(AbortSignal)));
    expect(fetchLocal).not.toHaveBeenCalled();
    expect(aiGateway.research).not.toHaveBeenCalled();
  });

  it("sends official Flash chat with its chosen effort as a tool-free Agent turn and retains unsupported levels when switching to tools", async () => {
    const thinkingAvailability = vi.fn(async (_id: string, _signal?: AbortSignal, noDocument?: true): Promise<ResearchThinkingAvailability[]> => noDocument
      ? [{ mode: null, status: "unsupported" }, { mode: "off", status: "ready" }, { mode: "low", status: "ready" }, { mode: "high", status: "ready" }, { mode: "max", status: "ready" }]
      : [{ mode: null, status: "unsupported" }, { mode: "off", status: "ready" }, { mode: "high", status: "unsupported" }]);
    const session = sessionApi({ thinkingAvailability });
    const flash = { ...profile, origin: "https://api.deepseek.com", modelId: "deepseek-flash" };
    const { api, aiGateway } = fixture(session, {}, { ...actions, research: { ...actions.research, profile: flash } });
    aiGateway.settings.mockResolvedValue({ ...settings, profiles: [{
      ...settings.profiles[0]!, protocol: "openai_compatible", thinkingControl: null, modelId: flash.modelId, baseUrl: `${flash.origin}/v1`,
    }] });
    render(tree(api, { module: "research" }));
    await openDock();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "general" } });
    const high = await screen.findByRole("radio", { name: "High" });
    expect(high).toHaveAttribute("data-qualified", "true");
    expect(screen.queryByText("Thinking is off when this DeepSeek connection uses research tools.")).not.toBeInTheDocument();
    fireEvent.click(high);
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Synthetic chat" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({
      message: "Synthetic chat", scope: { kind: "none" }, profileId: flash.id, thinkingMode: "high",
    }), expect.any(AbortSignal)));
    expect(aiGateway.research).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Context scope" })).toBeEnabled());
    // A scope change cannot silently convert the explicit High request into Off.
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "auto" } });
    expect(await screen.findByRole("radio", { name: "Off" })).toBeInTheDocument();
    const retainedHigh = screen.getByRole("radio", { name: "High" });
    expect(retainedHigh).toBeDisabled();
    expect(retainedHigh).toHaveAttribute("aria-checked","true");
    fireEvent.change(screen.getByRole("textbox", { name:"Message the research assistant" }), {target:{value:"Follow up"}});
    expect(screen.getByRole("button",{name:"Send message"})).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Off" }));
    expect(screen.getByRole("button",{name:"Send message"})).toBeEnabled();
    expect(screen.queryByText("Thinking is off when this DeepSeek connection uses research tools.")).not.toBeInTheDocument();
  });

  it("keeps the provider default on official Flash's OpenAI format in a tool turn, now that DeepSeek's default thinking works with tools", async () => {
    // Core sends each step's reasoning back on this format, so it reports every level ready for a tool turn.
    const thinkingAvailability = vi.fn(async (): Promise<ResearchThinkingAvailability[]> => [{ mode: null, status: "ready" }, { mode: "off", status: "ready" },
      { mode: "low", status: "ready" }, { mode: "high", status: "ready" }, { mode: "max", status: "ready" }]);
    const session = sessionApi({ thinkingAvailability });
    const flash = { ...profile, origin: "https://api.deepseek.com", modelId: "deepseek-flash" };
    const { api, aiGateway } = fixture(session, {}, { ...actions, research: { ...actions.research, profile: flash } });
    aiGateway.settings.mockResolvedValue({ ...settings, profiles: [{
      ...settings.profiles[0]!, protocol: "openai_compatible", thinkingControl: null, modelId: flash.modelId, baseUrl: `${flash.origin}/v1`,
    }] });
    render(tree(api, { module: "research" }));
    await openDock();
    expect(await screen.findByRole("radio", { name: "Provider default" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "false");
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Synthetic research question" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({
      scope: { kind: "auto" }, thinkingMode: null }), expect.any(AbortSignal)));
  });

  it.each([
    "帮我编目吧，没编目的都编一下",
    "把我数据库里所有没有编目的书都编目一下。",
    "找出所有未编目的 PDF。",
    "给馆藏里没有书目记录的文件补充元数据。",
    "哪些书还没有编目？",
    "帮我整理一下没录入书目的文献。",
  ])("sends catalogue discovery to Core and reads its completed tool scope: %s", async (question) => {
    const libraryId = "library-1";
    const session = sessionApi({
      startTurn: vi.fn(async () => ({ conversation: conversation(2), run: { ...run("running"), catalogueLibraryId: libraryId }, dropped: null })),
      runSnapshot: vi.fn(async () => ({ ...snapshot("completed", "Core tool result"),
        run: { ...run("completed"), catalogueLibraryId: libraryId, lastEventSequence: 1 },
        events: [{ contractVersion: 1 as const, runId: "run-1", turnId: "turn-1", clientSessionId: "test-tab", workspaceRevision: 1,
          leaseEpoch: 1, sequence: 1, type: "tool_state" as const,
          payload: { toolName: "discover_uncatalogued_library_pdfs", state: "completed" } }],
      })),
    });
    const flash = { ...profile, origin: "https://api.deepseek.com", modelId: "deepseek-flash" };
    const discoverLibraryCatalogue = vi.fn(async () => ({ entries: [], nextCursor: null }));
    const listLibraries = vi.fn(async () => [{ id: libraryId, isDefault: true, name: "Shared library", role: "member" as const, createdAt: "2026-11-01" }]);
    const { api, aiGateway } = fixture(session, { discoverLibraryCatalogue, listLibraries }, { ...actions, research: { ...actions.research, profile: flash } });
    aiGateway.settings.mockResolvedValue({ ...settings, profiles: [{ ...settings.profiles[0]!, protocol: "openai_compatible",
      thinkingControl: null, modelId: flash.modelId, baseUrl: `${flash.origin}/v1` }] });
    render(tree(api, { module: "research" }));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: question } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const list = await screen.findByText("View library list");
    expect(discoverLibraryCatalogue).not.toHaveBeenCalled();
    fireEvent.click(list);
    expect(await screen.findByRole("region", { name: "Library catalogue results" })).toBeVisible();
    expect(await screen.findByText("0 PDFs")).toBeVisible();
    expect(session.startTurn).toHaveBeenCalledWith("conversation-1", expect.objectContaining({ message: question,
      scope: { kind: "auto" }, automatic: {}, workspace: expect.objectContaining({ reader: null, tasks: [] }) }), expect.any(AbortSignal));
    expect(listLibraries).not.toHaveBeenCalled();
    expect(discoverLibraryCatalogue).toHaveBeenCalledWith(libraryId, "uncatalogued", null, expect.any(AbortSignal));
    expect(aiGateway.research).not.toHaveBeenCalled();
    expect(aiGateway.askLibrary).not.toHaveBeenCalled();
  });

  it("opens a saved search in Deep Research without sending and retains its project when switching to Chat", async () => {
    function SearchLauncher() {
      const broker = useAssistantBroker()!;
      return <button onClick={() => broker.ask({ send: false, savedSearch: {
        id: "search-1", projectId: "project-1", topic: "Source variants",
      } })}>Continue saved search</button>;
    }
    const session = sessionApi();
    const { api } = fixture(session);
    render(<LanguageProvider><ThemeProvider><GlobalAssistantProvider accountId="member-one" api={api}>
      <SearchLauncher />
    </GlobalAssistantProvider></ThemeProvider></LanguageProvider>);
    await openDock();
    const input = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(input, { target: { value: "Unrelated draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue saved search" }));
    const mode = screen.getByRole("combobox", { name: "Assistant mode" });
    await waitFor(() => expect(mode).toHaveValue("deep"));
    expect(input).toHaveValue("Continue this research. Read the original sources and verify the evidence.");
    fireEvent.change(input, { target: { value: "Compare the variants" } });
    fireEvent.change(mode, { target: { value: "chat" } });
    expect(session.startTurn).not.toHaveBeenCalled();
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledTimes(1));
    const turn = vi.mocked(session.startTurn).mock.calls[0]![1];
    expect(turn).toMatchObject({ message: "Compare the variants", scope: { kind: "project", projectId: "project-1" },
      workspace: { assistantMode: "chat", navigation: { savedSearchId: "search-1" } } });
    expect(turn.webEnabled).toBeUndefined();
    const remove = screen.getByRole("button", { name: "Remove saved search" });
    await waitFor(() => expect(remove).toBeEnabled());
    fireEvent.click(remove);
    expect(input).toHaveValue("Unrelated draft");
  });

  it.each(["auto", "chat", "deep"])("sends %s through the Agent with the chosen effort and no document or external grants even for catalogue wording", async (choice) => {
    const session = sessionApi();
    const { api, aiGateway } = fixture(session);
    render(tree(api, { module: "research" }));
    await openDock();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "general" } });
    const input = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(input, { target: { value: "帮我编目吧，没编目的都编一下" } });
    fireEvent.click(await screen.findByRole("radio", { name: "High" }));
    const mode = screen.getByRole("combobox", { name: "Assistant mode" });
    expect(mode).toHaveValue("auto");
    if (choice !== "auto") fireEvent.change(mode, { target: { value: choice } });
    expect(session.startTurn).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1",
      expect.objectContaining({ scope: { kind: "none" }, thinkingMode: "high", message: "帮我编目吧，没编目的都编一下",
        workspace: expect.objectContaining({ reader: null }) }), expect.any(AbortSignal)));
    const turn = vi.mocked(session.startTurn).mock.calls[0]![1];
    if (choice === "auto") expect(turn.workspace).not.toHaveProperty("assistantMode");
    else expect(turn.workspace.assistantMode).toBe(choice);
    expect(turn.automatic).toBeUndefined();
    expect(turn.webEnabled).toBeUndefined();
    expect(aiGateway.ask).not.toHaveBeenCalled();
    expect(aiGateway.research).not.toHaveBeenCalled();
  });

  it("sends an academic cataloguing question to the same Agent for a direct answer", async () => {
    const session = sessionApi();
    const flash = { ...profile, origin: "https://api.deepseek.com", modelId: "deepseek-flash" };
    const { api, aiGateway } = fixture(session, {}, { ...actions, research: { ...actions.research, profile: flash } });
    aiGateway.settings.mockResolvedValue({ ...settings, profiles: [{ ...settings.profiles[0]!, protocol: "openai_compatible",
      thinkingControl: null, modelId: flash.modelId, baseUrl: `${flash.origin}/v1` }] });
    render(tree(api, { module: "research" }));
    await openDock();
    const question = "没有编目的文献应该如何建立书目记录？";
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: question } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledWith("conversation-1",
      expect.objectContaining({ message: question, scope: { kind: "auto" }, automatic: {} }), expect.any(AbortSignal)));
    expect(aiGateway.research).not.toHaveBeenCalled();
  });

  it("shows an unqualified mode as needing its test, and opens settings instead of sending anything", async () => {
    const session = sessionApi();
    const openSettings = vi.fn();
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader({ openSettings })));
    await openDock();
    const low = await screen.findByRole("radio", { name: "Low" });
    expect(low.getAttribute("data-qualified")).toBe("false");
    fireEvent.click(low);
    await waitFor(() => expect(openSettings).toHaveBeenCalled());
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: "High" }).getAttribute("aria-checked")).toBe("false");
  });

  it("requires explicit selection even when only one thinking mode becomes available", async () => {
    let allowed = false;
    const session = sessionApi({ thinkingAvailability: vi.fn<AgentSessionApi["thinkingAvailability"]>(async () => [
      { mode: null, status: "accounting_unavailable" }, { mode: "high", status: allowed ? "ready" : "unsupported" },
    ]) });
    const { api, aiGateway } = fixture(session, {}, { ...actions,
      research: { ...actions.research, available: false, reason: "capability_untested" } });
    render(tree(api, { module: "library" }));
    await openDock();
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "general" } });
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Question" } });
    await screen.findByText("This level isn't available for this model here.");
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toBeDisabled();
    fireEvent.click(send);
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(composer).toHaveValue("Question");
    allowed = true;
    fireEvent.click(screen.getByRole("button", { name: "Settings changed" }));
    const high = await screen.findByRole("radio", { name: "High" });
    expect(high).toHaveAttribute("aria-checked","false");
    expect(send).toBeDisabled();
    fireEvent.click(high);
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({ thinkingMode: "high" }), expect.any(AbortSignal)));
    expect(aiGateway.research).not.toHaveBeenCalled();
  });

  it("keeps an unavailable selection after settings refresh and waits for an explicit change", async () => {
    let finishRefresh!: (modes: ResearchThinkingAvailability[]) => void;
    const pending = new Promise<ResearchThinkingAvailability[]>((resolve) => { finishRefresh = resolve; });
    const thinkingAvailability = vi.fn<AgentSessionApi["thinkingAvailability"]>().mockResolvedValueOnce(readyModes).mockReturnValueOnce(pending).mockResolvedValue(readyModes);
    const session = sessionApi({ thinkingAvailability });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    fireEvent.click(await screen.findByRole("radio", { name: "High" }));
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Question" } });
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Settings changed" }));
    expect(send).toBeDisabled();
    await screen.findByText("Checking thinking availability…");
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(session.startTurn).not.toHaveBeenCalled();
    await act(async () => { finishRefresh([{ mode: null, status: "ready" }, { mode: "high", status: "unsupported" }]); });
    expect(screen.getByRole("radio", { name:"High" })).toHaveAttribute("aria-checked","true");
    expect(send).toBeDisabled();
    fireEvent.keyDown(composer, { key:"Enter" });
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(screen.getByText("Choose an available level before sending.")).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "Provider default" }));
    expect(send).toBeEnabled();
    expect(composer).toHaveValue("Question");
    expect(thinkingAvailability.mock.calls.map(([id]) => id)).toEqual(["profile-1", "profile-1"]);
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledExactlyOnceWith("conversation-1", expect.objectContaining({ thinkingMode: null }), expect.any(AbortSignal)));
  });

  it("discards a late response from the old model after a binding change", async () => {
    let finishOldRequest!: (modes: ResearchThinkingAvailability[]) => void;
    const pending = new Promise<ResearchThinkingAvailability[]>((resolve) => { finishOldRequest = resolve; });
    const thinkingAvailability = vi.fn<AgentSessionApi["thinkingAvailability"]>()
      .mockReturnValueOnce(pending).mockResolvedValueOnce([{ mode: null, status: "approval_required" }]);
    const session = sessionApi({ thinkingAvailability });
    const { api, aiGateway } = fixture(session);
    const newModel = { ...profile, id: "profile-2", label: "Second model" };
    const withSecondProfile = { ...settings, profiles: [...settings.profiles, { ...settings.profiles[0]!, id: newModel.id, label: newModel.label }] };
    aiGateway.settings.mockResolvedValueOnce(withSecondProfile).mockResolvedValue({ ...withSecondProfile, bindings: [{ ...settings.bindings[0]!, profileId: newModel.id }] });
    aiGateway.actions.mockResolvedValueOnce(actions).mockResolvedValue({ ...actions, research: { ...actions.research, profile: newModel } });
    render(tree(api, { module: "library" }));
    await openDock();
    await screen.findByText("Checking thinking availability…");
    fireEvent.change(screen.getByRole("combobox", { name: "Research default model" }), { target: { value: newModel.id } });
    await screen.findByText("Check authorization in model settings.");
    expect(thinkingAvailability.mock.calls.map(([id]) => id)).toEqual(["profile-1", newModel.id]);
    expect(thinkingAvailability.mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => { finishOldRequest(readyModes); });
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Question for the second model" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(session.startTurn).not.toHaveBeenCalled();
  });

  it("leaves a draft unsent on an availability read error and allows an explicit retry", async () => {
    const thinkingAvailability = vi.fn<AgentSessionApi["thinkingAvailability"]>()
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(readyModes);
    const session = sessionApi({ thinkingAvailability });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Keep this draft" } });
    const retry = await screen.findByRole("button", { name: "Retry availability check" });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(session.startTurn).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await screen.findByRole("radio", { name: "Provider default" });
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(composer).toHaveValue("Keep this draft");
  });

  it("rechecks usage after the run settles and blocks the next turn when quota is exhausted", async () => {
    const thinkingAvailability = vi.fn<AgentSessionApi["thinkingAvailability"]>()
      .mockResolvedValueOnce(readyModes).mockResolvedValue([{ mode: null, status: "budget_exhausted" }]);
    const runSnapshot = vi.fn<AgentSessionApi["runSnapshot"]>()
      .mockResolvedValueOnce(snapshot("running", "", "Partial response"))
      .mockResolvedValue(snapshot("completed", "Answer"));
    const session = sessionApi({ thinkingAvailability, runSnapshot });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Use my remaining quota" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Partial response");
    expect(thinkingAvailability).toHaveBeenCalledTimes(1);
    await screen.findByText("The available allowance has been used up.");
    expect(thinkingAvailability).toHaveBeenCalledTimes(2);
    fireEvent.change(composer, { target: { value: "One more question" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(session.startTurn).toHaveBeenCalledTimes(1);
    expect(composer).toHaveValue("One more question");
  });

  it("shows a run's draft while it is being written and the settled answer after Core records it", async () => {
    const session = sessionApi({ runSnapshot: vi.fn(async () => snapshot("running", "", "Being written")) });
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText("Being written", {}, { timeout: 3000 })).toBeTruthy();
  });

  it.each([
    ["partial", "output_limit", "The answer reached its output limit. Try asking a narrower question."],
    ["failed", "source_read_failed", "Could not verify the page. Check its text or OCR and try again."],
    ["failed", "source_access_denied", "The selected source is unavailable to your account. Check access and try again."],
  ] as const)("presents Reader %s / %s as an outcome separate from any answer", async (status, issue, message) => {
    const session = sessionApi({ runSnapshot: vi.fn(async () => ({ ...snapshot(status, ""), readerAnswerIssue: issue })) });
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText(message)).toHaveAttribute("role", "status");
    expect(screen.queryByRole("button", { name: /Open verified PDF page/u })).toBeNull();
    expect(document.querySelector(".agent-dock-turn--assistant[data-state='complete']")).toBeNull();
  });

  it.each(["deep","chat"] as const)("restores completed %s conversations on launch and history selection without inheriting grants",async assistantMode=>{
    const saved=conversation();
    saved.messages[0]!.runId="run-1";
    const empty={...conversation(),conversationId:"empty",messages:[]};
    const session=sessionApi({
      createConversation:vi.fn().mockResolvedValueOnce(saved).mockResolvedValueOnce(empty),
      getConversation:vi.fn(async()=>saved),
      listConversations:vi.fn(async()=>({nextCursor:null,conversations:[{
        conversationId:saved.conversationId,revision:1,preview:"Earlier investigation",messageCount:1,updatedAt:"2026-12-17T00:00:00Z",
      }]})),
      runSnapshot:vi.fn(async()=>({...snapshot("completed",""),run:{...run("completed"),assistantMode}})),
    });
    render(tree(fixture(session).api,{module:"library"}));
    await openDock(false);
    const choice=screen.getByRole("combobox",{name:"Assistant mode"});
    await waitFor(()=>expect(choice).toHaveValue(assistantMode));
    fireEvent.click(screen.getByRole("button",{name:"New conversation"}));
    await waitFor(()=>expect(choice).toHaveValue("auto"));
    fireEvent.click(screen.getByRole("button",{name:"Conversations"}));
    fireEvent.click(await screen.findByText("Earlier investigation"));
    await waitFor(()=>expect(choice).toHaveValue(assistantMode));
    fireEvent.change(choice,{target:{value:"auto"}});
    expect(choice).toHaveValue("auto");
    fireEvent.change(choice,{target:{value:assistantMode}});
    fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Verify page two"}});
    const send=screen.getByRole("button",{name:"Send message"});
    await waitFor(()=>expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
    const [id,turn]=vi.mocked(session.startTurn).mock.calls[0]!;
    expect(id).toBe(saved.conversationId);
    expect(turn.workspace.assistantMode).toBe(assistantMode);
    expect(turn.scope).toEqual({kind:"auto"});
    expect(turn.webEnabled).not.toBe(true);
  });

  it.each(["continue","remove","unavailable"])("restores saved research within its own scope on launch: %s",async action=>{
    const saved=conversation();
    saved.messages[0]!.runId="run-1";
    const savedSearch=action==="unavailable" ? null : {id:"search-1",projectId:"project-1",topic:"Textual witnesses"};
    const session=sessionApi({
      createConversation:vi.fn(async()=>saved),
      runSnapshot:vi.fn(async()=>({...snapshot("completed",""),run:{...run("completed"),assistantMode:"deep" as const,savedSearch}})),
    });
    render(tree(fixture(session).api,{module:"library"}));
    await openDock(false);
    const remove=await screen.findByRole("button",{name:"Remove saved search"});
    const input=screen.getByRole("textbox",{name:"Message the research assistant"});
    const send=screen.getByRole("button",{name:"Send message"});
    expect(session.startTurn).not.toHaveBeenCalled();
    if (action==="unavailable") {
      expect(screen.getByText(/Saved search unavailable/)).toBeVisible();
      fireEvent.change(input,{target:{value:"Check the source"}});
      expect(send).toBeDisabled();
      fireEvent.keyDown(input,{key:"Enter"});
      expect(session.startTurn).not.toHaveBeenCalled();
    } else expect(screen.getByText(/Textual witnesses/)).toBeVisible();
    if (action!=="continue") fireEvent.click(remove);
    fireEvent.change(input,{target:{value:"Check the source"}});
    await waitFor(()=>expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
    const turn=vi.mocked(session.startTurn).mock.calls[0]![1];
    expect(turn.scope).toEqual(action==="continue" ? {kind:"project",projectId:"project-1"} : {kind:"auto"});
    expect(turn.workspace.navigation.savedSearchId).toBe(action==="continue" ? "search-1" : undefined);
    expect(turn.webEnabled).not.toBe(true);
  });

  it.each(["deep","chat"] as const)("keeps the recovered %s mode for the next question after Continue",async assistantMode=>{
    const saved=conversation();
    saved.messages[0]!.runId="run-1";
    let status="paused";
    const session=sessionApi({
      createConversation:vi.fn(async()=>saved),
      getConversation:vi.fn(async()=>saved),
      runSnapshot:vi.fn(async()=>({...snapshot(status,""),run:{...run(status),assistantMode}})),
      resumeRun:vi.fn(async()=>{status="completed";return {...run(status,4),assistantMode};}),
    });
    render(tree(fixture(session).api,{module:"library"}));
    await openDock(false);
    const resume=await screen.findByRole("button",{name:"Continue"});
    const choice=screen.getByRole("combobox",{name:"Assistant mode"});
    expect(choice).toHaveValue(assistantMode);
    fireEvent.click(resume);
    await waitFor(()=>expect(choice).toBeEnabled());
    expect(choice).toHaveValue(assistantMode);
    expect(session.startTurn).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Check the next chapter"}});
    const send=screen.getByRole("button",{name:"Send message"});
    await waitFor(()=>expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
    const turn=vi.mocked(session.startTurn).mock.calls[0]![1];
    expect(turn.workspace.assistantMode).toBe(assistantMode);
    expect(turn.webEnabled).not.toBe(true);
    await waitFor(()=>expect(choice).toBeEnabled());
    fireEvent.change(choice,{target:{value:"auto"}});
    expect(choice).toHaveValue("auto");
  });

  it("requests pause at the next safe step and follows the same task when continuing", async () => {
    let status = "running", requested = false;
    const session = sessionApi({
      runSnapshot: vi.fn(async () => ({ ...snapshot(status, ""), run: { ...run(status, 4), ...(requested && { pauseRequested:true as const }) } })),
      pauseRun: vi.fn(async () => { requested = true; return { ...run("running", 4), pauseRequested:true as const }; }),
      resumeRun: vi.fn(async () => { status = "running"; return run(status, 5); }),
    });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", {name:"Message the research assistant"}), {target:{value:"Compare these editions"}});
    fireEvent.click(screen.getByRole("button", {name:"Send message"}));
    fireEvent.click(await screen.findByRole("button", {name:"Pause"}));
    expect(await screen.findByRole("button", {name:"Pausing…"})).toBeDisabled();
    expect(session.pauseRun).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", {name:"Continue"})).toBeNull();
    requested = false;
    status = "paused";
    fireEvent.click(await screen.findByRole("button", {name:"Continue"}, {timeout:3000}));
    await screen.findByRole("button", {name:"Pause"});
    expect(session.resumeRun).toHaveBeenCalledWith("run-1", 4);
    expect(session.startTurn).toHaveBeenCalledOnce();
    expect(session.cancelRun).not.toHaveBeenCalled();
  });

  it("stops the active Core run from the composer even when the next draft is a legacy status request", async () => {
    const active = snapshot("running", "", "Being written");
    const session = sessionApi({ runSnapshot: vi.fn().mockResolvedValueOnce(active).mockResolvedValue({ ...active, run: run("running", 4) }),
      cancelRun: vi.fn().mockRejectedValueOnce(Object.assign(new Error("Stale run revision"), { code: "version_conflict" })).mockResolvedValue(run("cancelled", 5)) });
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Being written");

    fireEvent.change(composer, { target: { value: "What is the cataloguing job status?" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(screen.getByText("Being written")).toBeTruthy();
    expect(session.startTurn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));
    await waitFor(() => expect(session.cancelRun).toHaveBeenCalledTimes(2));
    expect(session.cancelRun).toHaveBeenNthCalledWith(1, "run-1", 3);
    expect(session.cancelRun).toHaveBeenNthCalledWith(2, "run-1", 4);
  });

  it("does not use a new reader's locator to send a question captured on a previous page", async () => {
    const session = sessionApi();
    const other = { ...locator, source: { ...locator.source, resourceId: "resource-2", sourceId: "source-2" } };
    const source = vi.fn(async (_resourceId: string, sourceId: string) => sourceId === "source-1"
      ? new Promise<typeof locator>(() => {}) : other);
    const { api } = fixture(session, { agentContext: { source } });
    const view = render(tree(api, reader()));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await act(async () => view.rerender(tree(api, reader({ resourceId: "resource-2", sourceId: "source-2", page: 7 }))));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 125)));
    expect(session.startTurn).not.toHaveBeenCalled();
    expect(composer).toHaveValue("Question");

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledTimes(1));
    expect(session.startTurn).toHaveBeenCalledWith("conversation-1", expect.objectContaining({ workspace: expect.objectContaining({
      reader: expect.objectContaining({ physicalPage: 7, source: other.source }),
    }) }), expect.any(AbortSignal));
  });

  it.each([
    { context: reader(), question: "What is the status of this failed OCR task?", readerPage: 3, collectionId: null },
    { context: { module: "research", collectionId: "collection-1" }, question: "What sources are in the current collection?", readerPage: null, collectionId: "collection-1" },
  ])("sends a supported automatic tool question to Core: $question", async ({ context, question, readerPage, collectionId }) => {
    const session = sessionApi();
    const { api, aiGateway } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, context));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: question } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledTimes(1));
    expect(session.startTurn).toHaveBeenCalledWith("conversation-1", expect.objectContaining({ message: question, scope: { kind: "auto" },
      workspace: expect.objectContaining({ navigation: expect.objectContaining({ collectionId }),
        reader: readerPage === null ? null : expect.objectContaining({ physicalPage: readerPage }) }),
    }), expect.any(AbortSignal));
    expect(aiGateway.research).not.toHaveBeenCalled();
  });

  it.each(["auto", "project"])("sends the active writing project and the open collection as distinct identities in %s scope", async scope => {
    const session = sessionApi();
    const { api } = fixture(session);
    const context = { module: "research", projectId: "writing-a", manuscriptId: "draft-a", collectionId: "collection-1" };
    const view = render(tree(api, context));
    await openDock();
    view.rerender(tree(api, { ...context, projectId: "writing-b", manuscriptId: "draft-b" }));
    view.rerender(tree(api, { ...context, projectId: "writing-b", manuscriptId: "draft-c" }));
    if (scope === "project") {
      fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "project" } });
      expect(screen.getByRole("option", { name: "Only the current collection", selected: true })).toBeInTheDocument();
    } else {
      expect(screen.getByText(/shares a memory summary of the current writing project/i)).toBeInTheDocument();
    }
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "What is our goal?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledTimes(1));
    const input = vi.mocked(session.startTurn).mock.calls[0]![1];
    expect(input.scope).toEqual(scope === "auto" ? { kind: "auto" } : { kind: "project", projectId: "collection-1" });
    expect(input.workspace.navigation.projectId).toBeNull();
    expect(input.workspace.navigation.collectionId).toBe("collection-1");
    expect(input.workspace.navigation.researchProjectId).toBe(scope === "auto" ? "writing-b" : undefined);
    expect(input.workspace.navigation.manuscriptId).toBe(scope === "auto" ? "draft-c" : undefined);
  });

  it("restricts split reading to the chosen writing project and rejects a stale project", async () => {
    const session = sessionApi();
    const { api } = fixture(session);
    const context = reader({ projectId: "writing-a", manuscriptId: "draft-a", collectionId: "other-collection", selection: "not in the project" });
    const view = render(tree(api, context));
    await openDock();
    const scope = screen.getByRole("combobox", { name: "Context scope" });
    fireEvent.change(scope, { target: { value: "writingProject" } });
    expect(screen.getByRole("option", { name: "Only the current writing project", selected: true })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Check the sources" } });
    view.rerender(tree(api, { ...context, projectId: "writing-b", manuscriptId: "draft-b" }));
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.change(scope, { target: { value: "writingProject" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledOnce());
    const input = vi.mocked(session.startTurn).mock.calls[0]![1];
    expect(input.scope).toEqual({ kind: "project", projectId: "writing-b" });
    expect(input.workspace.reader).toBeNull();
    expect(input.workspace.navigation).toEqual({ module: "research", libraryId: null, collectionId: null,
      researchProjectId: "writing-b", manuscriptId: "draft-b", projectId: null, search: { query: "", filters: {} } });
    expect(input.automatic).toBeUndefined();
  });

  it("lets a reader exclude an unverifiable selection without losing automatic tools or the writing context", async () => {
    const session = sessionApi();
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => ({ ...locator, libraryId:null })) } });
    render(tree(api, reader({ libraryId:null, collectionId:"private", selection:"A passage", projectId:"writing", manuscriptId:"draft" })));
    await openDock();
    const question = screen.getByRole("textbox", { name:"Message the research assistant" });
    fireEvent.change(question, { target:{value:"Compare project sources"} });
    const send = screen.getByRole("button", { name:"Send message" });
    fireEvent.click(send);
    await screen.findByText(/Exclude the unverifiable selection/u);
    expect(session.startTurn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name:"Exclude selection"}));
    fireEvent.click(screen.getByRole("button", {name:"Include selection"}));
    fireEvent.click(screen.getByRole("button", {name:"Exclude selection"}));
    expect(question).toHaveValue("Compare project sources");
    fireEvent.click(send);
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledOnce());
    const input = vi.mocked(session.startTurn).mock.calls[0]![1];
    expect(input.scope).toEqual({kind:"auto"});
    expect(input.automatic).toEqual({});
    expect(input.workspace.reader?.physicalPage).toBe(3);
    expect(input.workspace.navigation).toMatchObject({collectionId:"private",researchProjectId:"writing",manuscriptId:"draft"});
  });

  it("uses the current Broker selection only, and clears it when the reader moves", async () => {
    const session = sessionApi();
    const current = { source: { resourceId: "new-resource", sourceId: "new-source", artifactId: "artifact-new", artifactVersionId: "version-new" }, libraryId: locator.libraryId };
    const resolveSource = vi.fn(async (resourceId: string) => resourceId === current.source.resourceId ? current : locator);
    const { api, aiGateway } = fixture(session, { agentContext: { source: resolveSource } });
    const view = render(tree(api, { ...reader(), selection: "A selected line" }));
    await openDock();
    const textbox = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(textbox, { target: { value: "这句话是什么意思" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledTimes(1));
    expect(vi.mocked(session.startTurn).mock.calls[0]![1]).toMatchObject({ scope: { kind: "auto" }, automatic: { selectionText: "A selected line" },
      workspace: { reader: { source: locator.source, physicalPage: 3 } } });
    await waitFor(() => expect(session.runSnapshot).toHaveBeenCalled());
    view.rerender(tree(api, { ...reader(), ...current.source, page: 4 }));
    fireEvent.change(textbox, { target: { value: "元代的编目制度是什么" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.startTurn).toHaveBeenCalledTimes(2));
    expect(vi.mocked(session.startTurn).mock.calls[1]![1]).toMatchObject({ scope: { kind: "auto" }, automatic: {},
      workspace: { reader: { source: current.source, physicalPage: 4, selections: [] } } });
    expect(aiGateway.research).not.toHaveBeenCalled();
    expect(aiGateway.ask).not.toHaveBeenCalled();
  });

  it("waits for a slow submission and readback without expiring or duplicating the turn", async () => {
    const post = Promise.withResolvers<AgentTurnResult>(), readback = Promise.withResolvers<AgentTurnResult>();
    const startTurn = vi.fn<AgentSessionApi["startTurn"]>(() => post.promise);
    const getTurn = vi.fn<AgentSessionApi["getTurn"]>(() => readback.promise);
    const { api } = fixture(sessionApi({ startTurn, getTurn }));
    render(tree(api, { module: "library" }));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Research this question" } });
    const send = screen.getByRole("button", { name: "Send message" });
    await waitFor(() => expect(send).toBeEnabled());
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    try {
      await act(async () => { fireEvent.click(send); await vi.advanceTimersByTimeAsync(60_000); });
      expect(startTurn.mock.calls[0]![2]?.aborted).toBe(false);
      expect(getTurn).not.toHaveBeenCalled();
      await act(async () => { post.reject(new TypeError("Connection lost")); await vi.advanceTimersByTimeAsync(60_000); });
      expect(getTurn.mock.calls[0]![2]?.aborted).toBe(false);
      await act(async () => { readback.resolve({ conversation: conversation(2), run: run("running"), dropped: null }); });
      expect(screen.getByRole("log")).toHaveTextContent("CORE ANSWER");
      expect(getTurn.mock.calls[0]![1]).toBe(startTurn.mock.calls[0]![1].requestId);
      expect(startTurn).toHaveBeenCalledOnce();
    } finally { timeout.mockRestore(); }
  });

  it("keeps an uncertain submission and retries only the identical original turn after readback misses", async () => {
    const startTurn = vi.fn<AgentSessionApi["startTurn"]>().mockRejectedValueOnce(new TypeError("response lost"))
      .mockResolvedValueOnce({ conversation: conversation(2), run: run("running"), dropped: null });
    const getTurn = vi.fn<AgentSessionApi["getTurn"]>().mockRejectedValue(new ApiError(404, "not_found_or_forbidden"));
    const session = sessionApi({ startTurn, getTurn, runSnapshot: vi.fn(async () => snapshot("running", "", "RECOVERED")) });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Original question" } });
    const mode = screen.getByRole("combobox", { name: "Assistant mode" });
    fireEvent.change(mode, { target: { value: "chat" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const retry = await screen.findByRole("button", { name: "Retry original submission" }, { timeout: 5000 });
    expect(mode).toBeDisabled();
    expect(mode).toHaveValue("chat");
    expect(startTurn.mock.calls[0]![1].workspace.assistantMode).toBe("chat");
    expect(getTurn).toHaveBeenCalledTimes(2);
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(composer).toHaveValue("Original question");
    fireEvent.change(composer, { target: { value: "New draft" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(startTurn).toHaveBeenCalledTimes(1);
    fireEvent.click(retry);
    await waitFor(() => expect(startTurn).toHaveBeenCalledTimes(2));
    expect(startTurn.mock.calls[1]![0]).toBe(startTurn.mock.calls[0]![0]);
    expect(startTurn.mock.calls[1]![1]).toEqual(startTurn.mock.calls[0]![1]);
    expect(startTurn.mock.calls[1]![2]).toBeInstanceOf(AbortSignal);
    await screen.findByText("RECOVERED");
    expect(composer).toHaveValue("New draft");
  });

  it("does not offer a POST retry on network readback failure and can recover the original run by a later read", async () => {
    const startTurn = vi.fn<AgentSessionApi["startTurn"]>().mockRejectedValue(new TypeError("response lost"));
    const getTurn = vi.fn<AgentSessionApi["getTurn"]>().mockRejectedValueOnce(new TypeError("offline"))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce({ conversation: conversation(2), run: run("running"), dropped: null });
    const session = sessionApi({ startTurn, getTurn, runSnapshot: vi.fn(async () => snapshot("running", "", "RECOVERED")) });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "Original question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const check = await screen.findByRole("button", { name: "Check submission" }, { timeout: 5000 });
    expect(screen.queryByRole("button", { name: "Retry original submission" })).not.toBeInTheDocument();
    expect(composer).toHaveValue("Original question");
    fireEvent.click(check);
    await screen.findByText("RECOVERED");
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(getTurn).toHaveBeenCalledTimes(3);
    expect(getTurn.mock.calls[2]![1]).toBe(startTurn.mock.calls[0]![1].requestId);
    expect(composer).toHaveValue("");
  });

  it("writes into the own drafts without a card once direct writing is on, and still asks about the Library", async () => {
    const own: AgentDecision = { libraryId: "library-1", approvalId: "approval-1", approvalState: "pending", clientExecution: false,
      proposal: { id: "proposal-1", runId: "run-1", operation: "manuscript_write", before: { title: "Chapter" },
        after: { action: "patch_manuscript_text", manuscriptTitle: "Chapter", edits: [] },
        evidenceReceiptIds: ["receipt-1"], digest: "digest-0123456789abcdef", expiresAt: "2099-01-01T00:00:00.000Z" } };
    const library: AgentDecision = { ...own, approvalId: "approval-2", proposal: { ...own.proposal, id: "proposal-2", operation: "catalogue_patch", before: { title: "Old" }, after: { title: "New" } } };
    const waiting = waitingApproval("approval-1");
    const session = sessionApi({ runSnapshot: vi.fn(async () => ({ ...waiting, run: { ...waiting.run, pendingApprovalIds: ["approval-1", "approval-2"] } })),
      runDecisions: vi.fn(async () => [own, library]) });
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    fireEvent.click(screen.getByText("Scope & model"));
    fireEvent.click(screen.getByLabelText(/Write into my drafts and notes directly/u));
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Tidy the chapter" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(session.confirmDecision).toHaveBeenCalledWith("proposal-1", "digest-0123456789abcdef"), { timeout: 3000 });
    expect(await screen.findByText("Wrote 1 change.")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Edit catalogue record" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Review manuscript changes" })).toBeNull();
    expect(session.confirmDecision).toHaveBeenCalledTimes(1);
  });

  it("asks for approval on a waiting run and resumes only after the decision is reported", async () => {
    const decision: AgentDecision = { libraryId: "library-1", approvalId: "approval-1", approvalState: "pending", clientExecution: false,
      proposal: { id: "proposal-1", runId: "run-1", operation: "catalogue_patch", before: { title: "Old" }, after: { title: "New" },
        evidenceReceiptIds: ["receipt-1"], digest: "digest-0123456789abcdef", expiresAt: "2099-01-01T00:00:00.000Z" } };
    const session = sessionApi({ runSnapshot: vi.fn(async () => waitingApproval("approval-1")),
      runDecisions: vi.fn(async () => [decision]).mockRejectedValueOnce(new TypeError("offline")) });
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Fix the title" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByRole("heading", { name: "Edit catalogue record" }, { timeout: 3000 })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Expand workspace" }));
    expect(screen.queryByRole("complementary", { name: "Task details" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Task details" }));
    expect(screen.getByText("Operations awaiting approval · 1")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and apply" }));
    await waitFor(() => expect(session.confirmDecision).toHaveBeenCalledWith("proposal-1", "digest-0123456789abcdef"));
    await waitFor(() => expect(session.resumeRun).toHaveBeenCalledWith("run-1", 3));
  });

  it("keeps an unavailable decision check separate from model errors and resumes only on explicit retry", async () => {
    const decision: AgentDecision = {libraryId:null, approvalId:"approval-1", approvalState:"pending", clientExecution:false,
      proposal:{id:"proposal-1",runId:"run-1",operation:"v1_workstation_write",before:{title:"Chapter"},
        after:{action:"scholarly_v2_write",toolName:"propose_shared_manuscript_patch"},
        evidenceReceiptIds:[],digest:"d".repeat(64),expiresAt:"2099-01-01T00:00:00.000Z"}};
    const session = sessionApi({runSnapshot:vi.fn(async () => waitingApproval("approval-1")),
      runDecisions:vi.fn(async () => [decision]),
      confirmDecision:vi.fn().mockRejectedValueOnce(new ApiError(503,"capability_unavailable")).mockResolvedValue({})});
    const {api} = fixture(session,{agentContext:{source:vi.fn(async () => locator)}});
    render(tree(api,reader()));
    await openDock();
    fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Change the reference"}});
    fireEvent.click(screen.getByRole("button",{name:"Send message"}));
    const confirm = () => screen.findByRole("button",{name:"Confirm and apply"});
    fireEvent.click(await confirm());
    expect(await screen.findByText(/Could not verify this action/)).toBeVisible();
    expect(screen.queryByText(/Open model settings/)).toBeNull();
    expect(session.resumeRun).not.toHaveBeenCalled();
    expect(session.confirmDecision).toHaveBeenCalledTimes(1);
    fireEvent.click(await confirm());
    await waitFor(() => expect(session.resumeRun).toHaveBeenCalledWith("run-1",3));
    expect(session.confirmDecision).toHaveBeenCalledTimes(2);
  });

  it.each([
    {pages:[1], searchable:1, progress:"1/1 page", summary:"1 page on this device. 1 is searchable."},
    {pages:[1,3,5], searchable:2, progress:"1/3 pages", summary:"3 pages on this device. 2 are searchable."},
  ])("reports only pages actually saved by the approved device task and clears its approval prompt ($progress)", async ({pages,searchable,progress,summary}) => {
    const decision: AgentDecision = { libraryId:"library-1", approvalId:"approval-1", approvalState:"pending", clientExecution:true, deviceOnly:true,
      proposal:{id:"proposal-1",runId:"run-1",operation:"ocr_retry",before:{title:"Article.pdf"},
        after:{action:"recognize_on_device",language:"auto",pages},evidenceReceiptIds:[],digest:"d".repeat(64),expiresAt:"2099-01-01T00:00:00.000Z"} };
    let settled=false;
    const done=Promise.withResolvers<void>();
    const runApprovedOcr=vi.fn(async (_proposal:string, report:(counts:{saved:number;total:number})=>void)=>{
      report({saved:1,total:pages.length});
      await done.promise;
      settled=true;
      return {ok:true,savedPages:pages.length,searchablePages:searchable,reviewPages:1};
    });
    vi.stubGlobal("__AC_DESKTOP__", {compute:{runApprovedOcr}});
    const session=sessionApi({runSnapshot:vi.fn(async()=>settled?snapshot("completed",""):waitingApproval("approval-1")),
      runDecisions:vi.fn(async()=>settled?[]:[decision])});
    const {api}=fixture(session,{agentContext:{source:vi.fn(async()=>locator)}});
    render(tree(api,reader()));
    await openDock();
    fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Recognize my article"}});
    fireEvent.click(screen.getByRole("button",{name:"Send message"}));
    fireEvent.click(await screen.findByRole("button",{name:"Confirm and apply"}));
    expect(await screen.findByText(progress+" saved this time",{exact:false})).toBeVisible();
    expect(screen.queryByText(/Waiting for your approval|Operations awaiting approval/)).toBeNull();
    expect(screen.queryByRole("button",{name:"Confirm and apply"})).toBeNull();
    await act(async()=>done.resolve());
    expect(await screen.findByText("Saved OCR results for "+summary+" Check 1 page against the original.")).toBeVisible();
    expect(session.resumeRun).not.toHaveBeenCalled();
  });

  it("opens the specialized page retry approval and executes it only after its browser confirmation", async () => {
    const proposal = { id: "proposal-1", runId: "run-1", operation: "ocr_retry" as const, before: { errorCode: "engine_failed" }, after: {},
      target: locator.source, evidenceReceiptIds: ["receipt-1"], digest: "d".repeat(64), expiresAt: "2099-01-01T00:00:00.000Z" };
    const decision: AgentDecision = { libraryId: "library-1", approvalId: "approval-1", approvalState: "pending", clientExecution: true, proposal };
    const pageRetry = { ...decision, proposal, operationKey: null, taskId: "failed-task", physicalPage: 3, deviceId: OCR_JOB.deviceId };
    let proposed = false;
    const session = sessionApi({ runSnapshot: vi.fn(async () => { proposed = true; return waitingApproval(decision.approvalId); }),
      runDecisions: vi.fn(async () => [decision]) });
    const operations: AgentOperationsApi = {
      list: vi.fn().mockImplementation(async () => proposed ? [pageRetry] : []),
      listExecutions: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      confirm: vi.fn().mockResolvedValue({ id: decision.approvalId, proposalId: proposal.id, proposalDigest: proposal.digest, operationKey: "op-key", state: "approved" }),
      revoke: vi.fn(),
      executePageRetry: vi.fn().mockReturnValue(new Promise(() => {})),
    };
    const capturePage = vi.fn(async () => OCR_FRAME);
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) }, agentOperations: operations, localOcr: ocrApi() });
    render(tree(api, reader({ capturePage })));
    await openDock();
    await waitFor(() => expect(operations.list).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Retry this OCR task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    fireEvent.click(await screen.findByRole("button", { name: "Review page retry approval" }));
    expect(screen.queryByRole("button", { name: "Confirm and apply" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    expect(operations.confirm).not.toHaveBeenCalled();
    expect(capturePage).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole("button", { name: "Confirm and retry" }));
    await waitFor(() => expect(operations.executePageRetry).toHaveBeenCalledWith(proposal.id, decision.approvalId, "op-key", expect.objectContaining({ imageBase64: OCR_FRAME.imageBase64 })));
    expect(capturePage).toHaveBeenCalledWith(3, expect.any(AbortSignal));
    expect(session.confirmDecision).not.toHaveBeenCalled();
    expect(session.resumeRun).not.toHaveBeenCalled();
  });

  it("reports a refused mode from Core as a refusal, not as a completed answer", async () => {
    const session = sessionApi({ startTurn: vi.fn(async () => { throw Object.assign(new Error("refused"), { status: 400, code: "capability_unavailable" }); }) });
    const { api } = fixture(session, { agentContext: { source: vi.fn(async () => locator) } });
    render(tree(api, reader()));
    await openDock();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/can.t run right now|现在用不了/u);
  });

  it("does not duplicate an in-flight submission or concurrent explicit retry after a lost response", async () => {
    let rejectFirst!: (reason: unknown) => void;
    let resolveRetry!: (result: AgentTurnResult) => void;
    const startTurn = vi.fn<AgentSessionApi["startTurn"]>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    const getTurn = vi.fn<AgentSessionApi["getTurn"]>().mockRejectedValue(new ApiError(404, "not_found_or_forbidden"));
    const session = sessionApi({ startTurn, getTurn, runSnapshot: vi.fn(async () => snapshot("running", "", "ONLY ANSWER")) });
    const { api } = fixture(session);
    render(tree(api, { module: "library" }));
    await openDock();
    const composer = screen.getByRole("textbox", { name: "Message the research assistant" });
    fireEvent.change(composer, { target: { value: "One request" } });
    const send = screen.getByRole("button", { name: "Send message" });
    fireEvent.click(send); fireEvent.click(send);
    expect(startTurn).toHaveBeenCalledTimes(1);
    await act(async () => rejectFirst(new TypeError("response lost")));
    const retry = await screen.findByRole("button", { name: "Retry original submission" });
    expect(getTurn).toHaveBeenCalledTimes(2);
    fireEvent.click(retry); fireEvent.click(retry);
    expect(startTurn).toHaveBeenCalledTimes(2);
    expect(startTurn.mock.calls[1]![1]).toEqual(startTurn.mock.calls[0]![1]);
    await act(async () => resolveRetry({ conversation: conversation(2), run: run("running"), dropped: null }));
    await screen.findByText("ONLY ANSWER");
    expect(startTurn).toHaveBeenCalledTimes(2);
  });

  it("ignores a late submission response after switching accounts", async () => {
    let finishOld!: (result: AgentTurnResult) => void;
    const oldStart = vi.fn<AgentSessionApi["startTurn"]>(() => new Promise(resolve => { finishOld = resolve; }));
    const old = sessionApi({ startTurn: oldStart });
    const first = fixture(old);
    const view = render(tree(first.api, { module: "library" }));
    await openDock();
    fireEvent.change(screen.getByRole("combobox",{name:"Assistant mode"}),{target:{value:"chat"}});
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Old private draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(oldStart).toHaveBeenCalledTimes(1);
    const oldSignal = oldStart.mock.calls[0]![2]!;
    view.unmount();
    expect(oldSignal.aborted).toBe(true);
    const secondConversation = { ...conversation(), accountId: "member-two", conversationId: "conversation-two", messages: [] };
    const current = sessionApi({ createConversation: vi.fn(async () => secondConversation) });
    const second = fixture(current);
    render(<LanguageProvider><ThemeProvider><GlobalAssistantProvider key="member-two" accountId="member-two" api={second.api}>
      <main>new workspace</main><Publisher value={{ module: "library" }} /><SettingsChange />
    </GlobalAssistantProvider></ThemeProvider></LanguageProvider>);
    await openDock();
    await screen.findByText("This conversation has no messages yet.");
    const oldConversation = { ...conversation(2), messages: [{ ...conversation().messages[0]!, content: "OLD PRIVATE RESULT" }] };
    await act(async () => finishOld({ conversation: oldConversation, run: run("running"), dropped: null }));
    expect(screen.queryByText("OLD PRIVATE RESULT")).toBeNull();
    expect(screen.getByRole("combobox",{name:"Assistant mode"})).toHaveValue("auto");
    expect(screen.queryByText("Old private draft")).toBeNull();
    expect(current.startTurn).not.toHaveBeenCalled();
    expect(old.getTurn).not.toHaveBeenCalled();
  });

  it("keeps external academic sources off by default, toggles webEnabled with AI-permitted sources, and blocks reader_page", async () => {
    const startTurn = vi.fn<AgentSessionApi["startTurn"]>(async () => ({ conversation: conversation(2), run: run("completed"), dropped: null }));
    const thinkingAvailability = vi.fn<AgentSessionApi["thinkingAvailability"]>(async () => readyModes);
    const session = sessionApi({ startTurn, thinkingAvailability });
    const researchSources = {
      settings: vi.fn(async () => ({
        vaultAvailable: true,
        templates: [],
        definitions: [{
          id: "def-crossref", templateKey: "crossref_works", revision: 1, origin: "https://api.crossref.org",
          manifest: {
            version: 1 as const, label: "Crossref", baseUrl: "https://api.crossref.org",
            search: { method: "GET" as const, path: "/works", params: { query: "{query}" }, pageSize: 25, pagination: { kind: "offset" as const }, maxPages: 4, auth: { kind: "none" as const } },
            results: { items: "/message/items", total: "/message/total-results", fields: { id: "/DOI", title: "/title/0" } },
            licence: { fulltext: "link" as const, aiProcessing: "allowed" as const, cache: "none" as const },
          },
          createdAt: "2026-11-24T00:00:00Z", updatedAt: "2026-11-24T00:00:00Z", archivedAt: null,
        }],
        accounts: [{
          id: "src-crossref", definitionId: "def-crossref", label: "Crossref", enabled: true, revision: 1,
          credentialStatus: "none" as const, credentialRevision: 0, createdAt: "2026-11-24T00:00:00Z", updatedAt: "2026-11-24T00:00:00Z", archivedAt: null,
        }],
        recentSearches: [],
      })),
    };
    const { api } = fixture(session, {
      researchSources: researchSources as unknown as NonNullable<AcademicCloudApi["researchSources"]>,
      agentContext: { source: vi.fn(async () => locator) },
    });
    render(tree(api, reader()));
    await openDock();

    const toggle = screen.getByRole("button", { name: "External" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).not.toHaveAttribute("data-unavailable");

    // Default send leaves webEnabled omitted
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Local question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(startTurn).toHaveBeenCalledTimes(1));
    expect(startTurn.mock.calls[0]![1].webEnabled).toBeUndefined();

    // Enable External + switch to No document -> requests tool-capable thinking (noDocument omitted) and submits webEnabled: true
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    const mode = screen.getByRole("combobox", { name: "Assistant mode" });
    fireEvent.change(mode, { target: { value: "deep" } });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "general" } });
    await waitFor(() => {
      const lastCall = thinkingAvailability.mock.calls.at(-1);
      expect(lastCall?.[2]).toBeUndefined();
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "External only question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(startTurn).toHaveBeenCalledTimes(2));
    expect(startTurn.mock.calls[1]![1].scope).toEqual({ kind: "none" });
    expect(startTurn.mock.calls[1]![1].webEnabled).toBe(true);
    expect(startTurn.mock.calls[1]![1].workspace.assistantMode).toBe("deep");

    await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "false"));
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    // Switching to Current page disables External toggle
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "page" } });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.change(screen.getByRole("combobox", { name: "Context scope" }), { target: { value: "auto" } });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "false"));
    expect(mode).toHaveValue("deep");
  });

  it.each([true, false])("keeps one-turn public lookup separate from source management (desktop=%s)", async desktop => {
    if (desktop) vi.stubGlobal("__AC_DESKTOP__", { workstation: { kind: "workspace" } });
    const startTurn = vi.fn<AgentSessionApi["startTurn"]>(async () => ({ conversation: conversation(2), run: run("completed"), dropped: null }));
    const openResearchSources = vi.fn();
    const researchSources = {
      settings: vi.fn(async () => ({ vaultAvailable: false, templates: [], definitions: [], accounts: [], recentSearches: [] })),
      federatedSearch: vi.fn(), readPublicWebpage: vi.fn(),
    };
    const { api } = fixture(sessionApi({ startTurn }), { researchSources: researchSources as unknown as NonNullable<AcademicCloudApi["researchSources"]> });
    render(tree(api, { module: "library", openResearchSources }));
    await openDock(!desktop);
    if (desktop) fireEvent.click(screen.getByText("Scope & model"));
    const sources = screen.queryByRole("button", { name: "Research sources" });
    if (desktop) {
      expect(sources).toBeNull();
      expect(screen.queryByText(/Public webpages, academic databases/)).toBeNull();
    } else expect(sources).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "External" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle.title).toMatch(/public websites/i);
    fireEvent.click(toggle);
    expect(screen.getByText(/Public webpages, academic databases/)).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(openResearchSources).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "Read the journal's submission guidelines" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    expect(startTurn.mock.calls[0]![1]).toMatchObject({ scope: { kind: "auto" }, webEnabled: true });
    await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "false"));
    expect(researchSources.readPublicWebpage).not.toHaveBeenCalled();
    expect(researchSources.federatedSearch).not.toHaveBeenCalled();
  });

  it.each([true, false])("directs clients without AI-permitted connections to the available menu (desktop=%s)", async desktop => {
    if (desktop) vi.stubGlobal("__AC_DESKTOP__", { workstation: { kind: "workspace" } });
    const openResearchSources = vi.fn();
    const session = sessionApi();
    const researchSources = {
      settings: vi.fn(async () => ({
        vaultAvailable: true,
        templates: [],
        definitions: [{
          id: "def-forbidden", templateKey: null, revision: 1, origin: "https://archive.example",
          manifest: {
            version: 1 as const, label: "No-AI Archive", baseUrl: "https://archive.example",
            search: { method: "GET" as const, path: "/works", params: { q: "{query}" }, pageSize: 25, pagination: { kind: "offset" as const }, maxPages: 4, auth: { kind: "none" as const } },
            results: { items: "/items", total: "/total", fields: { id: "/id", title: "/title" } },
            licence: { fulltext: "link" as const, aiProcessing: "forbidden" as const, cache: "none" as const },
          },
          createdAt: "2026-11-24T00:00:00Z", updatedAt: "2026-11-24T00:00:00Z", archivedAt: null,
        }],
        accounts: [{
          id: "src-forbidden", definitionId: "def-forbidden", label: "No-AI Archive", enabled: true, revision: 1,
          credentialStatus: "none" as const, credentialRevision: 0, createdAt: "2026-11-24T00:00:00Z", updatedAt: "2026-11-24T00:00:00Z", archivedAt: null,
        }],
        recentSearches: [],
      })),
    };
    const { api } = fixture(session, { researchSources: researchSources as unknown as NonNullable<AcademicCloudApi["researchSources"]> });
    render(tree(api, { module: "library", openResearchSources }));
    await openDock(!desktop);

    const toggle = screen.getByRole("button", { name: "External" });
    expect(toggle).toHaveAttribute("data-unavailable", "true");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    if (desktop) {
      expect(openResearchSources).not.toHaveBeenCalled();
      expect(await screen.findByText(/Research → Research sources/)).toBeInTheDocument();
    } else expect(openResearchSources).toHaveBeenCalledOnce();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("commits a desktop OCR catalogue proposal directly on Core without resuming the model", async () => {
    const waitingRun = {
      runId: "run-cat-1", turnId: "turn-cat-1", conversationId: "conv-1", status: "waiting_approval", revision: 2,
      lastEventSequence: 3, pendingApprovalIds: ["app-cat-1"], completedOperationReceiptIds: [], deadline: "2030-01-01T00:00:00.000Z",
      readerPage: true as const, transient: true as const,
    };
    const completedRun = { ...waitingRun, status: "completed", revision: 3, lastEventSequence: 5, pendingApprovalIds: [], completedOperationReceiptIds: ["rcpt-cat-1"] };
    let settled = false;
    const confirmDecision = vi.fn(async () => ({ id: "app-cat-1", operationKey: "op-key-cat-1" }));
    const commitCatalogueDecision = vi.fn(async () => { settled = true; return { metadataVersion: "meta-v2" }; });
    const resumeRun = vi.fn(async () => waitingRun);
    const session = sessionApi({
      getConversation: vi.fn(async () => ({
        contractVersion: 1 as const, conversationId: "conv-1", revision: 2, accountId: "member-one",
        messages: [{ id: "m1", turnId: "turn-cat-1", role: "user" as const, content: "", state: "complete" as const, referencedObjectIds: [], runId: null }],
        objects: [],
      })),
      runSnapshot: vi.fn(async () => ({
        run: settled ? completedRun : waitingRun,
        output: { turnId: "turn-cat-1", content: "", state: settled ? "completed" : "waiting_approval" },
        events: [],
      })),
      runDecisions: vi.fn(async () => settled ? [] : [{
        proposal: {
          id: "prop-cat-1", runId: "run-cat-1", operation: "catalogue_patch",
          before: { canonicalTitle: "Old" }, after: { canonicalTitle: "Verified Steppe Title" },
          evidenceReceiptIds: ["rcpt-ocr-1", "rcpt-meta-1"], digest: "a".repeat(64), expiresAt: "2030-01-01T00:00:00.000Z",
        },
        libraryId: "lib-1", approvalId: "app-cat-1", approvalState: "pending" as const,
        clientExecution: false, directCatalogueCommit: true as const,
      }]),
      confirmDecision,
      commitCatalogueDecision,
      resumeRun,
    });
    window.localStorage.setItem("academiccloud.agent-session.member-one", JSON.stringify({ conversationId: "conv-1", activeRunId: "run-cat-1" }));
    const { api } = fixture(session);
    render(tree(api, reader()));
    await openDock(false);

    expect(await screen.findByText(/Writes only the confirmed catalogue metadata without storing raw OCR/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and apply" }));

    await waitFor(() => expect(commitCatalogueDecision).toHaveBeenCalledWith("prop-cat-1", "app-cat-1", "op-key-cat-1"));
    expect(confirmDecision).toHaveBeenCalledWith("prop-cat-1", "a".repeat(64));
    expect(resumeRun).not.toHaveBeenCalled();
    expect(await screen.findByText("Confirmed and saved catalogue metadata.")).toBeInTheDocument();
    window.localStorage.removeItem("academiccloud.agent-session.member-one");
  });

  it("opens data sharing settings before sending and on 403 device_model_budget_required without requiring a spending limit", async () => {
    const openSettings = vi.fn();
    vi.stubGlobal("__AC_DESKTOP__", { localCore: { request: vi.fn(), session: vi.fn() } });
    try {
      const preSession = sessionApi({
        thinkingAvailability: vi.fn(async () => [{ mode: null, status: "approval_required" as const }]),
      });
      const first = render(tree(fixture(preSession).api, reader({ openSettings })));
      await openDock();
      expect(await screen.findByText(/Check model access and data sharing permission/iu)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
      expect(openSettings).toHaveBeenCalledTimes(1);
      first.unmount();

      const errSession = sessionApi({
        startTurn: vi.fn(async () => { throw Object.assign(new Error("budget required"), { status: 403, code: "device_model_budget_required" }); }),
      });
      render(tree(fixture(errSession, { agentContext: { source: vi.fn(async () => locator) } }).api, reader({ openSettings })));
      await openDock();
      fireEvent.change(screen.getByRole("textbox", { name: "Message the research assistant" }), { target: { value: "hi" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/You have not allowed this model yet/iu);
      fireEvent.click(within(alert).getByRole("button", { name: "Open model settings" }));
      expect(openSettings).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

});

it("keeps the same dock inside research tools and uses only the project selected there",async()=>{
  const session=sessionApi(),{api}=fixture(session,{
    manuscripts:{listProjects:async()=>[{id:"a",title:"Project A"},{id:"b",title:"Project B"}]} as unknown as NonNullable<AcademicCloudApi["manuscripts"]>,
    scholarlyV2:{listGlossary:async()=>[]} as unknown as NonNullable<AcademicCloudApi["scholarlyV2"]>,
  });
  render(<LanguageProvider><ThemeProvider><GlobalAssistantProvider workspaceNavigation accountId="member-one" api={api}>
    <Publisher value={{module:"research",projectId:"z",manuscriptId:"hidden",word:{revision:4}}}/>
    <ScholarlyStudioDialog api={api} initialTab="glossary" initialProjectId="a" open onClose={vi.fn()} zh={false}/>
  </GlobalAssistantProvider></ThemeProvider></LanguageProvider>);
  const dialog=await screen.findByRole("dialog",{name:"Research tools"});
  const project=await screen.findByLabelText("Active Project");
  await act(async()=>{fireEvent.click(screen.getByRole("button",{name:"AI assistant"}));await import("./global-assistant.tsx");});
  const input=await screen.findByRole("textbox",{name:"Message the research assistant"});
  expect(dialog.contains(input)).toBe(true);
  fireEvent.change(project,{target:{value:"b"}});
  fireEvent.change(input,{target:{value:"Check the terms."}});
  const send=screen.getByRole("button",{name:"Send message"});
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  const nav=vi.mocked(session.startTurn).mock.calls[0]![1].workspace.navigation;
  expect(nav.researchProjectId).toBe("b");
  expect(nav.manuscriptId).toBeUndefined();
  expect(nav.word).toBeUndefined();
});

it("distinguishes an inline revision from a comment with the same file ID and releases it when the caret moves",async()=>{
  const session=sessionApi(),{api}=fixture(session);
  const anchor={blockId:"p1",context:"Text revised",start:5,end:12};
  const doc={schemaVersion:1 as const,pageSettings:DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
    blocks:[{type:"paragraph" as const,id:"p1",children:[{type:"text" as const,text:anchor.context}]}],
    wordReview:{comments:[{id:"same",anchor:{...anchor,start:0,end:4},text:"private comment",author:"Lee",done:false}],
      revisions:[{id:"same",anchor,kind:"insert" as const,text:"revised",author:"Yu"}]}};
  const change=vi.fn();
  const {container}=render(<LanguageProvider><ThemeProvider>
    <GlobalAssistantProvider workspaceNavigation accountId="member-one" api={api}>
      <TiptapWordEditor manuscriptId="draft-1" title="Test paper" document={doc} zh={false} onChange={change}
        assistantDocument={{revision:9,projectId:"project-1",projectTitle:"Test project",saved:true}}/>
    </GlobalAssistantProvider>
  </ThemeProvider></LanguageProvider>);
  const editor=(container.querySelector(".ProseMirror") as HTMLElement & {editor:Editor}).editor;
  fireEvent.click(container.querySelector(".shared-word-insert")!);
  expect(container.querySelector('article[aria-current="true"]')).toHaveTextContent("Yu");
  await act(async()=>{fireEvent.click(screen.getByRole("button",{name:"AI assistant"}));await import("./global-assistant.tsx");});
  await screen.findByText(/Current review/);
  act(()=>{editor.commands.setTextSelection(4);});
  await waitFor(()=>expect(screen.queryByText(/Current review/)).toBeNull());
  fireEvent.click(container.querySelector(".shared-word-comment")!);
  expect(container.querySelector('article[aria-current="true"]')).toHaveTextContent("Lee");
  fireEvent.change(await screen.findByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Check this comment."}});
  const send=screen.getByRole("button",{name:"Send message"});
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  const turn=vi.mocked(session.startTurn).mock.calls[0]![1];
  expect(turn.workspace.navigation.word).toEqual({revision:9,reviewId:"same",reviewKind:"comment"});
  expect(JSON.stringify(turn)).not.toContain("private comment");
  expect(change).not.toHaveBeenCalled();
});

it.each(["private","shared"])("sends the %s Word list cursor to Deep Research without copying the list",async kind=>{
  const session=sessionApi(),{api}=fixture(session);
  const shared=kind==="shared";
  const doc={schemaVersion:1 as const,pageSettings:DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
    blocks:[{type:"list" as const,id:"list1",ordered:false,items:["First","Unpublished"].map(text=>[{type:"text" as const,text}])}]};
  render(<LanguageProvider><ThemeProvider>
    <GlobalAssistantProvider workspaceNavigation accountId="member-one" api={api}>
      <TiptapWordEditor manuscriptId={shared?"sme_book":"draft-1"} title="Test paper" document={doc} zh={false} onChange={vi.fn()}
        {...(shared && {collaboration:{mode:"read" as const,toolbar:()=>null,panel:null,bind:vi.fn(),propose:()=>false}})}
        assistantDocument={{revision:9,saved:true,...(shared?{sharedId:"share",projectTitle:"Visible brief"}:{projectId:"project-1"})}}/>
    </GlobalAssistantProvider>
  </ThemeProvider></LanguageProvider>);
  const editor=(document.querySelector(".ProseMirror") as HTMLElement & {editor:Editor}).editor;
  let cursor=-1;
  editor.state.doc.descendants((node,pos)=>{if(node.text==="Unpublished") cursor=pos+2;});
  expect(cursor).toBeGreaterThan(0);
  act(()=>{editor.commands.setTextSelection(cursor);});
  await act(async()=>{fireEvent.click(screen.getByRole("button",{name:"AI assistant"}));await import("./global-assistant.tsx");});
  expect(await screen.findByText(/Cursor position/)).toBeVisible();
  if(shared) expect(screen.getByText("Shared project · Visible brief")).toBeVisible();
  fireEvent.change(screen.getByRole("combobox",{name:"Assistant mode"}),{target:{value:"deep"}});
  fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Check this item."}});
  const send=screen.getByRole("button",{name:"Send message"});
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  const turn=vi.mocked(session.startTurn).mock.calls[0]![1];
  expect(turn.workspace.assistantMode).toBe("deep");
  expect(turn.workspace.navigation.word).toEqual({revision:9,blockIndex:0,blockId:"list1",anchor:{item:1,start:2,end:2},
    ...(shared && {editionId:"sme_book",sharedId:"share"})});
  expect(turn.workspace.navigation.researchProjectId).toBe(shared?undefined:"project-1");
  expect(turn.workspace.navigation.manuscriptId).toBe(shared?undefined:"draft-1");
  expect(JSON.stringify(turn)).not.toContain("Visible brief");
  expect(JSON.stringify(turn)).not.toContain("Unpublished");
});

it("returns from split reading to the originating pane and never to a replaced draft", async()=>{
  const session=sessionApi(),{api}=fixture(session);
  const returnToWord=vi.fn();
  function Split({id}:{id:string}) {
    usePublishAssistantContext(reader(),30);
    usePublishAssistantContext({module:"research",manuscriptId:id,projectId:"p",title:"Witness "+id,
      splitWriting:true,focusWriting:returnToWord,word:{revision:1}},20);
    return <><div className="tt-word-shell"><button>Type</button><AssistantButton zh={false}/></div><button className="pdf-reader__viewport">Read</button></>;
  }
  const view=(id:string)=><LanguageProvider><ThemeProvider>
    <GlobalAssistantProvider accountId="member-one" api={api}><Split id={id}/></GlobalAssistantProvider>
  </ThemeProvider></LanguageProvider>;
  const {rerender}=render(view("A"));
  const open=async(label:string)=>{
    const target=screen.getByText(label);
    target.focus();
    fireEvent.keyDown(target,{altKey:true,code:"KeyJ",key:"j"});
    await waitFor(()=>expect(screen.getByRole("textbox",{name:"Message the research assistant"})).toHaveFocus());
  };
  const close=()=>fireEvent.click(screen.getByRole("button",{name:"Collapse assistant"}));
  await open("Read");
  expect(screen.getByTitle("Witness A")).toHaveTextContent("Witness A");
  close();
  expect(screen.getByText("Read")).toHaveFocus();
  expect(returnToWord).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:"AI assistant"}));
  close();
  expect(returnToWord).toHaveBeenCalledOnce();
  returnToWord.mockClear();
  await open("Type");
  close();
  expect(returnToWord).toHaveBeenCalledOnce();
  await open("Type");
  rerender(view("B"));
  expect(await screen.findByTitle("Witness B")).toBeVisible();
  close();
  expect(returnToWord).toHaveBeenCalledOnce();
  expect(session.startTurn).not.toHaveBeenCalled();
});

it("reopens Word from history at the composer and preserves an explicit restriction until the author changes it",async()=>{
  const session=sessionApi(),{api}=fixture(session);
  const doc={schemaVersion:1 as const,pageSettings:DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
    blocks:[{type:"paragraph" as const,id:"p1",children:[{type:"text" as const,text:"Selected words"}]}]};
  const view=render(<LanguageProvider><ThemeProvider>
    <GlobalAssistantProvider workspaceNavigation accountId="member-one" api={api}>
      <TiptapWordEditor manuscriptId="draft-1" title="Test paper" document={doc} zh={false} onChange={vi.fn()}
        assistantDocument={{revision:9,projectId:"project-1",saved:true}}/>
    </GlobalAssistantProvider>
  </ThemeProvider></LanguageProvider>);
  const body=view.container.querySelector(".ProseMirror") as HTMLElement & {editor:Editor};
  act(()=>{body.editor.commands.setTextSelection({from:1,to:9});});
  const launch=screen.getByRole("button",{name:"AI assistant"});
  await act(async()=>{fireEvent.click(launch);await import("./global-assistant.tsx");});
  const message="Check this quotation.";
  fireEvent.change(await screen.findByRole("textbox",{name:"Message the research assistant"}),{target:{value:message}});
  fireEvent.click(screen.getByRole("button",{name:"Remove context scope"}));
  const history=screen.getByRole("button",{name:"Conversations"});
  await waitFor(()=>expect(history).toBeEnabled());
  fireEvent.click(history);
  fireEvent.click(screen.getByRole("button",{name:"Collapse assistant"}));
  expect(body).toHaveFocus();
  expect(body.editor.state.selection).toMatchObject({from:1,to:9});
  fireEvent.keyDown(body,{altKey:true,code:"KeyJ",key:"j"});
  const input=await screen.findByRole("textbox",{name:"Message the research assistant"});
  expect(input).toHaveFocus();
  expect(input).toHaveValue(message);
  expect(screen.getByRole("combobox",{name:"Context scope"})).toHaveValue("general");
  expect(screen.queryByText(/Selected passage/)).toBeNull();
  fireEvent.change(screen.getByRole("combobox",{name:"Assistant mode"}),{target:{value:"deep"}});
  const askAgain=async()=>{
    act(()=>{body.focus();body.editor.commands.setTextSelection({from:10,to:15});});
    expect(launch).toHaveTextContent("Ask AI");
    fireEvent.click(launch);
    const field=await screen.findByRole("textbox",{name:"Message the research assistant"});
    expect(field).toHaveFocus();
    expect(field).toHaveValue(message);
    expect(screen.getByRole("combobox",{name:"Assistant mode"})).toHaveValue("deep");
    expect(screen.getByRole("combobox",{name:"Context scope"})).toHaveValue("general");
  };
  await askAgain();
  fireEvent.click(screen.getByRole("button",{name:"Conversations"}));
  await askAgain();
  fireEvent.click(screen.getByRole("button",{name:"Use automatic scope"}));
  expect(await screen.findByText(/Selected passage/)).toBeVisible();
  expect(session.startTurn).not.toHaveBeenCalled();
  const send=screen.getByRole("button",{name:"Send message"});
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  const turn=vi.mocked(session.startTurn).mock.calls[0]![1];
  expect(turn.workspace.navigation.word).toMatchObject({revision:9,blockId:"p1",anchor:{start:9,end:14}});
  expect(turn.workspace.assistantMode).toBe("deep");
  expect(turn.scope).toEqual({kind:"auto"});
  expect(turn.webEnabled).not.toBe(true);
});

it("hands the exact saved Word selection to Deep Research and previews the actual proposed location locally",async()=>{
  const anchor={manuscriptId:"draft-1",manuscriptTitle:"Test paper",revision:9};
  const decision: AgentDecision = {libraryId:"library-1",approvalId:"approval-1",approvalState:"pending",clientExecution:false,
    proposal:{id:"proposal-1",runId:"run-1",operation:"catalogue_patch",before:anchor,
      after:{...anchor,action:"patch_manuscript_text",edits:[{op:"insert",after:1,block:{type:"paragraph",text:"New passage"}}]},
      evidenceReceiptIds:[],digest:"digest-0123456789abcdef",expiresAt:"2099-01-01T00:00:00.000Z"}};
  const session=sessionApi({runSnapshot:vi.fn(async()=>waitingApproval("approval-1")),runDecisions:vi.fn(async()=>[decision])});
  const {api}=fixture(session);
  const doc={schemaVersion:1 as const,pageSettings:DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
    blocks:[{type:"paragraph" as const,id:"p1",children:[{type:"text" as const,text:"An unpublished source"}]}]};
  const draft=(saved:boolean)=><LanguageProvider><ThemeProvider>
    <GlobalAssistantProvider workspaceNavigation accountId="member-one" api={api}>
      <TiptapWordEditor manuscriptId="draft-1" title="Test paper" document={doc} zh={false} onChange={vi.fn()}
        assistantDocument={{revision:9,projectId:"project-1",projectTitle:"Test project",saved}}/>
    </GlobalAssistantProvider>
  </ThemeProvider></LanguageProvider>;
  const view=render(draft(false));
  const editor=(document.querySelector(".ProseMirror") as HTMLElement & {editor:Editor}).editor;
  act(()=>{editor.commands.setTextSelection({from:4,to:15});});
  await act(async()=>{fireEvent.click(screen.getByRole("button",{name:"AI assistant"}));await import("./global-assistant.tsx");});
  const input=await screen.findByRole("textbox",{name:"Message the research assistant"});
  fireEvent.change(input,{target:{value:"Check this evidence."}});
  expect(screen.getByRole("button",{name:"Send message"})).toBeDisabled();
  expect(session.startTurn).not.toHaveBeenCalled();
  view.rerender(draft(true));
  expect(await screen.findByText(/Selected passage/)).toBeVisible();
  fireEvent.change(screen.getByRole("combobox",{name:"Assistant mode"}),{target:{value:"deep"}});
  const send=screen.getByRole("button",{name:"Send message"});
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  const turn=vi.mocked(session.startTurn).mock.calls[0]![1];
  expect(turn.workspace).toMatchObject({assistantMode:"deep",navigation:{manuscriptId:"draft-1",researchProjectId:"project-1",
    word:{revision:9,blockIndex:0,blockId:"p1",anchor:{start:3,end:14}}}});
  expect(JSON.stringify(turn)).not.toContain("unpublished");
  const excerpt=/after original paragraph 1 · “An unpublished source”/;
  expect(await screen.findByText(excerpt)).toBeVisible();
  view.rerender(draft(false));
  await waitFor(()=>expect(screen.queryByText(excerpt)).toBeNull());
  expect(JSON.stringify(decision)).not.toContain("unpublished");
  expect(session.confirmDecision).not.toHaveBeenCalled();
});

it.each(["communication","notifications","preview"])("keeps the current %s surface in auto without attaching its contents",async module=>{
  const session=sessionApi(),{api}=fixture(session);
  render(tree(api,{module,title:"Unpublished subject"}));
  await openDock();
  fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Find a source."}});
  const send=screen.getByRole("button",{name:"Send message"});
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  const turn=vi.mocked(session.startTurn).mock.calls[0]![1];
  expect(turn.scope).toEqual({kind:"auto"});
  expect(turn.workspace.navigation).toEqual({module,libraryId:null,projectId:null,collectionId:null,search:{query:"",filters:{}}});
  expect(turn.workspace.reader).toBeNull();
  expect(JSON.stringify(turn)).not.toContain("Unpublished subject");
});

it.each(["auto","general","remove"])("keeps the shared Word target separate from private writing and honors %s context",async scope=>{
  const session=sessionApi(),{api}=fixture(session);
  const word={revision:6,editionId:"sme_book",sharedId:"share",reviewId:"word_change_1"};
  render(tree(api,{module:"research",title:"Shared paper",word}));
  await openDock();
  expect(screen.getByText(/Current review/)).toBeVisible();
  if(scope==="general") fireEvent.change(screen.getByRole("combobox",{name:"Context scope"}),{target:{value:"general"}});
  if(scope==="remove") fireEvent.click(screen.getByRole("button",{name:"Remove position"}));
  fireEvent.change(screen.getByRole("textbox",{name:"Message the research assistant"}),{target:{value:"Check the edit."}});
  const send=screen.getByRole("button",{name:"Send message"});
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledOnce());
  const nav=vi.mocked(session.startTurn).mock.calls[0]![1].workspace.navigation;
  expect(nav.word).toEqual(scope==="auto"?word:scope==="remove"?{revision:6,editionId:"sme_book",sharedId:"share"}:undefined);
  expect(nav.manuscriptId).toBeUndefined();
  expect(nav.researchProjectId).toBeUndefined();
});

it("isolates submission excerpts and checks destination, current access and edits before sending",async()=>{
  const session=sessionApi(),{api}=fixture(session);
  const source=new AbortController(),verify=vi.fn(async()=>true);
  function Review(){
    const broker=useAssistantBroker()!;
    return <button onClick={()=>broker.ask({scope:"general",message:"private excerpt",send:false,
      reviewDraft:{signal:source.signal,verify}})}>Stage submission</button>;
  }
  render(<LanguageProvider><ThemeProvider><GlobalAssistantProvider accountId="member-one" api={api}>
    <Review/><Publisher value={{module:"library"}}/>
  </GlobalAssistantProvider></ThemeProvider></LanguageProvider>);
  await openDock();
  const box=screen.getByRole("textbox",{name:"Message the research assistant"});
  fireEvent.change(box,{target:{value:"other draft"}});
  const stage=screen.getByText("Stage submission");
  fireEvent.click(stage);
  expect(box).toHaveValue("private excerpt");
  const permission=await screen.findByRole("checkbox",{name:/agree to send this review to DeepSeek at https:\/\/synthetic.example/});
  const send=screen.getByRole("button",{name:"Send message"});
  expect(send).toBeDisabled();
  fireEvent.keyDown(box,{key:"Enter"});
  expect(verify).not.toHaveBeenCalled();
  expect(session.startTurn).not.toHaveBeenCalled();
  fireEvent.click(permission);
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.change(box,{target:{value:"edited private excerpt"}});
  expect(permission).not.toBeChecked();
  expect(send).toBeDisabled();
  fireEvent.click(permission);
  verify.mockResolvedValueOnce(false);
  fireEvent.click(send);
  await waitFor(()=>expect(box).toHaveValue("other draft"));
  expect(session.startTurn).not.toHaveBeenCalled();
  expect(JSON.stringify(sessionStorage)).not.toContain("private excerpt");
  fireEvent.click(stage);
  expect(box).toHaveValue("private excerpt");
  fireEvent.click(screen.getByRole("button",{name:"Remove review draft"}));
  expect(box).toHaveValue("other draft");
  fireEvent.click(stage);
  fireEvent.click(await screen.findByRole("checkbox",{name:/agree to send this review/}));
  await waitFor(()=>expect(send).toBeEnabled());
  fireEvent.click(send);
  await waitFor(()=>expect(session.startTurn).toHaveBeenCalledTimes(1));
  expect(vi.mocked(session.startTurn).mock.calls[0]![1]).toMatchObject({
    message:"private excerpt",scope:{kind:"none"},profileId:"profile-1",
    submissionReview:{profileRevision:3,credentialRevision:2},
  });
  await waitFor(()=>expect(box).toHaveValue("other draft"));
  fireEvent.click(stage);
  act(()=>source.abort());
  expect(box).toHaveValue("other draft");
});

it("splits oversized table requests without a second confirmation and never accepts a rename", async()=>{
  const session=sessionApi();
  const entries=Array.from({length:6},(_,i)=>({sourceId:"s"+i,holding:{file:{id:String(i),displayName:i+".pdf",mediaType:"application/pdf"}}}));
  const saved:string[]=[];
  const catalogueMatchPage=vi.fn(async()=>({entries,nextCursor:null}));
  const discoverLibraryCatalogue=vi.fn();
  const previewCatalogueTable=vi.fn(async(_lib,part)=>{
    if(part.length>3||part[0].resourceId==="3") throw new ApiError(413,"too_large");
    return {skipped:[],preview:{planId:"p",items:part.map((row:{resourceId:string;filename:string;title:string})=>({
      resourceId:row.resourceId,currentFilename:row.filename,proposedFilename:row.resourceId==="4"?"other.pdf":row.filename,
      category:"review",identityMatch:true,canonicalTitle:row.title,requiresAcknowledgement:{clear:false,humanConflict:false},previewVersion:"v",
    }))}};
  });
  const applyCatalogBatchResults=vi.fn(async(_lib,_id,items)=>{
    if(items.length>1) throw new ApiError(413,"too_large");
    saved.push(items[0].resourceId);
    return {results:[{...items[0],status:"applied"}]};
  });
  const {api}=fixture(session,{catalogueMatchPage,discoverLibraryCatalogue,previewCatalogueTable,applyCatalogBatchResults} as unknown as Partial<AcademicCloudApi>);
  render(tree(api,{module:"library",libraryId:"library",catalogueApplied:vi.fn()}));
  await openDock();
  const text="文件名,题名,类型\n"+entries.map(({holding})=>holding.file.displayName+",标题,论文").join("\n");
  fireEvent.change(screen.getByLabelText("Choose assistant attachment"),{target:{files:[new File([text],"books.csv")]}});
  fireEvent.click(await screen.findByText("Confirm saving 6"));
  await screen.findByText(/4 saved/);
  expect(saved).toEqual(["0","1","2","5"]);
  expect(screen.getByText(/2 not saved/)).toBeVisible();
  expect(catalogueMatchPage).toHaveBeenCalledOnce();
  expect(discoverLibraryCatalogue).not.toHaveBeenCalled();
  expect(session.startTurn).not.toHaveBeenCalled();
});
