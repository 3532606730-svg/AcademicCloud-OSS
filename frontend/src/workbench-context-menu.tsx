import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

export interface WorkbenchMenuItem { label: string; danger?: boolean; onSelect: (trigger: HTMLElement) => void;
  /** Starts a named group. */ group?: string }

/** Only presentation: every action invokes the authenticated App controller. */
export function WorkbenchContextMenu({ x, y, trigger, label, items, disabled, onClose }: {
  x: number; y: number; trigger: HTMLElement; label: string; items: WorkbenchMenuItem[]; disabled: boolean; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x, y });
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (rect) setPosition({ x: Math.max(8, Math.min(x, innerWidth - rect.width - 8)), y: Math.max(8, Math.min(y, innerHeight - rect.height - 8)) });
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [x, y]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => { if (event.target instanceof Node && !ref.current?.contains(event.target)) onClose(); };
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [onClose]);
  function close(restore = true) { onClose(); if (restore && trigger.isConnected) trigger.focus({ preventScroll: true }); }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    if (!buttons.length) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }
  return <div ref={ref} className="workbench-context-menu" role="menu" aria-label={label} style={{ left: position.x, top: position.y }} onKeyDown={keyDown}>
    {items.map((item, index) => [
      item.group && <span className="workbench-menu-group" role="presentation" key={`group-${item.group}`}>{item.group}</span>,
      <button type="button" role="menuitem" key={`${index}-${item.label}`} disabled={disabled} className={item.danger ? "is-danger" : undefined} onClick={() => { close(); item.onSelect(trigger); }}>{item.label}</button>,
    ])}
  </div>;
}
