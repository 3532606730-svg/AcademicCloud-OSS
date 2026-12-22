import { useState } from "react";
import { useLanguage } from "./i18n-react.tsx";
import { LOCAL_AI_ENDPOINTS } from "./local-ai.ts";

/** Common OpenAI-compatible providers, addresses checked 1 November 2026. Model names change often, so most point to 检查模型列表. */
export const AI_PROVIDER_EXAMPLES = [
  { id: "deepseek", name: ["DeepSeek", "DeepSeek"], baseUrl: "https://api.deepseek.com/v1", keyPage: "https://platform.deepseek.com/api_keys",
    thinking: ["普通对话可直接选择关闭、低、高或最大。", "Choose Off, Low, High or Max in ordinary chat."], thinkingDocs: "https://api-docs.deepseek.com/api/create-chat-completion/",
    model: ["deepseek-flash（快、便宜）或 deepseek-v4-pro", "deepseek-flash (fast, cheap) or deepseek-v4-pro"] },
  { id: "qwen", name: ["阿里云百炼（通义千问）", "Alibaba Cloud Model Studio (Qwen)"], baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    thinking: ["混合思考模型选 enable_thinking = false；纯思考模型不能关闭。", "For hybrid models select enable_thinking = false; thinking-only models cannot disable it."], thinkingDocs: "https://www.alibabacloud.com/help/en/model-studio/deep-thinking",
    keyPage: "https://bailian.console.aliyun.com/", model: ["qwen-plus，或在模型列表中选择", "qwen-plus, or pick one from the model list"] },
  { id: "kimi", name: ["Kimi（月之暗面）", "Kimi (Moonshot)"], baseUrl: "https://api.moonshot.cn/v1", keyPage: "https://platform.kimi.com/",
    thinking: ["K2.6 选 thinking.type = disabled；K2.7-code 和 K3 系列不能关闭。", "For K2.6 select thinking.type = disabled; K2.7-code and K3 models cannot disable thinking."], thinkingDocs: "https://platform.kimi.com/docs/api/models-overview",
    model: ["保存密钥后在模型列表中选择", "Pick one from the model list after saving the key"] },
  { id: "glm", name: ["智谱 GLM", "Zhipu GLM"], baseUrl: "https://open.bigmodel.cn/api/paas/v4", keyPage: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    thinking: ["支持关闭的模型选 thinking.type = disabled；GLM-5.2 也可用 reasoning_effort = minimal。GLM-5.3、5.3-FLASH 不能关闭。", "Where supported select thinking.type = disabled; GLM-5.2 also supports reasoning_effort = minimal. GLM-5.3 and 5.3-FLASH cannot disable thinking."], thinkingDocs: "https://docs.bigmodel.cn/api-reference/模型-api/对话补全",
    model: ["保存密钥后在模型列表中选择", "Pick one from the model list after saving the key"] },
] as const;

