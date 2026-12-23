import { useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import type { AcademicCloudApi, LibraryHolding } from "./api.ts";
import { BibliographyImportForm } from "./bibliography-import-form.tsx";
import { BibliographySourceLink } from "./bibliography-source-link.tsx";
import { CollectionEvidenceLink } from "./collection-evidence-link.tsx";
import { desktopHost } from "./desktop-host.ts";
import { EditableText } from "./draft-title.tsx";
import { HoldingPicker } from "./holding-picker.tsx";
import { ChevronIcon, FileIcon, MoreIcon, CloseIcon } from "./icons.tsx";
import type { Language } from "./i18n.ts";
import type { EvidenceCardView, EvidenceKind, ProjectDetailResponse, ProjectSourceView } from "./manuscript-api.ts";
import { groupProjectEvidence } from "./manuscript-editor-utils.ts";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import { WatchedBibliographyFolder } from "./watched-bibliography-folder.tsx";
import { WorkbenchContextMenu, type WorkbenchMenuItem } from "./workbench-context-menu.tsx";
import { writingSourceAction, writingSourceTarget, type OpenSourcePageTarget } from "./writing-source-navigation.ts";
import type { ProjectSection } from "./research-project-directory.tsx";
import { canContribute, type SharingView } from "./shared-projects.tsx";
import "./project-page.css";

export const EVIDENCE_LABELS = {
  primary_quote: ["原始引文", "Primary quote"], translation: ["译文", "Translation"],
  secondary_argument: ["学界观点", "Secondary argument"], data_point: ["数据/年代", "Data point"],
  note: ["研究札记", "Research note"],
} satisfies Record<EvidenceKind, [string, string]>;

export interface FilelessDraft { title: string; authors: string; year: string; publisher: string }
export interface NoteDraft { sourceId: string; kind: EvidenceKind; page: string; original: string; translation: string; analysis: string }
export const EMPTY_FILELESS: FilelessDraft = { title: "", authors: "", year: "", publisher: "" };
export const EMPTY_NOTE: NoteDraft = { sourceId: "", kind: "primary_quote", page: "", original: "", translation: "", analysis: "" };

/** Long lists open in steps, so a project with thousands of references stays quick. */
const PAGE = 200;

function useMenu(label: string) {
  const [menu, setMenu] = useState<{ trigger: HTMLElement; x: number; y: number; items: WorkbenchMenuItem[] } | null>(null);
  return {
    open(event: MouseEvent<HTMLElement>, items: WorkbenchMenuItem[]) {
      const box = event.currentTarget.getBoundingClientRect();
      setMenu({ trigger: event.currentTarget, x: box.right - 210, y: box.bottom + 4, items });
    },
    view: menu && <WorkbenchContextMenu label={label} trigger={menu.trigger} x={menu.x} y={menu.y} items={menu.items} disabled={false} onClose={() => setMenu(null)}/>,
  };
}

/** The project as a page: its name and question are edited in place, everything rare waits in one menu. */
export function ProjectHead({ detail, section, language, onSection, onBack, onChange, onArchive, onTools, sharing, onSharing, children }: {
  detail: ProjectDetailResponse; section: ProjectSection; language: Language;
  onSection: (section: ProjectSection) => void; onBack: () => void;
  onChange: (input: { title?: string; researchQuestion?: string }) => void; onArchive: () => void; onTools?: (() => void) | undefined;
  sharing?: SharingView; onSharing?: ((view: SharingView) => void) | undefined;
  /** The opened part of sharing. */
  children?: ReactNode;
}) {
  const zh = language === "zh-CN", { project } = detail;
  const more = useMenu(zh ? "课题操作" : "Project actions");
  const counts: Record<ProjectSection, number | null> = {
    overview: null, sources: detail.sources.length, evidence: detail.evidence.length, manuscripts: detail.manuscripts.filter(draft => !draft.archivedAt).length,
  };
  return <header className="project-page-head">
    <div className="project-page-line">
      <button type="button" className="button button--quiet project-back" onClick={onBack}><ChevronIcon size={14}/>{zh ? "全部课题" : "All projects"}</button>
      <span/>
      {onSharing && <button type="button" className="button button--quiet" aria-expanded={sharing === "share"} onClick={() => onSharing(sharing === "share" ? null : "share")}>
        {zh ? "共享" : "Share"}</button>}
      <button type="button" className="button button--quiet project-more" aria-haspopup="menu" aria-label={zh ? "课题操作" : "Project actions"} onClick={event => more.open(event, [
        ...(onSharing && canContribute(detail.evidence) ? [{ label: zh ? "把原文提供给受邀的课题…" : "Offer a quotation to a shared project…", onSelect: () => onSharing("inbox") }] : []),
        ...(onTools ? [{ label: zh ? "课题记忆与时间线…" : "Project memory and timeline…", onSelect: onTools }] : []),
        { label: zh ? "归档课题" : "Archive project", onSelect: onArchive },
      ])}><MoreIcon size={17}/></button>
    </div>
    <h1><EditableText key={project.id} className="project-title" label={zh ? "课题名称" : "Project title"} value={project.title} onChange={title => onChange({ title })}/></h1>
    <EditableText key={`${project.id}:question`} className="project-question" optional maxLength={2_000} label={zh ? "研究问题" : "Research question"}
      placeholder={zh ? "写下这个课题要回答的问题" : "What does this project want to find out?"}
      value={project.researchQuestion ?? ""} onChange={researchQuestion => onChange({ researchQuestion })}/>
    {children}
    <div className="ms-project-tabs" role="tablist" aria-label={zh ? "课题内容" : "Project contents"}>
      {(["overview", "sources", "evidence", "manuscripts"] as const).map(item => <button type="button" role="tab" key={item}
        aria-selected={section === item} className={`ms-tab${section === item ? " is-active" : ""}`} onClick={() => onSection(item)}>
        {{ overview: zh ? "概览" : "Overview", sources: zh ? "文献" : "Sources", evidence: zh ? "笔记" : "Notes", manuscripts: zh ? "文稿" : "Manuscripts" }[item]}
        {counts[item] ? <span aria-hidden="true">{counts[item]}</span> : null}</button>)}
    </div>
    {more.view}
  </header>;
}

type AddWay = "library" | "import" | "form" | "folder";

export function ProjectSources({ api, v1Api, detail, libraryId, available, language, startAdding = false, fileless, onFileless, onAddFileless, onLink, onRemove,
  onImportFile, importing, onExport, exporting, notice, onReload, onOpen }: {
  api: AcademicCloudApi; v1Api?: V1WorkstationApi | undefined; detail: ProjectDetailResponse; libraryId: string | null; available?: readonly LibraryHolding[] | undefined;
  language: Language; startAdding?: boolean;
  fileless: FilelessDraft; onFileless: (value: FilelessDraft) => void; onAddFileless: () => Promise<void>;
  onLink: (fileId: string) => Promise<void>; onRemove: (sourceId: string) => Promise<void>;
  /** Only where the workstation's own import is missing. */
  onImportFile: (file: File) => void; importing: boolean;
  onExport: (format: "bibtex" | "ris") => void; exporting: boolean; notice: string | null;
  onReload: (projectId: string) => Promise<void>; onOpen?: ((target: OpenSourcePageTarget) => void) | undefined;
}) {
  const zh = language === "zh-CN", { sources, project } = detail;
  const folder = desktopHost()?.bibliographyFolder;
  const ways: [AddWay, string][] = [
    ...(libraryId ? [["library", zh ? "从资料库选" : "From the Library"] as [AddWay, string]] : []),
    ["import", zh ? "书目文件、DOI 或网址" : "Reference file, DOI or link"],
    ["form", zh ? "手工填写" : "By hand"],
    ...(folder ? [["folder", zh ? "跟踪一个文件夹" : "Watch a folder"] as [AddWay, string]] : []),
  ];
  const [way, setWay] = useState<AddWay | null>(startAdding || !sources.length ? ways[0]![0] : null);
  const [term, setTerm] = useState(""), [shown, setShown] = useState(PAGE), [removing, setRemoving] = useState<string | null>(null);
  const more = useMenu(zh ? "文献操作" : "Source actions");
  const linked = new Set(sources.flatMap(source => source.fileId ? [source.fileId] : []));
  const wanted = term.trim().toLocaleLowerCase();
  const found = wanted ? sources.filter(source => [source.displayTitle, ...source.authors, source.year ?? ""].join(" ").toLocaleLowerCase().includes(wanted)) : sources;
  const openable = (source: ProjectSourceView) => Boolean(onOpen && source.fileId && source.sourceStatus === "current");
  const field = (name: keyof FilelessDraft, label: string, wide = false) => <label data-wide={wide || undefined}>{label}
    <input value={fileless[name]} onChange={event => onFileless({ ...fileless, [name]: event.target.value })}/></label>;
  return <section className="project-section">
    <div className="project-tools">
      {sources.length > 8 && <input type="search" value={term} aria-label={zh ? "在课题文献中查找" : "Find in this project"} placeholder={zh ? "在课题文献中查找" : "Find in this project"}
        onChange={event => { setTerm(event.target.value); setShown(PAGE); }}/>}
      <span/>
      <button type="button" className="button button--quiet" disabled={!sources.length || exporting} aria-haspopup="menu" onClick={event => more.open(event, [
        { label: zh ? "BibTeX（.bib）" : "BibTeX (.bib)", onSelect: () => onExport("bibtex") },
        { label: zh ? "RIS（EndNote、Zotero）" : "RIS (EndNote, Zotero)", onSelect: () => onExport("ris") },
      ])}>{exporting ? (zh ? "正在导出…" : "Exporting…") : (zh ? "导出书目" : "Export references")}</button>
      <button type="button" className="button button--primary" aria-expanded={way !== null} onClick={() => setWay(way ? null : ways[0]![0])}>{zh ? "添加文献" : "Add sources"}</button>
    </div>
    {notice && <p className="project-notice" role="status">{notice}</p>}
    {way && <div className="project-add">
      <div className="project-add-ways" role="tablist" aria-label={zh ? "添加方式" : "Ways to add"}>
        {ways.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={way === id} onClick={() => setWay(id)}>{label}</button>)}
        <button type="button" className="project-add-close" aria-label={zh ? "收起" : "Close"} onClick={() => setWay(null)}><CloseIcon size={15}/></button>
      </div>
      {way === "library" && libraryId && <HoldingPicker key={libraryId} api={api} libraryId={libraryId} zh={zh} linked={linked}
        {...(available && { available })} onPick={choice => onLink(choice.fileId)}/>}
      {way === "import" && (v1Api ? <BibliographyImportForm api={v1Api} zh={zh} projectId={project.id} onImported={onReload}/>
        : <label className="button ms-upload-label" aria-busy={importing}>{importing ? (zh ? "正在导入…" : "Importing…") : (zh ? "选择 BibTeX / RIS 文件" : "Choose a .bib / .ris file")}
          <input type="file" accept=".bib,.ris,text/plain" hidden disabled={importing} onChange={event => {
            const file = event.target.files?.[0]; event.target.value = ""; if (file) onImportFile(file);
          }}/></label>)}
      {way === "form" && <form className="project-add-form" onSubmit={event => { event.preventDefault(); void onAddFileless(); }}>
        {field("title", zh ? "题名" : "Title", true)}{field("authors", zh ? "作者（多人用逗号隔开）" : "Authors (comma-separated)")}
        {field("publisher", zh ? "出版者或期刊" : "Publisher or journal")}{field("year", zh ? "年份" : "Year")}
        <button type="submit" className="button" disabled={!fileless.title.trim()}>{zh ? "添加这条书目" : "Add reference"}</button>
      </form>}
      {way === "folder" && folder && <WatchedBibliographyFolder key={project.id} projectId={project.id} bridge={folder} zh={zh} onImport={onReload}/>}
    </div>}
    {!sources.length ? !way && <p className="project-empty">{zh ? "还没有文献。" : "No sources yet."}</p>
      : !found.length ? <p className="project-empty">{zh ? "没有找到相符的文献。" : "No matching sources."}</p>
      : <ul className="project-rows">{found.slice(0, shown).map(source => {
        const state = source.sourceStatus === "source_changed" ? (zh ? "原件已更新" : "Original changed")
          : source.sourceStatus === "unavailable" ? (zh ? "原件不可用" : "Unavailable") : source.sourceStatus === "fileless" ? (zh ? "仅书目" : "Reference only") : null;
        const openOriginal = () => onOpen?.({ resourceId: source.fileId!, sourceId: source.sourceId ?? "" });
        return <li key={source.id}><div className="project-row">
          <FileIcon size={16}/>
          <div>{openable(source) ? <button type="button" className="project-row-title" title={zh ? "打开原件" : "Open original"} onClick={openOriginal}>{source.displayTitle}</button>
            : <strong className="project-row-title">{source.displayTitle}</strong>}
            <small>{[source.authors.join("、"), source.year].filter(Boolean).join(" · ") || (zh ? "作者、年代待补" : "Author and year missing")}</small></div>
          {source.kind === "fileless_bibliography" && source.sourceStatus === "fileless" && <BibliographySourceLink url={source.bibliography?.url} zh={zh} className="project-row-link"/>}
          {state && <span className="project-state" data-warning={source.sourceStatus !== "fileless" || undefined}>{state}</span>}
          <button type="button" className="project-row-more" aria-haspopup="menu" aria-label={(zh ? "文献操作：" : "Source actions: ") + source.displayTitle} onClick={event => more.open(event, [
            ...(openable(source) ? [{ label: zh ? "打开原件" : "Open original", onSelect: openOriginal }] : []),
            { label: zh ? "移出课题" : "Remove from project", onSelect: () => setRemoving(source.id) },
          ])}><MoreIcon size={16}/></button></div>
          {source.note && <p className="project-row-note">{source.note}</p>}
          {removing === source.id && <div className="project-confirm" role="alert"><span>{zh ? "移出后，用到它的引用和共享会打不开原件；资料库里的文献不受影响。" : "Citations and shares that use it will no longer open the original. The Library keeps the document."}</span>
            <button type="button" className="button button--danger" onClick={() => { setRemoving(null); void onRemove(source.id); }}>{zh ? "移出课题" : "Remove from project"}</button>
            <button type="button" className="button button--quiet" onClick={() => setRemoving(null)}>{zh ? "取消" : "Cancel"}</button></div>}
        </li>;
      })}</ul>}
    {found.length > shown && <button type="button" className="button button--quiet" onClick={() => setShown(count => count + PAGE)}>
      {zh ? `再显示 ${Math.min(PAGE, found.length - shown)} 条（共 ${found.length} 条）` : `Show ${Math.min(PAGE, found.length - shown)} more of ${found.length}`}</button>}
    {more.view}
  </section>;
}

