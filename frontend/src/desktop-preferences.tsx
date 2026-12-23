import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { preferenceSection, preferenceSections, type PreferenceSection } from "../../desktop/src/workstation-commands.mjs";
import { AiConnections } from "./ai-connections.tsx";
import { AiSettingsDialog } from "./ai-settings.tsx";
import { DesktopUpdate } from "./desktop-update.tsx";
import { DesktopSetup } from "./desktop-setup.tsx";
import { ApiError, isDeviceCoreBusy, retryBusyDeviceRead, type AcademicCloudApi, type Account } from "./api.ts";
import { createWorkstationApi } from "./workstation-api-client.ts";
import { describeError } from "./i18n.ts";
import { LanguageSwitch, useLanguage } from "./i18n-react.tsx";
import { desktopHost, type DesktopCacheIntegrity, type DesktopDiagnosticEntry } from "./desktop-host.ts";
import { desktopCitationStyle, desktopSettingsChanged, paletteShortcuts, preferenceTitle, useDesktopPreference, writeDesktopPreference } from "./desktop-preference-state.ts";
import { DesktopWorkstationDialog } from "./desktop-workstation-panel.tsx";
import { OcrConnectionDialog } from "./local-ocr-ui.tsx";
import { ocrLanguageName, useOcrLanguages } from "./desktop-ocr-options.tsx";
import { OcrServicesSettings } from "./ocr-services-settings.tsx";
import type { ModelRegistryApi } from "./ai-gateway-api.ts";
import type { LocalOcrApi } from "./local-ocr-api.ts";
import { CloudIcon } from "./icons.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import { useTheme } from "./theme.tsx";
import { LocalLibraryFolder } from "./local-library-folder.tsx";
import { MANUSCRIPT_STYLE_LABELS } from "./manuscript-editor-utils.ts";
import "./desktop-preferences.css";

const noAction = () => {};
type Session = { status: "loading" } | { status: "ready"; account: Account } | { status: "error"; error: unknown };

