import { isImeKey } from "./ime-key.ts";
import { useEffect, useRef } from "react";

/** Keyboard containment for the workstation's conditional overlay panels. */
export function useWorkstationDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const panel = ref.current;
    if (!open || !panel) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => [...panel.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex='0']")]
      .filter(control => !control.closest("[hidden], [inert]"));
    focusable()[0]?.focus();
    const key = (event: KeyboardEvent) => {
      if (isImeKey(event)) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeRef.current(); }
      if (event.key !== "Tab") return;
      const controls = focusable(), first = controls[0], last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    panel.addEventListener("keydown", key);
    return () => { panel.removeEventListener("keydown", key); previous?.focus(); };
  }, [open]);
  return ref;
}
