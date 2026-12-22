import { createContext, useContext, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";

export interface ProjectCitationCommand {
  manuscriptId: string;
  open: () => void;
}

export const ProjectCitationRegistration = createContext<Dispatch<SetStateAction<ProjectCitationCommand | null>> | null>(null);

export function useProjectCitationCommand(manuscriptId: string, open: (() => void) | null) {
  const register = useContext(ProjectCitationRegistration);
  const latest = useRef(open);
  useLayoutEffect(() => { latest.current = open; }, [open]);

  const ready = !!open;
  useLayoutEffect(() => {
    if (!register || !ready) return;
    const command = { manuscriptId, open: () => latest.current?.() };
    register(command);
    return () => register(current => current === command ? null : current);
  }, [register, manuscriptId, ready]);
}