export function DesktopPreferences({ injectedApi }: { injectedApi: AcademicCloudApi | undefined }) {
  const host = desktopHost();
  const bridge = host?.workstation;
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const tr = (cn: string, en: string) => zh ? cn : en;
  const api = useMemo(() => injectedApi ?? createWorkstationApi(), [injectedApi]);
  const [section, setSection] = useState(() => preferenceSection(new URLSearchParams(location.search).get("section")) ?? "appearance");
  const [hasOpenedAi, setHasOpenedAi] = useState(section === "ai");
  const [session, setSession] = useState<Session>({ status: "loading" });
  const [sessionRevision, setSessionRevision] = useState(0);
  const [info, setInfo] = useState<{ version: string; electron: string; origin: string } | null>(null);
  const [commandError, setCommandError] = useState(false);
  const main = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const requested = useRef(false);
  const sessionEpoch = useRef(0);

  function select(next: PreferenceSection) {
    setSection(next);
    if (next === "ai") setHasOpenedAi(true);
    requested.current = true;
  }

  useEffect(() => {
    if (bridge?.kind !== "preferences") return;
    let alive = true;
    let received = false;
    const unsubscribe = bridge.subscribeSection(value => {
      received = true;
      const next = preferenceSection(value);
      if (next) select(next);
    });
    const stopSession = bridge.subscribeSession(() => {
      sessionEpoch.current++;
      setSession({ status: "loading" });
      setSessionRevision(value => value + 1);
    });
    void bridge.currentSection().then(value => {
      const next = preferenceSection(value);
      if (alive && !received && !requested.current && next) select(next);
    }).catch(noAction);
    void bridge.info().then(value => { if (alive) setInfo(value); }).catch(noAction);
    return () => { alive = false; unsubscribe(); stopSession(); };
  }, [bridge]);

  useEffect(() => {
    const controller = new AbortController();
    void retryBusyDeviceRead(() => api.getSession(controller.signal), controller.signal).then(account => {
      if (!controller.signal.aborted) setSession({ status: "ready", account });
    }, (error: unknown) => {
      if (!controller.signal.aborted) setSession({ status: "error", error });
    });
    return () => controller.abort();
  }, [api, sessionRevision]);

  useEffect(() => {
    main.current?.scrollTo?.(0, 0);
    if (requested.current) heading.current?.focus({ preventScroll: true });
  }, [section]);

  if (!host || bridge?.kind !== "preferences") return null;
  const account = session.status === "ready" ? session.account : null;
  const unauthenticated = session.status === "error" && session.error instanceof ApiError && session.error.status === 401;
  const needsAccount = <p className="desktop-pref-description">{session.status === "loading" ? tr("正在检查账户…", "Checking your account…")
    : unauthenticated ? tr("请先在主工作台登录。", "Sign in from the main workstation first.")
      : session.status === "error" && isDeviceCoreBusy(session.error) ? tr("本机正在处理其他任务。可在「高级」重试。", "The workstation is busy. Retry from Advanced.")
      : tr("暂时无法连接账户。可在「高级」重试。", "The account is unavailable. Retry from Advanced.")}</p>;
  const run = (id: string) => {
    setCommandError(false);
    void bridge.run(id).then(accepted => { if (!accepted) setCommandError(true); }, () => setCommandError(true));
  };
  const advanced = section === "advanced" || section === "compute";
  const category = advanced ? "advanced" : section;
  const settingSection = section === "compute" || section === "storage" || section === "advanced" || section === "export" ? section : null;
  const announceChange = () => {
    try { localStorage.setItem(desktopSettingsChanged, crypto.randomUUID()); } catch { /* The next settings read still uses Core. */ }
  };
  return <div className="desktop-preferences">
    <aside className="desktop-pref-sidebar">
      <div className="desktop-pref-brand"><CloudIcon size={26} /><strong>AcademicCloud</strong></div>
      <nav aria-label={tr("偏好设置分类", "Preferences categories")}>
        {preferenceSections.filter(([id]) => id !== "compute").map(([id, cn, en]) => <button key={id} type="button"
          aria-current={category === id ? "page" : undefined} onClick={() => select(id)}>{zh ? cn : en}</button>)}
      </nav>
      {info && <small className="desktop-pref-version">Desktop {info.version}</small>}
    </aside>
    <main className="desktop-pref-main" ref={main} aria-labelledby="desktop-pref-heading">
      <h1 id="desktop-pref-heading" tabIndex={-1} ref={heading}>{preferenceTitle(category, zh)}</h1>
      {advanced && <nav className="desktop-pref-advanced" aria-label={tr("高级设置", "Advanced settings")}>
        {(["advanced", "compute"] as const).map(id => <button key={id} type="button" aria-current={section === id ? "page" : undefined}
          onClick={() => select(id)}>{id === "advanced" ? tr("连接与诊断", "Connection and diagnostics") : preferenceTitle(id, zh)}</button>)}
      </nav>}
      {commandError && <p role="alert">{tr("工作台暂未响应，请重试。", "The workstation did not respond. Try again.")}</p>}
      {section === "account" && <div className="desktop-pref-card">
        {account ? <>
          <dl className="desktop-pref-facts"><dt>{tr("已登录", "Signed in")}</dt><dd>{account.loginName}</dd>
            <dt>{tr("账户角色", "Account role")}</dt><dd>{account.role === "owner" ? tr("所有者", "Owner") : tr("成员", "Member")}</dd>
            {info && <><dt>{tr("服务器", "Cloud workstation")}</dt><dd>{info.origin}</dd></>}
          </dl>
          <div className="desktop-pref-actions">
            {account.role === "owner" && <button type="button" className="button" onClick={() => run("account-manage")}>{tr("管理账户与成员", "Manage accounts and members")}</button>}
            <button type="button" className="button" onClick={() => run("sign-out")}>{tr("退出登录", "Sign out")}</button>
          </div>
        </> : needsAccount}
      </div>}
      {section === "appearance" && <Appearance zoom={bridge.zoom} />}
      {section === "ai" && !account && needsAccount}
      {section === "ai" && account && !api.aiGateway && <p>{tr("此服务器未启用模型设置。", "Model settings are unavailable on this server.")}</p>}
      {hasOpenedAi && account && api.aiGateway && <div hidden={section !== "ai"}>
        {api.aiGateway.registry && host.deviceSettings ? <AiConnections key={account.id} api={api.aiGateway} registry={api.aiGateway.registry} budget={host.deviceSettings.budget} onChanged={announceChange}
          advanced={changed => <AiSettingsDialog embedded api={api.aiGateway!} accountId={account.id} onClose={noAction} onChanged={changed} />} />
          : <AiSettingsDialog embedded api={api.aiGateway} accountId={account.id} onClose={noAction} onChanged={announceChange} />}
      </div>}
      {section === "ocr" && !account && needsAccount}
      {section === "ocr" && account && api.localOcr && <TextRecognition key={account.id} api={api.localOcr} registry={api.aiGateway?.registry} accountId={account.id}
        host={host} zh={zh} select={select} onChanged={announceChange} />}
      {section === "shortcuts" && <Shortcuts />}
      {section === "export" && <DocumentSettings run={run} accountId={account?.id} />}
      {section === "advanced" && <div className="desktop-pref-card">
        <h2>{tr("服务连接", "Service connection")}</h2>
        <p role="status">{session.status === "ready" ? tr("已连上，登录有效。", "Core responded and your session is valid.")
          : session.status === "error" ? unauthenticated ? tr("已连上，请登录后继续。", "Core responded. Sign in to continue.")
            : describeError(session.error, language) : tr("正在检查…", "Checking Core…")}</p>
        <button type="button" className="button" disabled={session.status === "loading"} onClick={() => {
          setSession({ status: "loading" }); setSessionRevision(value => value + 1);
        }}>{tr("重新检查连接", "Check connection again")}</button>
      </div>}
      {section === "advanced" && account && host.originals?.checkIntegrity &&
        <OriginalIntegrity key={`integrity:${account.id}`} check={host.originals.checkIntegrity} onStorage={() => select("storage")} />}
      {settingSection && account && <DesktopWorkstationDialog key={`workstation:${account.id}`} accountId={account.id} section={settingSection} host={host}
        retentionApi={api.localOcr?.desktopRetention}
        onClose={noAction} onOpenCachedPage={target => {
          void bridge.openPage(target).then(accepted => { if (!accepted) setCommandError(true); }, () => setCommandError(true));
        }} onOpenOffline={section === "storage" ? () => run("desktop-offline") : undefined} />}
      {section === "storage" && account && <div className="desktop-pref-card">
        <h2>{tr("下载目录", "Download folder")}</h2>
        <LocalLibraryFolder key={account.id} accountId={account.id} />
        <button type="button" className="button" onClick={() => run("sync-status")}>{tr("查看同步与冲突", "View sync and conflicts")}</button>
      </div>}
      {section === "advanced" && account && bridge.diagnostics && <SessionDiagnostics key={`diagnostics:${account.id}`}
        read={bridge.diagnostics} version={info?.version} sessionEpoch={sessionEpoch} />}
      {section === "advanced" && account && <DesktopSetup key={account.id} api={api} host={host} select={select} />}
      {settingSection && !account && needsAccount}
      {section === "about" && <div className="desktop-pref-card">
        <h2>AcademicCloud Desktop</h2>
        <p>{tr("面向学术研究的文献、阅读与写作工作站。", "A workstation for scholarly libraries, reading and writing.")}</p>
        {info && <dl className="desktop-pref-facts"><dt>{tr("客户端版本", "Desktop version")}</dt><dd>{info.version}</dd>
          <dt>Electron</dt><dd>{info.electron}</dd></dl>}
        <DesktopUpdate check={bridge.checkUpdate} install={bridge.installUpdate} download={bridge.downloadUpdate} zh={zh} />
        <a href="https://github.com/electron/electron/blob/main/LICENSE" target="_blank" rel="noreferrer">{tr("Electron 开源许可证", "Electron open-source license")}</a>
      </div>}
    </main>
  </div>;
}

