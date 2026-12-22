import { AiConnectionError } from "../ai-gateway/connection-ports.js";
import type { ModelRegistrySnapshot, ProviderModelDiscoveryView } from "../model-providers/contracts.js";
import { checkInstalledModel, deviceEndpoint, readInstalledModels } from "./loopback-model.js";
import type { DeviceRequest } from "./workstation.js";

type Result = { statusCode: number; body: unknown };
const fail = (statusCode: number, error: string): Result => ({ statusCode, body: { error } });

/** Both native settings actions bind to saved account state before and after contacting the local service. */
export async function deviceModelListRequest(request: DeviceRequest, registry: () => Promise<ModelRegistrySnapshot | null>): Promise<Result | null> {
  const path = request.path.split("?", 1)[0]!;
  const match = /^\/api\/ai-gateway\/(?:models\/([A-Za-z0-9_-]{1,128})\/check-local|providers\/([A-Za-z0-9_-]{1,128})\/discover)$/u.exec(path);
  if (!match) return null;
  const checking = match[1] !== undefined;
  const id = match[1] ?? match[2];
  if (!checking) {
    const saved = await registry();
    if (!saved) return fail(503, "registry_unavailable");
    const provider = saved.providers.find(row => row.id === id);
    // Cloud providers discover models via AiConnectionService (HTTPS egress + vault secret).
    if (provider?.execution === "cloud") return null;
  }
  const body = request.body ?? {};
  const revisions = checking ? ["revision"] : ["providerRevision", "credentialRevision"];
  if (request.path !== path || Object.keys(body).length !== revisions.length || revisions.some(key => !Number.isSafeInteger(body[key]))) {
    return fail(400, "invalid_input");
  }
  async function savedTarget() {
    const saved = await registry();
    if (!saved) return { failure: fail(503, "registry_unavailable") };
    const model = checking ? saved.models.find(row => row.id === id && row.effectiveEnabled) : undefined;
    const provider = saved.providers.find(row => row.id === (checking ? model?.providerId : id));
    if (!provider?.enabled || provider.archivedAt || provider.execution !== "member_device" || provider.protocol !== "openai_chat" ||
        provider.credentialStatus === "configured" || !deviceEndpoint(provider.baseUrl)) return { failure: fail(404, "not_found") };
    if (checking ? model?.executionRevision !== body.revision :
      provider.revision !== body.providerRevision || provider.credentialRevision !== body.credentialRevision) {
      return { failure: fail(409, "concurrent_change") };
    }
    return { provider, model };
  }
  const target = await savedTarget();
  if (target.failure) return target.failure;
  if (target.model) {
    const state = await checkInstalledModel(target.provider.baseUrl, target.model.remoteModelId);
    const fresh = await savedTarget();
    return fresh.failure ?? { statusCode: 200, body: { state } };
  }
  let listing;
  try { listing = await readInstalledModels(target.provider.baseUrl); }
  catch (error) {
    const fresh = await savedTarget();
    if (fresh.failure) return fresh.failure;
    if (error instanceof AiConnectionError && error.code === "provider_auth_failed") return fail(502, "local_service_access_denied");
    return fail(502, error instanceof AiConnectionError && error.code === "provider_response_invalid" ? error.code : "local_service_unreachable");
  }
  const fresh = await savedTarget();
  if (fresh.failure) return fresh.failure;
  const result: ProviderModelDiscoveryView = { providerId: fresh.provider.id, providerRevision: fresh.provider.revision,
    credentialRevision: fresh.provider.credentialRevision, adapterVersion: "device-model-list-v1", checkedAt: new Date().toISOString(),
    ...listing, capabilities: "untested", price: "unknown" };
  return { statusCode: 200, body: result };
}