function NoteCard({ card, source, zh, onOpen }: { card: EvidenceCardView; source: ProjectSourceView | undefined; zh: boolean; onOpen?: ((target: OpenSourcePageTarget) => void) | undefined }) {
  const title = card.sourceTitle || source?.displayTitle;
  const locator = card.locator ?? card.mappedLocator;
  const place = title && (locator === title || locator?.startsWith(title + " ")) ? locator : [title, locator].filter(Boolean).join(" · ");
  const state = card.collectionImage ? (source ? null : zh ? "来源已移除" : "Source removed")
    : card.sourceStatus === "source_changed" ? (zh ? "原件已更新" : "Original changed") : card.sourceStatus === "unavailable" ? (zh ? "原件不可用" : "Unavailable") : null;
  return <article className="project-note">
    {card.originalText && <blockquote>{card.originalText}</blockquote>}
    {card.translationText && <p>{card.translationText}</p>}
    <CollectionEvidenceLink evidence={card} source={source} zh={zh}/>
    <footer><span>{card.collectionImage ? (zh ? "馆藏影像" : "Collection image") : EVIDENCE_LABELS[card.evidenceKind][zh ? 0 : 1]}</span>
      {card.comparisonTextBasis === "ocr" && <span>{zh ? "据识别文字" : "From recognised text"}</span>}
      {place && <cite>{place}</cite>}
      {state && <span className="project-state" data-warning>{state}</span>}
      {onOpen && card.fileId && card.sourceStatus === "current"
        ? <button type="button" onClick={() => onOpen(writingSourceTarget(card.fileId!, card.sourceId, card.physicalPage))}>{writingSourceAction(card.sourceId, card.physicalPage, zh)}</button>
        : card.physicalPage ? <span>{zh ? `第 ${card.physicalPage} 页` : `p. ${card.physicalPage}`}</span> : null}</footer>
  </article>;
}

