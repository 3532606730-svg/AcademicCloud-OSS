import type { AiAgentDialect } from "../ai-gateway/agent-ports.js";
import { aiThinkingEnables, aiRequestThinkingSupported } from "../ai-gateway/contracts.js";
import { AI_PROBE_THINKING_SCOPES, aiProbeThinkingControl, type AiProbeThinkingScope } from "../ai-gateway/probe-contracts.js";
import type { ProviderBinding, ProviderStep } from "./contracts.js";
import { GEMINI_CODEC_VERSION, RESPONSES_CODEC_VERSION, RESEARCH_SDK_CODEC_VERSION, providerDigest, providerFail, providerId, providerInteger, providerString,
  type ResearchCodecTarget, type ResearchProviderCodec } from "./provider-model.js";
import { BYTE_LEVEL_BPE_BOUND_REVISION, byteLevelBpeInputBound } from "./qualified-accounting.js";

/**
 * A tool-free step (No document) sends only the question and bounded dialogue. Each token of a byte-level or byte-fallback tokenizer
 * covers at least one UTF-8 byte, so the request body bounds its input on any endpoint. Usage approval, the daily run limit and the
 * output cap apply exactly as for the earlier plain chat route, which accepted any chat-capable profile.
 */
export const TOOL_FREE_QUALIFICATION_ID = "tool_free_byte_bound_20261117";

/** Deployment-owned, independently qualified, keyless local token accounting.
 * A Registry declaration or probe alone cannot register a policy. */
export interface QualifiedResearchCodecPolicy extends ResearchCodecTarget {
  profileId: string;
  profileRevision: number;
  credentialRevision: number;
  dialect: AiAgentDialect;
  modelId: string;
  codecVersion: string;
  stream: boolean;
  thinkingControl: AiProbeThinkingScope;
  revision: string;
  qualificationId: string;
  upperBound(step: ProviderStep, nativeBody: string): number;
}

/**
 * A deployment-owned accounting rule for one provider endpoint (ADR-067 amendment, AR2): it applies to every account profile whose saved
 * Base URL is exactly this HTTPS endpoint, with this dialect and one of these provider-owned model ids. Users cannot add or widen rules.
 */
export interface QualifiedResearchAccountingRule {
  baseUrl: string;
  dialect: AiAgentDialect;
  modelIds: readonly string[];
  codecVersion: string;
  stream: boolean;
  /** Exact wire shapes covered by the accounting evidence (ADR-073). */
  thinkingControls: readonly AiProbeThinkingScope[];
  revision: string;
  qualificationId: string;
  upperBound(step: ProviderStep, nativeBody: string): number;
}

const dialects: Readonly<Record<ProviderBinding["dialect"],AiAgentDialect>> = {
  openai_chat_completions:"openai",anthropic_messages:"anthropic",openai_responses:"openai_responses",google_gemini:"google_gemini",
};
const supportedThinkingControl = (dialect: AiAgentDialect, baseUrl: string, modelId:string, control: AiProbeThinkingScope) =>
  AI_PROBE_THINKING_SCOPES.includes(control) && aiRequestThinkingSupported(dialect,baseUrl,modelId,aiProbeThinkingControl(control));

function key(target: ResearchCodecTarget, model: Pick<QualifiedResearchCodecPolicy,"profileId" | "profileRevision" | "credentialRevision" | "dialect" | "modelId">) {
  return JSON.stringify([target.accountId,target.providerId,target.providerRevision,target.baseUrl,model.profileId,model.profileRevision,
    model.credentialRevision,model.dialect,model.modelId]);
}
/** One spelling per endpoint: origin plus path without a trailing slash; anything else is not an exact endpoint. */
function endpoint(baseUrl: string): string | null {
  const url = URL.parse(baseUrl);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  return url.origin + url.pathname.replace(/\/+$/u, "");
}

type CodecSource = Pick<QualifiedResearchCodecPolicy, "modelId" | "dialect" | "stream" | "upperBound"> & {deviceGrammar?:boolean};
// Keep previous revisions for ordinary requests and Messages. Chat effort evidence is specific to one exact setting.
const accountingShape = (dialect: AiAgentDialect, control: AiProbeThinkingScope) =>
  aiThinkingEnables(aiProbeThinkingControl(control)) ? (dialect === "openai" ? control : true) : false;
