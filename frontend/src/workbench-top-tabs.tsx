import { useEffect, useRef } from "react";
import { useLanguage } from "./i18n-react.tsx";
import { PdfIcon } from "./icons.tsx";
import { ResearchTitle } from "./research-title.tsx";
import type { ResearchDocumentTab, ResearchDocumentTabs } from "./research-tabs.ts";
import type { WorkspaceResource } from "./workspace-api.ts";

const documentKey = (resource: WorkspaceResource) => JSON.stringify([resource.resourceId, resource.sourceId]);

export function WorkbenchTopTabs({ documentTabs, activeResourceId, activeSourceId, onOpenDocument, onCloseDocument, fallbackFocus, overview, reader = false }: {
  documentTabs: ResearchDocumentTabs;
  activeResourceId?: string | undefined;
  activeSourceId?: string | undefined;
  onOpenDocument: (resource: WorkspaceResource, trigger: HTMLElement, page: number) => void;
  onCloseDocument?: (resource: WorkspaceResource, next: ResearchDocumentTab | undefined) => boolean;
  fallbackFocus?: () => void;
  /** The standalone browser reader can return to its overview from the document row. */
  overview?: { label: string; selected: boolean; open: () => void } | undefined;
  reader?: boolean;
}) {
  const { language } = useLanguage();
  const { tabs } = documentTabs;
  const documentButtons = useRef(new Map<string, HTMLButtonElement>());
  const overviewButton = useRef<HTMLButtonElement>(null);
  const closedTabFocus = useRef<{ closed: string; next?: string } | null>(null);
  useEffect(() => {
    const pending = closedTabFocus.current;
    if (!pending || tabs.some(({ resource }) => documentKey(resource) === pending.closed)) return;
    closedTabFocus.current = null;
    const target = (pending.next ? documentButtons.current.get(pending.next) : null) ?? overviewButton.current;
    target?.focus();
    if (!target || document.activeElement !== target) fallbackFocus?.();
  }, [tabs, fallbackFocus]);

  function closeDocument(resource: WorkspaceResource, index: number) {
    const next = tabs[index + 1] ?? tabs[index - 1];
    closedTabFocus.current = { closed: documentKey(resource), ...(next && { next: documentKey(next.resource) }) };
    if (onCloseDocument) {
      if (!onCloseDocument(resource, next)) closedTabFocus.current = null;
    } else {
      documentTabs.close(resource.resourceId, resource.sourceId);
    }
  }

  if (!tabs.length || (overview && tabs.length === 1 && !overview.selected)) return null;
  const className = reader ? "research-document-tabs" : "workbench-top-tabs";
  return <div className={className} role="tablist" aria-label={language === "zh-CN" ? "打开的资料" : "Open documents"}
    onKeyDown={event => {
      if (!(event.target instanceof HTMLButtonElement) || event.target.getAttribute("role") !== "tab") return;
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const index = buttons.indexOf(event.target);
      let next: number;
      switch (event.key) {
        case "ArrowLeft": next = (index - 1 + buttons.length) % buttons.length; break;
        case "ArrowRight": next = (index + 1) % buttons.length; break;
        case "Home": next = 0; break;
        case "End": next = buttons.length - 1; break;
        default: return;
      }
      event.preventDefault();
      buttons[next]?.focus();
    }}>
    {overview && <button type="button" role="tab" ref={overviewButton} aria-selected={overview.selected} className="research-home-tab" onClick={overview.open}>{overview.label}</button>}
    {tabs.map(({ resource, page }, index) => {
      const key = documentKey(resource);
      const active = resource.resourceId === activeResourceId && (!activeSourceId || resource.sourceId === activeSourceId);
      return <div className={`${reader ? "research-document-tab" : "workbench-document-tab"}${active ? " is-active" : ""}`} key={key}>
        <button type="button" role="tab" aria-selected={active} title={resource.title}
          ref={button => { if (button) documentButtons.current.set(key, button); else documentButtons.current.delete(key); }}
          onClick={event => onOpenDocument(resource, event.currentTarget, page)}>{!reader && <PdfIcon size={14} />}
          <ResearchTitle value={resource.title} workbench={!overview} /></button>
        <button className={reader ? "research-tab-close" : "workbench-tab-close"} type="button"
          aria-label={(language === "zh-CN" ? "关闭标签：" : "Close tab: ") + resource.title} onClick={() => closeDocument(resource, index)}>×</button>
      </div>;
    })}
  </div>;
}
