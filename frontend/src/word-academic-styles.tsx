import { useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import {
  academicStyleRoles, defaultAcademicAlignment, paragraphStyleRoles, resolveAcademicStyle, validAcademicStyles,
  type AcademicStyle, type AcademicStyleRole, type AcademicStyles, type ManuscriptPageSettings,
} from "@academiccloud/compute-contracts/manuscript-types";

const labels: Record<AcademicStyleRole, [string, string]> = {
  body: ["正文", "Body"], title: ["题名", "Title"], heading1: ["标题 1", "Heading 1"], heading2: ["标题 2", "Heading 2"],
  heading3: ["标题 3", "Heading 3"], quote: ["长引文", "Quote"], table: ["表格", "Table"],
  caption: ["题注", "Caption"], abstract: ["摘要", "Abstract"], bibliography: ["参考文献", "Bibliography"],
  footnote: ["脚注", "Footnote"], endnote: ["尾注", "Endnote"],
};

export function WordParagraphStyle({ editor, zh }: { editor: Editor; zh: boolean }) {
  const { doc, selection } = editor.state;
  const values = new Set<string>();
  const targets: number[] = [];
  // Nested blocks are flattened by the persistence bridge. Assign roles only to
  // top-level text blocks and preserve each individual block ID in mixed selections.
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.type.name === "paragraph" || node.type.name === "heading") {
      values.add(node.type.name === "heading" ? String(node.attrs.level) : node.attrs.styleRole ?? "paragraph");
      targets.push(pos);
    }
    return false;
  });
  function change(value: string) {
    const { tr, schema } = editor.state;
    const heading = ["1", "2", "3"].includes(value);
    const type = heading ? schema.nodes.heading : schema.nodes.paragraph;
    if (!type) return;
    for (const pos of targets) {
      const node = tr.doc.nodeAt(pos)!;
      const attrs = heading ? { level: Number(value) } : { styleRole: value === "paragraph" ? null : value };
      tr.setNodeMarkup(pos, type, { ...node.attrs, ...attrs });
    }
    if (tr.docChanged) editor.view.dispatch(closeHistory(tr).setMeta("skipTrailingNode", true));
    editor.commands.focus();
  }
  return <select className="tt-select" aria-label={zh ? "段落样式" : "Paragraph style"}
    value={values.size === 1 ? [...values][0] : ""} disabled={!targets.length} onChange={event => change(event.target.value)}>
    <option value="" disabled>{targets.length ? (zh ? "混合" : "Mixed") : "—"}</option>
    <option value="paragraph">{labels.body[zh ? 0 : 1]}</option>
    {[1, 2, 3].map(level => <option key={level} value={level}>{zh ? "标题" : "Heading"} {level}</option>)}
    {paragraphStyleRoles.filter(role => role !== "body").map(role =>
      <option key={role} value={role}>{labels[role][zh ? 0 : 1]}</option>)}
  </select>;
}

interface PanelProps {
  zh: boolean;
  fontsId: string;
  settings: ManuscriptPageSettings;
  styles: AcademicStyles;
  onChange: (next: AcademicStyles) => void;
  onLoading: (pending: boolean) => void;
}