/** A step-by-step setup guide at the top of AI 模型设置; it opens by itself while the account has no profile yet. */
export function AiSetupGuide({ defaultOpen, registryMode = false }: { defaultOpen: boolean; registryMode?: boolean }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN", text = (cn: string, en: string) => zh ? cn : en;
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (value: string) => {
    try { await navigator.clipboard.writeText(value); setCopied(value); } catch { setCopied(null); }
  };
  return <details className="ai-setup-guide" open={defaultOpen}>
    <summary>{text("新手教程：几分钟接入 AI", "Getting started: connect an AI model")}</summary>
    {registryMode ? <ol className="ai-setup-steps">
      <li>{text("保存供应商名称、协议和 API 地址。云端服务还需保存密钥。", "Save a provider name, protocol and API URL. Save its API key for a cloud service.")}</li>
      <li>{text("输入模型 ID，也可以查找后导入。", "Enter a model ID or find and import offered models.")}</li>
      <li>{text("设为默认模型后就能在助手里提问。", "Set it as the default model, then ask in the assistant.")}</li>
    </ol> : <ol className="ai-setup-steps">
      <li>{text("在服务商网站注册并充值（大多按用量计费），在「API Keys」页面新建密钥并复制——密钥通常只显示一次。",
        "Sign up with a provider and add credit (most bill by usage). Create a key on its API Keys page and copy it; it is usually shown only once.")}</li>
      <li>{text("点「新建配置」：名称随意，协议选「OpenAI compatible」，接口地址和模型 ID 按下面的例子填写，勾选「启用此配置」，点「保存配置」。",
        "Click New profile: any name, protocol OpenAI compatible, address and model ID as in the examples below. Tick Enable this profile and save.")}</li>
      <li>{text("把密钥粘贴到「新密钥」，点「保存密钥」。可以点「检查模型列表」，确认模型 ID 在列表里。",
        "Paste the key into New API key and save it. Check models confirms that your model ID is offered.")}</li>
      <li>{text("点「同意并测试对话」，显示「支持」就能用。其他测试可选；「本项测试未通过」只说明服务商没有那项功能，不影响翻译和问答。",
        "Click the chat test; Supported means it works. Other tests are optional: a failed one only means the provider lacks that feature.")}</li>
      <li>{text("在「使用许可」里确认单次最多输出 tokens（默认 4096，是费用上限，不是要求写这么长）和每天次数，点「同意并开启」。",
        "In Usage approval confirm the per-run output cap (default 4096: a cost ceiling, not a target length) and daily runs, then turn it on.")}</li>
      <li>{text("在「用途分配」里把「默认」选为这个配置。之后阅读器里选中文字可用「AI 助手」，资料库搜索里可用「问资料库」。",
        "Under Roles set Default to this profile. Then use the AI assistant on selected text in the reader, and Ask the Library in Library search.")}</li>
    </ol>}
    <h3 className="ai-setup-heading">{text("常用服务商", "Common providers")}</h3>
    <ul className="ai-setup-providers">
      {AI_PROVIDER_EXAMPLES.map((provider) => <li key={provider.id}>
        <strong>{text(provider.name[0], provider.name[1])}</strong>
        <span className="ai-setup-field">{text("接口地址", "Address")}<code>{provider.baseUrl}</code>
          <button type="button" className="button button--quiet" onClick={() => void copy(provider.baseUrl)}
            aria-label={text(`复制${provider.name[0]}接口地址`, `Copy the ${provider.name[1]} address`)}>{copied === provider.baseUrl ? text("已复制", "Copied") : text("复制", "Copy")}</button></span>
        <span className="ai-setup-field">{text("模型 ID", "Model ID")}<span>{text(provider.model[0], provider.model[1])}</span></span>
        <span className="ai-setup-field">{text(provider.thinking[0], provider.thinking[1])} <a href={provider.thinkingDocs} target="_blank" rel="noopener noreferrer">{text("思考模式文档", "Thinking documentation")}</a></span>
        <a href={provider.keyPage} target="_blank" rel="noopener noreferrer">{text("去创建密钥", "Create a key")}</a>
      </li>)}
      <li>
        <strong>{text("本机模型（Ollama、LM Studio）", "Models on this computer (Ollama, LM Studio)")}</strong>
        <span className="ai-setup-field">{text("运行位置选「我的设备」，地址", "Choose My device; address")}{LOCAL_AI_ENDPOINTS.map((local, index) => <span key={local.endpoint}>{index ? text("或 ", "or ") : ""}{local.name} <code>{local.endpoint}</code></span>)}</span>
        <span className="ai-setup-field">{text("不需要密钥，不计费；文字只在这台电脑上处理。", "No key and no charge; text stays on this computer.")}</span>
      </li>
      <li>
        <strong>{text("Claude 等 Anthropic 接口", "Claude and other Anthropic APIs")}</strong>
        <span className="ai-setup-field">{text("协议选「Anthropic」，地址填", "Choose the Anthropic protocol; address")}<code>https://api.anthropic.com</code></span>
      </li>
    </ul>
    <h3 className="ai-setup-heading">{text("常见问题", "Common problems")}</h3>
    <ul className="ai-setup-problems">
      <li>{text("「服务方未接受保存的密钥或账户」：密钥没复制全、已删除，或账户余额不足。", "\"The provider refused the saved key or account\": the key is incomplete or deleted, or the balance is empty.")}</li>
      <li>{text("回答提示「用完了单次输出上限」：调高单次最多输出 tokens。", "\"Used up the per-run output cap\": raise the output cap.")}</li>
      <li>{text("在研究助手的输入框下选择思考强度。可选档位取决于模型和连接协议。", "Choose thinking below the research assistant message box. Available levels depend on the model and protocol.")}</li>
      <li>{text("更换云端接口地址或协议后，请重新保存密钥。", "After changing a cloud address or protocol, save the key again.")}</li>
      <li>{text("服务商按用量计费。用量记录只显示次数和 tokens。",
        "Your provider bills by usage. Usage records show run and token counts.")}</li>
    </ul>
  </details>;
}
