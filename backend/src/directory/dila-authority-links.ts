export const dilaKey = "dila_buddhist_authorities";
export const dilaOrigin = "https://authority.dila.edu.tw";
export const dilaApi = "/webwidget/getAuthorityData.php";
export const dilaLicence = "https://creativecommons.org/licenses/by-sa/3.0/";

export function dilaQuery(query: string) {
  const term = query.trim();
  const kind = term.startsWith("place:") || /^PL\d{12}$/u.test(term) ? "place" : "person";
  const name = term.replace(/^(?:place:|person:)/u, "").trim();
  return { kind, name } as const;
}

export function dilaRecord(id: string) {
  if (/^A\d{6}$/u.test(id)) return dilaOrigin + "/person/search.php?aid=" + id;
  if (/^PL\d{12}$/u.test(id)) return dilaOrigin + "/place/search.php?code=" + id;
  return null;
}

export function dilaPersonPath(term: string) {
  return dilaApi + "?" + new URLSearchParams({ type: "person", id: term });
}

export function isDilaPersonPath(path: string) {
  if (!path.startsWith(dilaApi + "?")) return false;
  const term = new URLSearchParams(path.slice(dilaApi.length + 1)).get("id");
  return !!term && term.length <= 300 && !/[\p{Cc}]/u.test(term) && path === dilaPersonPath(term);
}
