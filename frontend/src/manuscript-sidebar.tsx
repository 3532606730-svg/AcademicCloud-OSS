import {useState} from "react";
import { useAssistantBroker } from "./assistant-context.tsx";
import type { AcademicCloudApi } from "./api.ts";
import { ManuscriptLibrarySearch } from "./manuscript-library-search.tsx";
import type { LibraryCitationRequest } from "./manuscript-project-citation.ts";
import type { Language } from "./i18n.ts";
import type {
  EvidenceCardView,
  ManuscriptRevisionView,
  ProjectSourceView,
} from "./manuscript-api.ts";
import { ManuscriptAiAssistant, type ApplyWritingSuggestion } from "./manuscript-ai-assistant.tsx";
import { ManuscriptCitationList, type ProjectCitationActions } from "./manuscript-citation-list.tsx";
import type { OpenSourcePageTarget } from "./writing-source-navigation.ts";

export type { OpenSourcePageTarget } from "./writing-source-navigation.ts";

export type SidebarTab = "library" | "sources" | "evidence" | "ai" | "revisions";

interface Props extends ProjectCitationActions {
  tab: SidebarTab;
  setTab: (tab: SidebarTab) => void;
  api: AcademicCloudApi;
  language: Language;
  projectTitle: string;
  projectId?: string;
  manuscriptId?: string;
  defaultLibraryId?: string | null;
  sources: ProjectSourceView[];
  evidence: EvidenceCardView[];
  revisions: ManuscriptRevisionView[];
  activeBlockId: string;
  activeBlockIndex: number;
  selectedBlockText: string;
  onCiteLibrary?: (input: LibraryCitationRequest) => void;
  onRestoreRevision: (revision: number) => void;
  onApplySuggestion: ApplyWritingSuggestion;
}

export function ManuscriptRevisionList({zh,revisions,onRestoreRevision,current,disabled}:
  Pick<Props,"revisions"|"onRestoreRevision"> & {zh:boolean;current?:number;disabled?:boolean}) {
  const [confirm,setConfirm]=useState<number|null>(null);
  return (
    <div className="ms-card-list">
      {revisions.length >= 50 && <p className="ms-muted-note">{zh ? "仅显示最近加载的版本，更早的快照可能未列出。" : "Only recent versions are shown. Earlier snapshots may be missing from this list."}</p>}
      {revisions.length === 0 ? (
        <p className="ms-muted-note">{zh ? "保存后将自动生成可恢复的版本历史。" : "Saved snapshots will appear here."}</p>
      ) : (
        revisions.map((rev) => (
          <article key={rev.id} className="ms-mini-card">
            <div className="ms-mini-card-head">
              <strong>{zh ? `修订 #${rev.revision}` : `Revision #${rev.revision}`}</strong>
              <span className="ms-mini-meta">{rev.wordCount} {zh ? "字" : "words"} · {rev.footnoteCount} {zh ? "注释" : "notes"}</span>
            </div>
            {rev.changeSummary && <p className="ms-mini-meta">{rev.changeSummary}</p>}
            <p className="ms-mini-meta">{new Date(rev.createdAt).toLocaleString()}</p>
            {current!==undefined && confirm===rev.revision ? <>
              <p>{zh ? "将此版本恢复为新版本？当前已保存版本会保留，未提交的批注草稿会关闭。" :
                "Restore as a new version? The current saved version will remain available. Unsent comment drafts will close."}</p>
              <button type="button" className="tt-btn" disabled={disabled} onClick={()=>{setConfirm(null);onRestoreRevision(rev.revision);}}>
                {zh ? "确认恢复" : "Confirm restore"}
              </button>
              <button type="button" className="tt-btn" onClick={()=>setConfirm(null)}>{zh ? "取消" : "Cancel"}</button>
            </> : <button
              type="button"
              className="button button--quiet ms-mini-btn"
              disabled={disabled || current===rev.revision}
              onClick={() => current===undefined ? onRestoreRevision(rev.revision) : setConfirm(rev.revision)}
            >
              {current===rev.revision ? (zh ? "当前版本" : "Current version") : zh ? "恢复此版本" : "Restore"}
            </button>}
          </article>
        ))
      )}
    </div>
  );
}

