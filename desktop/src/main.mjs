import { DesktopManuscriptProof } from "./manuscript-proof.mjs";
import { observeDownloads } from "./download-feedback.mjs";
import { saveResearchTable } from "./research-table-export.mjs";
import { app, BrowserWindow, dialog, ipcMain, MessageChannelMain, Menu, nativeImage, nativeTheme, protocol, safeStorage, session, shell, Tray, utilityProcess } from "electron";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, extname, join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { handleRendererLoss, desktopCoreOrigin, desktopWorkstationUrl, isDesktopPage, loadDesktopEntry, readerProtocol, readReaderLink, workstationSession } from "./navigation.mjs";
import { DesktopSessionDiagnostics } from "./session-diagnostics.mjs";
import { syncReaderProtocol as syncPackagedReaderProtocol } from "./protocol-registration.mjs";
import { checkLocalReviewCopy, docxFileName, isExportableDocxManuscript, isPrintableManuscript, prepareManuscriptDocxJob, prepareManuscriptPrintJob, printFileName, readLocalDocxPrintJob, sanitizeExportBaseName, stopPendingPrints, writeExportedDocx, writeExportedPdf } from "./print-pdf.mjs";
import { DesktopOriginalCache, originalRequest } from "./original-cache.mjs";
import { coreUnavailable, DesktopOfflineAccess } from "./offline-access.mjs";
import { windowsInstallerPath } from "./windows-release.mjs";
import { DesktopPageNotes } from "./offline-notes.mjs";
import { DesktopHighlights } from "./offline-highlights.mjs";
import { DesktopEvidence } from "./offline-evidence.mjs";
import { DesktopManuscripts } from "./offline-manuscripts.mjs";
import { DesktopLocalCompute } from "./local-compute.mjs";
import { CachedOcrBatch } from "./cached-ocr-batch.mjs";
import { DesktopLocalResearch } from "./local-research.mjs";
import { DesktopLocalResearchHost } from "./local-research-host.mjs";
import { DeviceLibrary } from "./device-library.mjs";
import { DesktopLocalCoreHost } from "./local-core-host.mjs";
import { forwardDesktopRequest, workstationAssetHandler } from "./workstation-assets.mjs";
import { createWindowsUpdates } from "./windows-update.mjs";
import { cloudAccountAction } from "./cloud-account.mjs";
import { createPublicCatalogRuntime } from "./public-catalog.mjs";
import { offlinePage, serveOfflineAssets } from "./offline-protocol.mjs";
import { isPreferencesPage, paletteShortcuts, preferenceSection, preferencesUrl, workstationCommands, workstationCommandSelection, workstationMenu } from "./workstation-commands.mjs";

// Squirrel also sends --squirrel-firstrun when it launches the installed app.
const squirrelEvent = process.argv.find(argument => [
  "--squirrel-install", "--squirrel-updated", "--squirrel-uninstall", "--squirrel-obsolete",
].includes(argument));
const appRoot = fileURLToPath(new URL("../", import.meta.url));
import { distribution, serverProfile, workspaceStore } from "./server-workspaces.mjs";
import { restartWorkspace, serverMenu } from "./server-menu.mjs";
let origin = desktopCoreOrigin(process.env.AC_DESKTOP_FIXTURE_ORIGIN);
const fixture = !!origin;
let firstWorkspaceRun = process.argv.includes("--squirrel-firstrun");
let activeWindow = null;
let preferencesWindow = null;
// Before the first workspace publishes its language, offline startup uses its saved preference.
let menuLanguage;
const t = (zh, en) => menuLanguage === "en" ? en : zh;
let preferencesSection = "appearance";
let exporting = false;
let readerLinkId = 0;
function readerLinkRequest(args) {
  const target = readReaderLink(args);
  return target ? { ...target, id: ++readerLinkId } : null;
}
let pendingReaderLink = readerLinkRequest(process.argv);

async function handleInstallation(event) {
  if (event === "--squirrel-obsolete" || fixture || !app.isPackaged) return app.quit();
  await app.whenReady();
  const result = await syncPackagedReaderProtocol({
    event, fixture, isPackaged: app.isPackaged, readerProtocol, execPath: process.execPath, app,
  }).catch(() => ({ action: "failed", reason: "protocol_unavailable" }));
  if (result.action === "skipped" && result.reason === "newer_version") return app.quit();
  if (result.action === "failed") console.warn("Windows reader association:", result.reason);
  const command = event === "--squirrel-uninstall" ? "--removeShortcut" : "--createShortcut";
  try {
    await promisify(execFile)(join(dirname(process.execPath), "..", "Update.exe"), [command, "AcademicCloud.exe"], { windowsHide: true });
  } catch (error) {
    console.warn("Windows shortcut command failed", command, error.code);
  } finally {
    app.quit();
  }
}

function trustedFrame(event) {
  const window = activeWindow;
  const source = event.senderFrame;
  return Boolean(window && source && window.webContents === event.sender && source === event.sender.mainFrame && isDesktopPage(source.url, origin));
}

function offlineFrame(event) {
  const source = event.senderFrame;
  return Boolean(activeWindow && source && activeWindow.webContents === event.sender &&
    source === event.sender.mainFrame && source.url === offlinePage);
}

function preferencesFrame(event) {
  const source = event.senderFrame;
  return Boolean(preferencesWindow && source && preferencesWindow.webContents === event.sender &&
    source === event.sender.mainFrame && isPreferencesPage(source.url, origin));
}

// Match --theme-rail on the native frame. Keep Windows controls, menu, snapping and forced colours.
function windowAppearance() {
  const backgroundColor = nativeTheme.shouldUseDarkColors ? "#202020" : "#f7f7f5";
  return { backgroundColor, ...(process.platform === "win32" && !nativeTheme.inForcedColorsMode && { accentColor: backgroundColor }) };
}

// The page draws the title row (--frame-title). Windows keeps its three buttons, moving, snapping and forced colours.
function titleButtons() {
  return { height: 40, ...(!nativeTheme.inForcedColorsMode && {
    color: windowAppearance().backgroundColor, symbolColor: nativeTheme.shouldUseDarkColors ? "#e3e2e0" : "#37352f" }) };
}

function refreshWindowAppearance() {
  const { backgroundColor, accentColor } = windowAppearance();
  for (const win of [activeWindow, preferencesWindow]) {
    if (!win || win.isDestroyed()) continue;
    win.setBackgroundColor(backgroundColor);
    if (process.platform === "win32") win.setAccentColor(accentColor ?? null);
    if (process.platform === "win32" && win === activeWindow) win.setTitleBarOverlay(titleButtons());
  }
}

function recoverWindow(window, running, name, reopen) {
  handleRendererLoss(window, {
    running, reopen,
    ask: async () => {
      const {response} = await dialog.showMessageBox(window, {
        type: "warning", title: "AcademicCloud", message: t(name + "意外停止了。", (name === "偏好设置" ? "Preferences" : "The workspace") + " stopped unexpectedly."),
        detail: t("可以重新打开窗口。尚未保存的修改可能已丢失。", "You can reopen the window. Unsaved changes may have been lost."),
        buttons: [t("重新打开", "Reopen"), t("关闭窗口", "Close window")], defaultId: 0, cancelId: 1,
      });
      return response === 0;
    },
  });
}

