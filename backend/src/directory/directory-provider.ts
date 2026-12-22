import type { DatabaseDirectory } from "./directory-model.js";
import type { HandbookCapabilityMatrixDocument } from "./matrix-model.js";

export type MemberDirectory = DatabaseDirectory & { capabilityMatrix?: HandbookCapabilityMatrixDocument };
export type DirectoryProvider = (accountId: string, includeMatrix?: boolean, refresh?:boolean) => Promise<MemberDirectory | null>;

const ID = /^hb-[0-9a-f]{10}$/u;
/** The data is generated once from the book; this refuses a damaged file at startup instead of serving it. */
export function validateDirectory(value: unknown): DatabaseDirectory {
  const directory = value as DatabaseDirectory;
  const fail = (reason: string): never => { throw new Error(`database directory: ${reason}`); };
  if (!directory || !Array.isArray(directory.outline) || !Array.isArray(directory.entries) || !directory.entries.length) fail("missing outline or entries");
  const sections = new Map(directory.outline.map((chapter) => [chapter.name, new Set(chapter.sections.map((section) => section.name))]));
  const ids = new Set<string>();
  for (const entry of directory.entries) {
    if (!ID.test(entry.id) || ids.has(entry.id)) fail(`bad or repeated id ${entry.id}`);
    ids.add(entry.id);
    if (typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 200) fail(`bad name for ${entry.id}`);
    if (!Array.isArray(entry.urls) || !entry.urls.length || entry.urls.some((url) => !/^https?:\/\/[^\s/]+\.[^\s]+$/u.test(url) || url.length > 2048)) fail(`bad address for ${entry.id}`);
    if (!Array.isArray(entry.places) || !entry.places.length || entry.places.some((place) => !sections.get(place.chapter)?.has(place.section)
      || !Number.isSafeInteger(place.page) || place.page < 1 || place.page > directory.source.pages)) fail(`bad place for ${entry.id}`);
    if (entry.unreachable?.some((url) => !entry.urls.includes(url))) fail(`bad check for ${entry.id}`);
  }
  return directory;
}