export function ManuscriptRightSidebar({
  tab,
  setTab,
  api,
  language,
  projectTitle,
  projectId,
  manuscriptId,
  defaultLibraryId = null,
  sources,
  evidence,
  revisions,
  activeBlockId,
  activeBlockIndex,
  selectedBlockText,
  onInsertSourceFootnote,
  onInsertEvidenceQuote,
  onCiteEvidencePages,
  citingEvidence,
  onInsertEvidenceFootnote,
  onCiteLibrary,
  onRestoreRevision,
  onApplySuggestion,
  onOpenSourcePage,
}: Props) {
  const zh = language === "zh-CN";
  const broker = useAssistantBroker();
  // Standalone hosts have no global assistant. Keep their verified citation
  // workflow alive across tab changes, but start it only on explicit use.
  const [started,setStarted] = useState(tab==="ai");

  return (
    <aside className="ms-right-sidebar" aria-label={zh ? "资料与写作辅助" : "Research & writing panel"}>
      <div className="ms-side-tabs" role="tablist">
        {defaultLibraryId && onCiteLibrary && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === "library"}
            className={`ms-tab${tab === "library" ? " is-active" : ""}`}
            onClick={() => setTab("library")}
          >
            {zh ? "资料库" : "Library"}
          </button>
        )}
        <button type="button" role="tab" aria-selected={tab === "sources"} className={`ms-tab${tab === "sources" ? " is-active" : ""}`} onClick={() => setTab("sources")}>
          {zh ? `文献 (${sources.length})` : `Sources (${sources.length})`}
        </button>
        <button type="button" role="tab" aria-selected={tab === "evidence"} className={`ms-tab${tab === "evidence" ? " is-active" : ""}`} onClick={() => setTab("evidence")}>
          {zh ? `证据 (${evidence.length})` : `Evidence (${evidence.length})`}
        </button>
        {!broker && <button type="button" role="tab" aria-selected={tab === "ai"} className={`ms-tab${tab === "ai" ? " is-active" : ""}`} onClick={() => {setStarted(true);setTab("ai");}}>
          {zh ? "AI 辅助" : "AI"}
        </button>}
        <button type="button" role="tab" aria-selected={tab === "revisions"} className={`ms-tab${tab === "revisions" ? " is-active" : ""}`} onClick={() => setTab("revisions")}>
          {zh ? `版本 (${revisions.length})` : `History (${revisions.length})`}
        </button>
      </div>

      <div className="ms-side-body">
        {tab === "library" && defaultLibraryId && onCiteLibrary && (
          <ManuscriptLibrarySearch api={api} libraryId={defaultLibraryId} zh={zh} sources={sources}
            busy={!!citingEvidence} onCite={onCiteLibrary} onOpenSourcePage={onOpenSourcePage} />
        )}
        {(tab === "sources" || tab === "evidence") && (
          <ManuscriptCitationList {...{ tab, api, zh, sources, evidence, defaultLibraryId, projectId, manuscriptId,
            onInsertSourceFootnote, onInsertEvidenceQuote, onCiteEvidencePages, citingEvidence, onInsertEvidenceFootnote, onOpenSourcePage }} />
        )}

        {!broker && started && <div hidden={tab !== "ai"}>
          <ManuscriptAiAssistant
            key={JSON.stringify([projectId, manuscriptId])}
            visible={tab === "ai"}
            api={api}
            language={language}
            activeBlockId={activeBlockId}
            activeBlockIndex={activeBlockIndex}
            selectedText={selectedBlockText}
            projectTitle={projectTitle}
            {...(projectId ? { projectId } : {})}
            {...(manuscriptId ? { manuscriptId } : {})}
            defaultLibraryId={defaultLibraryId}
            sources={sources}
            onOpenSourcePage={onOpenSourcePage}
            onApplySuggestion={onApplySuggestion}
          />
        </div>}

        {tab === "revisions" && <ManuscriptRevisionList {...{zh,revisions,onRestoreRevision}}/>}
      </div>
    </aside>
  );
}