function TextRecognition({ api, registry, accountId, host, zh, select, onChanged }: { api: LocalOcrApi; registry: ModelRegistryApi | undefined; accountId: string;
  host: NonNullable<ReturnType<typeof desktopHost>>; zh: boolean; select(section: PreferenceSection): void; onChanged(): void }) {
  const { languages } = useOcrLanguages(host.compute, true);
  return <>
    {api.services && <OcrServicesSettings api={api.services} registry={registry} accountId={accountId} onChanged={onChanged} onAiSettings={() => select("ai")}
      languages={languages && [...new Set(languages.map(tag => ocrLanguageName(tag.split("-")[0], zh)))].join(zh ? "、" : ", ")} />}
    <section className="settings-section">
      <h2>{zh ? "一次识别多份文献" : "Several documents at once"}</h2>
      <p className="settings-lead">{zh ? "已经下载到本机的 PDF 可以排队识别，关掉窗口也会继续。" : "PDFs saved on this computer can be read one after another, also while the window is closed."}{" "}
        <button type="button" className="settings-link" onClick={() => select("storage")}>{zh ? "打开已下载的文献" : "Open saved documents"}</button></p>
      <details className="settings-more"><summary>{zh ? "用另一台电脑识别（需要自己安装识别程序）" : "Use another computer (requires your own recognition software)"}</summary>
        <OcrConnectionDialog api={api} accountId={accountId} returnFocus={null} onClose={noAction} embedded />
      </details>
    </section>
  </>;
}

