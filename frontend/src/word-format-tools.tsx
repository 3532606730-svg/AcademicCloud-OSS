import { aliases, localFontFamilies } from "./word-local-fonts.ts";
import { WordToolDialog, type WordToolContext } from "./word-tool-dialog.tsx";
import { useId, useRef, useState } from "react";
import { TextIcon } from "./icons.tsx";
import { WordAcademicStyles } from "./word-academic-styles.tsx";
import { WordRunningContent } from "./word-running-content.tsx";
import type { Editor } from "@tiptap/core";
import { fontFace, isRunningContent, standardParagraphSpacing, standardRunningElements, type RunningContent } from "@academiccloud/compute-contracts/manuscript-page-layout";
import {
  setManuscriptNoteSize, type ManuscriptFootnoteRun, manuscriptFontSlot, formatManuscriptRun, validTypography, validFontRules, validAcademicStyles, type AcademicStyles,
  type ManuscriptFormatChange, type ManuscriptPageSettings, type ManuscriptFontRule,
} from "@academiccloud/compute-contracts/manuscript-types";
import { applyManuscriptFormat, manuscriptFormatRange, readManuscriptFormat } from "./tiptap-manuscript-bridge.ts";
import { updateWordPage } from "./word-page-history.ts";
import { isImeKey } from "./ime-key.ts";
import "./word-format-tools.css";

type Scope = "selection" | "paragraph" | "all";
type Props = WordToolContext & { selectionFormat:ReturnType<typeof readManuscriptFormat>; title?: string; notes: ReadonlyMap<string, ManuscriptFootnoteRun>; editor: Editor; settings: ManuscriptPageSettings; zh: boolean };
const commonFonts = ["SimSun", "FangSong", "KaiTi", "SimHei", "Times New Roman", "Arial", "Calibri", "Cambria", "Georgia", "Noto Serif CJK SC"];
const scripts = { Han: "汉字", Latin: "拉丁字母", Cyrillic: "西里尔字母", Digit: "数字", Kana: "假名", Mongolian: "蒙古文", Tibetan: "藏文", Arabic: "阿拉伯文" };
const sizes = [8, 9, 10, 10.5, 11, 12, 14, 15, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72];

function previewChange(editor: Editor, scope: Scope, change: ManuscriptFormatChange) {
  const { from, to } = manuscriptFormatRange(editor, scope);
  let count = 0;
  const samples: { text: string; font: string | undefined; size: number | undefined }[] = [];
  editor.state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText || !node.text) return;
    const text = node.text.slice(Math.max(0, from - pos), to - pos);
    const typography = node.marks.find(mark => mark.type.name === "textStyle")?.attrs.typography;
    for (const next of formatManuscriptRun({ type: "text", text, typography }, change)) {
      if (!next.typography || JSON.stringify(next.typography) === JSON.stringify(typography)) continue;
      count++;
      if (samples.length < 6) {
        const slot = manuscriptFontSlot(next.text.trimStart());
        const font = next.typography[slot];
        const size = (slot === "cs" ? next.typography.fontSizeCsPt : undefined) ?? next.typography.fontSizePt;
        samples.push({ text: Array.from(next.text).slice(0, 32).join(""), font, size });
      }
    }
  });
  return { count, samples, change, scope, document: editor.state.doc, selection: editor.state.selection };
}

function readChange(data: FormData): ManuscriptFormatChange | null {
  const value = (name: string) => String(data.get(name) ?? "").trim();
  const attrs: Record<string, string | number | boolean> = {};
  for (const name of ["ascii", "hAnsi", "eastAsia", "cs", "lang", "langEastAsia", "langBidi", "verticalAlign"]) {
    if (value(name)) attrs[name] = value(name);
  }
  for (const name of ["fontSizePt", "fontSizeCsPt"]) if (value(name)) attrs[name] = Number(value(name));
  if (value("spacing")) attrs.spacingTwips = Math.round(Number(value("spacing")) * 20);
  if (value("strike")) attrs.strike = value("strike") === "on";
  const rules: ManuscriptFontRule[] = [];
  const fonts = data.getAll("family");
  const languages = data.getAll("language");
  for (const [index, script] of data.getAll("script").entries()) {
    const language = String(languages[index]).trim();
    const fontFamily = String(fonts[index]).trim();
    if (fontFamily || language) rules.push({ script: script as ManuscriptFontRule["script"], fontFamily, ...(language && { language }) });
  }
  const typography = Object.keys(attrs).length ? attrs : undefined;
  if ((!typography && !rules.length) || (typography && !validTypography(typography)) || (rules.length && !validFontRules(rules))) return null;
  return { typography, ...(rules.length && { fontRules: rules }) };
}

