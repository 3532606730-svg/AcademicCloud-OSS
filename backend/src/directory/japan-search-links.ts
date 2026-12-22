/** Japan Search identifiers and holding-library links shared by the catalogue and directory. */
export const japanSearchScopes = {
  jp_naj_cabinet_books: "najda",
  jp_kobe_wang: "ukobe_s", jp_kobe_newspapers: "ukobe",
  jp_kansai_east_asia: "ukansai", jp_kansai_archive: "ukansai",
} as const;
export type JapanSearchScope = keyof typeof japanSearchScopes;
export function isJapanSearchScope(key: string): key is JapanSearchScope {
  return Object.hasOwn(japanSearchScopes, key);
}

const kansai = "https://www.iiif.ku-orcas.kansai-u.ac.jp";
export function japanSearchLinks(scope: JapanSearchScope, nativeId: string, raw: unknown, manifest?: unknown) {
  const database = japanSearchScopes[scope];
  if (database === "najda") {
    const file = typeof raw === "string" && /^https:\/\/www\.digital\.archives\.go\.jp\/file\/([1-9]\d{0,9})$/u.exec(raw);
    if (!file || !/^najda-[A-Za-z0-9_-]{8,100}$/u.test(nativeId)) return null;
    const expected = "https://www.digital.archives.go.jp/api/iiif/" + file[1] + "/manifest.json";
    return {url: raw as string, manifest: manifest === expected ? expected : null};
  }
  if (!nativeId.startsWith(database + "-") || !/^R\d+_I[0-9A-Za-z_]+$/u.test(nativeId.slice(database.length + 1)) || typeof raw !== "string") return null;
  let expected: string;
  if (database === "ukansai") {
    const record = /^https:\/\/www\.iiif\.ku-orcas\.kansai-u\.ac\.jp(\/[a-z0-9_]+\/[a-zA-Z0-9_-]+)$/u.exec(raw);
    if (!record || (scope === "jp_kansai_east_asia" && !record[1]!.startsWith("/books/"))) return null;
    expected = kansai + "/iiif" + record[1] + "/manifest.json";
  } else {
    const handle = /^https:\/\/hdl\.handle\.net\/20\.500\.14094\/(\d{10})$/u.exec(raw);
    if (!handle) return null;
    expected = "https://da.lib.kobe-u.ac.jp/files/manifest/1/" + (database === "ukobe" ? "20000/" : "40000/") + handle[1] + ".json";
  }
  return { url: raw, manifest: manifest === expected ? expected : null };
}