export function qualifiedRuleRevision(target: ResearchCodecTarget,
  model: Pick<QualifiedResearchCodecPolicy,"profileId" | "profileRevision" | "credentialRevision" | "dialect" | "modelId">,
  rule: QualifiedResearchAccountingRule, control: AiProbeThinkingScope) {
  const thinking = accountingShape(model.dialect,control);
  return providerDigest({ target:key(target,model),ruleEndpoint:endpoint(rule.baseUrl),ruleRevision:rule.revision,
    qualificationId:rule.qualificationId,codecVersion:rule.codecVersion,stream:rule.stream,thinking });
}
export type DeviceModelAdmission = (accountId:string,profileId:string,baseUrl:string,modelId:string)=>boolean;
export function deviceCodecRevision(target:ResearchCodecTarget,model:Pick<QualifiedResearchCodecPolicy,"profileId"|"profileRevision"|"credentialRevision"|"dialect"|"modelId">,stream=false) {
  return providerDigest({target:key(target,model),wire:stream ? "device_loopback_chat_stream_v1" : "device_loopback_chat_v1",bound:BYTE_LEVEL_BPE_BOUND_REVISION});
}
/** The byte bound for an endpoint without its own rule. It only sizes the step record; usage comes from the provider's reply. */
export function endpointCodecRevision(target:ResearchCodecTarget,model:Pick<QualifiedResearchCodecPolicy,"profileId"|"profileRevision"|"credentialRevision"|"dialect"|"modelId">,stream:boolean,thinking:boolean) {
  return providerDigest({ target:key(target,model),ruleEndpoint:endpoint(target.baseUrl),ruleRevision:BYTE_LEVEL_BPE_BOUND_REVISION,
    qualificationId:TOOL_FREE_QUALIFICATION_ID,codecVersion:RESEARCH_SDK_CODEC_VERSION,stream,thinking });
}
type CodecSelection = { source: Readonly<CodecSource>; codecVersion: string; revision: string };
const CODEC_VERSIONS: Record<AiAgentDialect, string> = {
  openai: RESEARCH_SDK_CODEC_VERSION, anthropic: RESEARCH_SDK_CODEC_VERSION, openai_responses: RESPONSES_CODEC_VERSION, google_gemini: GEMINI_CODEC_VERSION,
};
async function loadCodec(policy: Readonly<CodecSource>, revision: string): Promise<ResearchProviderCodec> {
  // SDK imports are lazy. Only an admitted policy can instantiate a codec.
  const { modelId,dialect,stream } = policy;
  const upperBound = (step: ProviderStep, body: string) => policy.upperBound(step,body);
  if (dialect === "openai_responses") {
    const { createResponsesResearchCodec } = await import("./codecs/responses-codec.js");
    return createResponsesResearchCodec(modelId,stream,{ modelId,dialect,revision,upperBound });
  }
  if (dialect === "google_gemini") {
    const { createGeminiResearchCodec } = await import("./codecs/gemini-codec.js");
    return createGeminiResearchCodec(modelId,stream,{ modelId,dialect,revision,upperBound });
  }
  const { createResearchSdkCodec } = await import("./codecs/core-codec.js");
  return createResearchSdkCodec({ modelId,dialect,stream,deviceGrammar:policy.deviceGrammar===true,policy:{ modelId,dialect,revision,upperBound } });
}

export class ResearchServingCodecs {
  private readonly policies = new Map<string,Readonly<QualifiedResearchCodecPolicy>>();
  private readonly rules: Readonly<QualifiedResearchAccountingRule>[] = [];

