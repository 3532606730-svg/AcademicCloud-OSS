/** 数据库导航 (ADR-060): pure types shared with the frontend; the data itself loads in database-directory.ts. */
import type { SharedSourcesFeedSnapshot } from "../research-sources/shared-manifests-model.js";
export interface DirectoryPlace { chapter: string; section: string; sub?: string; page: number }
export interface DirectoryEntry { id: string; name: string; urls: string[]; places: DirectoryPlace[]; unreachable?: string[] }
export interface DatabaseDirectory {
  source: { title: string; compiler: string; pages: number };
  checkedAt?: string;
  outline: Array<{ name: string; sections: Array<{ name: string; subs: string[] }> }>;
  entries: DirectoryEntry[];
  sharedSources?: SharedSourcesFeedSnapshot;
}
