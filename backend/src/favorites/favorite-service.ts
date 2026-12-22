import type { Folder } from "../drive/folder.js";
import type { StoredFile } from "../drive/file.js";
import type { Persistence } from "../persistence/contracts.js";
import { FavoriteError, type FavoriteFolderWithAncestors, type FavoritesSnapshot } from "./favorite.js";
import { projectLibraryHoldings } from "../library/holding-projection.js";

import type { LibraryHolding } from "../library/library.js";

// Bound on the ancestor walk: the database enforces acyclicity, this cap is a
// defensive guard against any pathological hierarchy.
const MAX_ANCESTOR_DEPTH = 64;

export class FavoriteService {
  readonly #persistence: Persistence;
  readonly #now: () => Date;

  constructor(persistence: Persistence, now: () => Date = () => new Date()) {
    this.#persistence = persistence;
    this.#now = now;
  }

  listFavorites(accountId: string): FavoritesSnapshot {
    const { favorites, folders } = this.#persistence.repositories;
    const selected = this.#visibleFiles(accountId, favorites.listFileIds(accountId));
    if (!selected) return { files: [], libraryHoldings: [], folders: [] };
    const { files, holdings, member } = selected;
    const libraryHoldings = member ? projectLibraryHoldings(member.library.ownerDomainId, holdings, this.#persistence.repositories)
      .map((projected, index) => ({ library: member.library, role: member.membership.role, holding: holdings[index]!,
        bibliography: projected.searchable.bibliography, view: projected.holding })) : [];
    const favoriteFolders: FavoriteFolderWithAncestors[] = [];
    for (const id of favorites.listFolderIds(accountId)) {
      const folder = folders.findById(accountId, id);
      if (!folder || folder.state !== "active") continue;
      favoriteFolders.push({ folder, ancestors: this.#ancestorsOf(accountId, folder) });
    }

    return { files, libraryHoldings, folders: favoriteFolders };
  }

  setFileFavorite(accountId: string, fileId: string, favorite: boolean): void {
    const selected = this.#visibleFiles(accountId, [fileId]);
    // A guessed inaccessible ID remains indistinguishable from a missing one.
    // The favorite relation stays account-private even for a shared holding.
    if (!selected || (!selected.files.length && !selected.holdings.length)) throw new FavoriteError("not_found");
    if (favorite) this.#persistence.repositories.favorites.addFile(accountId, fileId, this.#now());
    else this.#persistence.repositories.favorites.removeFile(accountId, fileId);
  }

  #visibleFiles(accountId: string, ids: readonly string[]) {
    const repositories = this.#persistence.repositories;
    if (repositories.accounts.findById(accountId)?.state !== "active") return null;
    const member = repositories.libraries.listForAccount(accountId).find(entry => entry.library.isDefault);
    const files: StoredFile[] = [];
    const holdings: LibraryHolding[] = [];
    for (const id of ids) {
      const owned = repositories.files.findById(accountId, id);
      if (owned) {
        if (owned.state === "active") files.push(owned);
      } else if (member) {
        const holding = repositories.libraries.findHoldingByFile(member.library.id, id);
        if (holding) holdings.push(holding);
      }
    }
    return { files, holdings, member };
  }

  setFolderFavorite(accountId: string, folderId: string, favorite: boolean): void {
    const folder = this.#persistence.repositories.folders.findById(accountId, folderId);
    if (!folder || folder.state !== "active") {
      throw new FavoriteError("not_found");
    }
    if (favorite) this.#persistence.repositories.favorites.addFolder(accountId, folderId, this.#now());
    else this.#persistence.repositories.favorites.removeFolder(accountId, folderId);
  }

  #ancestorsOf(accountId: string, folder: Folder): Folder[] {
    const { folders } = this.#persistence.repositories;
    const chain: Folder[] = [];
    let parentId = folder.parentId;
    let depth = 0;
    while (parentId !== null && depth < MAX_ANCESTOR_DEPTH) {
      const parent = folders.findById(accountId, parentId);
      if (!parent) break;
      chain.unshift(parent);
      parentId = parent.parentId;
      depth += 1;
    }
    return chain;
  }
}