function OriginalIntegrity({ check, onStorage }: { check(): Promise<DesktopCacheIntegrity>; onStorage(): void }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [result, setResult] = useState<DesktopCacheIntegrity | { state: "idle" | "checking" }>({ state: "idle" });

  async function inspect() {
    if (result.state === "checking") return;
    setResult({ state: "checking" });
    try { setResult(await check()); }
    catch { setResult({ state: "unavailable" }); }
  }

  const { state } = result;
  const notice = state === "checked" ? (zh ? `已检查 ${result.checked} 份 · ${result.intact} 份完整 · ${result.needsRefresh} 份需重新缓存 · ${result.unreadable} 份无法读取`
    : `Checked ${result.checked} · ${result.intact} intact · ${result.needsRefresh} need recaching · ${result.unreadable} unreadable`)
    : {
      idle: "",
      checking: zh ? "正在核对本机副本…" : "Checking local copies…",
      empty: zh ? "当前没有可检查的已授权 PDF 副本。" : "There are no authorized PDF copies to check.",
      busy: zh ? "本机缓存正在使用，请稍后重试。" : "The local cache is busy. Try again shortly.",
      changed: zh ? "缓存或账户发生变化，请重新检查。" : "The cache or account changed. Check again.",
      unavailable: zh ? "暂时无法核对本机副本。" : "Unable to check local copies right now.",
      timed_out: zh ? "检查超时，未能核对完所有副本。" : "The check timed out before all copies could be verified.",
    }[state];
  return <section className="desktop-pref-card" aria-labelledby="desktop-integrity-heading">
    <h2 id="desktop-integrity-heading">{zh ? "本机 PDF 完整性" : "Local PDF integrity"}</h2>
    <p className="desktop-pref-description">{zh ? "检查已下载的 PDF 有没有损坏。" : "Verify cached PDF copies with current offline access."}</p>
    <div className="desktop-pref-actions">
      <button type="button" className="button" disabled={state === "checking"} onClick={() => void inspect()}>
        {zh ? "检查本机 PDF" : "Check local PDFs"}
      </button>
      {state === "checked" && result.issues.length > 0 &&
        <button type="button" className="button button--quiet" onClick={onStorage}>
          {zh ? "打开缓存与存储" : "Open Cache & Storage"}
        </button>}
    </div>
    {notice && <p className="desktop-integrity-result" role="status">{notice}</p>}
    {state === "checked" && result.issues.length > 0 && <ul className="desktop-integrity-issues">
      {result.issues.map((issue, index) => <li key={index}><bdi>{issue.title}</bdi>{" · "}
        {issue.problem === "needs_refresh" ? (zh ? "缺失或校验不一致，请重新缓存。" : "Missing or changed. Cache the original again.")
          : (zh ? "无法读取，请检查本机存储。" : "Unreadable. Check local storage.")}</li>)}
      {result.needsRefresh + result.unreadable > result.issues.length &&
        <li>{zh ? "仅显示前 20 份待处理副本。" : "Showing the first 20 copies that need attention."}</li>}
    </ul>}
  </section>;
}

