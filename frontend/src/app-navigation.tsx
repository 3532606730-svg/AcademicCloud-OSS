import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronIcon, LibraryIcon, TextIcon, StarIcon, PendingIcon, RecycleIcon, GlobeIcon, ChatIcon } from "./icons.tsx";
import { LanguageSwitch, useLanguage } from "./i18n-react.tsx";

/** Product destinations only. Research collections and storage folders remain
 * contextual navigation, rather than competing top-level workspaces. */
type NavigationAction = (trigger: HTMLElement) => void;

export function AppNavigation({ active, onLibrary, onResearch, onWriting, onFavorites, onPending, onRecycle, onDatabases, onAssistant, onInbox, children }: {
  active: string;
  onLibrary: NavigationAction;
  onResearch?: NavigationAction | undefined;
  /** Switches to 研究项目与写作工作台 (first-class top-level destination). */
  onWriting?: NavigationAction | undefined;
  onFavorites?: NavigationAction | undefined;
  onPending?: NavigationAction | undefined;
  onRecycle?: NavigationAction | undefined;
  /** Opens 数据库导航 (a dialog, never the active destination). */
  onDatabases?: NavigationAction | undefined;
  /** Opens the 历史研究助手 (a dialog, never the active destination). */
  onAssistant?: NavigationAction | undefined;
  onInbox?: NavigationAction | undefined;
  children?: ReactNode;
}) {
  const { language, t } = useLanguage();
  const entries: Array<{ id: string; label: string; icon: typeof LibraryIcon; action: NavigationAction | undefined; dialog?: true }> = [
    { id: "library", label: t("nav.library"), icon: LibraryIcon, action: onLibrary },
    { id: "research", label: t("workspace.title"), icon: TextIcon, action: onResearch },
    { id: "writing", label: t("nav.writing"), icon: TextIcon, action: onWriting },
    { id: "inbox", label: language === "zh-CN" ? "待整理" : "To organize", icon: PendingIcon,
      action: onInbox, dialog: true },
    { id: "favorites", label: t("nav.favorites"), icon: StarIcon, action: onFavorites },
    { id: "pending", label: t("nav.pending"), icon: PendingIcon, action: onPending },
    { id: "recycle", label: t("nav.recycle"), icon: RecycleIcon, action: onRecycle },
    { id: "databases", label: t("nav.databases"), icon: GlobeIcon, action: onDatabases, dialog: true },
    { id: "assistant", label: t("nav.assistant"), icon: ChatIcon, action: onAssistant, dialog: true },
  ];
  return <>
    <div className="brand sidebar-brand"><span aria-hidden="true">A</span><div>AcademicCloud<small>{language === "zh-CN" ? "文献与研究" : "Library & research"}</small></div></div>
    <nav className="primary-navigation" aria-label={t("nav.primaryAria")}>
      {entries.filter((entry) => entry.action).map(({ id, label, icon: Icon, action, dialog }) => <button key={id} className={`nav-item${active === id ? " is-active" : ""}`} type="button" data-destination={id} aria-current={active === id ? "page" : undefined} aria-haspopup={dialog ? "dialog" : undefined} onClick={event => action?.(event.currentTarget)}><Icon size={18} /><span>{label}</span></button>)}
    </nav>
    {children}
  </>;
}

