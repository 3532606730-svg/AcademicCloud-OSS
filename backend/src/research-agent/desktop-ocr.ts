import {validDesktopOcrLanguages} from "@academiccloud/compute-contracts";
import type { ExplicitScope } from "./contracts.js";

export interface DesktopOcrReport {
  instanceId: string;
  automaticLanguage?: true;
  languages: string[];
  books: { resourceId: string; sourceId: string; libraryId: string | null; pageCount: number; pendingPages: number[];
    scannedPages?: number; pendingPageCount?: number; snapshotId?: string }[];
}

export type DesktopOcrBook = DesktopOcrReport["books"][number];
export type ReadDesktopOcr = (account:string,instanceId:string,resourceIds:string[])=>Promise<DesktopOcrBook[]>;
export const DESKTOP_OCR_PAGE_LIMIT = 500;
export const desktopOcrScope = (scope: ExplicitScope) =>
  scope.kind === "auto" || scope.kind === "library" || scope.kind === "project" || scope.kind === "objects";
export {desktopOcrLanguage} from "@academiccloud/compute-contracts";

const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const invalid = () => { throw new TypeError("Invalid desktop OCR report"); };

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length
    || !keys.every(key => Object.hasOwn(value, key))) return invalid();
  return value as Record<string, unknown>;
}

export function desktopOcrPages(value: unknown, limit = 1_000_000): number[] {
  if (!Array.isArray(value) || value.length > DESKTOP_OCR_PAGE_LIMIT || new Set(value).size !== value.length ||
    !value.every(page => Number.isSafeInteger(page) && page >= 1 && page <= limit)) return invalid();
  return [...value].sort((a, b) => a - b);
}

/** Advisory device state. The reported capabilities are never a source grant. */
export function parseDesktopOcrReport(value: unknown): DesktopOcrReport {
  const automatic = !!value && typeof value === "object" && Object.hasOwn(value, "automaticLanguage");
  const v = record(value, ["instanceId", "languages", "books", ...(automatic ? ["automaticLanguage"] : [])]);
  if (automatic && v.automaticLanguage !== true) return invalid();
  if (!isId(v.instanceId) || !validDesktopOcrLanguages(v.languages) || !v.languages.length ||
    !Array.isArray(v.books) || !v.books.length || v.books.length > 64) return invalid();
  let remainingPages = 16_000;
  const books = v.books.map(item => {
    const windowed = item && typeof item === "object" && Object.hasOwn(item, "scannedPages");
    const snapshot = windowed && Object.hasOwn(item, "snapshotId");
    const row = record(item, ["resourceId", "sourceId", "libraryId", "pageCount", "pendingPages",
      ...(windowed ? ["scannedPages", "pendingPageCount"] : []), ...(snapshot ? ["snapshotId"] : [])]);
    if (!isId(row.resourceId) || !isId(row.sourceId) || (row.libraryId !== null && !isId(row.libraryId)) ||
      typeof row.pageCount !== "number" || !Number.isSafeInteger(row.pageCount) || row.pageCount < 1 || row.pageCount > 1_000_000) return invalid();
    const scannedPages = windowed ? row.scannedPages : Math.min(row.pageCount, DESKTOP_OCR_PAGE_LIMIT);
    if (typeof scannedPages !== "number" || !Number.isSafeInteger(scannedPages) || scannedPages < 1 || scannedPages > row.pageCount) return invalid();
    const pendingPages = desktopOcrPages(row.pendingPages, scannedPages);
    remainingPages -= pendingPages.length;
    const pendingPageCount = windowed ? row.pendingPageCount : pendingPages.length;
    if (remainingPages < 0 || typeof pendingPageCount !== "number" || !Number.isSafeInteger(pendingPageCount) ||
      pendingPageCount < pendingPages.length || pendingPageCount > scannedPages || (pendingPageCount > 0 && !pendingPages.length)) return invalid();
    const snapshotId = snapshot ? row.snapshotId : undefined;
    if (snapshot && (scannedPages !== row.pageCount || pendingPageCount <= pendingPages.length || !isId(snapshotId))) return invalid();
    return { resourceId: row.resourceId, sourceId: row.sourceId, libraryId: row.libraryId, pageCount: row.pageCount,
      pendingPages, ...(windowed && { scannedPages, pendingPageCount }), ...(typeof snapshotId === "string" && { snapshotId }) };
  });
  if (new Set(books.map(book => book.resourceId)).size !== books.length) return invalid();
  return { instanceId: v.instanceId, ...(automatic && { automaticLanguage: true }), languages: [...v.languages], books };
}
