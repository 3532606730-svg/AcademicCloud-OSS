import { useMemo, type Dispatch, type SetStateAction } from "react";
import type { AiBindingView, AiProfileView, AiSettingsSnapshot } from "../../backend/src/ai-gateway/public-contracts.ts";
import type { AiGatewayApi } from "./ai-gateway-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { AiCapabilityProbes, aiProbeDialect, isNativeProbeDialect, type AiModelCheckProfile } from "./ai-capability-probes.tsx";
import { AiLocalModelSetup } from "./ai-local-model.tsx";
import { AiUsageRecords } from "./ai-usage-approval.tsx";
import { AiPresets } from "./ai-presets.tsx";
import { AiAskPreferences } from "./ai-ask-preferences.tsx";

type Role = AiBindingView["role"];
const roles = ["default", "chat", "research", "translation", "ocr", "vision", "embedding", "reranking"] as const satisfies readonly Role[];
export const aiRoleNames: Record<Role, [string, string]> = {
  default: ["默认", "Default"], chat: ["对话", "Chat"], research: ["研究", "Research"], translation: ["翻译", "Translation"],
  ocr: ["文字识别", "OCR"], vision: ["图像理解", "Vision"], embedding: ["向量", "Embedding"], reranking: ["重排", "Reranking"],
};

export type AiCheckBlock = "draft" | "saving" | "disabled" | "credential" | "vault";
export function AiSavedModelChecks({ api, profile, snapshot, setSnapshot, blockedReason, configDirty }: {
  api: AiGatewayApi; profile: AiModelCheckProfile; snapshot: AiSettingsSnapshot; setSnapshot: Dispatch<SetStateAction<AiSettingsSnapshot | null>>;
  blockedReason?: AiCheckBlock; configDirty: boolean;
}) {
  const { language } = useLanguage();
  if (profile.execution === "member_device") return <AiLocalModelSetup profile={profile} dirty={configDirty} />;
  if (profile.archivedAt) return null;
  const checkBlock = blockedReason ? { blockedReason } : {};
  const dialect = aiProbeDialect(profile), native = isNativeProbeDialect(dialect);
  const adapterVersion = snapshot.probes?.adapterVersions[dialect];
  return <>
    {(!native || adapterVersion) && <details className="ai-registry-options">
      <summary>{language === "zh-CN" ? "能力诊断" : "Capability diagnostics"}</summary>
      <AiCapabilityProbes api={api} profile={profile} {...(snapshot.probes ? { probes: snapshot.probes } : {})} {...checkBlock}
        onProbes={probes => setSnapshot(current => current ? { ...current, probes } : current)} />
    </details>}
  </>;
}

interface RoleControls {
  snapshot: AiSettingsSnapshot;
  locked: boolean;
  bindRole: (binding: AiBindingView, profileId: string | null) => void;
  modelLabel?: ((profile: AiProfileView) => string) | undefined;
}

export function AiRoleSelect({ role, snapshot, locked, bindRole, modelLabel, title }: RoleControls & { role: Role; title?: string }) {
  const zh = useLanguage().language === "zh-CN";
  const binding = snapshot.bindings.find(item => item.role === role);
  if (!binding) return null;
  const label = modelLabel ?? ((profile: AiProfileView) => profile.label);
  const assigned = snapshot.profiles.find(item => item.id === binding.profileId);
  const unavailable = binding.profileId !== null && (!assigned || !assigned.enabled || !!assigned.archivedAt);
  return <label>{title ?? aiRoleNames[role][zh ? 0 : 1]}<select disabled={locked} value={binding.profileId ?? ""}
    onChange={event => bindRole(binding, event.target.value || null)}>
    <option value="">{title ? (zh ? "跟随默认模型" : "Use default model") : (zh ? "未分配" : "Unassigned")}</option>
    {unavailable && <option value={binding.profileId!} disabled>{assigned ? label(assigned) : (zh ? "配置" : "Profile")}{zh ? "（不可用）" : " (unavailable)"}</option>}
    {snapshot.profiles.filter(profile => !profile.archivedAt && profile.enabled).map(profile => <option key={profile.id} value={profile.id}>{label(profile)}</option>)}
  </select></label>;
}

export function AiSettingsExtras({ api, snapshot, locked, bindRole, modelLabel, hideDefault }: RoleControls & {
  api: AiGatewayApi; hideDefault?: boolean;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const presets = useMemo(() => api.presets && api.createPreset && api.updatePreset && api.archivePreset && api.restorePreset ? {
    presets: api.presets, createPreset: api.createPreset, updatePreset: api.updatePreset, archivePreset: api.archivePreset, restorePreset: api.restorePreset,
  } : null, [api]);
  const preferences = useMemo(() => api.askPreferences && api.updateAskPreferences ? {
    askPreferences: api.askPreferences, updateAskPreferences: api.updateAskPreferences,
  } : null, [api]);
  const usage = useMemo(() => api.usage ? { usage: api.usage } : null, [api]);
  return <>
    <section className="ai-settings-roles" aria-labelledby="ai-settings-roles-title"><h3 id="ai-settings-roles-title">{text("用途分配", "Role assignments")}</h3>
      <p>{hideDefault ? text("未分配的用途使用默认模型。", "Unassigned roles use the default model.")
        : text("选择后立即保存。未分配的用途使用「默认」的配置；所选配置停用时，该用途不可用。", "Selections save immediately. Unassigned roles use the Default profile; a role whose profile is disabled is unavailable.")}</p>
      <div className="ai-settings-role-grid">{roles.filter(role => !hideDefault || role !== "default").map(role =>
        <AiRoleSelect key={role} role={role} snapshot={snapshot} locked={locked} bindRole={bindRole} modelLabel={modelLabel} />)}</div>
    </section>
    {presets && snapshot.execution && <AiPresets api={presets} />}
    {preferences && snapshot.execution && <AiAskPreferences api={preferences} />}
    {usage && snapshot.execution && <AiUsageRecords api={usage} profiles={snapshot.profiles} {...(modelLabel ? { modelLabel } : {})} />}
  </>;
}
