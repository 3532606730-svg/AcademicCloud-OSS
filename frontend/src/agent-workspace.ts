import { isContextOnlyModule, WORKSPACE_MODULES as MODULES, type SourceVersion, type WorkspaceContext } from "../../backend/src/research-agent/contracts.ts";
import type { AgentSourceLocator } from "./agent-context-api.ts";

type DockModule = typeof MODULES[number];
const isModule = (value: string): value is DockModule => (MODULES as readonly string[]).includes(value);
const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);

export interface AgentWorkspaceInput {
  /** The App Shell's current module, as published to the assistant. */
  module: string;
  libraryId?: string | null | undefined;
  researchProjectId?: string | undefined;
  savedSearchId?: string | undefined;
  manuscriptId?: string | undefined;
  word?: WorkspaceContext["navigation"]["word"];
  collectionId?: string | undefined;
  selectedHoldings?: WorkspaceContext["navigation"]["selectedHoldings"];
  search?: WorkspaceContext["navigation"]["search"] | undefined;
  /** The physical page the Reader shows, when it shows one. */
  page?: number | undefined;
  /** Core's advisory locator for the open source; null when none is verified. */
  locator: AgentSourceLocator | null;
  /** Advisory: whether the page currently has native text. A tool still reads the actual result. */
  textReady?: boolean | undefined;
  /** This tab's session identity, stable across turns. */
  clientSessionId: string;
  /** Monotonic per conversation, so Core can tell one frozen workspace from the next. */
  revision: number;
}

/**
 * The workspace a turn freezes (ADR-067). It names only what the App Shell can prove: the module, the library and collection the member
 * has open, and — when Core returned a verified locator for the open source — that source and page. It never invents a selection handle
 * (Core issues those) and never borrows a locator for a different source, so a frozen workspace cannot claim a page the member is not on.
 */
type ReaderWorkspace = NonNullable<WorkspaceContext["reader"]>;

export function agentWorkspace(input: AgentWorkspaceInput): WorkspaceContext {
  const module = isModule(input.module) ? input.module : "other";
  if (isContextOnlyModule(module)) return {
    contractVersion:1, clientSessionId:input.clientSessionId, revision:input.revision, reader:null, tasks:[],
    navigation:{module,libraryId:null,projectId:null,collectionId:null,search:{query:"",filters:{}}},
  };
  const source: SourceVersion | null = input.locator?.source ?? null;
  const page = input.page;
  const reader: ReaderWorkspace | null = source !== null && Number.isSafeInteger(page) && (page as number) > 0
    ? { source, physicalPage: page as number, selections: [], nativeTextAvailable: input.textReady === true, ocrResultId: null }
    : null;
  const libraryId = isId(input.libraryId) ? input.libraryId : isId(input.locator?.libraryId) ? input.locator?.libraryId ?? null : null;
  return {
    contractVersion: 1,
    clientSessionId: input.clientSessionId,
    revision: input.revision,
    navigation: {
      module,
      libraryId,
      ...(input.module === "library" && libraryId && input.selectedHoldings?.length ? { selectedHoldings: input.selectedHoldings.map(item => ({ ...item })) } : {}),
      projectId: null,
      ...(isId(input.savedSearchId) ? { savedSearchId: input.savedSearchId } : {}),
      ...(isId(input.researchProjectId) ? { researchProjectId: input.researchProjectId } : {}),
      ...(isId(input.researchProjectId) && isId(input.manuscriptId) ? { manuscriptId: input.manuscriptId } : {}),
      ...(input.word && (input.word.editionId ? isId(input.word.editionId) && !input.researchProjectId && !input.manuscriptId :
        isId(input.researchProjectId) && isId(input.manuscriptId)) && {word:input.word}),
      collectionId: isId(input.collectionId) ? input.collectionId : null,
      search: input.search ?? { query: "", filters: {} },
    },
    reader,
    tasks: [],
  };
}

/** A tab-scoped session id Core can use to tell two browsers apart; kept in sessionStorage, never in the URL or a cookie. */
export function dockSessionId(storage: Pick<Storage, "getItem" | "setItem"> | null): string {
  try {
    const existing = storage?.getItem("academiccloud.agent-client-session");
    if (existing && isId(existing)) return existing;
    const created = globalThis.crypto.randomUUID();
    storage?.setItem("academiccloud.agent-client-session", created);
    return created;
  } catch { return globalThis.crypto.randomUUID(); }
}
