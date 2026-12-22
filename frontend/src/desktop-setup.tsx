import { useEffect, useState } from "react";
import type { PreferenceSection } from "../../desktop/src/workstation-commands.mjs";
import type { AcademicCloudApi } from "./api.ts";
import type { desktopHost, DesktopComputeCapabilities } from "./desktop-host.ts";
import { installedOcrLanguages } from "./desktop-ocr-options.tsx";
import { useDesktopPreference, writeDesktopPreference } from "./desktop-preference-state.ts";
import { useLanguage } from "./i18n-react.tsx";
import { localFontFamilies } from "./word-local-fonts.ts";

type SetupProps = {
  api: AcademicCloudApi;
  host: NonNullable<ReturnType<typeof desktopHost>>;
  select(section: PreferenceSection): void;
};
type Inventory = {
  hardware?: DesktopComputeCapabilities | null;
  providers?: { local: number; cloud: number } | null;
  devices?: { paired: number; online: number } | null;
};

export function DesktopSetup(props: SetupProps) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const open = useDesktopPreference("show-setup", "yes") === "yes";
  return <section className="desktop-pref-card">
    <div className="desktop-pref-row">
      <strong>{zh ? "可选组件与使用引导" : "Optional components and setup"}</strong>
      <button type="button" className="button button--quiet" aria-expanded={open}
        onClick={() => writeDesktopPreference("show-setup", open ? "no" : "yes")}>
        {open ? (zh ? "收起" : "Collapse") : (zh ? "检查环境" : "Check setup")}
      </button>
    </div>
    {open && <SetupInventory {...props} />}
  </section>;
}

