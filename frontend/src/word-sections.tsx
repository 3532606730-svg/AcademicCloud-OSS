import { WordToolDialog, type WordToolContext } from "./word-tool-dialog.tsx";
import { useState } from "react";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Selection, type EditorState } from "@tiptap/pm/state";
import {
  dimensions, pageGeometry, paperSize, resolveSectionSettings, sectionKinds,
  standardColumns, standardMargins, standardRunningElements,
  type SectionSettings, type PageMargins, type PageColumns,
} from "@academiccloud/compute-contracts/manuscript-page-layout";
import type { ManuscriptPageSettings } from "@academiccloud/compute-contracts/manuscript-types";
import { WordRunningContent } from "./word-running-content.tsx";
import { updateWordPage } from "./word-page-history.ts";
import "./word-sections.css";

type Props = WordToolContext & { editor: Editor; title: string; zh: boolean; insert: boolean; onClose: () => void };
type Target = { pos: number; label: string; previous: ManuscriptPageSettings; section?: SectionSettings };
const kindNames = {
  nextPage: ["下一页", "Next page"], continuous: ["连续", "Continuous"], nextColumn: ["下一栏", "Next column"],
  evenPage: ["偶数页", "Even page"], oddPage: ["奇数页", "Odd page"],
} as const;
const marginNames = {
  left: ["左", "Left"], right: ["右", "Right"], top: ["上", "Top"], bottom: ["下", "Bottom"],
  gutter: ["装订线", "Gutter"], header: ["页眉距边界", "Header distance"], footer: ["页脚距边界", "Footer distance"],
} as const;
const newId = () => "blk_" + crypto.randomUUID().slice(0, 12);

function sectionTargets(state: EditorState, zh: boolean) {
  let previous: ManuscriptPageSettings = state.doc.attrs.pageSettings;
  const targets: Target[] = [{ pos: -1, previous, label: zh ? "第 1 节" : "Section 1" }];
  let active = 0, number = 1;
  state.doc.forEach((node, pos, index) => {
    if (node.type.name !== "scholarlyPageBreak") return;
    const section = node.attrs.section;
    if (section) number++;
    targets.push({ pos, previous, section, label: section ? (zh ? `第 ${number} 节` : `Section ${number}`)
      : (zh ? `分页符 · 第 ${index + 1} 段` : `Page break · Paragraph ${index + 1}`) });
    if ((section && pos <= state.selection.from) || pos === state.selection.from) active = targets.length - 1;
    if (section) previous = resolveSectionSettings(previous, section);
  });
  const insertionBase = targets.find(candidate => candidate.pos > state.selection.to)?.previous ?? previous;
  return { targets, active, insertionBase };
}

function firstSection(settings: ManuscriptPageSettings): SectionSettings {
  const { pageSize, margins, columns, lineGridPitch, runningContent, runningElements } = settings;
  return { kind: "nextPage", pageSize, ...(lineGridPitch !== undefined && {lineGridPitch}), ...(margins && { margins }), ...(columns && { columns }),
    ...(runningContent && { runningContent }), ...(runningElements && { runningElements }) };
}

// Split only the text block at the cursor. Explicit IDs survive undo/redo;
// the untouched half keeps its ID and all inline note and source metadata.
function insertSection(editor: Editor, draft: SectionSettings) {
  const { state } = editor;
  const { $to } = state.selection;
  if ($to.depth !== 1 || !$to.parent.isTextblock) return false;
  const tr = closeHistory(state.tr);
  let pos: number;
  if ($to.parentOffset === 0) pos = $to.before();
  else if ($to.parentOffset === $to.parent.content.size) pos = $to.after();
  else {
    tr.split($to.pos, 1, [{ type: $to.parent.type, attrs: { ...$to.parent.attrs, manuscriptBlockId: newId() } }]);
    pos = $to.pos + 1;
  }
  tr.insert(pos, state.schema.nodes.scholarlyPageBreak!.create({ manuscriptBlockId: newId(), section: draft }));
  if (tr.doc.content.size === pos + 1) tr.insert(pos + 1, state.schema.nodes.paragraph!.create({manuscriptBlockId:newId()}));
  tr.setSelection(Selection.near(tr.doc.resolve(pos + 1)));
  editor.view.dispatch(tr.setMeta("skipTrailingNode", true));
  return editor.state.doc !== state.doc;
}

