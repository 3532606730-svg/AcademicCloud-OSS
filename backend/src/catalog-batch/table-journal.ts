import { recordAuditEvent } from "../audit/audit-service.js";
import { MetadataError, normalizeAuthorityInput } from "../metadata/metadata-service.js";
import type { RepositorySet } from "../persistence/contracts.js";

/** Called inside the authorized apply transaction. Undo restores the record's
 * links, leaving shared authority identities intact for other records. */
export function linkTableJournal(repositories: RepositorySet, ownerDomainId: string, accountId: string,
  label: string, now: Date, createId: () => string): { authorityId: string; role: "container_work" } {
  const input = normalizeAuthorityInput({ type: "work", canonicalLabel: label, aliases: [] });
  const matches = repositories.bibliography.findExactAuthorities(ownerDomainId, "work", input.canonicalLabel);
  const existing = matches[0];
  // Like manual cataloguing, do not silently resolve an alias or ambiguous work.
  if (matches.length > 1 || (existing && existing.canonicalLabel !== input.canonicalLabel)) {
    throw new MetadataError("concurrent_change");
  }
  if (existing) return { authorityId: existing.id, role: "container_work" };
  const work = repositories.metadata.createAuthority({
    ...input, id: createId(), ownerDomainId, revision: 1,
    createdByAccountId: accountId, updatedByAccountId: accountId, createdAt: now, updatedAt: now,
  });
  recordAuditEvent(repositories, {
    action: "libraries.authority_create", actorKind: "account", actorAccountId: accountId,
    targetId: work.id, outcome: "succeeded", reason: null, occurredAt: now,
  });
  return { authorityId: work.id, role: "container_work" };
}