export function WordAcademicStyles({ zh, fontsId, settings, styles, onChange, onLoading }: PanelProps) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [role, setRole] = useState<AcademicStyleRole>("body");
  const [notice, setNotice] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const selected = styles[role] ?? {};
  const inherited = resolveAcademicStyle({ ...settings, academicStyles: {} }, role);
  const valid = validAcademicStyles(styles);
  const resolved = resolveAcademicStyle({ ...settings, academicStyles: valid ? styles : {} }, role);
  const label = labels[role][zh ? 0 : 1];
  function update(next: AcademicStyle) {
    const draft = { ...styles };
    if (Object.keys(next).length) draft[role] = next;
    else delete draft[role];
    onChange(draft);
    setNotice("");
  }
  function field(key: keyof AcademicStyle, value: string | number | boolean | AcademicStyle["paragraphSpacing"]) {
    const next = { ...selected };
    if (value === undefined || value === "") delete next[key];
    else Object.assign(next, { [key]: value });
    update(next);
  }
  async function read(file: File) {
    onLoading(true);
    try {
      if (file.size > 65536) throw new Error();
      const data: unknown = JSON.parse((await file.text()).replace(/^\uFEFF/u, ""));
      if (!validAcademicStyles(data)) throw new Error();
      if (!fileInput.current) return;
      onChange(data);
      setRole(academicStyleRoles.find(key => data[key]) ?? "body");
      setNotice(t("已载入方案。应用后将替换全部角色样式。", "Loaded. Apply to replace all role styles."));
    } catch {
      setNotice(t("无法读取方案。请使用仅含角色样式的 JSON 文件（最多 64 KB）。", "Use a JSON file containing role styles only (64 KB maximum)."));
    } finally {
      if (fileInput.current) onLoading(false);
    }
  }
  function save() {
    if (!validAcademicStyles(styles)) return;
    const blob = new Blob([JSON.stringify(styles, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "academic-styles.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return <details className="tt-academic">
    <summary>{t("学术样式与方案", "Academic styles and presets")} · {Object.keys(styles).length}</summary>
    <div className="tt-font-tools">
      <label>{t("样式角色", "Style role")} <select value={role} disabled={!valid} onChange={event => setRole(event.target.value as AcademicStyleRole)}>
        {academicStyleRoles.map(key => <option key={key} value={key}>{labels[key][zh ? 0 : 1]}{styles[key] ? " •" : ""}</option>)}
      </select></label>
      <button type="button" className="tt-btn" onClick={() => update({})}>{t("恢复此角色默认值", "Reset role")}</button>
    </div>
    <div className="tt-format-grid">
      {(["fontFamily", "latinFontFamily"] as const).map(key => <label key={key}>
        {key === "fontFamily" ? t("角色东亚字体", "Role East Asian font") : t("角色西文字体", "Role Latin font")}
        <input list={fontsId} value={selected[key] ?? ""} placeholder={inherited[key]} onChange={event => field(key, event.target.value)} />
      </label>)}
      <label>{t("文字颜色", "Text color")}
        <input value={selected.color ?? ""} maxLength={7} placeholder={t("继承或 #RRGGBB","Inherit or #RRGGBB")}
          onChange={event => field("color",event.target.value)} />
      </label>
      <label>{t("角色字重", "Role weight")}
        <select value={selected.bold === undefined ? "" : String(selected.bold)}
          onChange={event => field("bold",event.target.value ? event.target.value==="true" : undefined)}>
          <option value="">{t("继承", "Inherit")}</option>
          <option value="false">{t("常规", "Regular")}</option><option value="true">{t("粗体","Bold")}</option>
        </select>
      </label>
      {(["fontSizePt", "lineSpacing"] as const).map(key => <label key={key}>
        {key === "fontSizePt" ? t("角色字号（磅）", "Role size (pt)") : t("角色行距（倍）", "Role line spacing")}
        <input type="number" min={key === "fontSizePt" ? 4 : 1} max={key === "fontSizePt" ? 72 : 3} step={key === "fontSizePt" ? 0.5 : "any"}
          value={selected[key] ?? ""} placeholder={String(inherited[key])} onChange={event => field(key, event.target.value ? event.target.valueAsNumber : undefined)} />
      </label>)}
      {(["before", "after"] as const).map(key => <label key={key}>
        {key === "before" ? t("角色段前（磅）", "Role before (pt)") : t("角色段后（磅）", "Role after (pt)")}
        <input type="number" min={0} max={1584} step={0.05} placeholder={String(inherited.paragraphSpacing[key] / 20)}
          value={selected.paragraphSpacing ? selected.paragraphSpacing[key] / 20 : ""}
          onChange={event => {
            const next = { ...(selected.paragraphSpacing ?? inherited.paragraphSpacing),
              [key]: event.target.value ? Math.round(event.target.valueAsNumber * 20) : inherited.paragraphSpacing[key] };
            field("paragraphSpacing", !event.target.value && next.before === inherited.paragraphSpacing.before &&
              next.after === inherited.paragraphSpacing.after ? undefined : next);
          }} />
      </label>)}
    </div>
    {valid ? <div className="tt-style-preview" aria-label={t("样式预览", "Style preview")}>
      <div style={{ fontFamily: '"' + resolved.latinFontFamily + '", "' + resolved.fontFamily + '"',
        textAlign: defaultAcademicAlignment(role), fontSize: resolved.fontSizePt + "pt", color: resolved.color, fontWeight: resolved.bold ? 700 : 400, lineHeight: resolved.lineSpacing,
        paddingTop: resolved.paragraphSpacing.before / 20 + "pt", paddingBottom: resolved.paragraphSpacing.after / 20 + "pt" }}>
        {label} · 文献与史料 2026<br />Archives &amp; Sources
      </div>
    </div> : <div role="alert">{t("请检查角色字体名称和数值范围。", "Check the font names and numeric ranges.")}</div>}
    <div className="tt-font-tools">
      <input hidden type="file" aria-label={t("选择样式方案", "Select style preset")} ref={fileInput} accept=".json,application/json"
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void read(file); }} />
      <button type="button" className="tt-btn" onClick={() => fileInput.current?.click()}>{t("导入方案", "Import preset")}</button>
      <button type="button" className="tt-btn" disabled={!valid} onClick={save}>{t("导出方案", "Export preset")}</button>
      <button type="button" className="tt-btn" onClick={() => { onChange({}); setNotice(""); }}>{t("清空样式", "Clear styles")}</button>
    </div>
    <p role="status">{notice || t("仅导入导出角色样式，不包含文稿内容。", "Presets contain only role styles, without manuscript content.")}</p>
  </details>;
}