function equalWidths(settings: ManuscriptPageSettings) {
  const { sheet, margins } = pageGeometry(settings);
  const { count, space } = settings.columns ?? standardColumns;
  const available = sheet.width - margins.left - margins.gutter - margins.right - (count - 1) * space;
  return Array.from({length:count}, (_, index) => ({
    width: Math.floor(available / count) + (index < available % count ? 1 : 0),
    space: index < count - 1 ? space : 0,
  }));
}

function SectionDiagram({ settings, zh }: {settings: ManuscriptPageSettings; zh: boolean}) {
  const { sheet, margins } = pageGeometry(settings);
  const { count, custom, separator } = settings.columns ?? standardColumns;
  const tracks = custom ?? equalWidths(settings);
  let left = margins.left + margins.gutter;
  const height = sheet.height - margins.top - margins.bottom;
  const mm = (value:number) => Math.round(value * 25.4 / 1440);
  return <div className="tt-section-preview">
    <svg role="img" aria-label={zh ? "版式预览" : "Layout preview"} viewBox={`0 0 ${sheet.width} ${sheet.height}`}>
      <rect width={sheet.width} height={sheet.height} fill="var(--wb-surface, white)" stroke="currentColor" strokeWidth="80" />
      {tracks.map(({width,space}, index) => {
        const x = left;
        left += width + space;
        return <g key={index} transform={`translate(${x},${margins.top})`}>
          <rect width={width} height={height} fill="var(--wb-accent, #24589a)" opacity=".18" />
          {separator && index < count - 1 && <path d={`M${width + space / 2} 0v${height}`} stroke="currentColor" strokeWidth="60" />}
        </g>;
      })}
    </svg>
    <div>{mm(sheet.width)} × {mm(sheet.height)} mm<br />
      {custom ? (zh ? `${count} 栏，逐栏设置` : `${count} custom columns`)
        : zh ? `${count} 栏，栏宽 ${mm(tracks[0]!.width)} mm` : `${count} × ${mm(tracks[0]!.width)} mm columns`}
      <p>{zh ? "示意纸型、页边距与分栏，实际分页请查看打印预览。" : "Paper, margins and columns. Check pagination in print preview."}</p>
    </div>
  </div>;
}