function openPreferences(desktopSession, section, {cancelQuit, running}) {
  preferencesSection = section;
  if (preferencesWindow) {
    if (preferencesWindow.isMinimized()) preferencesWindow.restore();
    preferencesWindow.show();
    preferencesWindow.focus();
    if (!preferencesWindow.webContents.isCrashed()) preferencesWindow.webContents.send("desktop:preferences-section", section);
    return;
  }
  const window = new BrowserWindow({
    width: 930, height: 720, minWidth: 600, minHeight: 450, show: false,
    title: t("AcademicCloud Desktop · 偏好设置", "AcademicCloud Desktop · Preferences"), ...windowAppearance(),
    webPreferences: {
      session: desktopSession, preload: join(appRoot, "src", "preload.cjs"),
      additionalArguments: ["--academiccloud-preferences"],
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false,
    },
  });
  preferencesWindow = window;
  window.removeMenu();
  window.once("closed", () => { preferencesWindow = null; });
  window.once("ready-to-show", () => window.show());
  const contents = window.webContents;
  observeDownloads(contents, () => preferencesWindow === window && !contents.isCrashed() && isPreferencesPage(contents.getURL(), origin), origin);
  contents.on("will-attach-webview", event => event.preventDefault());
  contents.on("will-frame-navigate", details => {
    if (!details.isMainFrame || !isPreferencesPage(details.url, origin)) details.preventDefault();
  });
  contents.on("will-redirect", details => {
    if (!isPreferencesPage(details.url, origin)) details.preventDefault();
  });
  contents.on("will-prevent-unload", event => {
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning", message: t("模型连接还有未保存的修改。", "You have unsaved changes to a model connection."),
      buttons: [t("返回设置", "Return to preferences"), t("关闭窗口", "Close window")], defaultId: 0, cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
    else cancelQuit();
  });
  contents.setWindowOpenHandler(({ url }) => {
    const target = URL.parse(url);
    if (!fixture && target?.protocol === "https:" && !target.username && !target.password && target.origin !== origin) {
      void shell.openExternal(target.href).catch(() => {});
    }
    return { action: "deny" };
  });
  const load = () => loadDesktopEntry(window, preferencesUrl(origin, preferencesSection)).catch(() => {
    if (!window.isDestroyed() && !window.webContents.isCrashed()) {
      void dialog.showMessageBox(window, { type: "warning", message: t("暂时无法连接 AcademicCloud。请检查网络后重新打开偏好设置。", "Cannot connect to AcademicCloud. Check your connection and reopen Preferences.") });
      window.show();
    }
  });
  recoverWindow(window, running, "偏好设置", load);
  void load();
}

async function loadCore(window) {
  try { await loadDesktopEntry(window, desktopWorkstationUrl(origin)); }
  catch (error) {
    if (window.isDestroyed() || window.webContents.isCrashed()) return;
    if (coreUnavailable(error)) await window.loadURL(offlinePage).catch(() => {});
    if (!window.isDestroyed()) window.show();
  }
}

function nativeWindow(desktopSession, originals, { running, keepInTray, cleanupTray, cancelQuit, commandDocumentChanged, cancelLocalResearch }) {
  const window = new BrowserWindow({
    width: 1480, height: 960, minWidth: 860, minHeight: 620, show: false,
    title: "AcademicCloud Desktop", ...windowAppearance(),
    ...(process.platform === "win32" && { titleBarStyle: "hidden", titleBarOverlay: titleButtons() }),
    webPreferences: {
      session: desktopSession, preload: join(appRoot, "src", "preload.cjs"),
      additionalArguments: firstWorkspaceRun ? ["--academiccloud-first-run"] : [],
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false,
    },
  });
  activeWindow = window;
  window.on("close", event => {
    if (!keepInTray()) return;
    event.preventDefault();
    window.hide();
  });
  window.on("show", cleanupTray);
  window.once("closed", () => { originals.invalidate(); commandDocumentChanged(null); activeWindow = null; preferencesWindow?.close(); });
  window.once("ready-to-show", () => window.show());
  const contents = window.webContents;
  observeDownloads(contents, () => activeWindow === window && !contents.isCrashed() && isDesktopPage(contents.getURL(), origin), origin);
  contents.on("did-start-navigation", details => {
    if (details.isMainFrame && !details.isSameDocument) { originals.invalidate(); cancelLocalResearch(); }
  });
  // A cancelled navigation leaves the current renderer's commands valid.
  let offline = false;
  contents.on("did-navigate", (_event, url) => {
    offline = url === offlinePage;
    commandDocumentChanged(url);
  });
  contents.on("render-process-gone", () => { originals.invalidate(); commandDocumentChanged(null); });
  recoverWindow(window, running, "工作台", async () => {
    if (!offline) return loadCore(window);
    try { await window.loadURL(offlinePage); }
    catch {
      if (!window.isDestroyed() && !contents.isCrashed()) {
        await dialog.showMessageBox(window, {type:"warning", message:t("离线工作台未能打开。请重新启动 AcademicCloud。", "The offline workspace could not open. Restart AcademicCloud.")});
      }
    }
  });
  contents.on("will-attach-webview", event => event.preventDefault());
  contents.on("will-frame-navigate", details => {
    if (!details.isMainFrame || (!isDesktopPage(details.url, origin) && details.url !== offlinePage)) details.preventDefault();
  });
  contents.on("will-redirect", details => { if (!isDesktopPage(details.url, origin)) details.preventDefault(); });
  contents.on("will-prevent-unload", event => {
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning", message: t("文稿或笔记还有未保存的修改。", "You have unsaved manuscript or note changes."),
      buttons: [t("返回编辑", "Return to editing"), t("关闭窗口", "Close window")], defaultId: 0, cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
    else cancelQuit();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (!fixture) {
      const target = URL.parse(url);
      if (target?.protocol === "https:" && !target.username && !target.password && target.origin !== origin) {
        void shell.openExternal(target.href).catch(() => {});
      }
    }
    return { action: "deny" };
  });
  void loadCore(window);
}

