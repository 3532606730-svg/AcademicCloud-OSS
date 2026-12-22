import { createJsonWriter, jsonRequest, type ApiRequest } from "./api-request.ts";
import type {
  AiBindingInput, AiBindingResponse, AiBindingView, AiCredentialReplaceInput,
  AiModelDiscoveryView, AiProfileCreateInput, AiProfileResponse, AiProfileUpdateInput, AiProfileView,
  AiRevisionInput, AiSettingsSnapshot,
} from "../../backend/src/ai-gateway/public-contracts.ts";
import type { AiProbeConsentInput, AiProbeConsentView, AiProbeRunInput, AiProbeRunView } from "../../backend/src/ai-gateway/probe-contracts.ts";
import type { AiActionsView, AiAskPreferencesInput, AiAskPreferencesView, AiApprovalInput, AiApprovalView, AiPresetInput, AiPresetUpdateInput, AiPresetView, AiPresetsView, AiUsageView } from "../../backend/src/ai-gateway/execution-contracts.ts";
import type { CreateModelProvider, CreateProviderModel, ImportProviderModels, ModelProviderView, ModelRegistrySnapshot, ProviderModelDiscoveryView,
  ProviderModelView, ProviderRevision, ReplaceModelProviderCredential, SetDefaultProviderModel, UpdateModelProvider, UpdateProviderModel } from "../../backend/src/model-providers/contracts.ts";

export type { AiBindingView, AiProfileCreateInput, AiProfileView, AiSettingsSnapshot } from "../../backend/src/ai-gateway/public-contracts.ts";
export type { AiActionId, AiActionsView, AiActionView, AiApprovalView, AiPresetActionView, AiPresetInput, AiPresetView, AiRunEvent, AiRunView, AiUsageView } from "../../backend/src/ai-gateway/execution-contracts.ts";

export interface AiGatewayApi {
  registry?: ModelRegistryApi;
  settings(signal?: AbortSignal): Promise<AiSettingsSnapshot>;
  create(input: AiProfileCreateInput): Promise<AiProfileView>;
  update(id: string, input: AiProfileUpdateInput): Promise<AiProfileView>;
  replaceCredential(id: string, input: AiCredentialReplaceInput): Promise<AiProfileView>;
  revokeCredential(id: string, input: AiRevisionInput): Promise<AiProfileView>;
  archive(id: string, input: AiRevisionInput): Promise<AiSettingsSnapshot>;
  restore(id: string, input: AiRevisionInput): Promise<AiSettingsSnapshot>;
  bindRole(role: AiBindingView["role"], input: AiBindingInput): Promise<AiBindingView>;
  discoverModels(id: string, input: AiRevisionInput, signal?: AbortSignal): Promise<AiModelDiscoveryView>;
  prepareProbe(id: string, input: AiProbeConsentInput, signal?: AbortSignal): Promise<AiProbeConsentView>;
  runProbe(id: string, input: AiProbeRunInput, signal?: AbortSignal): Promise<AiProbeRunView>;
  /** Optional so older fakes and runtimes without actions keep working. */
  actions?(signal?: AbortSignal): Promise<AiActionsView>;
  /** Library questions send passage refs only; Core reloads the text (ADR-059 §8). */
  /** Open research accepts optional bounded prior dialogue, without document/source authority (ADR-063/064). */
  approve?(id: string, input: AiApprovalInput): Promise<AiApprovalView>;
  revokeApproval?(id: string, approvalRevision: number): Promise<AiApprovalView>;
  usage?(signal?: AbortSignal): Promise<AiUsageView>;
  presets?(signal?: AbortSignal): Promise<AiPresetsView>;
  createPreset?(input: AiPresetInput): Promise<AiPresetView>;
  updatePreset?(id: string, input: AiPresetUpdateInput): Promise<AiPresetView>;
  /** The member's own 问答偏好 (ADR-061); revision 0 until the first save. */
  askPreferences?(signal?: AbortSignal): Promise<AiAskPreferencesView>;
  updateAskPreferences?(input: AiAskPreferencesInput): Promise<AiAskPreferencesView>;
  archivePreset?(id: string, revision: number): Promise<AiPresetView>;
  restorePreset?(id: string, revision: number): Promise<AiPresetView>;
}

type ModelRevision = ProviderRevision & { modelRevision: number };
export interface ModelRegistryApi {
  snapshot(signal?: AbortSignal): Promise<ModelRegistrySnapshot>;
  createProvider(input: CreateModelProvider): Promise<ModelProviderView>;
  updateProvider(id: string, input: UpdateModelProvider): Promise<ModelProviderView>;
  replaceCredential(id: string, input: ReplaceModelProviderCredential): Promise<ModelProviderView>;
  revokeCredential(id: string, input: ProviderRevision): Promise<ModelProviderView>;
  archiveProvider(id: string, input: ProviderRevision): Promise<ModelRegistrySnapshot>;
  restoreProvider(id: string, input: ProviderRevision): Promise<ModelProviderView>;
  discover(id: string, input: ProviderRevision, signal: AbortSignal): Promise<ProviderModelDiscoveryView>;
  createModel(providerId: string, input: CreateProviderModel): Promise<ProviderModelView>;
  updateModel(id: string, input: UpdateProviderModel): Promise<ProviderModelView>;
  importModels(providerId: string, input: ImportProviderModels): Promise<ModelRegistrySnapshot>;
  archiveModel(id: string, input: ModelRevision): Promise<ModelRegistrySnapshot>;
  restoreModel(id: string, input: ModelRevision): Promise<ModelRegistrySnapshot>;
  setDefault(input: SetDefaultProviderModel): Promise<ModelRegistrySnapshot>;
}


