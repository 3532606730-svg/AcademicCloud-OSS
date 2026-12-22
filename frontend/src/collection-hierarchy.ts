import type { ResearchCollection } from "./workspace-api.ts";

export interface CollectionTreeRow { collection: ResearchCollection; depth: number; parentId: string | null; hasChildren: boolean }

/** Archived parents retain their links; active descendants remain reachable. */
export function collectionTreeRows(items: ResearchCollection[], collapsed: ReadonlySet<string>): CollectionTreeRow[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const children = new Map<string | null, ResearchCollection[]>();
  for (const item of items) {
    if (item.archivedAt) continue;
    let parentId = item.parentId ?? null;
    const seen = new Set([item.id]);
    while (parentId !== null) {
      if (seen.has(parentId)) { parentId = null; break; }
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) { parentId = null; break; }
      if (!parent.archivedAt) break;
      parentId = parent.parentId ?? null;
    }
    const group = children.get(parentId) ?? [];
    group.push(item); children.set(parentId, group);
  }
  const result: CollectionTreeRow[] = [];
  const visited = new Set<string>();
  function visit(parentId: string | null, depth: number) {
    for (const item of children.get(parentId) ?? []) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      result.push({ collection: item, depth, parentId, hasChildren: (children.get(item.id)?.length ?? 0) > 0 });
      if (!collapsed.has(item.id)) visit(item.id, depth + 1);
    }
  }
  visit(null, 0);
  return result;
}

export function collectionParentOptions(items: ResearchCollection[], collectionId?: string): ResearchCollection[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return items.filter((item) => {
    if (item.archivedAt) return false;
    const seen = new Set<string>();
    let current: ResearchCollection | undefined = item;
    while (current) {
      if (current.id === collectionId || seen.has(current.id)) return false;
      seen.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return true;
  });
}