export function ProjectNotes({ detail, language, draft, onDraft, onAdd, onOpen }: {
  detail: ProjectDetailResponse; language: Language; draft: NoteDraft; onDraft: (value: NoteDraft) => void; onAdd: () => Promise<boolean>;
  onOpen?: ((target: OpenSourcePageTarget) => void) | undefined;
}) {
  const zh = language === "zh-CN", { evidence, sources } = detail;
  const [adding, setAdding] = useState(false), [term, setTerm] = useState(""), [shown, setShown] = useState(PAGE);
  const wanted = term.trim().toLocaleLowerCase();
  const found = wanted ? evidence.filter(card => [card.originalText, card.translationText, card.analysisNote, card.sourceTitle, card.locator].join(" ").toLocaleLowerCase().includes(wanted)) : evidence;
  const groups = groupProjectEvidence(found);
  const set = (value: Partial<NoteDraft>) => onDraft({ ...draft, ...value });
  const text = (name: "original" | "translation" | "analysis", label: string, rows: number) => <label data-wide>{label}
    <textarea rows={rows} value={draft[name]} onChange={event => set({ [name]: event.target.value })}/></label>;
  async function add(event: FormEvent) {
    event.preventDefault();
    if (await onAdd()) setAdding(false);
  }
  return <section className="project-section">
    <div className="project-tools">
      {evidence.length > 8 && <input type="search" value={term} aria-label={zh ? "在笔记中查找" : "Find in notes"} placeholder={zh ? "在笔记中查找" : "Find in notes"}
        onChange={event => { setTerm(event.target.value); setShown(PAGE); }}/>}
      <span/>
      <button type="button" className="button button--primary" aria-expanded={adding} onClick={() => setAdding(value => !value)}>{zh ? "添加笔记" : "Add note"}</button>
    </div>
    {adding && <form className="project-add project-add-form" onSubmit={event => void add(event)}>
      <label>{zh ? "类型" : "Kind"}<select value={draft.kind} onChange={event => set({ kind: event.target.value as EvidenceKind })}>
        {Object.entries(EVIDENCE_LABELS).map(([kind, labels]) => <option key={kind} value={kind}>{labels[zh ? 0 : 1]}</option>)}</select></label>
      <label>{zh ? "出自" : "Source"}<select value={draft.sourceId} onChange={event => set({ sourceId: event.target.value })}>
        <option value="">{zh ? "不关联文献" : "No linked source"}</option>
        {sources.map(source => <option key={source.id} value={source.id}>{source.displayTitle}</option>)}</select></label>
      <label>{zh ? "PDF 页码" : "PDF page"}<input type="number" min={1} value={draft.page} onChange={event => set({ page: event.target.value })}/></label>
      {text("original", zh ? "原文" : "Quotation", 3)}{text("translation", zh ? "译文或释读（选填）" : "Translation (optional)", 2)}{text("analysis", zh ? "我的想法（选填）" : "My thoughts (optional)", 2)}
      <button type="submit" className="button" disabled={!draft.original.trim() && !draft.translation.trim() && !draft.analysis.trim()}>{zh ? "保存笔记" : "Save note"}</button>
    </form>}
    {!evidence.length ? !adding && <p className="project-empty">{zh ? "还没有笔记。阅读时划选文字，就能把摘录存到这里。" : "No notes yet. Select text while reading to keep a quotation here."}</p>
      : !found.length ? <p className="project-empty">{zh ? "没有找到相符的笔记。" : "No matching notes."}</p>
      : <div className="project-notes">{groups.slice(0, shown).map(({ comparisonId, cards }) => <div key={comparisonId ?? cards[0]?.id} className={comparisonId ? "project-comparison" : undefined}>
        {comparisonId && <h3>{zh ? "版本对勘" : "Version comparison"}</h3>}
        {cards.map(card => <NoteCard key={card.id} card={card} source={sources.find(item => item.id === card.projectSourceId)} zh={zh} onOpen={onOpen}/>)}</div>)}</div>}
    {groups.length > shown && <button type="button" className="button button--quiet" onClick={() => setShown(count => count + PAGE)}>{zh ? "显示更多" : "Show more"}</button>}
  </section>;
}