// The desktop menu bar owns preferences. Web clients expose them here.
export function AccountMenu({
  accountName,
  nativeMenu,
  wide = false,
  owner,
  busy,
  onManage,
  onAppearance,
  onAiSettings,
  onResearchSources,
  onGlobalSearch,
  onWorkstationHub,
  onSignOut,
}: {
  accountName: string;
  nativeMenu: boolean;
  /** The sidebar has room for the name. */
  wide?: boolean;
  owner: boolean;
  busy: boolean;
  onManage: (returnFocus: HTMLElement) => void;
  onAppearance?: (returnFocus: HTMLElement) => void;
  onAiSettings?: (returnFocus: HTMLElement) => void;
  onResearchSources?: (returnFocus: HTMLElement) => void;
  onGlobalSearch?: (returnFocus: HTMLElement) => void;
  onWorkstationHub?: (returnFocus: HTMLElement) => void;
  onSignOut: () => void;
}) {
  const { t, language } = useLanguage();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  function close(restoreFocus: boolean) {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    // Same movement policy as RowMenu: closing must never strand focus on a
    // detached element.
    const closeOnMove = () => {
      const focusInside = menuRef.current?.contains(document.activeElement) ?? false;
      setOpen(false);
      if (focusInside) triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("resize", closeOnMove);
    window.addEventListener("scroll", closeOnMove, true);
    document.addEventListener("scroll", closeOnMove, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("resize", closeOnMove);
      window.removeEventListener("scroll", closeOnMove, true);
      document.removeEventListener("scroll", closeOnMove, true);
    };
  }, [open]);

  // Move focus into the menu when it opens (keyboard contract of a menu).
  useEffect(() => {
    if (open) {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menu"] button:not([disabled])')?.focus();
    }
  }, [open]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menu"] button:not([disabled])') ?? []);
    if (buttons.length === 0) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      buttons[(index + 1) % buttons.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      buttons[(index - 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  }

  return (
    <div className="account-trigger-root" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="account-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("account.menuAria")}
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        <span className="avatar" aria-hidden="true">{accountName.slice(0, 1).toUpperCase()}</span>
        {wide && <><span className="account-trigger-name" aria-hidden="true">{accountName}</span><ChevronIcon size={13}/></>}
      </button>
      {open && (
        <div ref={menuRef} className="account-popover">
          <p className="account-popover-name">{accountName}</p>
          <div className="account-popover-menu" role="menu" aria-label={t("account.menuLabel")} onKeyDown={onMenuKeyDown}>
            {!nativeMenu && <LanguageSwitch labelled menuitem />}
            {onAppearance && <button className="account-popover-signout" type="button" role="menuitem" disabled={busy}
              onClick={() => { close(false); if (triggerRef.current) onAppearance(triggerRef.current); }}>
              {language === "zh-CN" ? "外观设置" : "Appearance settings"}
            </button>}
            {onAiSettings && <button className="account-popover-signout" type="button" role="menuitem" disabled={busy}
              onClick={() => { close(false); if (triggerRef.current) onAiSettings(triggerRef.current); }}>
              {language === "zh-CN" ? "AI 模型设置" : "AI model settings"}
            </button>}
            {onResearchSources && <button className="account-popover-signout" type="button" role="menuitem" disabled={busy}
              onClick={() => { close(false); if (triggerRef.current) onResearchSources(triggerRef.current); }}>
              {language === "zh-CN" ? "研究资源库" : "Research sources"}
            </button>}
            {onGlobalSearch && <button className="account-popover-signout" type="button" role="menuitem" disabled={busy}
              onClick={() => { close(false); if (triggerRef.current) onGlobalSearch(triggerRef.current); }}>
              {language === "zh-CN" ? "全局检索" : "Search workspace"}
            </button>}
            {onWorkstationHub && <button className="account-popover-signout" type="button" role="menuitem" disabled={busy}
              onClick={() => { close(false); if (triggerRef.current) onWorkstationHub(triggerRef.current); }}>
              {language === "zh-CN" ? "任务中心 / 订阅 / 撤销" : "Tasks, Subscriptions & Undo"}
            </button>}
            {owner && (
                <button
                  className="account-popover-signout"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    close(false);
                    if (triggerRef.current) onManage(triggerRef.current);
                  }}
                >
                  {t("ownerAdmin.open")}
                </button>
            )}
            <button
              className="account-popover-signout"
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                close(false);
                onSignOut();
              }}
            >
              {t("nav.signOut")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