export function createAiGatewayApi(request: ApiRequest): AiGatewayApi {
  const root = "/api/ai-gateway";
  const profile = (id: string) => `${root}/profiles/${encodeURIComponent(id)}`;
  const provider = (id: string) => `${root}/providers/${encodeURIComponent(id)}`;
  const model = (id: string) => `${root}/models/${encodeURIComponent(id)}`;
  const write = createJsonWriter(request);
  return {
    registry: {
      snapshot: signal => request(`${root}/registry`, signal ? { signal } : {}),
      createProvider: input => write<{ provider: ModelProviderView }>(`${root}/providers`, "POST", input).then(result => result.provider),
      updateProvider: (id, input) => write<{ provider: ModelProviderView }>(provider(id), "PUT", input).then(result => result.provider),
      replaceCredential: (id, input) => write<{ provider: ModelProviderView }>(`${provider(id)}/credential`, "PUT", input).then(result => result.provider),
      revokeCredential: (id, input) => write<{ provider: ModelProviderView }>(`${provider(id)}/credential/revoke`, "POST", input).then(result => result.provider),
      archiveProvider: (id, input) => write(`${provider(id)}/archive`, "POST", input),
      restoreProvider: (id, input) => write<{ provider: ModelProviderView }>(`${provider(id)}/restore`, "POST", input).then(result => result.provider),
      discover: (id, input, signal) => write(`${provider(id)}/discover`, "POST", input, signal),
      createModel: (id, input) => write<{ model: ProviderModelView }>(`${provider(id)}/models`, "POST", input).then(result => result.model),
      updateModel: (id, input) => write<{ model: ProviderModelView }>(model(id), "PUT", input).then(result => result.model),
      importModels: (id, input) => write(`${provider(id)}/models/import`, "POST", input),
      archiveModel: (id, input) => write(`${model(id)}/archive`, "POST", input),
      restoreModel: (id, input) => write(`${model(id)}/restore`, "POST", input),
      setDefault: input => write(`${root}/default-model`, "PUT", input),
    },
    settings: (signal) => request(`${root}/settings`, signal ? { signal } : {}),
    create: (input) => write<AiProfileResponse>(`${root}/profiles`, "POST", input).then((result) => result.profile),
    update: (id, input) => write<AiProfileResponse>(profile(id), "PUT", input).then((result) => result.profile),
    replaceCredential: (id, input) => write<AiProfileResponse>(`${profile(id)}/credential`, "PUT", input).then((result) => result.profile),
    revokeCredential: (id, input) => write<AiProfileResponse>(`${profile(id)}/credential/revoke`, "POST", input).then((result) => result.profile),
    archive: (id, input) => write(`${profile(id)}/archive`, "POST", input),
    restore: (id, input) => write(`${profile(id)}/restore`, "POST", input),
    bindRole: (role, input) => write<AiBindingResponse>(`${root}/roles/${encodeURIComponent(role)}`, "PUT", input).then((result) => result.binding),
    discoverModels: (id, input, signal) => request<AiModelDiscoveryView>(`${profile(id)}/models`, jsonRequest("POST", { revision: input.revision, credentialRevision: input.credentialRevision }, signal)),
    prepareProbe: (id, input, signal) => request<AiProbeConsentView>(`${profile(id)}/probe-consents`, jsonRequest("POST", { revision: input.revision, credentialRevision: input.credentialRevision, capability: input.capability, adapterVersion: input.adapterVersion }, signal)),
    runProbe: (id, input, signal) => request<AiProbeRunView>(`${profile(id)}/probes`, jsonRequest("POST", { consentId: input.consentId, approved: input.approved, acceptUnknownPrice: input.acceptUnknownPrice }, signal)),
    actions: (signal) => request<AiActionsView>(`${root}/actions`, signal ? { signal } : {}),
    approve: (id, input) => write<{ approval: AiApprovalView }>(`${profile(id)}/execution-approval`, "PUT", {
      revision: input.revision, credentialRevision: input.credentialRevision, approvalRevision: input.approvalRevision,
      maxOutputTokens: input.maxOutputTokens, dailyRunLimit: input.dailyRunLimit,
    }).then((result) => result.approval),
    revokeApproval: (id, approvalRevision) => write<{ approval: AiApprovalView }>(`${profile(id)}/execution-approval/revoke`, "POST", { approvalRevision })
      .then((result) => result.approval),
    usage: (signal) => request<AiUsageView>(`${root}/usage`, signal ? { signal } : {}),
    presets: (signal) => request<AiPresetsView>(`${root}/presets`, signal ? { signal } : {}),
    createPreset: (input) => write<{ preset: AiPresetView }>(`${root}/presets`, "POST", { label: input.label, instruction: input.instruction, role: input.role }).then((result) => result.preset),
    askPreferences: (signal) => request<AiAskPreferencesView>(`${root}/ask-preferences`, signal ? { signal } : {}),
    updateAskPreferences: (input) => write<AiAskPreferencesView>(`${root}/ask-preferences`, "PUT", { text: input.text, revision: input.revision }),
    updatePreset: (id, input) => write<{ preset: AiPresetView }>(`${root}/presets/${encodeURIComponent(id)}`, "PUT",
      { label: input.label, instruction: input.instruction, role: input.role, revision: input.revision }).then((result) => result.preset),
    archivePreset: (id, revision) => write<{ preset: AiPresetView }>(`${root}/presets/${encodeURIComponent(id)}/archive`, "POST", { revision }).then((result) => result.preset),
    restorePreset: (id, revision) => write<{ preset: AiPresetView }>(`${root}/presets/${encodeURIComponent(id)}/restore`, "POST", { revision }).then((result) => result.preset),
  };
}
