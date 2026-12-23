import type { ModelProtocol } from "../../backend/src/model-providers/contracts.ts";
import type { AiThinkingControl } from "../../backend/src/ai-gateway/contracts.ts";
import { AI_CONNECTION_PRESETS } from "./ai-connection-presets.ts";
import { LOCAL_AI_ENDPOINTS } from "./local-ai.ts";

type Pair = readonly [zh: string, en: string];
/** A way to reach a model: a known service, a program on this computer, or any compatible address. */
export interface AiService {
  id: string;
  name: Pair;
  about: Pair;
  protocol: ModelProtocol;
  execution: "cloud" | "member_device";
  /** Empty when the researcher enters it. */
  baseUrl: string;
  keyPage: string | null;
  /** Used without a question when the service lists it. */
  model: { id: string; alias: string; thinkingControl: AiThinkingControl | null } | null;
}
const about: Record<typeof AI_CONNECTION_PRESETS[number]["id"], { name?: Pair; about: Pair; keyPage: string }> = {
  deepseek: { about: ["按用量计费，先在 DeepSeek 开放平台充值，再复制密钥。", "Pay per use. Top up on the DeepSeek platform, then copy a key."], keyPage: "https://platform.deepseek.com/api_keys" },
  openai: { about: ["按用量计费，需要 OpenAI 开发者平台的密钥。ChatGPT 会员不包含这项。", "Pay per use with a key from the OpenAI platform. A ChatGPT plan does not include it."], keyPage: "https://platform.openai.com/api-keys" },
  claude: { about: ["按用量计费，需要 Anthropic 开发者平台的密钥。Claude 会员不包含这项。", "Pay per use with a key from the Anthropic platform. A Claude plan does not include it."], keyPage: "https://console.anthropic.com/settings/keys" },
  kimi: { about: ["月之暗面提供，按用量计费。", "By Moonshot AI. Pay per use."], keyPage: "https://platform.kimi.com/console/api-keys" },
  qwen: { name: ["通义千问", "Qwen"], about: ["阿里云百炼提供（中国内地），按用量计费。", "By Alibaba Cloud Model Studio, mainland China. Pay per use."], keyPage: "https://bailian.console.aliyun.com/" },
  glm: { name: ["智谱 GLM", "GLM"], about: ["智谱开放平台提供，按用量计费。", "By Zhipu AI. Pay per use."], keyPage: "https://open.bigmodel.cn/usercenter/apikeys" },
};
export const AI_SERVICES: readonly AiService[] = [
  ...AI_CONNECTION_PRESETS.map(preset => ({
    id: preset.id, name: about[preset.id].name ?? [preset.name, preset.name] as const, about: about[preset.id].about, keyPage: about[preset.id].keyPage,
    protocol: preset.protocol, execution: "cloud" as const, baseUrl: preset.baseUrl,
    model: { id: preset.model, alias: preset.alias, thinkingControl: "thinkingControl" in preset ? preset.thinkingControl : null },
  })),
  ...LOCAL_AI_ENDPOINTS.map(local => ({
    id: local.name.toLowerCase().replace(" ", "-"), name: [`本机 ${local.name}`, `${local.name} on this computer`] as const,
    about: ["模型在这台电脑上运行，免费，资料不外发。请先在 " + local.name + " 里下载模型并保持运行。", "Runs on this computer for free, and nothing is sent out. Download a model in " + local.name + " first and keep it running."] as const,
    protocol: "openai_chat" as const, execution: "member_device" as const, baseUrl: local.endpoint, keyPage: null, model: null,
  })),
  { id: "own", name: ["其他服务", "Another service"], about: ["学校、单位或其他平台提供的 AI 接口，填写地址和密钥。", "An AI service from your institution or another provider. Enter its address and key."],
    protocol: "openai_chat", execution: "cloud", baseUrl: "", keyPage: null, model: null },
];

const MESSAGES: Readonly<Record<string, Pair>> = {
  provider_auth_failed: ["服务不接受这个密钥。请检查是否复制完整、是否已失效。", "The service refused the key. Check that it is complete and still valid."],
  connection_timeout: ["连接超时，请检查网络后重试。", "The connection timed out. Check the network and try again."],
  egress_denied: ["连不上这个地址。请检查网络，以及地址是否写对。", "This address cannot be reached. Check the network and the address."],
  provider_unavailable: ["服务暂时没有回应，请稍后重试。", "The service is not responding. Try again later."],
  local_service_unreachable: ["没有找到正在运行的本机模型程序。请先打开它，再重试。", "The local model program is not running. Open it, then try again."],
  local_service_access_denied: ["本机模型程序拒绝了访问，请在它的设置里允许本机连接。", "The local model program refused access. Allow local connections in its settings."],
  vault_unavailable: ["暂时无法保存或读取密钥，请重启客户端后再试。", "Keys cannot be saved or read right now. Restart the app and try again."],
  concurrent_change: ["设置刚在别处改过，已重新读取，请再试一次。", "The settings changed elsewhere and were loaded again. Try once more."],
  provider_limit: ["连接已达 100 个，请先移除不用的。", "There are already 100 connections. Remove one you no longer use."],
  model_limit: ["模型已达 100 个，请先移除不用的。", "There are already 100 models. Remove one you no longer use."],
  invalid_input: ["请检查填写的内容。地址通常以 https:// 开头，以 /v1 结尾。", "Check the values. The address usually starts with https:// and ends with /v1."],
  authentication_required: ["登录已失效，请重新登录。", "Your sign-in has expired. Sign in again."],
  model_unusable: ["这个模型不能在客户端里使用，请换一个。", "This model cannot be used in the app. Choose another one."],
  not_allowed: ["没有得到你的允许，所以还不能使用。需要时再点「允许」。", "You did not allow it, so it cannot be used yet. Choose Allow when you need it."],
  budget_unavailable: ["暂时无法读取发送许可，请稍后重试。", "The sending permission could not be read. Try again later."],
  device_core_busy: ["客户端正忙，请稍后重试。", "The app is busy. Try again in a moment."],
};
/** The same fault under the names older parts of Core still use. */
const SAME: Readonly<Record<string, string>> = { invalid_request: "invalid_input", invalid_state: "invalid_input", provider_response_invalid: "provider_unavailable", credential_unavailable: "vault_unavailable" };
export function aiServiceMessage(code: string, zh: boolean): string {
  const known = MESSAGES[SAME[code] ?? code] ?? (["没有完成，请重试。", "It did not finish. Try again."] as const);
  return known[zh ? 0 : 1];
}
