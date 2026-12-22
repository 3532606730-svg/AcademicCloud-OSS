import { publishedWindowsVersion, windowsInstallerPath, windowsReleasesPath } from "../../desktop/src/windows-release.mjs";

// Only an explicitly withdrawn or missing feed removes the normal download link.
export async function publishedWorkstationDownload(fetchFile = fetch): Promise<string | null | undefined> {
  try {
    return await publishedWindowsVersion(windowsReleasesPath, fetchFile);
  } catch (error) {
    if (error && typeof error === "object" && "state" in error && error.state === "unpublished") return null;
    return undefined;
  }
}

export function workstationDownloadText(zh: boolean, version: string | null | undefined) {
  if (version === null) return zh ? "Windows 安装包尚未发布。" : "The Windows installer is awaiting release.";
  const label = zh ? "下载 Windows 工作站" : "Download Workstation for Windows";
  return version ? `${label} · ${version}` : label;
}

export function workstationDownloadHref(version?: string) {
  return version ? `${windowsInstallerPath}?v=${version}` : windowsInstallerPath;
}
