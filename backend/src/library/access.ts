import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { RepositorySet } from "../persistence/contracts.js";

/** Resolve current account and library authority in the caller's transaction. */
function activeAccess(repositories: RepositorySet, libraryId: string, actor: string | Pick<AuthenticatedAccount, "id" | "role">) {
  const accountId = typeof actor === "string" ? actor : actor.id;
  const account = repositories.accounts.findById(accountId);
  if (account?.state !== "active" || (typeof actor !== "string" && account.role !== actor.role)) return null;
  const membership = repositories.libraries.findMembership(libraryId, accountId);
  return membership ? { membership, role: account.role } : null;
}

export function activeLibraryMembership(repositories: RepositorySet, libraryId: string, actor: string | Pick<AuthenticatedAccount, "id" | "role">) {
  return activeAccess(repositories, libraryId, actor)?.membership ?? null;
}

export function libraryAccess(repositories: RepositorySet, libraryId: string, actor: string | Pick<AuthenticatedAccount, "id" | "role">) {
  const access = activeAccess(repositories, libraryId, actor);
  if (!access) return null;
  const { membership, role } = access;
  const library = repositories.libraries.findById(libraryId);
  if (!library) return null;
  // Public catalogue writes require both live global and library authority.
  const canCatalogue = membership.role === "manager" && (!library.isDefault || role === "owner");
  return { library, membership, canCatalogue };
}

/** Only the active global Owner with management rights in this library can decide submissions. */
export function contributionReviewer(repositories:RepositorySet,libraryId:string,actor:AuthenticatedAccount) {
  const access=libraryAccess(repositories,libraryId,actor);
  return actor.role==="owner" && access?.membership.role==="manager" ? access.library : null;
}
