import { createContext, useContext, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";

/** A passage selected in the original, to be quoted with its source at the cursor of the open draft. */
export interface DraftQuotation { libraryId: string; fileId: string; sourceId: string; page: number; quotation: string; origin: string; requestId: string }

export interface ProjectCitationCommand {
  manuscriptId: string;
  open: () => void;
  quote?: (quotation: DraftQuotation) => Promise<void>;
}

export const ProjectCitationRegistration = createContext<Dispatch<SetStateAction<ProjectCitationCommand | null>> | null>(null);

export function useProjectCitationCommand(manuscriptId: string, open: (() => void) | null, quote?: ((quotation: DraftQuotation) => Promise<void>) | null) {
  const register = useContext(ProjectCitationRegistration);
  const latest = useRef(open), latestQuote = useRef(quote);
  useLayoutEffect(() => { latest.current = open; latestQuote.current = quote; }, [open, quote]);

  const ready = !!open, quotes = !!quote;
  useLayoutEffect(() => {
    if (!register || !ready) return;
    const command: ProjectCitationCommand = { manuscriptId, open: () => latest.current?.(),
      ...(quotes && { quote: async quotation => { if (!latestQuote.current) throw new Error("draft_closed"); await latestQuote.current(quotation); } }) };
    register(command);
    return () => register(current => current === command ? null : current);
  }, [register, manuscriptId, ready, quotes]);
}
