import { createHash } from "node:crypto";
import { ResearchSourceError } from "./model.js";
import type { ResearchSourceAccountView, ResearchSourceDefinitionView, ResearchSourcesSnapshot } from "./public-contracts.js";

/** A private receipt records the exact configuration in use when this account obtained the records. */
export function federatedAccessRevision(accountId: string, source: ResearchSourceAccountView, definition: ResearchSourceDefinitionView): string {
  return createHash("sha256").update(JSON.stringify([accountId, source.id, source.revision, source.credentialRevision,
    definition.id, definition.revision, definition.origin])).digest("hex");
}

export function checkFederatedAccess(accountId: string, revisions: readonly string[], settings: (() => ResearchSourcesSnapshot) | undefined): void {
  if (!revisions.length) return;
  if (!settings) throw new ResearchSourceError("not_found");
  const snapshot = settings();
  const definitions = new Map(snapshot.definitions.filter(d => d.archivedAt === null && d.manifest.licence.aiProcessing === "allowed").map(d => [d.id, d]));
  const current = new Set<string>();
  for (const source of snapshot.accounts) {
    const definition = definitions.get(source.definitionId);
    if (definition && source.enabled && source.archivedAt === null && (source.credentialStatus === "none" || source.credentialStatus === "configured")) {
      current.add(federatedAccessRevision(accountId, source, definition));
    }
  }
  if (revisions.some(revision => !current.has(revision))) throw new ResearchSourceError("concurrent_change");
}
