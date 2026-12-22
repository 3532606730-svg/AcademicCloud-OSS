import type { AiCapability, AiExecution, AiThinkingControl } from "../ai-gateway/contracts.js";

/** Product identities are independent of transport auth and Agent frameworks. */
export const MODEL_PROTOCOLS = ["openai_chat", "openai_responses", "anthropic_messages", "google_gemini"] as const;
export type ModelProtocol = typeof MODEL_PROTOCOLS[number];
export const MODEL_REGISTRY_LIMITS = Object.freeze({ providersPerAccount:100, modelsPerAccount:100, importBatch:200,
  nameUnits:120, remoteModelIdUnits:512, baseUrlUnits:2048, secretBytes:8192, maxOutputTokens:4096 });
export type CapabilityDeclaration = "unknown" | "declared_supported" | "disabled";
export type ModelCapabilityDeclarations = Partial<Record<AiCapability,CapabilityDeclaration>>;
export interface ModelPrice {
  currency:string;
  inputPerMillion:string|null;
  outputPerMillion:string|null;
  source:"manual";
}
export interface ModelProviderConfig {
  name:string;
  protocol:ModelProtocol;
  execution:AiExecution;
  baseUrl:string;
}
export interface ProviderModelConfig {
  remoteModelId:string;
  alias:string;
  thinkingControl:AiThinkingControl|null;
  maxOutputTokens:number|null;
  capabilities:ModelCapabilityDeclarations;
  price:ModelPrice|null;
}
export interface ModelProviderView extends ModelProviderConfig {
  id:string;
  revision:number;
  credentialRevision:number;
  credentialStatus:"missing"|"configured"|"revoked";
  enabled:boolean;
  createdAt:string;
  updatedAt:string;
  archivedAt:string|null;
}
export interface ProviderModelView extends ProviderModelConfig {
  devicePricing?: import("./device-pricing.js").DeviceModelPricing;
  /** Retains the legacy execution/profile ID, including all old proof/usage FKs. */
  id:string;
  providerId:string;
  revision:number;
  executionRevision:number;
  enabled:boolean;
  effectiveEnabled:boolean;
  createdAt:string;
  updatedAt:string;
  archivedAt:string|null;
}
export interface ModelRegistrySnapshot {
  providers:ModelProviderView[];
  models:ProviderModelView[];
  defaultModel:{id:string|null;revision:number};
  vaultAvailable:boolean;
}
/** No public contract contains a key, key handle, cipher bytes or account owner. */
export interface ProviderRevision { providerRevision:number;credentialRevision:number }
export interface ProviderModelDiscoveryView extends ProviderRevision {
  providerId: string;
  adapterVersion: string;
  checkedAt: string;
  models: Array<{ id: string }>;
  truncated: boolean;
  capabilities: "untested";
  price: "unknown";
}
export interface CreateModelProvider { config:ModelProviderConfig;enabled:boolean }
export interface UpdateModelProvider extends CreateModelProvider,ProviderRevision {}
export interface ReplaceModelProviderCredential extends ProviderRevision { secret:string }
export interface CreateProviderModel extends ProviderRevision { config:ProviderModelConfig;enabled:boolean }
export interface UpdateProviderModel extends CreateProviderModel { modelRevision:number }
export interface ImportProviderModels extends ProviderRevision { modelIds:string[] }
export interface SetDefaultProviderModel { modelId:string|null;revision:number }
export type ModelRegistryErrorCode="invalid_input"|"not_found"|"concurrent_change"|"invalid_state"|"provider_limit"|"model_limit"|"vault_unavailable"|"protocol_unavailable";
export class ModelRegistryError extends Error {
  constructor(readonly code:ModelRegistryErrorCode){super(code);this.name="ModelRegistryError";}
}
