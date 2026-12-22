import type { AiCapability, AiCapabilityObservation, AiExecutionConsent, AiModelProfile, AiRole, AiRoleBinding } from "./contracts.js";

export type AiRouteFailure = "not_configured" | "disabled" | "capability_untested" | "capability_unsupported" | "temporary_failure" | "local_device_offline" | "consent_required";
export type AiRoute = { ok: true; profile: AiModelProfile } | { ok: false; reason: AiRouteFailure };

/** Select exactly the user's explicit profile. Never search for a fallback. */
export function resolveAiRoute(input: {
  accountId: string; role: AiRole; overrideProfileId?: string; profiles: readonly AiModelProfile[]; bindings: readonly AiRoleBinding[];
  capabilities: readonly AiCapability[]; observations: readonly AiCapabilityObservation[]; adapterVersion: string;
  consent?: AiExecutionConsent; now: number; localDeviceOnline: boolean;
}): AiRoute {
  const profileId = input.overrideProfileId ?? input.bindings.find((binding) => binding.accountId === input.accountId && binding.role === input.role)?.profileId;
  const profile = input.profiles.find((item) => item.id === profileId && item.accountId === input.accountId);
  if (!profile) return { ok: false, reason: "not_configured" };
  if (!profile.enabled) return { ok: false, reason: "disabled" };
  if (!input.capabilities.length) return { ok: false, reason: "capability_untested" };
  if (profile.execution === "member_device" && !input.localDeviceOnline) return { ok: false, reason: "local_device_offline" };
  for (const capability of input.capabilities) {
    const observation = input.observations.find((item) => item.accountId === input.accountId && item.profileId === profile.id && item.capability === capability
      && item.profileRevision === profile.revision && item.credentialRevision === profile.credentialRevision && item.adapterVersion === input.adapterVersion
      && item.evidence === "probe" && item.expiresAt > input.now);
    if (!observation) return { ok: false, reason: "capability_untested" };
    if (observation.status === "unsupported") return { ok: false, reason: "capability_unsupported" };
    if (observation.status === "temporary_failure") return { ok: false, reason: "temporary_failure" };
  }
  const consent = input.consent;
  if (!consent || !consent.approved || consent.accountId !== input.accountId || consent.profileId !== profile.id || consent.profileRevision !== profile.revision
    || consent.credentialRevision !== profile.credentialRevision || consent.expiresAt <= input.now || !Number.isSafeInteger(consent.maxOutputTokens) || consent.maxOutputTokens < 1) return { ok: false, reason: "consent_required" };
  return { ok: true, profile };
}
