import { useEffect, useEffectEvent, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { BellIcon, ChatIcon, ChevronIcon, FolderIcon, InboxIcon, LibraryIcon, MenuIcon, PencilIcon, PlusIcon, SearchIcon, SettingsIcon, SidebarIcon, SparklesIcon, ToolsIcon, TrashIcon } from "./icons.tsx";
import { WorkstationHistoryControls } from "./workstation-history-controls.tsx";
import { WorkbenchContextMenu, type WorkbenchMenuItem } from "./workbench-context-menu.tsx";
import { useAssistantBroker } from "./assistant-context.tsx";
import { useLanguage } from "./i18n-react.tsx";

type Section = "library" | "research" | "writing" | "communication";
type Action = (trigger: HTMLElement) => void;

const stored = (key: string) => { try { return window.localStorage.getItem("academiccloud.rail." + key); } catch { return null; } };
const store = (key: string, value: string) => { try { window.localStorage.setItem("academiccloud.rail." + key, value); } catch { /* The choice lasts for this window. */ } };

/** The sidebar stays where the researcher left it. A narrow or crowded window hides it and shows it over the page on request. */
function useRail(crowded: boolean) {
  const [wanted, setWanted] = useState(() => stored("sidebar") !== "closed");
  const [tight, setTight] = useState(false);
  const [floating, setFloating] = useState(false);
  useEffect(() => {
    const media = typeof window.matchMedia === "function" ? window.matchMedia(crowded ? "(max-width: 1560px)" : "(max-width: 980px)") : null;
    if (!media) return;
    const update = () => { setTight(media.matches); setFloating(false); };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [crowded]);
  const state = tight ? floating ? "float" : "closed" : wanted ? "open" : "closed";
  return { state, settle: () => setFloating(false), toggle: () => {
    if (tight) setFloating(value => !value);
    else { store("sidebar", wanted ? "closed" : "open"); setWanted(!wanted); }
  } };
}

function RailPlace({ id, label, icon, active, onSelect, create, zh, children }: {
  id: Section; label: string; icon: ReactNode; active: boolean; onSelect: Action; zh: boolean;
  create?: { label: string; run: Action } | undefined; children?: ReactNode;
}) {
  const [open, setOpen] = useState(() => stored(id) !== "closed");
  const fold = `${open ? (zh ? "收起" : "Collapse") : (zh ? "展开" : "Expand")}: ${label}`;
  return <div className="rail-place">
    <div className="rail-row">
      <button type="button" className="rail-item" title={label} aria-label={label} data-destination={id} aria-current={active ? "page" : undefined}
        onClick={event => onSelect(event.currentTarget)}>{icon}<span>{label}</span></button>
      {children && <button type="button" className="rail-fold" title={fold} aria-label={fold} aria-expanded={open}
        onClick={() => { store(id, open ? "closed" : "open"); setOpen(!open); }}><ChevronIcon size={14}/></button>}
      {create && <button type="button" className="rail-add" title={create.label} aria-label={create.label} onClick={event => create.run(event.currentTarget)}><PlusIcon size={15}/></button>}
    </div>
    {open && children}
  </div>;
}

export function WorkstationFrame({ active, navigate, places, create, tools, inbox, recycle, settings, nativeMenu, crowded = false, split, tabsRef,
  toggleAssistant, notifications, search, shortcut, sync, accountMenu, navigationRef, activities, dialogs, children }: {
  active: Section | null;
  navigate: Partial<Record<Section, Action | undefined>>;
  /** What lies under each place: collections, projects and drafts. */
  places?: Partial<Record<Section, ReactNode>>;
  create?: Partial<Record<Section, { label: string; run: Action } | undefined>>;
  tools?: WorkbenchMenuItem[];
  inbox?: Action | undefined;
  recycle?: Action | undefined;
  settings?: Action | undefined;
  /** File, Edit, View and the other native menus of the desktop client. */
  nativeMenu?: Action | undefined;
  /** Reader, draft and assistant share the window. */
  crowded?: boolean;
  /** Present while a document and a draft are open that can stand side by side. */
  split?: { on: boolean; toggle: () => void } | undefined;
  tabsRef?: Ref<HTMLDivElement>;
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
  const rail = useRail(crowded);
  const railButton = useRef<HTMLButtonElement>(null);
  const [toolMenu, setToolMenu] = useState<{ trigger: HTMLElement; x: number; y: number } | null>(null);
  const railLabel = rail.state === "closed" ? (zh ? "显示侧栏" : "Show sidebar") : (zh ? "收起侧栏" : "Hide sidebar");
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "\\") { event.preventDefault(); rail.toggle(); }
    else if (event.key === "Escape" && rail.state === "float") { rail.settle(); railButton.current?.focus(); }
  });
  const focusReading = useEffectEvent(() => rail.toggle());
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey(event), focus = () => focusReading();
    window.addEventListener("keydown", listen);
    window.addEventListener("academiccloud-reader-focus", focus);
    return () => { window.removeEventListener("keydown", listen); window.removeEventListener("academiccloud-reader-focus", focus); };
  }, []);
  // A floating sidebar gives the page back as soon as a place was chosen.
  const go = (action: Action): Action => trigger => { rail.settle(); action(trigger); };
  const sections = [
    ["library", t("nav.library"), LibraryIcon], ["research", zh ? "我的研究" : "My research", FolderIcon],
    ["writing", zh ? "写作" : "Writing", PencilIcon], ["communication", zh ? "学术交流" : "Discussions", ChatIcon],
  ] as const;
  const item = (label: string, icon: ReactNode, action: Action, extra?: ReactNode, menu = false) =>
    <button type="button" className="rail-item" title={label} aria-label={label} {...(menu && { "aria-haspopup": "menu" as const })}
      onClick={event => action(event.currentTarget)}>{icon}<span>{label}</span>{extra}</button>;
  return <div className="workstation-frame" data-rail={rail.state}>
    <a className="skip-link" href="#workstation-content">{t("nav.skip")}</a>
    <header className="workstation-titlebar">
      <div className="workstation-corner">
        {nativeMenu && <button type="button" title={zh ? "菜单" : "Menu"} aria-label={zh ? "菜单" : "Menu"} aria-haspopup="menu" onClick={event => nativeMenu(event.currentTarget)}><MenuIcon/></button>}
        <button ref={railButton} type="button" className="rail-toggle" title={`${railLabel} (Ctrl+\\)`} aria-label={railLabel} aria-expanded={rail.state !== "closed"} onClick={rail.toggle}><SidebarIcon/></button>
        <WorkstationHistoryControls />
      </div>
      <div className="workstation-tabs" ref={tabsRef}/>
      <div className="workstation-utilities">
        {split && <button type="button" className="workstation-split" aria-pressed={split.on} onClick={split.toggle}
          aria-label={zh ? "原件与文稿并排" : "Document beside draft"}
          title={split.on ? (zh ? "只看文稿" : "Show the draft alone") : (zh ? "原件与文稿并排" : "Document beside draft")}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><path d="M4 5h16v14H4zM12 5v14"/></svg>
        </button>}
        {toggleAssistant && <button type="button" className="workstation-assistant" data-destination="assistant"
          aria-label={assistantLabel} title={`${assistantLabel} (Alt+J)`} aria-keyshortcuts="Alt+J" aria-pressed={presentation !== "closed"}
          onMouseDown={event => event.preventDefault()} onClick={event => toggleAssistant(event.currentTarget)}>
          <SparklesIcon size={17}/><span>{assistantLabel}</span>
        </button>}
        {sync}
      </div>
    </header>
    <span className="rail-edge" aria-hidden="true"/>
    <aside ref={navigationRef} className="workstation-rail" onClick={event => {
      if ((event.target as Element).closest(".rail-list button:not([aria-haspopup]), .workbench-collections--rail button:not([aria-haspopup])")) rail.settle();
    }}>
      <div className="rail-account">{accountMenu}</div>
      <div className="rail-group">
        <button type="button" className="rail-item workstation-search" title={zh ? "搜索文献、笔记、课题和引文" : "Search literature, notes, projects and citations"}
          onClick={event => go(search)(event.currentTarget)}><SearchIcon/><span>{zh ? "搜索" : "Search"}</span><kbd>{shortcut.replaceAll("+", " ")}</kbd></button>
        {item(zh ? "通知" : "Notifications", <BellIcon/>, go(notifications))}
      </div>
      <nav className="rail-places" aria-label={t("nav.primaryAria")}>{sections.map(([id, label, Icon]) => navigate[id] &&
        <RailPlace key={id} id={id} label={label} icon={<Icon/>} active={active === id} zh={zh} onSelect={go(navigate[id])} create={create?.[id]}>{places?.[id]}</RailPlace>)}</nav>
      <div className="rail-group rail-foot">
        {inbox && item(zh ? "待整理" : "To organize", <InboxIcon/>, go(inbox))}
        {tools && tools.length > 0 && item(zh ? "工具" : "Tools", <ToolsIcon/>, trigger => {
          const box = trigger.getBoundingClientRect();
          setToolMenu({ trigger, x: box.right + 6, y: box.top });
        }, <ChevronIcon className="rail-more" size={14}/>, true)}
        {recycle && item(zh ? "回收站" : "Recycle bin", <TrashIcon/>, go(recycle))}
        {settings && item(zh ? "设置" : "Settings", <SettingsIcon/>, go(settings))}
        {activities}
      </div>
    </aside>
    {rail.state === "float" && <div className="rail-veil" aria-hidden="true" onClick={rail.settle}/>}
    <div className="workstation-content" id="workstation-content" tabIndex={-1} inert={presentation === "expanded"}>{children}</div>
    {toolMenu && <WorkbenchContextMenu {...toolMenu} label={zh ? "工具" : "Tools"} items={tools ?? []} disabled={false} onClose={() => { setToolMenu(null); rail.settle(); }}/>}
    {dialogs}
  </div>;
}