function SetupInventory({ host, api, select }: SetupProps) {
  const { language } = useLanguage();
  const tr = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<Inventory>({});
  const [fonts, setFonts] = useState<string[] | "loading" | "failed" | null>(null);
  const [systemError, setSystemError] = useState(false);
  const bridge = host.workstation;
  const openSettings = bridge?.kind === "preferences" && host.platform === "win32" && bridge.openSystemSettings;
  function settings(target: "fonts" | "language" | "apps", label: string) {
    return openSettings && <button type="button" className="button button--quiet" onClick={async () => {
      setSystemError(false);
      if (!await openSettings(target).catch(() => false)) setSystemError(true);
    }}>{label}</button>;
  }
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    function update(value: Inventory) {
      if (!signal.aborted) setStatus(current => ({ ...current, ...value }));
    }
    // The inventory only reads saved connections. Model discovery, downloads and grants stay opt-in.
    const registry = api.aiGateway?.registry;
    const ocr = api.localOcr;
    const compute = host.compute;
    if (!compute) update({ hardware: null });
    else void compute.capabilities(attempt > 0).then(hardware => update({ hardware }), () => update({ hardware: null }));
    if (!registry) update({ providers: null });
    else void registry.snapshot(signal).then(({ providers }) => {
      const saved = providers.filter(item => !item.archivedAt && item.enabled);
      update({ providers: { local: saved.filter(item => item.execution === "member_device").length,
        cloud: saved.filter(item => item.execution === "cloud").length } });
    }, () => update({ providers: null }));
    if (!ocr) update({ devices: null });
    else void ocr.devices(signal).then(items => {
      const valid = items.filter(item => !item.revokedAt && Date.parse(item.tokenExpiresAt) > Date.now());
      update({ devices: { paired: valid.length, online: valid.filter(item => item.online).length } });
    }, () => update({ devices: null }));
    const timeout = window.setTimeout(() => {
      controller.abort();
      setStatus(current => ({
        hardware: current.hardware ?? null, providers: current.providers ?? null, devices: current.devices ?? null,
      }));
    }, 25_000);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [host, api, attempt]);
  const { hardware, providers, devices } = status;
  const checking = tr("正在检查…", "Checking…");
  const unavailable = tr("暂时无法读取", "Unavailable");
  const languages = installedOcrLanguages(hardware ?? null);
  const pending = hardware === undefined || providers === undefined || devices === undefined;
  return <>
    <p className="desktop-pref-description">{tr("阅读与写作可直接使用。共享计算由管理员按需部署。", "Start reading and writing right away. Shared computing is optional and managed by the administrator.")}</p>
    <dl className="desktop-pref-facts" aria-live="polite">
      <dt>{tr("本机", "Device")}</dt><dd>{hardware === undefined ? checking : !hardware ? unavailable
        : [hardware.cpuModel, Math.round(hardware.totalMemoryBytes / 2 ** 30) + " GB RAM", hardware.gpu?.name].filter(Boolean).join(" · ")}</dd>
      <dt>{tr("已启用的 AI 连接", "Enabled AI connections")}</dt><dd>{providers === undefined ? checking : !providers ? unavailable
        : tr(`本机 ${providers.local} · 云端 ${providers.cloud}`, `Local ${providers.local} · Cloud ${providers.cloud}`)}</dd>
      {host.platform === "win32" && <><dt>Windows OCR</dt><dd>{hardware === undefined ? checking : !hardware ? unavailable
        : languages.join(" · ") || tr("未检测到可用语言", "No available languages detected")}</dd></>}
      <dt>{tr("OCR 设备", "OCR devices")}</dt><dd>{devices === undefined ? checking : !devices ? unavailable
        : tr(`已配对 ${devices.paired} · 在线 ${devices.online}`, `Paired ${devices.paired} · Online ${devices.online}`)}</dd>
    </dl>
    <div className="desktop-pref-actions">
      {api.aiGateway && <button type="button" className="button" onClick={() => select("ai")}>{tr("配置与测试 AI", "Set up and test AI")}</button>}
      <button type="button" className="button" onClick={() => select("ocr")}>{tr("配置高精度 OCR", "Set up advanced OCR")}</button>
      <button type="button" className="button button--quiet" disabled={pending} onClick={() => { setStatus({}); setAttempt(value => value + 1); }}>
        {tr("重新检测", "Check again")}
      </button>
    </div>
    <details className="desktop-setup-help">
      <summary>{tr("安装、字体与卸载", "Installation, fonts and removal")}</summary>
      <p>{tr("云端和本机 AI 可同时配置。使用云端模型会向服务商发送获授权的内容，可能产生费用。已有本机服务可直接连接，在模型设置里选择服务并检查模型列表。", "Cloud and local AI can coexist. Cloud models receive authorized content and may charge for usage. To reuse a local service, choose it in AI settings and check its model list.")}</p>
      <p>{tr("需要本机模型时可从官网下载运行程序，再在程序内下载或移除模型。请预留磁盘空间，安装可能需要管理员权限。", "For local AI, install a runtime from its official site and manage model downloads there. Allow for disk space and possible administrator approval.")}{" "}
        <a href="https://ollama.com/download" target="_blank" rel="noreferrer">Ollama</a> · <a href="https://lmstudio.ai/download" target="_blank" rel="noreferrer">LM Studio</a></p>
      <p>{tr("高精度 OCR 可复用已有 Paddle 环境。移除模型连接或撤销 OCR 配对只停止连接。卸载外部程序前，请确认没有其他项目在使用。", "Advanced OCR can use an existing Paddle environment. Removing a connection or revoking a pairing only disconnects it. Check other projects before uninstalling external software.")}</p>
      {host.platform === "win32" && <p>{tr("在 Windows 设置中管理语言包和字体，安装前请核对字体许可。检查结果只在本机显示。", "Manage language packs and fonts in Windows Settings. Check font licenses before installation. Font results stay on this device.")}</p>}
      <div className="desktop-pref-actions">
        <button type="button" className="button" disabled={fonts === "loading"} onClick={async () => {
          setFonts("loading");
          try { setFonts(await localFontFamilies()); } catch { setFonts("failed"); }
        }}>{fonts === "loading" ? checking : tr("检查本机字体", "Check local fonts")}</button>
        {settings("fonts", tr("管理字体", "Manage fonts"))}
        {settings("language", tr("管理语言包", "Manage languages"))}
        {settings("apps", tr("管理应用", "Manage apps"))}
      </div>
      {systemError && <p role="alert">{tr("无法打开系统设置，请从 Windows 设置中手动打开。", "Could not open the page. Open it from Windows Settings.")}</p>}
      {fonts === "failed" && <p role="alert">{tr("无法读取字体，请检查字体权限后重试。", "Check font access and try again.")}</p>}
      {Array.isArray(fonts) && <FontList families={fonts} />}
    </details>
  </>;
}

function FontList({ families }: { families: string[] }) {
  const zh = useLanguage().language === "zh-CN";
  const [term, setTerm] = useState("");
  const matches = families.filter(name => name.toLowerCase().includes(term.trim().toLowerCase()));
  return <>
    <label className="desktop-pref-row">{zh ? "搜索本机字体" : "Find local fonts"}
      <input type="search" value={term} onChange={event => setTerm(event.target.value)} /></label>
    <span role="status">{matches.length} / {families.length}</span>
    <ul className="desktop-setup-fonts">{matches.map(name => <li key={name} style={{fontFamily: JSON.stringify(name)}}>{name}</li>)}</ul>
  </>;
}
