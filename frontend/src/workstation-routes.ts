const canonicalRoutes = Object.freeze({ home: "/workstation/", research: "/workstation/research" });
const legacyRoutes = Object.freeze({ home: "/", research: "/research" });

export interface ResearchLocation {
  resourceId?: string;
  sourceId?: string;
  artifactVersionId?: string;
  physicalPage?: number;
  readerPage?: number;
  section?: "reading" | "collections" | "notes";
  collectionId?: string;
}

export function validResearchId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

// Only restore opaque navigation targets. Source access is resolved again for the signed-in account.
export function researchLocation(value: unknown): ResearchLocation {
  const saved = (value ?? {}) as Record<string, unknown>;
  const location: ResearchLocation = {};
  if (validResearchId(saved.resourceId)) location.resourceId = saved.resourceId;
  if (validResearchId(saved.sourceId)) location.sourceId = saved.sourceId;
  if (location.sourceId && validResearchId(saved.artifactVersionId)) location.artifactVersionId = saved.artifactVersionId;
  for (const key of ["physicalPage", "readerPage"] as const) {
    const page = saved[key];
    if (typeof page === "number" && Number.isSafeInteger(page) && page >= 1 && page <= 1_000_000) location[key] = page;
  }
  if (saved.section === "reading" || saved.section === "collections" || saved.section === "notes") location.section = saved.section;
  if (location.section === "collections" && validResearchId(saved.collectionId)) location.collectionId = saved.collectionId;
  return location;
}

export function readResearchLocation(accountId: string, pathname: string, historyState: unknown): ResearchLocation | null {
  if (!isWorkstationResearchRoute(pathname)) return null;
  const state = historyState as { academiccloudResearch?: ResearchLocation & { accountId?: string }; academiccloudView?: { accountId?: string } } | null;
  const savedAccount = state?.academiccloudResearch?.accountId ?? state?.academiccloudView?.accountId;
  return savedAccount && savedAccount !== accountId ? {} : researchLocation(state?.academiccloudResearch);
}

export function workstationRoutes(pathname: string) {
  return pathname === canonicalRoutes.home || pathname === canonicalRoutes.research ? canonicalRoutes : legacyRoutes;
}

export function isWorkstationResearchRoute(pathname: string): boolean {
  return pathname === canonicalRoutes.research || pathname === legacyRoutes.research;
}