if (process.platform === "win32" && squirrelEvent) {
  void handleInstallation(squirrelEvent);
} else if (!fixture && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (fixture && process.env.AC_DESKTOP_FIXTURE_PROFILE) app.setPath("userData", process.env.AC_DESKTOP_FIXTURE_PROFILE);
  protocol.registerSchemesAsPrivileged([
    { scheme: "ac-print", privileges: { standard: true, secure: true } },
    { scheme: "ac-offline", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  ]);
  app.whenReady().then(async () => {
    const root = app.getPath("userData");
    let profile = root, desktopSession, servers, store, pendingSwitch, updateOrigin;
    try {
      if (!fixture) {
        const config = distribution(app.isPackaged
          ? JSON.parse(await readFile(join(appRoot, "distribution.json"),"utf8"))
          : {});
        updateOrigin = config.updateOrigin;
        store = workspaceStore(root, config);
        origin = store.current.active;
        servers = serverMenu(store, () => activeWindow, (next, logout = false) => {
          if (!origin) {
            restartWorkspace(store, next);
            app.quit();
            return true;
          }
          if (quitState !== "open" || exporting || preferencesWindow || pendingSwitch) {
            dialog.showErrorBox("AcademicCloud","请先关闭设置窗口，等待导出完成后再切换。");
            return false;
          }
          pendingSwitch = { next, logout };
          app.quit();
          return true;
        }, () => installMenu());
        if (!origin) { Menu.setApplicationMenu(null); servers.open(); return; }
        profile = serverProfile(root, origin, () => { firstWorkspaceRun = true; });
      }
      desktopSession = profile === root
        ? workstationSession(session, profile, fixture && !process.env.AC_DESKTOP_FIXTURE_PROFILE, process.platform, origin)
        : session.fromPath(join(profile,"web"));
    } catch {
      dialog.showErrorBox("AcademicCloud", t(
        "无法安全打开本机登录信息和草稿。请关闭其他 AcademicCloud 窗口，检查配置目录权限后重试。请勿删除配置文件。",
        "Cannot safely open the local session and drafts. Close other AcademicCloud windows, check profile permissions and retry. Keep the profile files intact."));
      app.quit();
      return;
    }
    const offline = new DesktopOfflineAccess({ session: desktopSession, origin, profile, storage: safeStorage });
    const deviceAssets = app.isPackaged ? join(process.resourcesPath, "local-core") : join(appRoot, "..");
    const device = new DesktopLocalCoreHost({
      rootDir: profile, origin, access: offline, storage: safeStorage,
      deviceLibrary: () => deviceLibrary, offlineNotesFrame: offlineFrame, legacyNotes: () => notes,
      legacyHighlights: () => highlights, legacyEvidence: () => evidence,
      checkWordFonts: async (event,names,external,signal) => {
        if (!trustedFrame(event) || signal?.aborted) return null;
        if (external) {
          if (!activeWindow?.isVisible()) return "declined";
          const answer=await dialog.showMessageBox(activeWindow,{type:"question",title:"AcademicCloud",
            message:t("允许向本轮云端模型发送这些字体在本机是否可用？", "Allow the cloud model to check whether these fonts are available on this device for this turn?"),
            detail:names.join(t("、", ", "))+t("\n仅发送所列字体的核对结果，不发送完整字体清单。取消后仍可读取文稿。", "\nOnly availability for the listed fonts is sent. You can still read the manuscript if you cancel."),
            buttons:[t("取消", "Cancel"),t("允许本轮使用", "Allow for this turn")],defaultId:0,cancelId:0,noLink:true});
          if (answer.response!==1) return "declined";
          if (!trustedFrame(event) || signal?.aborted) return null;
        }
        // A single-use port binds the reply to this frame without a global response listener.
        const {port1,port2}=new MessageChannelMain();
        return new Promise(resolve=>{
          const finish=value=>{
            clearTimeout(timer);
            signal?.removeEventListener("abort",cancel);
            port1.close();
            resolve(value);
          };
          const cancel=()=>finish(null);
          const timer=setTimeout(cancel,5000);
          signal?.addEventListener("abort",cancel,{once:true});
          port1.once("message",reply=>finish(trustedFrame(event) ? reply.data : null));
          port1.start();
          try { event.senderFrame.postMessage("desktop:word-fonts",names,[port2]); }
          catch { cancel(); }
        });
      },
      confirmMcp: async (event, action) => {
        if (!trustedFrame(event) || !activeWindow?.isVisible()) return false;
        const list = action.method === "tools/list";
        const detail = [action.endpoint, ...(list ? [] : [action.tool, action.argumentsJson])].join("\n\n")
          .replace(/[\u202a-\u202e\u2066-\u2069]/gu, c => "\\u" + c.charCodeAt(0).toString(16));
        const answer = await dialog.showMessageBox(activeWindow, {type:"question", title:"AcademicCloud · MCP",
          message:list ? t("允许向此服务查询可用工具？", "Ask this service which tools are available?") : t("允许向此服务发送以下工具名称和完整参数？", "Send the following tool name and all arguments to this service?"),
          detail,buttons:[t("取消", "Cancel"),t("仅允许此次", "Allow once")],defaultId:0,cancelId:0,noLink:true});
        return answer.response === 1 && trustedFrame(event);
      },
      confirmOcrService: async (event, service) => {
        const window = preferencesFrame(event) ? preferencesWindow : activeWindow;
        if (!trustedFrame(event) && !preferencesFrame(event) || !window?.isVisible()) return false;
        const plain = text => text.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/gu, " ");
        const name = plain(service.name), host = plain(service.host);
        const answer = await dialog.showMessageBox(window, {type:"question",title:t("AcademicCloud · 文字识别", "AcademicCloud · Text recognition"),
          message:service.local ? t(`用“${name}”识别文字？`, `Recognize text with “${name}”?`) : t(`把书页图片发送到“${name}”识别？`, `Send page images to “${name}” for recognition?`),
          detail:service.local ? t(`书页图片会送到你自己网络里的 ${host}，不经过互联网。`, `Page images go to ${host} in your own network, not over the internet.`)
            : t(`地址：${host}\n只发送你要识别的那几页，不发送文件名和其他资料。费用由该服务按你的账号收取。\n以后使用这个服务不再询问；地址改变后会重新询问。`,
              `Address: ${host}\nOnly the pages you ask for are sent, without file names or other material. The service charges your own account.\nYou will not be asked again for this service unless its address changes.`),
          buttons:[t("取消", "Cancel"),t("允许", "Allow")],defaultId:1,cancelId:0,noLink:true});
        return answer.response === 1 && (trustedFrame(event) || preferencesFrame(event));
      },
      confirmModelBudget: async (event, zh, en, unlimited) => {
        if (!preferencesFrame(event)) return false;
        const answer = await dialog.showMessageBox(preferencesWindow, {type:"question",title:unlimited ? t("AcademicCloud · 模型授权", "AcademicCloud · Model access") : t("AcademicCloud · 本机模型预算", "AcademicCloud · Local model budget"),
          message:t("允许此设备使用该模型？", "Allow this device to use this model?"),detail:t(zh, en),
          buttons:[t("取消", "Cancel"),unlimited ? t("允许使用", "Allow") : t("批准预算", "Approve budget")],defaultId:0,cancelId:0,noLink:true});
        return answer.response === 1 && preferencesFrame(event);
      },
      trustedFrame: event => trustedFrame(event) || preferencesFrame(event),
      processOptions: {
        nodePath: app.isPackaged ? join(deviceAssets, "node.exe")
          : process.env.AC_DESKTOP_NODE_EXE ?? join(process.env.ProgramFiles ?? "C:/Program Files", "nodejs", "node.exe"),
        entryPath: join(deviceAssets, "backend/dist/local-runtime/entry.js"), databaseAssets: join(deviceAssets, "database"),
      },
      cookieHeader: async () => {
        const name = origin.startsWith("https:") ? "__Host-ac_session" : "ac_session";
        const values = await desktopSession.cookies.get({ url: origin + "/api/auth/session", name });
        if (values.length !== 1 || !values[0].httpOnly || !/^[A-Za-z0-9_-]+$/u.test(values[0].value)) return null;
        return name + "=" + values[0].value;
      },
    });
    const renderer = app.isPackaged ? join(appRoot, "workstation") : join(appRoot, "../frontend/dist-workstation");
    desktopSession.protocol.handle(new URL(origin).protocol.slice(0, -1), workstationAssetHandler(renderer, origin,
      request => forwardDesktopRequest(origin, request, (req, init) => desktopSession.fetch(req, init))));
    const diagnostics = new DesktopSessionDiagnostics(() => offline.sessionKey());
    const notes = new DesktopPageNotes({ origin, profile, storage: safeStorage, access: offline });
    const highlights = new DesktopHighlights({ origin, profile, storage: safeStorage, access: offline });
    const evidence = new DesktopEvidence({ origin, profile, storage: safeStorage, access: offline });
    const manuscripts = new DesktopManuscripts({ session: desktopSession, origin, profile, storage: safeStorage, access: offline });
    const originals = new DesktopOriginalCache({ session: desktopSession, origin, profile, offline });
    setTimeout(() => void originals.renewLeases(), 15_000).unref();
    setInterval(() => void originals.renewLeases(), 10 * 60_000).unref();
    let quitState = "open";
    let workspaceCommandDocumentReady = false;
    let publicCatalogHost;
    const printProof = new DesktopManuscriptProof({ access: offline, trusted: trustedFrame,
      exclusive: async action => {
        if (exporting) return { status: "busy" };
        exporting = true;
        try { return await action(); } finally { exporting = false; }
      },
      choose: async defaultPath => {
        const selected = await dialog.showSaveDialog(activeWindow, { defaultPath, filters: [{ name: "PDF", extensions: ["pdf"] }] });
        return selected.canceled ? null : selected.filePath;
      },
    });
    let localResearchHost = null;
    let availableCommands = new Set();
    let paletteShortcut = paletteShortcuts[0];
    const setMenuCommands = commands => {
      availableCommands = commands;
      const menu = Menu.getApplicationMenu();
      for (const id of workstationCommands) {
        const item = menu?.getMenuItemById(id);
        if (item) item.enabled = availableCommands.has(id);
      }
    };
    let ocrTray = null;
    let ocrInProgress = false;
    let trayLanguage = null;
    let trayProgress = null;
    const clearIdleTray = () => {
      if (ocrInProgress || !activeWindow?.isVisible()) return;
      ocrTray?.destroy();
      ocrTray = null;
    };
    const windowPolicy = {
      running: () => quitState === "open",
      keepInTray: () => quitState === "open" && ocrInProgress && !!ocrTray,
      cleanupTray: clearIdleTray,
      cancelQuit: () => { pendingSwitch = null; quitState = "open"; },
      cancelLocalResearch: () => { localResearchHost?.invalidate(); publicCatalogHost?.invalidate(); },
      commandDocumentChanged: url => {
        printProof.clear();
        localResearchHost?.invalidate();
        publicCatalogHost?.invalidate();
        workspaceCommandDocumentReady = typeof url === "string" && isDesktopPage(url, origin);
        setMenuCommands(new Set(url === offlinePage ? ["desktop-offline"] : []));
      },
    };
    const openWorkstation = () => {
      if (quitState !== "open") return;
      if (!activeWindow) { nativeWindow(desktopSession, originals, windowPolicy); return; }
      if (activeWindow.isMinimized()) activeWindow.restore();
      activeWindow.show();
      activeWindow.focus();
    };
    app.on("second-instance", (_event, args) => {
      const link = readerLinkRequest(args);
      if (link) pendingReaderLink = link;
      openWorkstation();
      if (link && activeWindow && isDesktopPage(activeWindow.webContents.getURL(), origin)) activeWindow.webContents.send("reader-link:available");
    });
    app.on("activate", openWorkstation);

    function updateOcrTray(progress) {
      ocrInProgress = progress !== null;
      trayProgress = progress;
      if (process.platform !== "win32") return;
      try {
        if (!progress && activeWindow?.isVisible()) { clearIdleTray(); return; }
        if (!ocrTray && progress && quitState === "open") {
          const icon = nativeImage.createFromPath(join(appRoot, "src", "academiccloud.ico"));
          if (icon.isEmpty()) return;
          ocrTray = new Tray(icon);
          ocrTray.on("click", openWorkstation);
          trayLanguage = null;
        }
        if (ocrTray && trayLanguage !== menuLanguage) {
          trayLanguage = menuLanguage;
          ocrTray.setContextMenu(Menu.buildFromTemplate([
            { label: t("打开 AcademicCloud", "Open AcademicCloud"), click: openWorkstation },
            { type: "separator" },
            { label: t("退出 AcademicCloud", "Quit AcademicCloud"), click: () => app.quit() },
          ]));
        }
        ocrTray?.setToolTip(progress ? t(`AcademicCloud · 本机识别 ${progress.saved}/${progress.total} 页`, `AcademicCloud · Local OCR ${progress.saved}/${progress.total} pages`)
          : t("AcademicCloud · 查看本机识别结果", "AcademicCloud · View local OCR results"));
      } catch {
        // A missing tray must not make Close hide the only way back to the application.
        ocrTray?.destroy();
        ocrTray = null;
        if (activeWindow && !activeWindow.isVisible()) activeWindow.show();
      }
    }
    const compute = new DesktopLocalCompute({
      origin,
      profile,
      storage: safeStorage,
      offline,
      originals,
      onOcrProgress: updateOcrTray,
      onTextReady({ automatic = false } = {}) {
        if (activeWindow && !activeWindow.isDestroyed() && isDesktopPage(activeWindow.webContents.getURL(), origin)) {
          activeWindow.webContents.send("compute:text-ready");
        }
        // Preferences already refreshes after its own manual operations.
        if (automatic && preferencesWindow && !preferencesWindow.isDestroyed() && isPreferencesPage(preferencesWindow.webContents.getURL(), origin)) {
          preferencesWindow.webContents.send("compute:text-ready");
        }
      },
      spawnWorker: script => utilityProcess.fork(script, [], { serviceName: "AcademicCloud Local Compute" }),
    });
    const cachedOcr = new CachedOcrBatch(offline, originals, compute);
    const deviceLibrary = new DeviceLibrary({compute,originals,offline});
    localResearchHost = new DesktopLocalResearchHost({
      runtime: new DesktopLocalResearch({
        spawnWorker: script => utilityProcess.fork(script, [], { serviceName: "AcademicCloud Local Research" }),
      }),
      access: offline,
      trustedFrame: event => trustedFrame(event) || offlineFrame(event),
    });
    publicCatalogHost = new DesktopLocalResearchHost({
      runtime: createPublicCatalogRuntime(), access: offline,
      trustedFrame: event => trustedFrame(event) || offlineFrame(event),
      // Public lookups send only the typed query. They need no private source grant or cloud round trip.
      authorize: async () => (await offline.sessionKey())?.key ?? null,
    });
    desktopSession.cookies.on("changed", (_event, cookie) => {
      if (cookie.name !== "__Host-ac_session" && cookie.name !== "ac_session") return;
      printProof.clear();
      device.invalidate();
      diagnostics.clear();
      localResearchHost.invalidate();
      publicCatalogHost.invalidate();
      cachedOcr.invalidate();
      deviceLibrary.clearCatalogueHints();
      compute.invalidateSession();
      if (preferencesWindow && isPreferencesPage(preferencesWindow.webContents.getURL(), origin)) {
        preferencesWindow.webContents.send("desktop:session-changed");
      }
    });
    const finishShutdown = () => {
      device.close();
      localResearchHost.close();
      publicCatalogHost.close();
      cachedOcr.invalidate();
      compute.shutdown();
      ocrTray?.destroy();
      ocrTray = null;
      quitState = "ready";
    };
    app.on("before-quit", () => { if (quitState === "open") quitState = "requested"; });
    app.on("will-quit", event => {
      if (quitState === "ready") return;
      if (quitState === "draining") { event.preventDefault(); return; }
      printProof.clear();
      const printing = stopPendingPrints();
      const writing = manuscripts.sharedIdle();
      if (!pendingSwitch && !ocrInProgress && !printing && !writing) {
        finishShutdown();
        return;
      }
      event.preventDefault();
      quitState = "draining";
      void Promise.allSettled([printing, ocrInProgress && compute.stopOcr(), writing]).then(async results => {
        if (!pendingSwitch) return;
        if (results.some(item => item.status === "rejected")) throw new Error("Pending save");
        if (pendingSwitch.logout) {
          const result = await cloudAccountAction(desktopSession, origin, () => true, {path:"/api/auth/logout"}, {offline});
          if (result.status !== 204 && !result.body?.deviceSignedOut) throw new Error("Logout failed");
        }
        await desktopSession.cookies.flushStore();
        desktopSession.flushStorageData();
        restartWorkspace(store, pendingSwitch.next);
      }).catch(() => {
        dialog.showErrorBox("AcademicCloud","当前数据库未能安全关闭，未切换或移除配置。请重新启动后检查保存和登录状态。");
      }).finally(() => {
        finishShutdown();
        setImmediate(() => app.quit());
      });
    });
    const offlineAssets = app.isPackaged ? join(appRoot, "offline") : join(appRoot, "../frontend/dist-offline");
    desktopSession.protocol.handle("ac-offline", request => serveOfflineAssets(offlineAssets, request));
    if (fixture) {
      desktopSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, ({ url }, callback) => {
        callback({ cancel: new URL(url).origin !== origin });
      });
    }
    const allowDesktopPermission = (contents, permission, details) => {
      if (!contents || !details.isMainFrame) return false;
      const url = details.requestingUrl ?? contents.getURL();
      const workstation = contents === activeWindow?.webContents && isDesktopPage(url, origin);
      return (permission === "local-fonts" || permission === "clipboard-sanitized-write") &&
        (workstation || (contents === preferencesWindow?.webContents && isPreferencesPage(url, origin)));
    };
    // Electron may serialize a security origin as a root URL with a trailing slash.
    desktopSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
      (requestingOrigin === origin || requestingOrigin === origin + "/") &&
      allowDesktopPermission(contents, permission, details));
    desktopSession.setPermissionRequestHandler((contents, permission, respond, details) =>
      respond(allowDesktopPermission(contents, permission, details)));
    const openSettings = section => openPreferences(desktopSession, section, windowPolicy);
    const runCommand = id => {
      if (quitState !== "open" || !availableCommands.has(id)) return false;
      if (id === "desktop-offline" && activeWindow?.webContents.getURL() === offlinePage) { openWorkstation(); return true; }
      if (!activeWindow || !workspaceCommandDocumentReady || !isDesktopPage(activeWindow.webContents.getURL(), origin)) return false;
      openWorkstation();
      if (id === "import-files") {
        // A native menu action must supply the user gesture required by Chromium's file picker.
        void activeWindow.webContents.executeJavaScript('window.dispatchEvent(new Event("academiccloud-native-import"))', true).catch(() => {});
      } else activeWindow.webContents.send("desktop:command", id);
      return true;
    };
    const installMenu = () => {
      const template = workstationMenu(openSettings, runCommand, openWorkstation, paletteShortcut, menuLanguage);
      if (servers) template.splice(1, 0, servers.menu());
      Menu.setApplicationMenu(Menu.buildFromTemplate(template));
      if (process.platform !== "darwin") preferencesWindow?.removeMenu();
    };
    installMenu();
    nativeTheme.on("updated", refreshWindowAppearance);
    // Follow the workspace preference, including "system" (never pin the resolved OS colour).
    ipcMain.on("desktop:theme", (event, mode) => {
      if (!trustedFrame(event) || !["light", "dark", "system"].includes(mode)) return;
      if (nativeTheme.themeSource !== mode) nativeTheme.themeSource = mode;
    });
    // The menu button in the title row opens the application menu where it stands.
    ipcMain.handle("desktop:window-menu", (event, x, y) => {
      if (!trustedFrame(event) && !offlineFrame(event) || !activeWindow || ![x, y].every(Number.isFinite)) return;
      const zoom = activeWindow.webContents.getZoomFactor();
      Menu.getApplicationMenu()?.popup({ window: activeWindow, x: Math.max(0, Math.round(x * zoom)), y: Math.max(0, Math.round(y * zoom)) });
    });
    ipcMain.on("desktop:available-commands", (event, ids, shortcut, language) => {
      if (!workspaceCommandDocumentReady || !trustedFrame(event)) return;
      const selection = workstationCommandSelection(ids);
      if (!selection) return;
      const nextLanguage = language === "en" || language === "zh-CN" ? language : menuLanguage;
      const nextShortcut = paletteShortcuts.includes(shortcut) ? shortcut : paletteShortcut;
      if (nextLanguage !== menuLanguage || nextShortcut !== paletteShortcut) {
        menuLanguage = nextLanguage;
        if (ocrTray && trayLanguage !== menuLanguage) updateOcrTray(trayProgress);
        paletteShortcut = nextShortcut;
        installMenu();
      }
      setMenuCommands(selection);
    });
    ipcMain.handle("desktop:open-preferences", (event, section) => {
      if (!trustedFrame(event) && !offlineFrame(event)) return false;
      const target = preferenceSection(section);
      if (!target) return false;
      openSettings(target);
      return true;
    });
    ipcMain.handle("desktop:run-command", (event, id) => {
      return preferencesFrame(event) && workstationCommands.includes(id) && runCommand(id);
    });
    ipcMain.handle("desktop:open-page", (event, target) => {
      if (!preferencesFrame(event) || typeof target?.resourceId !== "string" ||
        typeof target.sourceId !== "string" || (target.page !== undefined && !Number.isSafeInteger(target.page))) return false;
      const link = readerLinkRequest([`ac://reader/v1/${target.resourceId}/${target.sourceId}/${target.page ?? 1}`]);
      // Without a page the reader goes on where it was left.
      if (link && target.page === undefined) link.physicalPage = null;
      if (!link || !activeWindow || !isDesktopPage(activeWindow.webContents.getURL(), origin)) return false;
      pendingReaderLink = link;
      openWorkstation();
      activeWindow.webContents.send("reader-link:available");
      return true;
    });
    ipcMain.handle("desktop:preferences-current", event => preferencesFrame(event) ? preferencesSection : null);
    ipcMain.handle("desktop:info", event => preferencesFrame(event) ? { version: app.getVersion(), electron: process.versions.electron, origin } : null);
    ipcMain.handle("desktop:open-system-settings", async (event, target) => {
      if (process.platform !== "win32" || !preferencesFrame(event)) return false;
      const page = new Map([["fonts","fonts"],["language","regionlanguage"],["apps","appsfeatures"]]).get(target);
      if (!page) return false;
      return shell.openExternal("ms-settings:" + page).then(() => true, () => false);
    });
    const updates = createWindowsUpdates({ updateOrigin, current: app.getVersion(), packaged: app.isPackaged && !fixture });
    ipcMain.handle("desktop:check-update", async event => {
      if (!preferencesFrame(event)) return null;
      const result = await updates.check();
      return preferencesFrame(event) ? result : null;
    });
    ipcMain.handle("desktop:install-update", (event, requested) => {
      const allowed = () => !event.sender.isDestroyed() && preferencesFrame(event);
      if (!allowed()) return null;
      return updates.install(requested, async version => {
        const choice = await dialog.showMessageBox(preferencesWindow, { type: "question",
          title: "AcademicCloud Desktop", message: t(`下载并安装 AcademicCloud Desktop ${version}？`, `Download and install AcademicCloud Desktop ${version}?`),
          detail: t("请先保存工作。下载后将验证 Windows 发布者签名，再启动安装程序。", "Save your work first. Windows will verify the publisher signature before the installer starts."),
          buttons: [t("取消", "Cancel"), t("下载并安装", "Download and install")], defaultId: 0, cancelId: 0, noLink: true });
        return choice.response === 1;
      }, allowed);
    });
    // Copies without a publisher signature are updated by hand: the official installer opens in the browser.
    ipcMain.handle("desktop:download-update", event => {
      if (!preferencesFrame(event) || !updateOrigin || fixture) return false;
      return shell.openExternal(new URL(windowsInstallerPath, updateOrigin).href).then(() => true, () => false);
    });
    ipcMain.handle("desktop:diagnostics", async event => {
      if (!preferencesFrame(event)) return null;
      const entries = await diagnostics.recent();
      return !event.sender.isDestroyed() && preferencesFrame(event) ? entries : null;
    });
    ipcMain.handle("desktop:zoom", (event, factor) => {
      if (!preferencesFrame(event)) return null;
      const contents = activeWindow?.webContents;
      if (!contents || !isDesktopPage(contents.getURL(), origin)) return null;
      if ([0.9, 1, 1.1, 1.25, 1.5].includes(factor)) contents.setZoomFactor(factor);
      return contents.getZoomFactor();
    });
    ipcMain.handle("reader-link:pending", event => trustedFrame(event) ? pendingReaderLink : null);
    ipcMain.handle("device:cloud-account", (event, input) => cloudAccountAction(desktopSession, origin,
      () => trustedFrame(event) || preferencesFrame(event), input, { offline }));
    ipcMain.handle("device:cancel-search", (event, id) => device.cancelSearch(event, id));
    ipcMain.handle("device:request", (event, request, searchId) => {
      if (preferencesFrame(event) && !(typeof request?.path === "string" && (
        (request.path.startsWith("/api/ai-gateway/") && request.path !== "/api/ai-gateway/ocr-review") ||
        /^\/api\/ocr-services(?:\/|$)/u.test(request.path) ||
        (request.method === "GET" && request.path === "/api/reader/local-ocr/cloud-engines")
      ))) {
        return { ok: false, code: "not_authorized" };
      }
      return device.dispatch(event, "core.request", request, searchId);
    });
    ipcMain.handle("device:session", async event => {
      const result = await device.dispatch(event, "session");
      if (result.ok) void compute.resumeCachedBooks(result.value.account.id);
      return result;
    });
    ipcMain.handle("bibliography:folder", async (event,input) => {
      if (!trustedFrame(event) || !/^[A-Za-z0-9_-]{1,128}$/u.test(input?.projectId ?? "")) return {ok:false,code:"not_authorized"};
      const {projectId}=input;
      if (input.action==="choose") {
        const selection=await device.dispatch(event,"folder.scope");
        if (!selection.ok) return selection;
        const frame=event.senderFrame;
        const chosen=await dialog.showOpenDialog(activeWindow,{title:"选择要监控的书目文件夹 / Choose a bibliography folder",properties:["openDirectory"]});
        if (chosen.canceled || chosen.filePaths.length!==1) return {ok:false,code:"cancelled"};
        if (frame!==event.senderFrame || !trustedFrame(event)) return {ok:false,code:"not_authorized"};
        return device.dispatch(event,"folder.set",{projectId,selection,directory:chosen.filePaths[0]});
      }
      if (!["status","import","stop"].includes(input.action)) return {ok:false,code:"invalid_request"};
      return device.dispatch(event,"folder."+input.action,{projectId,id:input.id,version:input.version,folderId:input.folderId,page:input.page});
    });
    ipcMain.handle("device:budget", (event,input) => preferencesFrame(event)
      ? device.dispatch(event, input?.action === "status" ? "budget.status" : "budget.update",input) : {ok:false,code:"not_authorized"});
    ipcMain.handle("device:sync", event => trustedFrame(event) ? device.dispatch(event, "sync.run") : { ok: false, code: "not_authorized" });
    ipcMain.handle("device:sync-status", event => trustedFrame(event) ? device.dispatch(event, "sync.status") : { ok: false, code: "not_authorized" });
    ipcMain.handle("device:resolve-conflict", (event, details) => trustedFrame(event) ? device.dispatch(event, "sync.resolveConflict", details) : { ok: false, code: "not_authorized" });
    ipcMain.handle("local-research:capabilities", event => localResearchHost.capabilities(event));
    ipcMain.handle("local-research:execute", (event, requestId, request) => localResearchHost.execute(event, requestId, request));
    ipcMain.handle("local-research:cancel", (event, requestId) => localResearchHost.cancel(event, requestId));
    ipcMain.on("reader-link:seen", (event, id) => {
      if (trustedFrame(event) && pendingReaderLink?.id === id) pendingReaderLink = null;
    });
    ipcMain.handle("manuscript:release-proof", (event, id) => printProof.release(event, id));
    ipcMain.handle("manuscript:preview-pdf", (event, id, input) => printProof.preview(event, id, input));
    ipcMain.handle("manuscript:save-proof", (event, id) => printProof.save(event, id));
    ipcMain.handle("manuscript:save-pdf", async (event, input) => {
      const window = activeWindow;
      const source = event.senderFrame;
      if ((!trustedFrame(event) && !offlineFrame(event)) || !isPrintableManuscript(input) || exporting) {
        return { status: "failed", code: "invalid_input" };
      }
      exporting = true;
      try {
        const job = prepareManuscriptPrintJob(input);
        const selected = await dialog.showSaveDialog(window, {
          title: t("保存出版级文稿 PDF", "Save publication-ready manuscript PDF"),
          defaultPath: printFileName(job.title),
          filters: [{ name: "PDF", extensions: ["pdf"] }],
        });
        if (selected.canceled || !selected.filePath) return { status: "cancelled" };
        if (window.isDestroyed() || window.webContents.mainFrame !== source) return { status: "cancelled" };
        const receipt = await writeExportedPdf(selected.filePath, job);
        return { status: "saved", receipt };
      } catch (error) {
        if (error?.code === "cancelled") return { status: "cancelled" };
        return error?.code === "EEXIST"
          ? { status: "exists" }
          : { status: "failed", code: typeof error?.code === "string" ? error.code : "export_failed" };
      } finally {
        exporting = false;
      }
    });
    ipcMain.handle("project:save-bibliography", async (event, input) => {
      if (exporting) return { status: "busy" };
      if (!trustedFrame(event) || typeof input?.projectId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.projectId)
        || typeof input.expectedAccountId !== "string" || !["bibtex", "ris"].includes(input.format)) return { status: "denied" };
      const window = activeWindow;
      const frame = event.senderFrame;
      const sameFrame = () => !window.isDestroyed() && window.webContents.mainFrame === frame && trustedFrame(event);
      exporting = true;
      try {
        const binding = await offline.sessionKey();
        const sameAccount = async () => {
          if (!binding || !sameFrame()) return false;
          const session = await device.dispatch(event, "session");
          return session.ok && session.value.account.id === input.expectedAccountId
            && await offline.isCurrentBinding(binding.key) && sameFrame();
        };
        if (!await sameAccount()) return { status: "denied" };
        const result = await device.dispatch(event, "core.request", {
          method: "GET", path: `/api/projects/${input.projectId}/sources?exportFormat=${input.format}`,
        });
        if (!result.ok || [401, 403, 404].includes(result.value.statusCode)) return { status: "denied" };
        if (result.value.statusCode !== 200) return { status: "failed" };
        const { title, text, count } = result.value.body;
        if (typeof text !== "string" || !count) return { status: "failed" };
        const ext = input.format === "bibtex" ? "bib" : "ris";
        if (!await offline.isCurrentBinding(binding.key) || !sameFrame()) return { status: "denied" };
        const selected = await dialog.showSaveDialog(window, {
          defaultPath: sanitizeExportBaseName(title, "bibliography") + "." + ext,
          filters: [{ name: ext === "bib" ? "BibTeX" : "RIS", extensions: [ext] }],
        });
        if (selected.canceled || !selected.filePath) return { status: "cancelled" };
        if (extname(selected.filePath).toLowerCase() !== "." + ext) return { status: "failed" };
        if (!await sameAccount()) return { status: "denied" };
        await writeFile(selected.filePath, text, { flag: "wx", mode: 0o600 });
        return { status: "saved", count };
      } catch (error) {
        return { status: error?.code === "EEXIST" ? "exists" : "failed" };
      } finally {
        exporting = false;
      }
    });
    ipcMain.handle("manuscript:save-table", async (event, input) => {
      if (exporting || (!trustedFrame(event) && !offlineFrame(event))) return { status: "failed", code: "invalid_input" };
      const window = activeWindow;
      const frame = event.senderFrame;
      exporting = true;
      try {
        return await saveResearchTable(input, options => dialog.showSaveDialog(window, options),
          () => !window.isDestroyed() && window.webContents.mainFrame === frame && (trustedFrame(event) || offlineFrame(event)));
      } finally {
        exporting = false;
      }
    });
    ipcMain.handle("manuscript:save-docx", async (event, input) => {
      const window = activeWindow;
      const source = event.senderFrame;
      if ((!trustedFrame(event) && !offlineFrame(event)) || !isExportableDocxManuscript(input) || exporting) {
        return { status: "failed", code: "invalid_input" };
      }
      exporting = true;
      try {
        const job = prepareManuscriptDocxJob(input);
        const selected = await dialog.showSaveDialog(window, {
          title: t("保存 Word 文稿 (.docx)", "Save Word manuscript (.docx)"),
          defaultPath: docxFileName(job.title),
          filters: [{ name: "Word Document", extensions: ["docx"] }],
        });
        if (selected.canceled || !selected.filePath) return { status: "cancelled" };
        if (window.isDestroyed() || window.webContents.mainFrame !== source) return { status: "cancelled" };
        const receipt = await writeExportedDocx(selected.filePath, job);
        return { status: "saved", receipt };
      } catch (error) {
        return error?.code === "EEXIST"
          ? { status: "exists" }
          : { status: "failed", code: typeof error?.code === "string" ? error.code : "export_failed" };
      } finally {
        exporting = false;
      }
    });
    ipcMain.handle("manuscript:check-review-copy", async (event, input) => {
      if (exporting || !trustedFrame(event) || !isExportableDocxManuscript(input)) return {status:"failed"};
      const window = activeWindow, source = event.senderFrame;
      exporting = true;
      try {
        const opened = await dialog.showOpenDialog(window, {
          title: t("核对 Word 回传稿（仅在本机读取）", "Review returned Word manuscript (read locally only)"), properties: ["openFile"],
          filters: [{name:"Word Document",extensions:["docx"]}],
        });
        if (opened.canceled || !opened.filePaths[0] || window.isDestroyed() || window.webContents.mainFrame !== source)
          return {status:"cancelled"};
        return await checkLocalReviewCopy(opened.filePaths[0],input);
      } catch {
        return {status:"failed"};
      } finally { exporting = false; }
    });
    ipcMain.handle("manuscript:convert-docx-pdf", async event => {
      const fromPreferences = preferencesFrame(event);
      const window = fromPreferences ? preferencesWindow : activeWindow;
      const source = event.senderFrame;
      if ((!fromPreferences && !trustedFrame(event) && !offlineFrame(event)) || exporting) {
        return { status: "failed", code: "busy" };
      }
      exporting = true;
      try {
        const opened = await dialog.showOpenDialog(window, {
          title: t("选择本地 Word 文稿 (.docx)", "Choose local Word manuscript (.docx)"),
          properties: ["openFile"],
          filters: [{ name: "Word Document", extensions: ["docx"] }],
        });
        if (opened.canceled || !opened.filePaths[0]) return { status: "cancelled" };
        if (window.isDestroyed() || window.webContents.mainFrame !== source) return { status: "cancelled" };
        const job = await readLocalDocxPrintJob(opened.filePaths[0]);
        const selected = await dialog.showSaveDialog(window, {
          title: t("保存转换后的出版级 PDF", "Save converted publication-ready PDF"),
          defaultPath: printFileName(job.title),
          filters: [{ name: "PDF", extensions: ["pdf"] }],
        });
        if (selected.canceled || !selected.filePath) return { status: "cancelled" };
        if (window.isDestroyed() || window.webContents.mainFrame !== source) return { status: "cancelled" };
        const receipt = await writeExportedPdf(selected.filePath, job);
        return { status: "saved", receipt };
      } catch (error) {
        if (error?.code === "cancelled") return { status: "cancelled" };
        return error?.code === "EEXIST"
          ? { status: "exists" }
          : { status: "failed", code: typeof error?.code === "string" ? error.code : "invalid_docx" };
      } finally {
        exporting = false;
      }
    });
    ipcMain.handle("original:prepare", async (event, input, store, title) => {
      if (!trustedFrame(event)) return { kind: "failed" };
      return deviceLibrary.prepareOriginal(originalRequest(input), store === true, title);
    });
    ipcMain.handle("original:read", (event, handle, begin, end) =>
      trustedFrame(event) || offlineFrame(event) ? originals.read(handle, begin, end) : null);
    ipcMain.handle("original:release", (event, handle) => {
      if (trustedFrame(event) || offlineFrame(event)) return originals.release(handle);
    });
    ipcMain.handle("original:summary", event =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? originals.renewLeases().then(() => originals.cacheSummary()) : { totalBytes: 0, maxBytes: 0, entries: [] });
    ipcMain.handle("original:check-integrity", async event => {
      if (!preferencesFrame(event)) return { state: "unavailable" };
      const { sender } = event;
      const controller = new AbortController();
      const stop = () => controller.abort();
      sender.once("destroyed", stop);
      try {
        const result = await diagnostics.track("pdf_integrity", () => originals.checkIntegrity(controller.signal));
        return !sender.isDestroyed() && preferencesFrame(event) ? result : { state: "unavailable" };
      } finally {
        sender.removeListener("destroyed", stop);
      }
    });
    ipcMain.handle("original:renew", (event, key) => trustedFrame(event) || preferencesFrame(event) ? originals.renewCached(key) : false);
    ipcMain.handle("original:remove", async (event, key) => {
      if (!trustedFrame(event) && !offlineFrame(event) && !preferencesFrame(event)) return false;
      const removed = await originals.removeCached(key);
      if (removed) await compute.removeLocalText(key);
      return removed;
    });
    ipcMain.handle("original:clear", async event => {
      if (!trustedFrame(event) && !offlineFrame(event) && !preferencesFrame(event)) return null;
      const result = await originals.clearCached();
      if (!result) return null;
      const { removed, failed, keys } = result;
      await compute.clearSessionLocalText(keys);
      return { removed, failed };
    });
    ipcMain.handle("compute:capabilities", (event, force, purpose) =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event)
        ? compute.probeCapabilities(force === true, purpose === "ocr" ? "ocr" : undefined) : null);
    ipcMain.handle("compute:coverage", event =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? compute.listLocalCoverage() : []);
    ipcMain.handle("compute:extract", (event, key) =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? compute.extractCachedBook(key) : { ok: false, code: "forbidden" });
    const ocrPlanner = event => (...args) => device.ocrDecision(event,...args);
    const ocrService = event => id => device.openOcrService(event, id);
    ipcMain.handle("compute:cached-ocr", (event, action, language) =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? cachedOcr.command(action, language, ocrPlanner(event), ocrService(event)) : null);
    ipcMain.handle("compute:ocr", (event, key, language) =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? compute.recognizeMissing(key, language, undefined, undefined, undefined, { plan:ocrPlanner(event), openService:ocrService(event) }) : { ok: false, code: "forbidden" });
    ipcMain.handle("compute:recognize-reader-book", (event, handle, language) =>
      trustedFrame(event) || offlineFrame(event) ? compute.recognizeReaderBook(handle, language, ocrPlanner(event), ocrService(event)) : { ok: false, code: "forbidden" });
    ipcMain.handle("compute:reader-book-coverage", (event, handle) =>
      trustedFrame(event) || offlineFrame(event) ? compute.readerBookCoverage(handle) : null);
    ipcMain.handle("compute:cancel-reader-book", (event, handle) =>
      trustedFrame(event) || offlineFrame(event) ? compute.cancelReaderBook(handle) : false);
    ipcMain.handle("compute:recognize-reader-page", (event, handle, page, language, region) =>
      trustedFrame(event) || offlineFrame(event) ? compute.recognizeReaderPage(handle, page, language, region, ocrPlanner(event), ocrService(event)) : { ok: false, code: "forbidden" });
    ipcMain.handle("compute:correct-page-ocr", (event,handle,page,revision,text,region) =>
      trustedFrame(event) || offlineFrame(event) ? compute.correctPageOcr(handle,page,revision,text,region) : {ok:false,code:"source_unavailable"});
    ipcMain.handle("compute:read-page-ocr", (event, handle, page, region) =>
      trustedFrame(event) || offlineFrame(event) ? compute.readPageOcr(handle, page, region) : { state: "unavailable" });
    ipcMain.handle("compute:read-book-ocr", (event, handle) =>
      trustedFrame(event) || offlineFrame(event) ? compute.readBookOcr(handle) : null);
    ipcMain.handle("compute:retention-pages", (event, key) =>
      trustedFrame(event) || preferencesFrame(event) ? compute.listRetentionPages(key).catch(() => null) : null);
    ipcMain.handle("compute:retain-ocr", (event, key, requestId) =>
      trustedFrame(event) || preferencesFrame(event) ? compute.uploadRetainedOcr(key, requestId) : { ok: false, code: "forbidden" });
    ipcMain.handle("compute:agent-ocr-report", (event, preferred) => trustedFrame(event) ? compute.agentOcrReport(preferred) : null);
    ipcMain.handle("compute:approved-ocr", (event, proposalId) => {
      if (!trustedFrame(event)) return { ok: false, code: "forbidden" };
      return compute.runApprovedOcr(proposalId,(...args)=>device.desktopOcrActuator(event,...args), counts => {
        try {
          if (trustedFrame(event)) event.senderFrame.send("compute:approved-ocr-progress", { proposalId, ...counts });
        } catch { /* Closing the view does not undo a saved page. */ }
      }, ocrPlanner(event));
    });
    ipcMain.handle("compute:cancel-ocr", (event, jobId) =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? compute.cancelOcr(jobId) : false);
    ipcMain.handle("compute:search", (event, query, limit) =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? compute.searchLocalText(query, limit) : { query: "", totalHits: 0, hits: [] });
    ipcMain.handle("compute:rebuild-search", event =>
      preferencesFrame(event) ? diagnostics.track("search_rebuild", () => compute.rebuildLocalSearch()) : { state: "unavailable" });
    ipcMain.handle("compute:jobs", event =>
      trustedFrame(event) || offlineFrame(event) || preferencesFrame(event) ? compute.listJobs() : []);
    ipcMain.handle("offline:list", async event => {
      if (!offlineFrame(event)) return { state: "unavailable", entries: [] };
      try {
        const { state, entries } = await originals.offlineList();
        if (state === "offline" && entries.length && entries.every(entry => entry.accountId === entries[0].accountId)) {
          void compute.resumeCachedBooks(entries[0].accountId);
        }
        return { state, ...(menuLanguage && {language:menuLanguage}),
          entries: entries.map(({ key, title, size, expiresAt, source }) => ({ key, title, size, expiresAt, libraryHolding:!!source?.libraryId })) };
      } catch { return { state: "unavailable", entries: [] }; }
    });
    ipcMain.handle("offline:open", (event, key) => offlineFrame(event) ? originals.prepareOffline(key) : { kind: "failed" });
    ipcMain.handle("offline:citation", async (event,handle,request) => {
      if (!offlineFrame(event)) return null;
      try {
        const opened = await originals.offlineAuthority(handle);
        if (!opened?.source.libraryId || !offlineFrame(event)) return null;
        const result = await device.dispatch(event,"citation.generate",{...opened.source,accountId:opened.accountId,binding:opened.binding,request});
        const current = await originals.offlineAuthority(handle);
        return result.ok && current && opened.current() && offlineFrame(event) ? result.value : null;
      } catch { return null; }
    });
    ipcMain.handle("offline:show", event => { if (trustedFrame(event)) void activeWindow?.loadURL(offlinePage).catch(() => {}); });
    async function offlineReaderList(event, handle, method, store) {
      if (!offlineFrame(event)) return null;
      try {
        const authority = await originals.offlineAuthority(handle);
        if (!authority || !offlineFrame(event)) return null;
        const page = await device.dispatch(event,method,{...authority.source,accountId:authority.accountId});
        if (page.ok && offlineFrame(event)) await store.remember(authority,page.value);
        else if (!await originals.readerGrant({accountId:authority.accountId,binding:{key:authority.binding}},authority.source)) return null;
        const verified = await originals.offlineAuthority(handle);
        if (!offlineFrame(event) || !verified || verified.accountId !== authority.accountId ||
            verified.binding !== authority.binding || verified.source.sourceId !== authority.source.sourceId) return null;
        const result = await store.list(verified,page.ok);
        return offlineFrame(event) ? result : null;
      } catch { return null; }
    }
    ipcMain.handle("offline:notes", (event,handle) => offlineReaderList(event,handle,"notes.list",notes));
    ipcMain.handle("offline:save-note", async (event, handle, input) => {
      if (!offlineFrame(event)) return false;
      try { return await notes.save(await originals.offlineAuthority(handle), input); } catch { return false; }
    });
    async function recoverPageNotes(event, keepBothId) {
      const unavailable = {ok:false,pending:[],conflicts:[]};
      if (!trustedFrame(event) && !offlineFrame(event)) return unavailable;
      try {
        if (!await notes.hasDrafts()) return {ok:true,pending:[],pendingCount:0,conflicts:[]};
        const response = await device.dispatch(event, "notes.recover", keepBothId);
        return response.ok ? response.value : unavailable;
      } catch { return unavailable; }
    }
    ipcMain.handle("offline:sync-notes", (event, keepBothId) =>
      offlineFrame(event) ? recoverPageNotes(event,keepBothId) : {ok:false,pending:[],conflicts:[]});
    ipcMain.handle("offline:sync-summary", async event => {
      if (!trustedFrame(event)) return null;
      const result = await recoverPageNotes(event);
      return trustedFrame(event) && result.ok ? result.pendingCount : null;
    });
    ipcMain.handle("offline:highlights", (event,handle) => offlineReaderList(event,handle,"highlights.list",highlights));
    ipcMain.handle("offline:add-highlight", async (event, handle, draft) =>
      offlineFrame(event) && await highlights.add(await originals.offlineAuthority(handle), draft));
    ipcMain.handle("offline:remove-highlight", async (event, handle, id) =>
      offlineFrame(event) && await highlights.remove(await originals.offlineAuthority(handle), id));
    async function recoverOverlay(event, store, method, payload) {
      const unavailable = {ok:false,pending:[]};
      if (!offlineFrame(event) && !trustedFrame(event)) return unavailable;
      try {
        if (!await store.hasDrafts()) return {ok:true,pending:[]};
        const result = await device.dispatch(event,method,payload);
        return (offlineFrame(event) || trustedFrame(event)) && result.ok ? result.value : unavailable;
      } catch { return unavailable; }
    }
    ipcMain.handle("offline:sync-highlights", (event, keepRemoteId) => offlineFrame(event) ?
      recoverOverlay(event,highlights,"highlights.recover",keepRemoteId) : {ok:false,pending:[]});
    ipcMain.handle("offline:highlight-summary", async event => {
      if (!trustedFrame(event)) return null;
      const result = await recoverOverlay(event,highlights,"highlights.recover");
      return trustedFrame(event) && result.ok ? result.pending.length : null;
    });
    ipcMain.handle("offline:evidence", (event,handle) => offlineReaderList(event,handle,"evidence.destinations",evidence));
    ipcMain.handle("offline:save-evidence", async (event, handle, draft) =>
      offlineFrame(event) && await evidence.save(await originals.offlineAuthority(handle), draft));
    ipcMain.handle("offline:sync-evidence", async event => {
      const unavailable = { ok: false, pending: [] };
      if (!offlineFrame(event)) return unavailable;
      const result = await recoverOverlay(event,evidence,"evidence.recover");
      return offlineFrame(event) ? result : unavailable;
    });
    ipcMain.handle("offline:evidence-summary", async event => {
      if (!trustedFrame(event)) return null;
      const result = await recoverOverlay(event,evidence,"evidence.recover");
      return trustedFrame(event) && result.ok ? result.pending.length : null;
    });
    ipcMain.handle("offline:retry", async (event, reading) => {
      if (!offlineFrame(event) || !activeWindow) return;
      // The workstation opens the page that was being read without a connection.
      if (typeof reading?.key === "string" && Number.isSafeInteger(reading.page)) {
        const source = (await offline.manage([reading.key]).catch(() => null))?.entries.find(entry => entry.key === reading.key)?.source;
        const link = source && readerLinkRequest([`ac://reader/v1/${source.resourceId}/${source.sourceId}/${reading.page}`]);
        if (link) pendingReaderLink = link;
      }
      if (offlineFrame(event) && activeWindow) void loadCore(activeWindow);
    });
    ipcMain.handle("manuscript:begin-shared", async (event, target) => {
      const unavailable = {kind:"unavailable"};
      if (!trustedFrame(event)) return unavailable;
      const result = await manuscripts.beginShared(target, async request => {
        const response = await device.dispatch(event, "core.request", request);
        return response.ok && trustedFrame(event) ? response.value : null;
      }).catch(() => unavailable);
      return trustedFrame(event) ? result : unavailable;
    });
    ipcMain.handle("manuscript:check-shared-session", async (event, handle, permission) =>
      trustedFrame(event) && await manuscripts.checkSharedSession(handle, permission).catch(() => false) && trustedFrame(event));
    ipcMain.handle("manuscript:save-shared", (event, handle, draft) =>
      trustedFrame(event) ? manuscripts.saveShared(handle, draft).catch(() => false) : false);
    ipcMain.handle("manuscript:release-shared", (event, handle) =>
      trustedFrame(event) ? manuscripts.releaseShared(handle) : false);
    ipcMain.handle("manuscript:cache", (event, id) =>
      trustedFrame(event) ? manuscripts.remember(id).catch(() => false) : false);
    ipcMain.handle("manuscript:list", async event => {
      if (!offlineFrame(event)) return [];
      const entries = await manuscripts.list().catch(() => []);
      return offlineFrame(event) ? entries : [];
    });
    ipcMain.handle("manuscript:open", async (event, id) => {
      if (!offlineFrame(event)) return null;
      const draft = await manuscripts.open(id).catch(() => null);
      return offlineFrame(event) ? draft : null;
    });
    ipcMain.handle("manuscript:save-local", (event, id, revision, draft) =>
      offlineFrame(event) ? manuscripts.save(id, revision, draft).catch(() => null) : null);
    ipcMain.handle("manuscript:compare", async (event, id) => {
      if (!offlineFrame(event)) return null;
      const versions = await manuscripts.comparison(id).catch(() => null);
      return offlineFrame(event) ? versions : null;
    });
    ipcMain.handle("manuscript:keep-both", (event, id, title) =>
      offlineFrame(event) ? manuscripts.keepBoth(id, title).catch(() => false) : false);
    ipcMain.handle("manuscript:sync", event =>
      trustedFrame(event) || offlineFrame(event) ? manuscripts.sync().catch(() => ({ kind: "unavailable" })) : { kind: "unavailable" });
    ipcMain.handle("catalog:search", (event, id, input) => publicCatalogHost.execute(event, id, input));
    ipcMain.handle("catalog:cancel", (event, id) => publicCatalogHost.cancel(event, id));
    openWorkstation();
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
}
