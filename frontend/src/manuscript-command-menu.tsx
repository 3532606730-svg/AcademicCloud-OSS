import { isImeKey } from "./ime-key.ts";
import { useEffect, useRef, type ReactNode } from "react";
import "./manuscript-command-menu.css";

export function ManuscriptCommandMenu({ label, children }: { label: string; children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);
  return <details className="ms-command-menu" ref={menu}
    onBlur={event => { if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
    onKeyDown={event => {
      if (event.key !== "Escape" || !menu.current?.open || isImeKey(event.nativeEvent)) return;
      event.stopPropagation(); menu.current.open = false; menu.current.querySelector("summary")?.focus();
    }}>
    <summary>{label}</summary>
    <div className="ms-command-popover" onClick={event => {
      if (event.target instanceof Element && event.target.closest("button") && menu.current) menu.current.open = false;
    }}>{children}</div>
  </details>;
}
