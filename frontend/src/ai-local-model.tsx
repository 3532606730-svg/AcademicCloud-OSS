import { useEffect, useRef, useState } from "react";
import type { AiProfileView } from "./ai-gateway-api.ts";
import { desktopHost } from "./desktop-host.ts";
import { useLanguage } from "./i18n-react.tsx";
import { checkLocalModel, LOCAL_AI_ENDPOINTS, type LocalModelState } from "./local-ai.ts";

/** The installed workstation checks through its account-bound device Core. Web reader checks run in the browser. */
export function AiLocalModelSetup({ profile, dirty }: { profile: AiProfileView; dirty: boolean }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const [state, setState] = useState<LocalModelState | "checking" | "settings_unavailable" | null>(null);
  const request = useRef<AbortController | null>(null);
  const host = desktopHost();
  const device = host?.deviceSettings ?? host?.localCore;
  useEffect(() => { setState(null); return () => request.current?.abort(); }, [profile.id, profile.revision]);
  const server = device ? profile.baseUrl : LOCAL_AI_ENDPOINTS.find((item) => item.endpoint === profile.baseUrl)?.name ?? text("本机服务", "Local server");
  const check = async () => {
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    setState("checking");
    try {
      if (device) {
        const reply = await device.request({ method: "POST", path: "/api/ai-gateway/models/" + encodeURIComponent(profile.id) + "/check-local",
          body: { revision: profile.revision } });
        const status = reply.ok && reply.value.statusCode === 200 && (reply.value.body as { state?: unknown } | null)?.state;
        if (!controller.signal.aborted) {
          switch (status) {
            case "ready": case "model_missing": case "unreachable": case "invalid_list": case "incomplete_list": case "access_denied":
              setState(status); break;
            default: setState("settings_unavailable");
          }
        }
      } else {
        const result = await checkLocalModel(profile.baseUrl, profile.modelId, controller.signal);
        if (!controller.signal.aborted) setState(result);
      }
    } catch { if (!controller.signal.aborted) setState("settings_unavailable"); }
  };
  return <section className="ai-settings-credential" aria-label={text("本机模型", "Local model")}>
    <h4>{text("本机模型", "Local model")}: {server} · {profile.modelId}</h4>
    <p>{device ? text("启用本机模型后即可在研究助手提问。助手按当前范围使用资料，模型在这台电脑上运行，费用为零。",
      "Once enabled, your local model can answer research questions using the current scope. It runs on this computer at no charge.") : text("在这台电脑上运行：阅读器直接连接本机服务，选中的文字不经过 AcademicCloud 服务器，不计费，也不需要密钥和使用许可。本机服务离线时不会改用云端。",
      "Runs on this computer: the reader connects to the local server directly, so selected text never passes through AcademicCloud's server. No charges, key or usage approval are needed. If the local server is offline, nothing falls back to the cloud.")}</p>
    <div className="ai-settings-actions">
      <button type="button" className="button" disabled={dirty || !profile.enabled || !!profile.archivedAt || state === "checking"} onClick={() => void check()}>{text("检查本机模型", "Check local model")}</button>
      {state === "checking" && <span role="status">{text("正在连接…", "Connecting…")}</span>}
    </div>
    {state === "ready" && <p role="status">{text(`本机服务已列出模型「${profile.modelId}」。`, `The local service lists model "${profile.modelId}".`)}</p>}
    {state === "model_missing" && <p role="alert">{device ? text("本机服务的列表中没有该模型 ID，请核对模型配置。", "The local service did not list this model ID. Check the saved model configuration.") : text(`已连接 ${server}，但没有「${profile.modelId}」模型。请先下载，或改成本机已有的模型 ID。`, `Connected to ${server}, but it has no model "${profile.modelId}". Download it, or use a model ID it already has.`)}</p>}
    {state === "settings_unavailable" && <p role="alert">{text("请重新打开当前账户的模型设置并核对已保存的配置。", "Reopen the current account’s model settings and check the saved configuration.")}</p>}
    {state === "access_denied" && <p role="alert">{text("本机服务拒绝了免密访问。请选择允许本机免密读取模型列表的服务。", "The local service denied keyless access. Choose a local service that allows its model list to be read without a key.")}</p>}
    {state === "invalid_list" && <p role="alert">{text("本机服务已响应，但未提供可读的模型列表。请核对 OpenAI 兼容接口地址后重试。", "The local service responded without a readable model list. Check its OpenAI-compatible API address and retry.")}</p>}
    {state === "incomplete_list" && <p role="alert">{text("本机服务只返回了部分模型。请在服务中核对已保存的模型 ID。", "The local service returned a partial model list. Check the saved model ID in the service.")}</p>}
    {state === "unreachable" && <p role="alert">{text("无法连接。请按下面的步骤检查。", "Could not connect. Check the steps below.")}</p>}
    {device ? <p>{text(`使用模型服务列出的原始模型 ID。请确认服务正在 ${profile.baseUrl} 运行。`,
      `Use the model ID advertised by the running service at ${profile.baseUrl}.`)}</p> : <details className="ai-settings-help"><summary>{text("本机模型设置步骤", "Local model setup")}</summary><ol>
      <li>{text("Ollama：安装后运行模型（例如 ollama pull qwen2.5:7b），并把环境变量 OLLAMA_ORIGINS 设为本网站地址后重启 Ollama。", "Ollama: install it, pull a model (for example ollama pull qwen2.5:7b), set OLLAMA_ORIGINS to this site's address and restart Ollama.")}</li>
      <li>{text("LM Studio：在「开发者 / 本地服务器」中启动服务，端口保持 1234，并打开 CORS。", "LM Studio: start the local server under Developer, keep port 1234 and turn on CORS.")}</li>
      <li>{text("模型 ID 填写本机服务列出的名称；接口地址只支持上面两个默认地址。", "Use the model name the local server lists; only the two default addresses are supported.")}</li>
      <li>{text("第一次连接时浏览器可能询问是否允许本网站访问本机设备，请选择允许。", "The first time, the browser may ask whether this site may access devices on your computer. Allow it.")}</li>
    </ol></details>}
  </section>;
}
