export const frusKey = "us_frus_documents";
export const frusOrigin = "https://history.state.gov";
export const frusEdition = "e971439bc93cff20e2e72f7ed8a70118b336b954";
export const frusRepository = "https://github.com/HistoryAtState/frus/tree/" + frusEdition;
export function frusSection(id: string) {
  return /^frus[A-Za-z0-9_-]{1,60}\/[A-Za-z0-9_-]{1,80}$/u.test(id) ? frusOrigin + "/historicaldocuments/" + id : null;
}
export function isFrusDocument(section: string, raw: string) {
  if (!frusSection(section)) return false;
  const prefix = frusOrigin + "/historicaldocuments/" + section.split("/")[0] + "/";
  return raw.startsWith(prefix) && /^d\d+[a-z]?$/u.test(raw.slice(prefix.length));
}
