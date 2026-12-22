import { useState } from "react";
import type { AiGatewayApi, AiPresetInput, AiPresetView } from "./ai-gateway-api.ts";
import { useLanguage } from "./i18n-react.tsx";

type PresetApi = Required<Pick<AiGatewayApi, "presets" | "createPreset" | "updatePreset" | "archivePreset" | "restorePreset">>;
type Draft = AiPresetInput & { id: string | null; revision: number };
const ROLES: Array<[AiPresetInput["role"], [string, string]]> = [["default", ["默认", "Default"]], ["research", ["研究", "Research"]],
  ["translation", ["翻译", "Translation"]], ["chat", ["对话", "Chat"]]];
const empty = (): Draft => ({ id: null, revision: 0, label: "", instruction: "", role: "research" });

/** The user's own reader actions. Loaded only when opened; instructions are private to the account. */
export function AiPresets({ api }: { api: PresetApi }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const [presets, setPresets] = useState<AiPresetView[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "status" | "alert"; text: string } | null>(null);
  const load = async () => {
    setBusy(true);
    try { setPresets((await api.presets()).presets); } catch { setMessage({ kind: "alert", text: text("我的 AI 操作暂时无法读取。", "Your AI actions could not be loaded.") }); }
    finally { setBusy(false); }
  };
  const accept = (preset: AiPresetView) => setPresets((current) => current ? [...current.filter((item) => item.id !== preset.id), preset].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : [preset]);
  const fail = (caught: unknown) => {
    const code = caught && typeof caught === "object" && "code" in caught ? caught.code : null;
    setMessage({ kind: "alert", text: code === "concurrent_change" ? text("这项操作已在其他位置修改，请关闭后重新打开。", "This action changed elsewhere. Close and reopen this section.")
      : code === "preset_limit" ? text("最多同时保留50项启用的 AI 操作。", "You can keep up to 50 active AI actions.")
      : code === "invalid_input" ? text("请检查名称（最多60字）与指令（最多4000字）。", "Check the name (up to 60 characters) and instruction (up to 4,000).")
      : text("没有保存成功，请重试。", "Not saved. Try again.") });
  };
  const run = async (work: () => Promise<AiPresetView>, done: string) => {
    setBusy(true); setMessage(null);
    try { accept(await work()); setMessage({ kind: "status", text: done }); return true; } catch (caught) { fail(caught); return false; } finally { setBusy(false); }
  };
  const save = async () => {
    if (!draft) return;
    const input = { label: draft.label, instruction: draft.instruction, role: draft.role };
    const saved = await run(() => draft.id ? api.updatePreset(draft.id, { ...input, revision: draft.revision }) : api.createPreset(input), text("已保存。", "Saved."));
    if (saved) setDraft(null);
  };
  const visible = presets?.filter((preset) => showArchived || !preset.archivedAt) ?? [];
  const roleName = (role: AiPresetInput["role"]) => text(...(ROLES.find(([value]) => value === role)?.[1] ?? ["默认", "Default"]));
  const valid = !!draft && !!draft.label.trim() && draft.label.trim().length <= 60 && !!draft.instruction.trim() && draft.instruction.trim().length <= 4000;
  return <details className="ai-presets" onToggle={(event) => { if (event.currentTarget.open && !presets && !busy) void load(); }}>
    <summary>{text("我的 AI 操作", "My AI actions")}</summary>
    <p>{text("自己写一条指令，阅读器的 AI 助手里就会多一个按钮。指令与选文一起作为消息发给所选用途的模型；不要在指令里放密钥或个人信息。",
      "Write an instruction and the reader's assistant gains a button for it. The instruction and selected text go together in a message to the model assigned to that role. Keep keys and personal details out of it.")}</p>
    {presets && <>
      <div className="ai-settings-actions">
        <button type="button" className="button" disabled={busy || !!draft} onClick={() => { setDraft(empty()); setMessage(null); }}>{text("新建 AI 操作", "New AI action")}</button>
        <label className="ai-settings-check"><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />{text("显示已归档", "Show archived")}</label>
      </div>
      {!visible.length && !draft && <p>{text("还没有自己的 AI 操作。", "No AI actions of your own yet.")}</p>}
      <ul className="ai-presets-list">{visible.map((preset) => <li key={preset.id}>
        <div><strong>{preset.label}</strong><span>{roleName(preset.role)}{preset.archivedAt ? text(" · 已归档", " · archived") : ""}</span><small>{preset.instruction}</small></div>
        <div className="ai-settings-actions">{preset.archivedAt
          ? <button type="button" className="button button--quiet" disabled={busy || !!draft} onClick={() => void run(() => api.restorePreset(preset.id, preset.revision), text("已恢复。", "Restored."))}>{text("恢复", "Restore")}</button>
          : <><button type="button" className="button button--quiet" disabled={busy || !!draft} onClick={() => { setDraft({ id: preset.id, revision: preset.revision, label: preset.label, instruction: preset.instruction, role: preset.role }); setMessage(null); }}>{text("编辑", "Edit")}</button>
            <button type="button" className="button button--quiet" disabled={busy || !!draft} onClick={() => void run(() => api.archivePreset(preset.id, preset.revision), text("已归档。", "Archived."))}>{text("归档", "Archive")}</button></>}</div>
      </li>)}</ul>
    </>}
    {draft && <form className="ai-presets-editor" aria-label={draft.id ? text("编辑 AI 操作", "Edit AI action") : text("新建 AI 操作", "New AI action")} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy}>
        <label>{text("按钮名称", "Button name")}<input maxLength={60} required value={draft.label} onChange={(event) => setDraft({ ...draft, label: event.target.value })} /></label>
        <label>{text("使用哪个用途的模型", "Model role to use")}<select value={draft.role} onChange={(event) => setDraft({ ...draft, role: event.target.value as AiPresetInput["role"] })}>
          {ROLES.map(([value, names]) => <option key={value} value={value}>{text(...names)}</option>)}</select></label>
        <label className="ai-settings-wide">{text("指令", "Instruction")}<textarea rows={5} maxLength={4000} required value={draft.instruction} onChange={(event) => setDraft({ ...draft, instruction: event.target.value })}
          placeholder={text("例如：列出这段文字中出现的人名与地名，每行一个，保留原文拼写。", "For example: list every personal and place name in the passage, one per line, keeping the original spelling.")} />
          <small>{draft.instruction.length} / 4000</small></label>
        <div className="ai-settings-actions ai-settings-wide">
          <button type="submit" className="button button--primary" disabled={!valid}>{text("保存", "Save")}</button>
          <button type="button" className="button button--quiet" onClick={() => setDraft(null)}>{text("取消", "Cancel")}</button>
        </div>
      </fieldset>
    </form>}
    {message && <p role={message.kind}>{message.text}</p>}
  </details>;
}
