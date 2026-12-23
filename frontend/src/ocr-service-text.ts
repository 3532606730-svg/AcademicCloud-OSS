import { ocrServiceCost, type OcrServiceConfig, type OcrServiceKind } from "@academiccloud/compute-contracts";

type Pair = readonly [zh: string, en: string];

/** One sentence for every reason a recognition service gives, with what the researcher can do about it. */
const MESSAGES: Readonly<Record<string, Pair>> = {
  service_missing: ["这个识别服务已经移除，请重新选择识别方式。", "This recognition service was removed. Choose another one."],
  service_key_missing: ["这个识别服务还没有密钥，请到「设置 › 文字识别」填写。", "This service has no key yet. Add it under Settings › Text recognition."],
  service_declined: ["没有得到你的允许，书页没有发送。", "You did not allow it, so no page was sent."],
  service_key_rejected: ["服务不接受这个密钥。请检查是否复制完整、是否已失效。", "The service refused the key. Check that it is complete and still valid."],
  service_unpaid: ["服务账户的余额不足或尚未开通，请到服务网站处理。", "Your account with the service has no credit or is not activated. Check it on the service’s website."],
  service_daily_limit: ["今天可用的页数已经用完。明天可以接着识别，也可以改用其他识别方式。", "Today’s page allowance is used up. Continue tomorrow or choose another service."],
  service_address: ["这个地址没有识别接口，请对照服务网站核对。", "There is no recognition service at this address. Compare it with the service’s website."],
  service_busy: ["服务正忙，几次重试都没有排上，请稍后继续。", "The service is busy and several retries did not get through. Continue later."],
  service_down: ["服务暂时出错，请稍后继续。", "The service has a temporary fault. Continue later."],
  service_unreachable: ["连不上识别服务，请检查网络和地址。", "The recognition service cannot be reached. Check the network and the address."],
  service_timeout: ["服务迟迟没有返回结果。这一页可能已经计费，所以没有自动重发。", "The service did not answer in time. The page may have been charged, so it was not sent again."],
  service_image: ["服务读不了这一页的图像。", "The service could not read the image of this page."],
  service_refused: ["服务拒绝了这次请求。", "The service refused the request."],
  service_reply: ["服务的回复无法识读，请确认服务类型与地址是否对应。", "The reply could not be read. Check that the type of service matches the address."],
  invalid_address: ["地址写法有误，例如 https://example.com/ocr。", "The address is not valid. Example: https://example.com/ocr"],
  address_needs_https: ["这个地址要用 https:// 开头。只有本机和自己的局域网可以用 http://。", "Use an https:// address. Plain http:// only works on this computer or your own network."],
  key_needs_https: ["带密钥的服务要用 https:// 地址，否则密钥会在网络上被看到。", "A service with a key needs an https:// address, otherwise the key would be visible on the network."],
  service_limit: ["最多保存 30 个识别服务，请先移除不用的。", "Up to 30 recognition services can be saved. Remove one you no longer use."],
  concurrent_change: ["设置刚在别处改过，请重新打开后再改。", "The settings changed elsewhere. Open them again before editing."],
  vault_unavailable: ["暂时无法保存或读取密钥，请重启客户端后再试。", "Keys cannot be saved or read right now. Restart the app and try again."],
  page_image_unavailable: ["这一页无法生成图像，已跳过。", "No image could be made of this page. It was skipped."],
  invalid_input: ["请检查填写的内容。", "Check the values you entered."],
};
export function ocrServiceMessage(code: string | null | undefined, zh: boolean): string | null {
  return code && Object.hasOwn(MESSAGES, code) ? MESSAGES[code]![zh ? 0 : 1] : null;
}

export interface OcrServicePreset {
  id: string;
  kind: OcrServiceKind;
  name: Pair;
  about: Pair;
  baseUrl: string;
  /** The first one is used unless the researcher chooses another. */
  models: readonly { id: string; label: Pair }[];
  keyPage: string | null;
  key: Pair;
  price: OcrServiceConfig["price"];
}

