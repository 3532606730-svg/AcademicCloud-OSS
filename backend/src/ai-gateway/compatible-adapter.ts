import { TextDecoder } from "node:util";
import type { ApprovedAiTarget } from "./contracts.js";
import { AI_DISCOVERY_MODEL_LIMIT, AiConnectionError, isGeminiModelId, type AiModelsAdapter,
  type AiModelsResult, type ApprovedAiNativeModelsTarget } from "./connection-ports.js";
import { NodeAiHttpsTransport, type AiModelsTransport } from "./https-transport.js";

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function invalid(): never { throw new AiConnectionError("provider_response_invalid"); }

export function parseModelList(bytes: Buffer, dialect: ApprovedAiTarget["dialect"] | ApprovedAiNativeModelsTarget["dialect"], secret: string,
  limit = AI_DISCOVERY_MODEL_LIMIT, observe?: (id: string, item: Readonly<Record<string,unknown>>) => void): AiModelsResult {
  let data: unknown;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  if (!object(data)) invalid();
  const gemini = dialect === "google_gemini";
  const items = gemini ? data.models : data.data;
  if (!Array.isArray(items) || gemini && data.nextPageToken !== undefined && typeof data.nextPageToken !== "string") invalid();
  const models: Array<{ id: string }> = [];
  for (const item of items as unknown[]) {
    if (!object(item)) invalid();
    let id = item.id;
    if (gemini) {
      const name = item.name;
      if (typeof name !== "string" || !name.startsWith("models/") || (secret && name.includes(secret))) invalid();
      id = name.slice("models/".length);
      if (!isGeminiModelId(id)) invalid();
    }
    if (typeof id !== "string" || !id.trim() || Buffer.byteLength(id, "utf8") > 512 ||
      /[\u0000-\u001f\u007f]/u.test(id) || (secret && id.includes(secret))) invalid();
    if (models.length < limit) {
      models.push({ id });
      observe?.(id,item);
    }
  }
  return { models, truncated: items.length > limit || (gemini ? Boolean(data.nextPageToken) : data.has_more === true) };
}

/** List metadata only. Every protocol uses the same bounded, pinned transport. */
export class CompatibleAiModelsAdapter implements AiModelsAdapter {
  readonly version = "models-v2";
  constructor(private readonly transport: AiModelsTransport = new NodeAiHttpsTransport()) {}

  async discover(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiModelsResult> {
    return parseModelList(await this.transport.getModels(target, secret, signal), target.dialect, secret);
  }

  async discoverNativeModels(target: ApprovedAiNativeModelsTarget, secret: string, signal: AbortSignal): Promise<AiModelsResult> {
    if (!this.transport.getNativeModels) throw new AiConnectionError("discovery_unavailable");
    return parseModelList(await this.transport.getNativeModels(target, secret, signal), target.dialect, secret);
  }
}
