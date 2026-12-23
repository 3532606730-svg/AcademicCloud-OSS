import { useState } from "react";
import type { DesktopUpdateResult, DesktopUpdateState } from "./desktop-host.ts";

const messages: Record<DesktopUpdateState, [string, string]> = {
  busy: ["已有更新操作正在进行。", "An update operation is already in progress."],
  unsupported: ["当前平台不支持此 Windows 更新渠道。", "This update channel supports Windows x64."],
  unpublished: ["官方更新渠道尚未发布版本清单。", "The official channel has not published a release list."],
  unavailable: ["无法完成更新请求，请检查网络并稍后重试。", "The update request failed. Check your connection and try again."],
  current: ["本机版本与官方发布版本一致。", "Your version matches the official release."],
  "older-release": ["本机版本高于官方发布版本，已保留当前版本。", "Your version is newer than the published release and will be kept."],
  "manual-install": ["有新版本，需要手动升级：下载安装包，退出 AcademicCloud 后运行一次，资料和设置都会保留。", "A newer version is available. Download the installer, quit AcademicCloud and run it once. Your material and settings are kept."],
  "unsigned-client": ["有新版本。这份客户端没有数字签名，不能自动更新：下载安装包，退出 AcademicCloud 后运行一次，资料和设置都会保留。", "A newer version is available. This copy is not signed, so it cannot update itself. Download the installer, quit AcademicCloud and run it once. Your material and settings are kept."],
  "verification-failed": ["Windows 发布者验证失败，请稍后重新检查。", "Windows publisher verification failed. Check again later."],
  available: ["发现新版本。", "A newer release is available."],
  "invalid-release": ["发布文件格式或大小无法验证，请稍后重试。", "The published file has an invalid format or size. Try again later."],
  "check-required": ["请重新检查可用版本。", "Check for an available version again."],
  cancelled: ["已取消更新。", "Update cancelled."],
  "missing-installer": ["版本清单已发布，该版本安装包暂不可下载。", "The release is listed, but its installer is unavailable."],
  "installation-space": ["安装盘空间不足，未启动更新。请在安装 AcademicCloud 的磁盘上释放空间后重新检查。", "The installation drive is low on space. Free space on the drive where AcademicCloud is installed, then check again."],
  "temporary-space": ["临时文件所在磁盘空间不足，未启动更新。请释放空间后重新检查。", "The temporary drive is low on space. Free space there, then check again."],
  "storage-failed": ["无法检查或保存安装文件，请检查本机可用空间和目录权限。", "Could not check or save the installation files. Check free space and folder permissions."],
  "invalid-installer": ["安装包的签名、产品或版本无法通过验证，已停止安装。", "The installer failed its signature, product or version check. Installation stopped."],
  started: ["Windows 已启动安装程序。重新打开应用后可在此核对版本。", "Windows started the installer. Reopen the app to check the installed version."],
};

export function DesktopUpdate({ check, install, download, zh }: {
  check?: (() => Promise<DesktopUpdateResult | null>) | undefined;
  install?: ((version: string) => Promise<DesktopUpdateResult | null>) | undefined;
  download?: (() => Promise<boolean>) | undefined;
  zh: boolean;
}) {
  const [result, setResult] = useState<DesktopUpdateResult | null>(null);
  const [pending, setPending] = useState<"check" | "install" | null>(null);
  if (!check || !install) return <p>{zh ? "此版本需要从 AcademicCloud 云盘的客户端下载入口手动升级。" :
    "Use the desktop download in AcademicCloud Drive to upgrade this version manually."}</p>;
  async function run(operation: "check" | "install") {
    setPending(operation);
    try {
      const reply = operation === "check" ? await check!() : await install!(result!.version!);
      setResult(reply ?? { state: "unavailable" });
    } catch { setResult({ state: "unavailable" }); }
    finally { setPending(null); }
  }
  const manual = result?.state === "manual-install" || result?.state === "unsigned-client";
  const status = pending === "check" ? (zh ? "正在检查官方版本清单…" : "Checking the official release list…")
    : pending === "install" ? (zh ? "正在等待确认、下载并验证安装包…" : "Confirm the update, then wait while the installer downloads and is verified…")
    : result ? messages[result.state][zh ? 0 : 1] : "";
  return <div>
    <button type="button" className="button" disabled={!!pending} onClick={() => void run("check")}>
      {zh ? "检查更新" : "Check for updates"}</button>
    {result?.state === "available" && result.version && <button type="button" className="button" disabled={!!pending}
      onClick={() => void run("install")}>{zh ? "下载并安装" : "Download and install"} {result.version}</button>}
    {manual && result.version && download && <button type="button" className="button button--primary" disabled={!!pending}
      onClick={() => void download().then(opened => { if (!opened) setResult({ state: "unavailable" }); }, () => setResult({ state: "unavailable" }))}>
      {zh ? "下载安装包" : "Get the installer"} {result.version}</button>}
    <p role="status">{status} {!pending && result?.version && ["available", "manual-install", "unsigned-client"].includes(result.state) &&
      (zh ? `发布版本 ${result.version}` : `Published version ${result.version}`)}</p>
  </div>;
}