/** Addresses, models and prices as documented by the services in December 2026. Every value can be changed under “other settings”. */
export const OCR_SERVICE_PRESETS: readonly OcrServicePreset[] = [
  { id: "paddleocr", kind: "paddleocr", name: ["PaddleOCR 官方服务", "PaddleOCR (official)"],
    about: ["百度飞桨提供。竖排、表格、复杂版面效果好，每天可识别 2 万页。", "By Baidu PaddlePaddle. Good with vertical text, tables and complex pages. 20,000 pages a day."],
    baseUrl: "https://paddleocr.aistudio-app.com", keyPage: "https://aistudio.baidu.com/account/accessToken", key: ["访问令牌", "Access token"], price: null,
    models: [{ id: "PaddleOCR-VL-1.8", label: ["竖排、表格、复杂版面", "Vertical text, tables, complex pages"] },
      { id: "PP-OCRv5", label: ["普通印刷，逐行定位", "Ordinary print, located line by line"] }] },
  { id: "deepseek", kind: "deepseek", name: ["DeepSeek", "DeepSeek"],
    about: ["用 DeepSeek 的密钥，每千页约 1.5 元。", "Uses your DeepSeek key. About CNY 1.5 per 1,000 pages."],
    baseUrl: "https://api.deepseek.com", keyPage: "https://platform.deepseek.com/api_keys", key: ["密钥", "API key"], price: { perThousandPages: 1.5, currency: "CNY" }, models: [] },
  { id: "mistral", kind: "mistral", name: ["Mistral OCR", "Mistral OCR"],
    about: ["欧洲服务，西文书刊和表格效果好，每千页约 4 美元。", "European service, good with Western print and tables. About USD 4 per 1,000 pages."],
    baseUrl: "https://api.mistral.ai", keyPage: "https://console.mistral.ai/api-keys", key: ["密钥", "API key"], price: { perThousandPages: 4, currency: "USD" },
    models: [{ id: "mistral-ocr-latest", label: ["最新版", "Latest"] }] },
  { id: "vision", kind: "vision_model", name: ["能看图的 AI 模型", "AI model that reads images"],
    about: ["让已连接的 AI 逐页抄录，适合手写和特殊版面。", "One of your AI services copies each page. Useful for handwriting and unusual layouts."],
    baseUrl: "", keyPage: null, key: ["密钥", "API key"], price: null, models: [] },
  { id: "own", kind: "paddleocr", name: ["自己搭建的 PaddleOCR", "Your own PaddleOCR server"],
    about: ["本机或局域网里的识别服务，书页不经过互联网。", "A server on this computer or in your network. Pages stay off the internet."],
    baseUrl: "", keyPage: null, key: ["密钥（没有可不填）", "Key (if the server has one)"], price: null, models: [] },
];

/** The name a researcher knows an engine by. */
export function ocrEngineName(engine: string | undefined, zh: boolean): string {
  switch (engine) {
    case "paddle_ppocrv6_small_local": return zh ? "本机 PaddleOCR" : "PaddleOCR on this computer";
    case "paddle_cyrillic_v5_local": return zh ? "本机 PaddleOCR（西里尔文字）" : "PaddleOCR on this computer (Cyrillic)";
    case "service_paddleocr": return "PaddleOCR";
    case "service_deepseek": return "DeepSeek";
    case "service_mistral": return "Mistral OCR";
    case "service_vision_model": return zh ? "AI 看图抄录" : "AI transcription";
    default: return zh ? "Windows 自带识别" : "Windows OCR";
  }
}

const money = ({ currency }: NonNullable<OcrServiceConfig["price"]>, amount: string, zh: boolean) =>
  zh ? `约 ${amount} ${currency === "CNY" ? "元" : "美元"}` : `about ${currency} ${amount}`;
export function ocrServiceRate(price: OcrServiceConfig["price"], zh: boolean): string {
  if (!price) return zh ? "费用以服务网站为准" : "see the service’s website for the price";
  if (!price.perThousandPages) return zh ? "免费" : "free";
  return money(price, String(price.perThousandPages), zh) + (zh ? " / 千页" : " per 1,000 pages");
}
/** What a number of pages will probably cost. */
export function ocrServiceEstimate(price: OcrServiceConfig["price"], pages: number, zh: boolean): string {
  const cost = ocrServiceCost(price, pages);
  return cost === null || !price || !cost ? ocrServiceRate(price, zh) : money(price, Math.max(.01, cost).toFixed(2), zh);
}
