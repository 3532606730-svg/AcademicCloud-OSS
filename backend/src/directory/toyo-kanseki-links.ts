export const toyoKansekiKey = "toyo_bunko_kanseki";
export const toyoKansekiOrigin = "https://kanseki.toyobunko-lab.jp";

export function toyoRecordUrl(id: string) {
  return /^[0-9]{9}$/u.test(id) ? toyoKansekiOrigin + "/item/" + id : null;
}

export function toyoOriginalUrl(value: unknown) {
  return typeof value === "string" && /^https:\/\/app\.toyobunko-lab\.jp\/s\/main\/document\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value) ? value : null;
}
