export const berkeleyOrigin = "https://digicoll.lib.berkeley.edu";

export function berkeleyRecordUrl(id: string) {
  return /^[1-9]\d{0,8}$/u.test(id) ? berkeleyOrigin + "/record/" + id : null;
}

/** Only files explicitly linked under the selected record are offered for reading. */
export function berkeleyFileUrl(id: string, raw: string) {
  const record = berkeleyRecordUrl(id);
  if (!record || !raw.startsWith(record + "/files/") || raw.length > 1600) return null;
  const name = raw.slice((record + "/files/").length);
  try {
    const decoded = decodeURIComponent(name);
    if (!/\.(?:pdf|jpe?g)$/iu.test(decoded) || /[/\\?#%\u0000-\u001f\u007f]/u.test(decoded) || /[/\\?#]/u.test(name)) return null;
    return raw;
  } catch { return null; }
}