function SessionDiagnostics({ read, version, sessionEpoch }: {
  read(): Promise<DesktopDiagnosticEntry[] | null>;
  version: string | undefined;
  sessionEpoch: { readonly current: number };
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [data, setData] = useState<{ state: "idle" | "loading" | "unavailable" } |
    { state: "ready"; entries: DesktopDiagnosticEntry[] }>({ state: "idle" });
  const [copyState, setCopyState] = useState<"idle" | "copying" | "done" | "failed">("idle");
  const request = useRef(0);
  useLayoutEffect(() => () => { request.current++; }, []);
  const operations = { pdf_integrity: zh ? "PDF 完整性检查" : "PDF integrity check",
    search_rebuild: zh ? "本机索引重建" : "Local index rebuild" };
  const statuses = zh
    ? { ok: "已完成", attention: "需要处理", empty: "无可用副本或文字", busy: "忙碌", changed: "会话或数据已变化",
      timed_out: "超时", unavailable: "暂不可用" }
    : { ok: "Completed", attention: "Needs attention", empty: "No available copies or text", busy: "Busy",
      changed: "Session or data changed", timed_out: "Timed out", unavailable: "Unavailable" };

  async function currentSnapshot() {
    const attempt = ++request.current;
    const session = sessionEpoch.current;
    const current = () => attempt === request.current && session === sessionEpoch.current;
    const entries = await read().catch(() => null);
    return current() ? { entries, current } : null;
  }

  async function refresh() {
    if (data.state === "loading") return;
    setCopyState("idle");
    setData({ state: "loading" });
    const snapshot = await currentSnapshot();
    if (snapshot?.current()) setData(snapshot.entries ? { state: "ready", entries: snapshot.entries } : { state: "unavailable" });
  }

  async function copy() {
    if (data.state !== "ready" || !data.entries.length || copyState === "copying") return;
    setCopyState("copying");
    const snapshot = await currentSnapshot();
    if (!snapshot?.current()) return;
    if (!snapshot.entries?.length) { setCopyState("failed"); return; }
    setData({ state: "ready", entries: snapshot.entries });
    const report = [`AcademicCloud Desktop${version ? ` ${version}` : ""}`,
      ...snapshot.entries.map(entry => `${entry.at} · ${operations[entry.operation]} · ${statuses[entry.state]} · ${entry.durationMs} ms`)].join("\n");
    try {
      await navigator.clipboard.writeText(report);
      if (snapshot.current()) setCopyState("done");
    } catch { if (snapshot.current()) setCopyState("failed"); }
  }

  return <section className="desktop-pref-card desktop-diagnostics" aria-labelledby="desktop-diagnostics-heading">
    <h2 id="desktop-diagnostics-heading">{zh ? "出错记录" : "Session diagnostics"}</h2>
    <div className="desktop-pref-actions">
      <button type="button" className="button" disabled={data.state === "loading"} onClick={() => void refresh()}>
        {data.state === "idle" ? (zh ? "查看记录" : "View events") : (zh ? "刷新记录" : "Refresh events")}
      </button>
      {data.state === "ready" && data.entries.length > 0 &&
        <button type="button" className="button button--quiet" disabled={copyState === "copying"} onClick={() => void copy()}>
          {zh ? "复制诊断摘要" : "Copy diagnostics"}
        </button>}
    </div>
    {data.state === "loading" && <p role="status">{zh ? "正在读取诊断…" : "Loading diagnostics…"}</p>}
    {data.state === "unavailable" && <p role="status">{zh ? "暂时无法读取诊断记录。" : "Unable to read diagnostics right now."}</p>}
    {data.state === "ready" && (data.entries.length ? <ul className="desktop-diagnostic-list">
      {data.entries.map((entry, index) => <li key={index}>
        <span>{operations[entry.operation]}</span><span>{statuses[entry.state]}</span>
        <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString(language)}</time><span>{entry.durationMs} ms</span>
      </li>)}
    </ul> : <p role="status">{zh ? "本次登录还没有诊断记录。" : "No diagnostics in this session yet."}</p>)}
    {(copyState === "done" || copyState === "failed") && <p role="status">{copyState === "done" ? (zh ? "已复制诊断摘要。" : "Diagnostics copied.")
      : (zh ? "未能复制诊断摘要。" : "Couldn't copy diagnostics.")}</p>}
  </section>;
}