  constructor(policies: readonly QualifiedResearchCodecPolicy[] = [], rules: readonly QualifiedResearchAccountingRule[] = [],
    private readonly deviceModel?: DeviceModelAdmission) {
    if (policies.length > 100 || rules.length > 100) providerFail("invalid_input");
    for (const policy of policies) {
      for (const id of [policy.accountId,policy.providerId,policy.profileId,policy.revision,policy.codecVersion,policy.qualificationId]) providerId(id);
      for (const revision of [policy.providerRevision,policy.profileRevision,policy.credentialRevision]) providerInteger(revision,1,Number.MAX_SAFE_INTEGER);
      providerString(policy.modelId,512);
      providerString(policy.baseUrl,2048);
      const url = URL.parse(policy.baseUrl);
      if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        !Object.values(dialects).includes(policy.dialect) || typeof policy.stream !== "boolean" || !supportedThinkingControl(policy.dialect,policy.baseUrl,policy.modelId,policy.thinkingControl)
        || typeof policy.upperBound !== "function") providerFail("invalid_input");
      const id = key(policy,policy)+":"+String(policy.stream)+":"+policy.thinkingControl;
      if (this.policies.has(id)) providerFail("invalid_input");
      this.policies.set(id,Object.freeze({ ...policy }));
    }
    for (const rule of rules) {
      for (const id of [rule.revision,rule.codecVersion,rule.qualificationId]) providerId(id);
      if (endpoint(rule.baseUrl) === null || !Object.values(dialects).includes(rule.dialect) || typeof rule.stream !== "boolean"
        || !Array.isArray(rule.thinkingControls) || !rule.thinkingControls.length
        || typeof rule.upperBound !== "function" || !Array.isArray(rule.modelIds) || !rule.modelIds.length) providerFail("invalid_input");
      for (const model of rule.modelIds) {
        providerString(model,512);
        if (rule.thinkingControls.some(control => !supportedThinkingControl(rule.dialect,rule.baseUrl,model,control))) providerFail("invalid_input");
      }
      if (this.rules.some((known) => endpoint(known.baseUrl) === endpoint(rule.baseUrl) && known.dialect === rule.dialect && known.stream === rule.stream
        && known.thinkingControls.some(control => rule.thinkingControls.includes(control))
        && known.modelIds.some((model) => rule.modelIds.includes(model)))) providerFail("invalid_input");
      this.rules.push(Object.freeze({ ...rule, modelIds: Object.freeze([...rule.modelIds]), thinkingControls: Object.freeze([...rule.thinkingControls]) }));
    }
  }

  private select(binding: Readonly<ProviderBinding>, target: Readonly<ResearchCodecTarget> | undefined, allowStreaming: boolean,
    thinkingControl: AiProbeThinkingScope, toolFree = false): CodecSelection | null {
    if (!target) return null;
    const scope = { profileId:binding.profileId,profileRevision:binding.profileRevision,credentialRevision:binding.credentialRevision,
      dialect:dialects[binding.dialect],modelId:binding.model };
    if (scope.dialect==="openai" && (thinkingControl==="provider_default" || thinkingControl==="thinking_disabled") &&
        this.deviceModel?.(target.accountId,scope.profileId,target.baseUrl,scope.modelId)) {
      return {source:{modelId:scope.modelId,dialect:"openai",stream:allowStreaming,deviceGrammar:true,upperBound:byteLevelBpeInputBound},
        codecVersion:RESEARCH_SDK_CODEC_VERSION,revision:deviceCodecRevision(target,scope,allowStreaming)};
    }
    const modelKey = key(target,scope);
    // Keep the bound revision of existing reservations. The request digest also includes the full wire body, including its exact shape.
    const thinking = aiThinkingEnables(aiProbeThinkingControl(thinkingControl));
    const policy = (allowStreaming ? this.policies.get(modelKey+":true:"+thinkingControl) : undefined)
      ?? this.policies.get(modelKey+":false:"+thinkingControl);
    if (policy) {
      // The durable reservation identifies the policy evidence, exact scope and chosen mode.
      const revision = providerDigest({ target:key(policy,policy),policyRevision:policy.revision,
        qualificationId:policy.qualificationId,codecVersion:policy.codecVersion,stream:policy.stream,thinking:accountingShape(scope.dialect,thinkingControl) });
      return { source: policy, codecVersion: policy.codecVersion, revision };
    }
    const at = endpoint(target.baseUrl);
    const matching = (stream: boolean) => this.rules.find((rule) => rule.stream === stream && rule.thinkingControls.includes(thinkingControl)
      && rule.dialect === scope.dialect && endpoint(rule.baseUrl) === at && rule.modelIds.includes(binding.model));
    const rule = at === null ? undefined : (allowStreaming ? matching(true) : undefined) ?? matching(false);
    if (!rule) {
      // Any OpenAI- or Anthropic-format endpoint runs, with or without tools (Owner, 17 November 2026).
      void toolFree;
      if (at === null || (scope.dialect !== "openai" && scope.dialect !== "anthropic")) return null;
      const revision = endpointCodecRevision(target,scope,allowStreaming,thinking);
      return { source: { modelId:binding.model,dialect:scope.dialect,stream:allowStreaming,upperBound:byteLevelBpeInputBound },
        codecVersion: RESEARCH_SDK_CODEC_VERSION, revision };
    }
    // The same identification for a rule: the account's exact profile scope, the rule's evidence and the chosen mode.
    const revision = qualifiedRuleRevision(target,scope,rule,thinkingControl);
    return { source: { modelId:binding.model,dialect:rule.dialect,stream:rule.stream,upperBound:rule.upperBound }, codecVersion: rule.codecVersion, revision };
  }

  supports(binding: Readonly<ProviderBinding>, target: Readonly<ResearchCodecTarget> | undefined, allowStreaming: boolean,
    thinkingControl: AiProbeThinkingScope, toolFree = false): boolean {
    const selection = this.select(binding, target, allowStreaming, thinkingControl, toolFree);
    return selection !== null && selection.codecVersion === CODEC_VERSIONS[selection.source.dialect];
  }

  async resolve(binding: Readonly<ProviderBinding>, target?: Readonly<ResearchCodecTarget>, allowStreaming = false,
    thinkingControl: AiProbeThinkingScope = "provider_default", toolFree = false): Promise<ResearchProviderCodec | null> {
    const selection = this.select(binding, target, allowStreaming, thinkingControl, toolFree);
    if (!selection || selection.codecVersion !== CODEC_VERSIONS[selection.source.dialect]) return null;
    const { source, codecVersion, revision } = selection;
    const codec = await loadCodec(source,revision);
    if (codec.version !== codecVersion || codec.dialect !== source.dialect || codec.modelId !== source.modelId ||
      codec.streaming !== source.stream || codec.tokenBoundRevision !== revision) return null;
    return codec;
  }
}
