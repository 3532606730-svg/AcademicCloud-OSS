import { isImeKey } from "./ime-key.ts";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import type { Language } from "./i18n.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import "./command-palette.css";

export interface CommandPaletteItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string | undefined;
  keywords?: string[] | undefined;
  badge?: string | undefined;
  shortcut?: string | undefined;
  disabled?: boolean | undefined;
  onSelect: (trigger: HTMLElement) => void;
}

export interface CommandPaletteProps {
  items: CommandPaletteItem[];
  onSearch?: (query: string, trigger: HTMLElement) => void;
  language: Language;
  returnFocus?: HTMLElement | null;
  onClose: () => void;
}

function matchesQuery(item: CommandPaletteItem, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = [
    item.title,
    item.subtitle ?? "",
    item.group,
    ...(item.keywords ?? []),
  ].join(" ").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function CommandPaletteTrigger({
  language,
  shortcut = "Ctrl+K",
  onOpen,
}: {
  language: Language;
  shortcut?: string;
  onOpen: (trigger: HTMLElement) => void;
}) {
  const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || "");
  const shortcutText = isMac ? shortcut.replace("Ctrl+", "⌘").replace("Shift+", "⇧") : shortcut.replaceAll("+", " ");
  const label = language === "zh-CN" ? "命令面板" : "Command palette";
  return (
    <button
      type="button"
      className="cmdp-trigger"
      aria-label={`${label} (${shortcutText})`}
      title={`${label} (${shortcutText})`}
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <svg className="cmdp-trigger-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
        <path d="M10.7 10.7L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <span className="cmdp-trigger-label">{language === "zh-CN" ? "快速跳转" : "Quick jump"}</span>
      <kbd className="cmdp-kbd">{shortcutText}</kbd>
    </button>
  );
}

export function CommandPalette({
  items,
  onSearch,
  language,
  returnFocus,
  onClose,
}: CommandPaletteProps) {
  const dialogRef = useModalDialog(onClose, false, returnFocus);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = items.filter((item) => !item.disabled && matchesQuery(item, tokens));
    const text = query.trim();
    if (onSearch && text) matches.unshift({ id: "search-text", group: language === "zh-CN" ? "全局检索" : "Search workspace",
      title: language === "zh-CN" ? `检索「${text}」` : `Search for “${text}”`, onSelect: trigger => onSearch(text, trigger) });
    return matches;
  }, [items, query, onSearch, language]);

  const groups = useMemo(() => {
    const map = new Map<string, Array<{ item: CommandPaletteItem; index: number }>>();
    filtered.forEach((item, index) => {
      const bucket = map.get(item.group) ?? [];
      bucket.push({ item, index });
      map.set(item.group, bucket);
    });
    return Array.from(map.entries());
  }, [filtered]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (activeIndex >= filtered.length && filtered.length > 0) {
      setActiveIndex(filtered.length - 1);
    }
  }, [activeIndex, filtered.length]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>("[data-active='true']");
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, filtered.length]);

  function runItem(item: CommandPaletteItem) {
    onClose();
    item.onSelect(returnFocus ?? document.body);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDialogElement>) {
    if (isImeKey(event.nativeEvent)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((current) => (current + 1) % filtered.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((current) => (current - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex(filtered.length - 1);
    } else if (event.key === "Enter") {
      const target = filtered[activeIndex];
      if (target) {
        event.preventDefault();
        runItem(target);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  }

  const activeItem = filtered[activeIndex];

  return (
    <dialog
      ref={dialogRef}
      className="cmdp-dialog"
      aria-label={language === "zh-CN" ? "命令面板" : "Command palette"}
      onKeyDown={onKeyDown}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
    >
      <div className="cmdp-shell">
        <div className="cmdp-search">
          <svg className="cmdp-search-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10.7 10.7L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className="cmdp-input"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeItem ? `${listId}-${activeItem.id}` : undefined}
            aria-label={onSearch ? (language === "zh-CN" ? "检索资料或命令" : "Search sources or commands") : (language === "zh-CN" ? "搜索工作区命令" : "Search workspace commands")}
            placeholder={onSearch ? (language === "zh-CN" ? "回车检索文献、笔记或课题，↓ 选择命令" : "Enter to search sources, notes or projects, ↓ for commands") : (language === "zh-CN" ? "输入命令…" : "Enter a command…")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="cmdp-clear"
              aria-label={language === "zh-CN" ? "清空搜索" : "Clear query"}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
          <kbd className="cmdp-kbd">Esc</kbd>
        </div>

        <div ref={listRef} id={listId} className="cmdp-list" role="listbox">
          {groups.length === 0 ? (
            <div className="cmdp-empty">
              {language === "zh-CN" ? `未找到匹配「${query.trim()}」的命令` : `No commands matching "${query.trim()}"`}
            </div>
          ) : (
            groups.map(([group, entries]) => (
              <section key={group} className="cmdp-group" aria-label={group}>
                <header className="cmdp-group-title">{group}</header>
                {entries.map(({ item, index }) => {
                  const active = index === activeIndex;
                  return (
                    <button
                      key={item.id}
                      id={`${listId}-${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-active={active ? "true" : "false"}
                      className={`cmdp-item${active ? " is-active" : ""}`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => runItem(item)}
                    >
                      <span className="cmdp-item-main">
                        <strong className="cmdp-item-title">{item.title}</strong>
                        {item.subtitle && <span className="cmdp-item-sub">{item.subtitle}</span>}
                      </span>
                      <span className="cmdp-item-meta">
                        {item.badge && <span className="cmdp-badge">{item.badge}</span>}
                        {item.shortcut && <kbd className="cmdp-kbd">{item.shortcut}</kbd>}
                      </span>
                    </button>
                  );
                })}
              </section>
            ))
          )}
        </div>

        <footer className="cmdp-footer">
          <span>
            <kbd className="cmdp-kbd">↑</kbd>
            <kbd className="cmdp-kbd">↓</kbd>
            {language === "zh-CN" ? " 选择" : " Navigate"}
          </span>
          <span>
            <kbd className="cmdp-kbd">↵</kbd>
            {language === "zh-CN" ? " 执行" : " Run"}
          </span>
          <span>
            <kbd className="cmdp-kbd">Esc</kbd>
            {language === "zh-CN" ? " 关闭" : " Close"}
          </span>
        </footer>
      </div>
    </dialog>
  );
}