export function AppearanceDialog({ onClose, returnFocus }: { onClose(): void; returnFocus: HTMLElement }) {
  const { language } = useLanguage();
  const dialog = useModalDialog(onClose, false, returnFocus);
  return <dialog ref={dialog} className="desktop-appearance-dialog" aria-labelledby="workspace-appearance-title">
    <header><h2 id="workspace-appearance-title">{language === "zh-CN" ? "外观设置" : "Appearance settings"}</h2>
      <button type="button" className="button" onClick={onClose}>{language === "zh-CN" ? "关闭" : "Close"}</button></header>
    <Appearance />
  </dialog>;
}

function Appearance({ zoom }: { zoom?(factor?: number): Promise<number | null> }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const { mode, setMode } = useTheme();
  const motion = useDesktopPreference("motion", "system");
  const font = useDesktopPreference("font", "workbench");
  const [scale, setScale] = useState<number | null>(null);
  const [zoomError, setZoomError] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!zoom) return;
    void zoom().then(value => { if (alive) setScale(value); }).catch(() => { if (alive) setZoomError(true); });
    return () => { alive = false; };
  }, [zoom]);
  return <div className="desktop-pref-card">
    <label className="desktop-pref-row"><span>{zh ? "主题" : "Theme"}</span>
      <select aria-label={zh ? "主题" : "Theme"} value={mode} onChange={event => {
        const value = event.target.value;
        if (value === "system" || value === "dark" || value === "light") setMode(value);
      }}><option value="system">{zh ? "跟随系统" : "System"}</option><option value="light">{zh ? "浅色" : "Light"}</option><option value="dark">{zh ? "深色" : "Dark"}</option></select>
    </label>
    <div className="desktop-pref-row"><span>{zh ? "界面语言" : "Language"}</span><LanguageSwitch labelled /></div>
    <label className="desktop-pref-row"><span>{zh ? "界面字体" : "Interface font"}</span><select aria-label={zh ? "界面字体" : "Interface font"} value={font} onChange={event => writeDesktopPreference("font", event.target.value)}>
      <option value="workbench">{zh ? "学术工作台" : "Workbench"}</option><option value="system">{zh ? "系统界面字体" : "System UI"}</option></select></label>
    <label className="desktop-pref-row"><span>{zh ? "动态效果" : "Animation"}</span><select aria-label={zh ? "动态效果" : "Animation"} value={motion} onChange={event => writeDesktopPreference("motion", event.target.value)}>
      <option value="system">{zh ? "跟随系统" : "System"}</option><option value="reduce">{zh ? "减少动效" : "Reduce motion"}</option></select></label>
    {zoom && <label className="desktop-pref-row"><span>{zh ? "工作台缩放" : "Workbench zoom"}</span><select aria-label={zh ? "工作台缩放" : "Workbench zoom"} value={scale ?? ""} disabled={scale === null} onChange={event => {
      const requested = Number(event.target.value);
      setZoomError(false);
      void zoom(requested).then(value => { if (value === null) setZoomError(true); else setScale(value); }).catch(() => setZoomError(true));
    }}>
      {scale === null ? <option value="">{zh ? "工作台未就绪" : "Workbench not ready"}</option>
        : ![0.9, 1, 1.1, 1.25, 1.5].includes(scale) && <option value={scale}>{Math.round(scale * 100)}%</option>}
      {[0.9, 1, 1.1, 1.25, 1.5].map(value => <option key={value} value={value}>{Math.round(value * 100)}%</option>)}
    </select></label>}
    {zoomError && <p role="alert">{zh ? "无法更改工作台缩放。" : "Unable to change the workbench zoom."}</p>}
  </div>;
}

