import { publishedWorkstationDownload, workstationDownloadHref, workstationDownloadText } from "./workstation-download.ts";

declare global {
  interface Window { __AC_WORKSTATION_BROWSER_FIXTURE__?: boolean }
}

interface BootstrapOptions {
  root?: HTMLElement;
  host?: unknown;
  location?: Pick<Location, "protocol" | "hostname" | "port">;
  browserFixture?: boolean;
  fetchFile?: typeof fetch;
}

export async function bootstrapWorkstation(load: () => Promise<unknown>, options: BootstrapOptions = {}) {
  const root = options.root ?? document.getElementById("root");
  if (!root) throw new Error("Application root element was not found");
  const host = (options.host ?? window.__AC_DESKTOP__) as { workstation?: { kind?: unknown } } | undefined;
  const location = options.location ?? window.location;
  const native = host?.workstation?.kind === "workspace" || host?.workstation?.kind === "preferences";
  const fixture = (options.browserFixture ?? window.__AC_WORKSTATION_BROWSER_FIXTURE__) === true &&
    location.protocol === "http:" && location.hostname === "127.0.0.1" && Boolean(location.port);
  if (native || fixture) {
    await load();
    return "workstation";
  }
  const notice = document.createElement("main");
  notice.style.cssText = "max-width:38rem;margin:12vh auto;padding:2rem;font:16px/1.7 system-ui,sans-serif";
  const title = document.createElement("h1");
  title.textContent = "AcademicCloud 桌面工作站";
  const description = document.createElement("p");
  description.textContent = "使用桌面应用进行专业阅读、研究与写作。网页版提供资料存储与基础预览。";
  const drive = document.createElement("a");
  drive.href = "/";
  drive.textContent = "打开网页版资料库";
  const app = document.createElement("a");
  app.href = workstationDownloadHref();
  app.download = "";
  app.textContent = workstationDownloadText(true, undefined);
  app.style.marginInlineStart = "1.5rem";
  notice.append(title, description, drive, app);
  root.replaceChildren(notice);
  const version = await publishedWorkstationDownload(options.fetchFile);
  if (version === null) {
    const message = document.createElement("p");
    message.textContent = workstationDownloadText(true, version);
    app.replaceWith(message);
  } else {
    app.href = workstationDownloadHref(version);
    app.textContent = workstationDownloadText(true, version);
  }
  return "browser";
}
