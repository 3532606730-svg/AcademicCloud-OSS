import type { ReactNode, RefObject } from "react";
import { BellIcon, ChatIcon, CloudIcon, FolderIcon, LibraryIcon, PencilIcon, SearchIcon, SparklesIcon } from "./icons.tsx";
import { WorkstationHistoryControls } from "./workstation-history-controls.tsx";
import { useAssistantBroker } from "./assistant-context.tsx";
import { useLanguage } from "./i18n-react.tsx";

type Section = "library" | "research" | "writing" | "communication";
type Action = (trigger: HTMLElement) => void;

export function WorkstationFrame({ active, navigate, toggleAssistant, notifications, search, shortcut, sync, accountMenu, navigationRef, activities, dialogs, children }: {
  active: Section | null;
  navigate: Partial<Record<Section, Action | undefined>>;
  toggleAssistant: Action | undefined;
  notifications: Action;
  search: Action;
  shortcut: string;
  sync: ReactNode;
  accountMenu: ReactNode;
  navigationRef: RefObject<HTMLElement | null>;
  activities?: ReactNode;
  dialogs?: ReactNode;
  children: ReactNode;
}) {
  const { language, t } = useLanguage();
  const zh = language === "zh-CN";
  const presentation = useAssistantBroker()?.presentation ?? "closed";
  const assistantLabel = zh ? "AI 助手" : "AI assistant";
  const sections = [
    ["library", t("nav.library"), LibraryIcon], ["research", zh ? "我的研究" : "My research", FolderIcon],
    ["writing", zh ? "写作" : "Writing", PencilIcon], ["communication", zh ? "学术交流" : "Discussions", ChatIcon],
  ] as const;
  return <div className="workstation-frame">
    <a className="skip-link" href="#workstation-content">{t("nav.skip")}</a>
    <header className="workstation-titlebar">
      <span className="workstation-brand"><CloudIcon size={22}/><span>AcademicCloud</span></span>
      <WorkstationHistoryControls />
      <button type="button" className="workstation-search" onClick={event => search(event.currentTarget)}>
        <SearchIcon size={18}/><span className="workstation-search-full">{zh ? "全局搜索：文献、笔记、课题、引文…" : "Search literature, notes, projects, citations…"}</span>
        <span className="workstation-search-compact">{zh ? "全局搜索" : "Search all"}</span>
        <kbd>{shortcut.replaceAll("+", " + ")}</kbd>
      </button>
      <div className="workstation-utilities">
        {toggleAssistant && <button type="button" className="workstation-assistant" data-destination="assistant"
          aria-label={assistantLabel} title={`${assistantLabel} (Alt+J)`} aria-keyshortcuts="Alt+J" aria-pressed={presentation !== "closed"}
          onMouseDown={event => event.preventDefault()} onClick={event => toggleAssistant(event.currentTarget)}>
          <SparklesIcon size={18}/><span>{assistantLabel}</span>
        </button>}
        <button type="button" title={zh ? "通知" : "Notifications"} aria-label={zh ? "通知" : "Notifications"} onClick={event => notifications(event.currentTarget)}><BellIcon/></button>
        {sync}{accountMenu}
      </div>
    </header>
    <aside ref={navigationRef} className="workstation-rail">
      <nav aria-label={t("nav.primaryAria")}>{sections.map(([id, label, Icon]) => navigate[id] &&
        <button type="button" key={id} title={label} aria-label={label} data-destination={id} aria-current={active === id ? "page" : undefined}
          onClick={event => navigate[id]?.(event.currentTarget)}><Icon size={18}/><span>{label}</span></button>)}</nav>
      {activities}
    </aside>
    <div className="workstation-content" id="workstation-content" tabIndex={-1} inert={presentation === "expanded"}>{children}</div>
    {dialogs}
  </div>;
}