function Shortcuts() {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const current = useDesktopPreference("palette-shortcut", "Ctrl+K");
  return <div className="desktop-pref-card">
    <label className="desktop-pref-row"><span>{zh ? "命令面板" : "Command palette"}</span>
      <select aria-label={zh ? "命令面板" : "Command palette"} value={current} onChange={event => writeDesktopPreference("palette-shortcut", event.target.value)}>
        {paletteShortcuts.map(item => <option key={item}>{item}</option>)}</select></label>
    <dl className="desktop-pref-facts"><dt>{zh ? "阅读器内查找" : "Find in Reader"}</dt><dd><kbd>Ctrl+F</kbd></dd>
      <dt>{zh ? "复制 / 粘贴" : "Copy / Paste"}</dt><dd><kbd>Ctrl+C</kbd> / <kbd>Ctrl+V</kbd></dd></dl>
    <button type="button" className="button" disabled={current === "Ctrl+K"} onClick={() => writeDesktopPreference("palette-shortcut", "Ctrl+K")}>
      {zh ? "恢复命令面板默认快捷键" : "Restore command palette shortcut"}</button>
  </div>;
}

function DocumentSettings({ run, accountId }: { run(id: string): void; accountId: string | undefined }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const key = `citations:${accountId ?? ""}`;
  const citationStyle = desktopCitationStyle(useDesktopPreference(key, "lishi_yanjiu"));
  return <div className="desktop-pref-card">
    {accountId && <label className="desktop-pref-row"><span>{zh ? "新建文稿的引文格式" : "Citation style for new manuscripts"}</span>
      <select aria-label={zh ? "新建文稿的引文格式" : "Citation style for new manuscripts"} value={citationStyle} onChange={event => writeDesktopPreference(key, desktopCitationStyle(event.target.value))}>
        {Object.entries(MANUSCRIPT_STYLE_LABELS).map(([id, label]) => <option key={id} value={id}>{label[zh ? "zh" : "en"]}</option>)}
      </select>
    </label>}
    <p>{zh ? "版式与 Word / PDF 导出随当前稿件管理。" : "Manage layout and Word / PDF exports from the active manuscript."}</p>
    <button type="button" className="button" onClick={() => run("nav-writing")}>{zh ? "打开写作工作台" : "Open Writing"}</button>
  </div>;
}