export function WordFormatTools({writing, selectionFormat, title: manuscriptTitle = "", notes, editor, settings, zh }: Props) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const id = useId();
  const samplePanel = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<"font" | "advanced" | "defaults" | null>(null);
  const [query, setQuery] = useState("");
  const [local, setLocal] = useState<string[]>([]);
  const [styles, setStyles] = useState<AcademicStyles>({});
  const [runningContent, setRunningContent] = useState<RunningContent>({});
  const [presetVersion, setPresetVersion] = useState(0);
  const [loadingPreset, setLoadingPreset] = useState(false);
  const [previewSettings, setPreviewSettings] = useState(settings);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [rules, setRules] = useState(1);
  const [preview, setPreview] = useState<ReturnType<typeof previewChange> | null>(null);
  const { fontFamily, fontSizePt } = selectionFormat;
  const empty = editor.state.selection.empty;
  const target = empty ? t("插入点", "Caret") : t("选区", "Selection");
  const mixed = t("混合", "Mixed");
  const fontLabel = (name: string) => zh && Object.hasOwn(aliases, name) ? aliases[name] + " · " + name : name;
  const fonts = [...new Set([...commonFonts, ...local, fontFamily, fontFace(settings.fontFamily), settings.latinFontFamily]
    .filter((name): name is string => !!name && fontFace(name) === name))];

  function open(next: NonNullable<typeof mode>) {
    setQuery(""); setError(""); setPreview(null); setRules(1);
    if (next === "defaults") {
      setStyles(settings.academicStyles ?? {});
      setRunningContent(settings.runningContent ?? {});
      setLoadingPreset(false);
      setPreviewSettings(settings);
    }
    if (next === "font") void loadFonts();
    setMode(next);
  }
  function close() {
    setMode(null);
    editor.commands.focus();
  }
  async function loadFonts() {
    try {
      const families = await localFontFamilies();
      setLocal(families);
      setNotice(t("已载入本机字体 ", "Local font families loaded: ") + families.length);
    } catch {
      setLocal([]);
      setNotice(t("无法读取字体列表。可输入字体名称或使用常用字体。", "Local font access unavailable. Type a family name or use common fonts."));
    }
  }
  function apply(scope: Scope, change: ManuscriptFormatChange) {
    if (!applyManuscriptFormat(editor, scope, change)) {
      setError(t("未找到可更改的文字。", "No eligible text to change."));
      return;
    }
    close();
  }
  function chooseFont(name: string) {
    if (!name || fontFace(name) !== name) { setError(t("请填写有效的字体名称。", "Enter a valid family name.")); return; }
    apply("selection", { typography: { ascii: name, hAnsi: name, eastAsia: name, cs: name } });
  }

  const spacing = settings.paragraphSpacing ?? standardParagraphSpacing;
  const running = settings.runningElements ?? standardRunningElements;
  function pagePatch(data: FormData) {
    const family = String(data.get("fontFamily")).trim();
    const latin = String(data.get("latinFontFamily")).trim();
    if (!family || !latin || fontFace(family) !== family || fontFace(latin) !== latin) {
      return;
    }
    const paragraphSpacing = { before: Math.round(Number(data.get("before")) * 20), after: Math.round(Number(data.get("after")) * 20) };
    const runningElements = { header: data.has("header"), footer: data.has("footer"), differentFirstPage: data.has("differentFirstPage") };
    return {
      ...(family !== fontFace(settings.fontFamily) && { fontFamily: family }),
      ...(latin !== (settings.latinFontFamily ?? "Times New Roman") && { latinFontFamily: latin }),
      fontSizePt: Number(data.get("defaultSize")), firstLineIndentChars: Number(data.get("indent")),
      ...((paragraphSpacing.before !== spacing.before || paragraphSpacing.after !== spacing.after) && { paragraphSpacing }),
      ...(data.has("widowControl") !== (settings.widowControl !== false) && { widowControl: data.has("widowControl") }),
      ...((running.header !== runningElements.header || running.footer !== runningElements.footer ||
        running.differentFirstPage !== runningElements.differentFirstPage) && { runningElements }),
      ...(JSON.stringify(runningContent) !== JSON.stringify(settings.runningContent ?? {}) && { runningContent }),
    };
  }
  // A preset changes inheritance only. Overwriting local sizes always requires an
  // explicit per-series choice in this dialog, even when the preset is reloaded.
  const noteChanges = { footnote: new Map<string, ManuscriptFootnoteRun>(), endnote: new Map<string, ManuscriptFootnoteRun>() };
  if (mode === "defaults" && validAcademicStyles(styles)) {
    for (const note of notes.values()) {
      const kind = note.placement ?? "footnote";
      const size = styles[kind]?.fontSizePt;
      if (size === undefined || (!note.paragraphStyle && note.noteFormat?.fontSizePt === undefined)) continue;
      const update = setManuscriptNoteSize(note, kind, size);
      if (update !== note) noteChanges[kind].set(note.id, update);
    }
  }
  function defaults(data: FormData) {
    const patch = pagePatch(data);
    if (!patch) { setError(t("请检查中西文字体名称。", "Check the East Asian and Latin font names.")); return; }
    if (!validAcademicStyles(styles) || loadingPreset || !isRunningContent(runningContent)) return;
    const replace = JSON.stringify(styles) !== JSON.stringify(settings.academicStyles ?? {});
    const updates = new Map<string, ManuscriptFootnoteRun>();
    for (const kind of ["footnote", "endnote"] as const) {
      if (data.has("override-" + kind)) noteChanges[kind].forEach((note,id) => updates.set(id,note));
    }
    updateWordPage(editor, replace ? { ...patch, academicStyles: styles } : patch, replace, updates);
    close();
  }
  const title = mode === "defaults" ? t("全文默认版式", "Document defaults") :
    mode === "advanced" ? t("字符与分文字排版", "Character and script formatting") : t("字体", "Font family") + " · " + target;
  const sample = editor.state.selection.empty ? "学术 Aa 123" : editor.state.doc.textBetween(editor.state.selection.from, Math.min(editor.state.selection.to, editor.state.selection.from + 20), " ");
  return <>
    <span className="tt-format-scope">{target}</span>
    <button type="button" className="tt-select tt-font-name" aria-label={t("字体", "Font family")} title={fontFamily ?? mixed}
      onClick={() => open("font")}>{fontFamily ? fontLabel(fontFamily) : mixed}</button>
    <input type="number" className="tt-select tt-font-size" aria-label={t("字号", "Font size")} title={t("字号（磅），回车应用", "Size in points, Enter to apply")}
      list={id + "-sizes"} min={1} max={1638} step={0.5} placeholder={mixed} key={String(fontSizePt)} defaultValue={fontSizePt ?? ""}
      onBlur={event => {
        const input = event.currentTarget;
        if (input.value && input.validity.valid && input.valueAsNumber !== fontSizePt) {
          applyManuscriptFormat(editor, "selection", { typography: { fontSizePt: input.valueAsNumber, fontSizeCsPt: input.valueAsNumber } });
        } else input.value = String(fontSizePt ?? "");
      }}
      onKeyDown={event => {
        if (isImeKey(event.nativeEvent)) return;
        if (event.key === "Escape") { event.currentTarget.value = String(fontSizePt ?? ""); editor.commands.focus(); }
        if (event.key === "Enter") {
          event.preventDefault();
          const input = event.currentTarget;
          if (input.value && input.reportValidity()) {
            const pt = input.valueAsNumber;
            input.value = String(fontSizePt ?? "");
            apply("selection", { typography: { fontSizePt: pt, fontSizeCsPt: pt } });
          }
        }
      }} />
    <datalist id={id + "-sizes"}>{sizes.map(size => <option key={size} value={size}>{size} pt</option>)}</datalist>
    <button type="button" className="tt-btn" onClick={() => open("advanced")}
      aria-label={t("字符","Character")} title={t("字符与分文字排版","Character and script formatting")}>
      <span className="tt-wide-label">{t("字符","Character")}</span><span className="tt-short-label">Aa</span>
    </button>
    <button type="button" className="tt-btn" onClick={() => open("defaults")}
      aria-label={t("全文默认","Defaults")} title={t("全文默认版式","Document defaults")}>
      <span className="tt-wide-label">{t("全文默认","Defaults")}</span><span className="tt-short-label"><TextIcon size={16}/></span>
    </button>
    {mode && <WordToolDialog writing={writing} zh={zh} title={title} close={close}>
      <form key={mode} onChange={event => {
        setPreview(null); setError("");
        if (mode === "defaults" && event.target instanceof HTMLInputElement && event.target.name) {
          const patch = pagePatch(new FormData(event.currentTarget));
          if (patch) setPreviewSettings({ ...settings, ...patch });
        }
      }} onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        if (mode === "defaults") return defaults(data);
        if (mode === "font") return chooseFont(query.trim());
        if (preview && preview.document === editor.state.doc && preview.selection.eq(editor.state.selection)) {
          return apply(preview.scope, preview.change);
        }
        const change = readChange(data);
        const scope = data.get("scope") as Scope;
        if (!change) { setError(t("请检查字体、语言标记或重复规则，至少填写一项。", "Check fonts, language tags and duplicate rules. Specify at least one change.")); return; }
        if (scope === "selection" && empty) {
          if (change.fontRules) { setError(t("按文字匹配需选择文字、段落或全文。", "Script rules need selected text, a paragraph or the whole body.")); return; }
          return apply(scope, change);
        }
        setPreview(previewChange(editor, scope, change));
        requestAnimationFrame(() => samplePanel.current?.scrollIntoView?.({block:"nearest"}));
      }}>
        <div className="tt-font-tools">
          <button type="button" className="tt-btn" onClick={() => void loadFonts()}>{mode === "font" ? t("重新读取", "Refresh") : t("读取本机字体", "Load local fonts")}</button>
          <span role="status">{notice}</span>
        </div>
        <datalist id={id}>{fonts.map(name => <option key={name} value={name}>{fontLabel(name)}</option>)}</datalist>
        {mode === "font" && <>
          <input autoFocus aria-label={t("搜索字体", "Search fonts")} placeholder={t("搜索或输入字体名称", "Search or enter a font name")}
            value={query} onChange={event => setQuery(event.target.value)} />
          <div className="tt-font-results">
            {fonts.filter(name => fontLabel(name).toLowerCase().includes(query.toLowerCase().trim())).map(name =>
              <button key={name} type="button" onClick={() => chooseFont(name)} aria-pressed={fontFamily === name}>
                {fontLabel(name)}<span style={{ fontFamily: '"' + name + '"' }}>{sample}</span>
              </button>)}
          </div>
        </>}
        {mode === "defaults" && <>
          <p>{t("默认保留单独设置的文字格式。", "Direct formatting is preserved by default.")}</p>
          <div className="tt-format-grid">
            <label>{t("东亚字体", "East Asian font")}<input required list={id} name="fontFamily" defaultValue={fontFace(settings.fontFamily)} /></label>
            <label>{t("西文字体", "Latin font")}<input required list={id} name="latinFontFamily" defaultValue={settings.latinFontFamily ?? "Times New Roman"} /></label>
            <label>{t("默认字号（磅）", "Default size (pt)")}<input required type="number" min={8} max={24} step={0.5} name="defaultSize" defaultValue={settings.fontSizePt} /></label>
            <label>{t("首行缩进（字符）", "First line (characters)")}<input required type="number" min={0} max={8} step={0.01} name="indent" defaultValue={settings.firstLineIndentChars} /></label>
            {(["before", "after"] as const).map(key => <label key={key}>{key === "before" ? t("段前（磅）", "Before (pt)") : t("段后（磅）", "After (pt)")}
              <input required type="number" min={0} max={1584} step={0.05} name={key} defaultValue={spacing[key] / 20} /></label>)}
          </div>
          <div className="tt-font-tools">
            <label><input type="checkbox" name="widowControl" defaultChecked={settings.widowControl !== false} />{t("孤行控制", "Widow control")}</label>
            <label><input type="checkbox" name="header" defaultChecked={running.header} />{t("页眉", "Header")}</label>
            <label><input type="checkbox" name="footer" defaultChecked={running.footer} />{t("页脚", "Footer")}</label>
            <label><input type="checkbox" name="differentFirstPage" defaultChecked={running.differentFirstPage} />{t("首页不同", "Different first page")}</label>
          </div>
          <WordRunningContent title={manuscriptTitle} zh={zh} enabled={previewSettings.runningElements ?? standardRunningElements}
            content={runningContent} onChange={setRunningContent} />
          <WordAcademicStyles zh={zh} fontsId={id} settings={previewSettings} styles={styles}
            onChange={setStyles} onLoading={pending => {
              if (pending) setPresetVersion(version => version + 1);
              setLoadingPreset(pending);
            }} />
          {(["footnote", "endnote"] as const).map(kind => {
            const count = noteChanges[kind].size;
            const size = styles[kind]?.fontSizePt;
            if (!count || !size || loadingPreset) return null;
            const series = kind === "footnote" ? t("脚注", "footnotes") : t("尾注", "endnotes");
            return <label className="tt-note-override" key={[kind,size,count,presetVersion].join("-")}>
              <input type="checkbox" name={"override-" + kind} /> {t(
                `将 ${count} 条单独排版的${series}正文也统一为 ${size} 磅，保留注内表格的独立字号`,
                `Also set ${count} individually formatted ${series} to ${size} pt. Keep separate table sizes.`)}
            </label>;
          })}
        </>}
        {mode === "advanced" && <>
          <label>{t("应用范围", "Apply to")} <select name="scope" onChange={() => setPreview(null)}>
            <option value="selection">{target}</option>
            <option value="paragraph">{t("所在段落", "Current paragraphs")}</option>
            <option value="all">{t("全文（不含注释内容）", "Whole body excluding note text")}</option>
          </select></label>
          <p>{t("留空保留原值。语言使用 BCP 47 标记。", "Blank fields keep existing values. Use BCP 47 language tags.")}</p>
          <div className="tt-format-grid">
            {(["fontSizePt", "fontSizeCsPt"] as const).map(name => <label key={name}>{name === "fontSizePt" ? t("字号（磅）", "Size (pt)") : t("复杂文字字号（磅）", "Complex script (pt)")}
              <input name={name} type="number" min={1} max={1638} step={0.5} /></label>)}
            <label>{t("字距（磅）", "Spacing (pt)")}<input type="number" min={-1584} max={1584} step={0.05} name="spacing" /></label>
            <label>{t("上下标", "Position")}<select name="verticalAlign">
              <option value="">—</option><option value="superscript">{t("上标", "Superscript")}</option>
              <option value="subscript">{t("下标", "Subscript")}</option><option value="baseline">{t("基线", "Baseline")}</option>
            </select></label>
            <label>{t("删除线", "Strike")}<select name="strike">
              <option value="">—</option><option value="on">{t("开启", "On")}</option><option value="off">{t("关闭", "Off")}</option>
            </select></label>
          </div>
          <details><summary>{t("分别指定字体与语言", "Font slots and languages")}</summary>
            <div className="tt-format-grid">
              {Object.entries({ ascii: "ASCII", hAnsi: t("扩展西文", "High ANSI"), eastAsia: t("东亚字体", "East Asian font"), cs: t("复杂文字", "Complex script") })
                .map(([key, label]) => <label key={key}>{label}<input name={key} list={id} /></label>)}
              {Object.entries({ lang: t("默认语言", "Language"), langEastAsia: t("东亚语言", "East Asian language"), langBidi: t("双向文字语言", "BiDi language") })
                .map(([key, label]) => <label key={key}>{label}<input name={key} /></label>)}
            </div>
          </details>
          <strong>{t("按文字替换字体", "Change font by script")}</strong>
          {Array.from({ length: rules }, (_, index) => <div key={index} className="tt-format-grid">
            <label>{t("文字", "Script")}<select name="script">
              {Object.entries(scripts).map(([value, label]) => <option value={value} key={value}>{t(label, value)}</option>)}
            </select></label>
            <label>{t("目标字体", "Target font")}<input name="family" list={id} /></label>
            <label>{t("限定原语言", "Filter by language")}<input name="language" placeholder="zh-Hant" /></label>
          </div>)}
          <button className="tt-btn" type="button" disabled={rules >= 64} onClick={() => setRules(rules + 1)}>{t("添加规则", "Add rule")}</button>
          {preview && <section ref={samplePanel} role="status">
            <strong>{t("预计更改文字片段 ", "Text segments to change: ")}{preview.count}</strong>
            {preview.samples.map(({ text, font, size }, index) => <div className="tt-format-example" key={index}>
              <span style={{fontFamily: font, fontSize: size ? Math.min(size, 22) + "pt" : undefined}}>{text}</span>
              <small>{[font && fontLabel(font), size && size + " pt"].filter(Boolean).join(" · ")}</small>
            </div>)}
          </section>}
        </>}
        {error && <div role="alert">{error}</div>}
        <div className="tt-format-actions"><button type="submit" className="tt-btn" disabled={(mode === "font" && !query.trim()) || preview?.count === 0 ||
          (mode === "defaults" && (!validAcademicStyles(styles) || loadingPreset || !isRunningContent(runningContent)))}>
          {mode === "advanced" && !preview ? t("预览或设置插入点", "Preview or set caret") : t("应用", "Apply")}
        </button></div>
      </form>
    </WordToolDialog>}
  </>;
}
