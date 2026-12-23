import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The place in the title bar where open documents and drafts share one strip, whichever page owns them. */
export const WorkbenchTabsSlot = createContext<HTMLElement | null>(null);

export function InTitleBar({ children }: { children: ReactNode }) {
  const slot = useContext(WorkbenchTabsSlot);
  return slot ? createPortal(children, slot) : <>{children}</>;
}