export function WordSections({writing,editor, title, zh, insert, onClose}: Props) {
  const t = (cn:string, en:string) => zh ? cn : en;
  const [state] = useState(() => editor.state);
  const [{targets, active, insertionBase}] = useState(() => sectionTargets(state, zh));
  const [selected, setSelected] = useState(active);
  const [error, setError] = useState("");
  const target = targets[selected]!;
  const first = !insert && selected === 0;
  const [draft, setDraft] = useState<SectionSettings>(() => insert ? {kind:"nextPage"} :
    target.section ?? (first ? firstSection(target.previous) : {kind:"nextPage"}));
  const [clear, setClear] = useState(!insert && !first && !target.section);
  const [dirty, setDirty] = useState(false);
  const { $to } = state.selection;
  const allowed = !insert || ($to.depth === 1 && $to.parent.isTextblock);
  const pos = insert ? $to.pos : target.pos;
  const base = insert ? insertionBase : target.previous;
  const inherited = first ? base : resolveSectionSettings(base, {kind:"nextPage"});
  const size = draft.pageSize ?? inherited.pageSize;
  const { width, height } = dimensions(size);
  const columns = draft.columns ?? inherited.columns ?? standardColumns;
  const margins = draft.margins ?? inherited.margins ?? standardMargins;
  const enabled = draft.runningElements ?? inherited.runningElements ?? standardRunningElements;
  let preview: ManuscriptPageSettings | undefined;
  let invalid = "";
  try {
    preview = clear ? base : resolveSectionSettings(base, draft);
    let later = preview;
    for (const next of targets) if (next.pos > pos && next.section) later = resolveSectionSettings(later, next.section);
  } catch {
    invalid = t("请检查本节及后续节的页边距、行网格、栏宽和栏间距。", "Check margins, line grid, column widths and spacing in this and subsequent sections.");
  }

  function editColumn(index: number, key: "width" | "space", points: number) {
    if (!columns.custom) return;
    const custom = columns.custom.map((col,i) => i === index ? {...col,[key]:Math.round(points * 20)} : col);
    change("columns", {...columns,custom});
  }

  function change<K extends keyof SectionSettings>(key: K, value: SectionSettings[K]) {
    const next = {...draft};
    if (value === undefined) delete next[key];
    else next[key] = value;
    setDraft(next); setDirty(true);
  }
  function apply() {
    if (!allowed || invalid) return;
    if (state.doc !== editor.state.doc || (insert && !state.selection.eq(editor.state.selection))) {
      setError(t("文稿或插入点已更改，请重新打开面板。", "The manuscript or insertion point changed. Reopen this panel."));
      return;
    }
    if (first) {
      const {kind: _kind, ...patch} = draft;
      updateWordPage(editor, patch);
    } else if (insert) {
      if (!insertSection(editor, draft)) { setError(t("无法在此处插入分节。", "Cannot insert a section here.")); return; }
    } else {
      const tr = closeHistory(editor.state.tr.setNodeAttribute(pos, "section", clear ? null : draft));
      editor.view.dispatch(tr.setMeta("skipTrailingNode", true));
    }
    onClose();
  }
  const name = t("分节与分栏", "Sections and columns");
  return <WordToolDialog writing={writing} zh={zh} title={name} close={onClose} className="tt-sections">
    <form onSubmit={event => {event.preventDefault(); apply();}}>
      {!allowed ? <p role="alert">{t("请将插入点放在正文段落或标题中。", "Place the cursor in a top-level paragraph or heading.")}</p> : <>
        {insert ? <p>{t("在插入点或所选文字末尾开始新节。", "Start a new section at the cursor or end of the selection.")}</p> :
          <label>{t("编辑位置", "Edit section")} <select value={selected} disabled={dirty} onChange={event => {
            const index = Number(event.target.value);
            const item = targets[index]!;
            setSelected(index); setClear(index !== 0 && !item.section);
            setDraft(index === 0 ? firstSection(item.previous) : item.section ?? {kind:"nextPage"});
          }}>
            {targets.map((item,index) => <option key={index} value={index}>{item.label}</option>)}
          </select></label>}
        {!first && <div className="tt-format-grid">
          <label>{t("分节类型", "Break type")}<select value={clear ? "page" : draft.kind} onChange={event => {
            setClear(event.target.value === "page"); setDirty(true);
            if (event.target.value !== "page") change("kind", event.target.value as SectionSettings["kind"]);
          }}>
            {sectionKinds.map(kind => <option value={kind} key={kind}>{kindNames[kind][zh ? 0 : 1]}</option>)}
            {!insert && <option value="page">{t("仅保留分页符", "Page break only")}</option>}
          </select></label>
          {!clear && <button type="button" className="tt-btn" onClick={() => {
            setDraft({kind:draft.kind,...(draft.separateMark && {separateMark:true})}); setDirty(true);
          }}>{t("全部沿用前节", "Inherit previous layout")}</button>}
        </div>}
        {!clear && <>
          <div className="tt-format-grid">
            <label>{t("纸张方向", "Orientation")}<select value={!draft.pageSize && !first ? "inherit" : width > height ? "landscape" : "portrait"}
              onChange={event => {
                const high = Math.max(width,height), low = Math.min(width,height);
                change("pageSize", event.target.value === "inherit" ? undefined :
                  event.target.value === "landscape" ? paperSize(high,low) : paperSize(low,high));
              }}>
              {!first && <option value="inherit">{t("沿用前节", "Inherit")}</option>}
              <option value="portrait">{t("纵向", "Portrait")}</option><option value="landscape">{t("横向", "Landscape")}</option>
            </select></label>
            <label>{t("栏数", "Columns")}<input type="number" required min={1} max={45} disabled={!!columns.custom} value={columns.count || ""}
              onChange={event => change("columns", {...columns, count:Number(event.target.value)})} /></label>
            {!columns.custom && <label>{t("栏间距（磅）", "Column spacing (pt)")}<input type="number" min={0} max={1584} step={0.05}
              value={columns.space / 20} onChange={event => change("columns",{...columns,space:Math.round(Number(event.target.value)*20)})}/></label>}
          </div>
          <div className="tt-font-tools">
            {(columns.count > 1 || columns.custom) && <button type="button" className="tt-btn" disabled={!columns.custom && !preview}
              onClick={() => {
                const {custom, ...equal}: PageColumns = columns;
                if (custom) change("columns", equal);
                else if (preview) change("columns", {...equal,custom:equalWidths(preview)});
              }}>{columns.custom ? t("重置为等宽栏", "Reset to equal widths") : t("逐栏设置", "Customize widths")}</button>}
            <label><input type="checkbox" checked={columns.separator} onChange={event => change("columns",{...columns,separator:event.target.checked})}/>
              {t("栏间分隔线","Column separator")}</label>
            {!first && <label><input type="checkbox" checked={!draft.columns} onChange={event => change("columns",event.target.checked ? undefined : columns)}/>
              {t("分栏沿用前节","Inherit columns")}</label>}
          </div>
          {columns.custom && <div className="tt-section-widths">
            {columns.custom.map((col,i) => <div className="tt-format-grid" key={i}>
              <label>{t(`第 ${i+1} 栏宽（磅）`, `Column ${i+1} width (pt)`)}
                <input type="number" required min={0.05} max={1584} step={0.05} value={col.width / 20 || ""}
                  onChange={event => editColumn(i,"width",Number(event.target.value))} /></label>
              {i < columns.count - 1 && <label>{t(`第 ${i+1} 栏后间距（磅）`, `Gap after column ${i+1} (pt)`)}
                <input type="number" required min={0} max={1584} step={0.05} value={col.space / 20}
                  onChange={event => editColumn(i,"space",Number(event.target.value))} /></label>}
            </div>)}
          </div>}
          {preview && <SectionDiagram settings={preview} zh={zh} />}
          <details className="tt-academic"><summary>{t("节边距与页眉页脚开关", "Section margins and visibility")}</summary>
            <div className="tt-format-grid">
              <label>{t("行网格（磅，0 关闭）", "Line grid (pt, 0 off)")}
                <input type="number" min={0} max={1584} step={0.05}
                  value={(draft.lineGridPitch ?? inherited.lineGridPitch ?? 0)/20}
                  onChange={event => change("lineGridPitch", Math.round(Number(event.target.value) * 20))} />
              </label>
              {(Object.keys(marginNames) as (keyof PageMargins)[]).map(key => <label key={key}>{marginNames[key][zh ? 0 : 1]} (pt)
                <input type="number" min={0} max={1584} step={0.05} value={margins[key] / 20}
                  onChange={event => change("margins",{...margins,[key]: Math.round(Number(event.target.value) * 20)})} />
              </label>)}
            </div>
            <div className="tt-font-tools">
              {!first && <label><input type="checkbox" checked={draft.lineGridPitch === undefined} onChange={event => change("lineGridPitch",event.target.checked ? undefined : inherited.lineGridPitch ?? 0)} />
                {t("行网格沿用前节", "Inherit line grid")}</label>}
              {!first && <label><input type="checkbox" checked={!draft.margins} onChange={event => change("margins",event.target.checked ? undefined : margins)} />
                {t("边距沿用前节", "Inherit margins")}</label>}
              {(["header","footer","differentFirstPage"] as const).map(key => <label key={key}>
                <input type="checkbox" checked={enabled[key]} onChange={event => change("runningElements",{...enabled,[key]:event.target.checked})}/>
                {key === "header" ? t("页眉","Header") : key === "footer" ? t("页脚","Footer") : t("首页不同","Different first page")}
              </label>)}
              {!first && <label><input type="checkbox" checked={!draft.runningElements}
                onChange={event => change("runningElements",event.target.checked ? undefined : enabled)} />
                {t("开关沿用前节", "Inherit visibility")}</label>}
            </div>
          </details>
          <WordRunningContent title={title} zh={zh} enabled={enabled} content={draft.runningContent ?? {}}
            {...(!first && {inherited: inherited.runningContent ?? {}})}
            onChange={content => change("runningContent", !first && !Object.keys(content).length ? undefined : content)} />
        </>}
        {(error || invalid) && <p role="alert">{error || invalid}</p>}
        <div className="tt-format-actions">
          <button className="tt-btn" type="submit" disabled={!!(error || invalid)}>{t("应用", "Apply")}</button>
        </div>
      </>}
    </form>
  </WordToolDialog>;
}
