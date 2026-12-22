export const windowsInstallerPath = "/downloads/AcademicCloud-Setup.exe";
export const windowsReleasesPath = "/downloads/RELEASES";

const versionPattern = /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/u;
export const manifestLimit = 64 * 1024;
export const installerLimit = 1024 ** 3;
const fail = state => Object.assign(new Error(state), { state });

function versionParts(version) {
  if (!versionPattern.test(version)) throw fail("invalid-release");
  const parts = version.split(".").map(Number);
  if (parts.some(part => part > 65535)) throw fail("invalid-release");
  return parts;
}

export function compareVersions(a, b) {
  const left = versionParts(a), right = versionParts(b);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function latestSquirrelRelease(contents, uniqueVersion) {
  const full = new Map();
  for (const line of contents.trim().split(/\r?\n/u)) {
    const match = /^([\da-fA-F]{40}) AcademicCloud-([\d.]+)-(full|delta)\.nupkg ([1-9]\d{0,9})$/u.exec(line);
    if (!match || Number(match[4]) > installerLimit) throw fail("invalid-release");
    const [, hash, version, kind, size] = match;
    versionParts(version);
    if (kind !== "full") continue;
    const prior = full.get(version);
    const release = {version, hash:hash.toLowerCase(), packageBytes:Number(size)};
    if (prior && (version === uniqueVersion || prior.hash !== release.hash || prior.packageBytes !== release.packageBytes)) throw fail("invalid-release");
    full.set(version, release);
  }
  if (!full.size) throw fail("invalid-release");
  return full.get([...full.keys()].sort(compareVersions).at(-1));
}

export function latestSquirrelVersion(contents) {
  return latestSquirrelRelease(contents).version;
}

export async function readBounded(response, limit, receive) {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > limit)) {
    await response.body?.cancel();
    throw fail("invalid-release");
  }
  let total = 0;
  if (!response.body) throw fail("invalid-release");
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > limit) throw fail("invalid-release");
    await receive(chunk);
  }
  if (!total || (declared !== null && !response.headers.get("content-encoding") && total !== Number(declared))) throw fail("invalid-release");
}

export async function publishedWindowsRelease(url, fetchFile = fetch) {
  const response = await fetchFile(url, { method: "GET", credentials: "omit", redirect: "error",
    cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw fail([404, 410].includes(response.status) ? "unpublished" : "unavailable");
  }
  const decoder = new TextDecoder();
  let contents = "";
  await readBounded(response, manifestLimit, chunk => { contents += decoder.decode(chunk, { stream: true }); });
  return latestSquirrelRelease(contents + decoder.decode());
}

export async function publishedWindowsVersion(url, fetchFile) {
  return (await publishedWindowsRelease(url, fetchFile)).version;
}
