export const windowsInstallerPath: string;
export const windowsReleasesPath: string;
export function publishedWindowsVersion(url: string | URL, fetchFile?: typeof fetch): Promise<string>;
