import { WordToolDialog, type WordToolContext } from "./word-tool-dialog.tsx";
import { useState } from "react";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Node } from "@tiptap/pm/model";
import {
  defaultAcademicAlignment, paragraphFormatCss, patchParagraphFormat, resolveAcademicStyle, validParagraphFormatPatch,
  type AcademicStyleRole, type ManuscriptPageSettings, type ManuscriptTextAlign,
  type ParagraphFormat, type ParagraphFormatPatch, type ParagraphTab,
} from "@academiccloud/compute-contracts/manuscript-types";
import "./word-paragraph-settings.css";

type Props = WordToolContext & { editor: Editor; zh: boolean; onClose: () => void };
type Target = { node: Node; pos: number; role: AcademicStyleRole; format?: ParagraphFormat; align?: ManuscriptTextAlign };
type Align = ManuscriptTextAlign | null;
const flags = {
  keepNext: ["与下段同页", "Keep with next"], keepLines: ["段中不分页", "Keep lines together"],
  pageBreakBefore: ["段前分页", "Page break before"], widowControl: ["孤行控制", "Widow control"],
} as const;

function readSelection(editor: Editor) {
  const {doc, selection} = editor.state;
  const targets: Target[] = [];
  let skipped = 0;
  function add(node: Node, pos: number, role: AcademicStyleRole) {
    targets.push({ node, pos, role, format: node.attrs.paragraphFormat ?? undefined, align: node.attrs.textAlign ?? undefined });
  }
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.type.name === "paragraph") add(node, pos, node.attrs.styleRole ?? "body");
    else if (node.type.name === "heading") add(node, pos, ("heading" + node.attrs.level) as AcademicStyleRole);
    else if (node.type.name === "blockquote") {
      // Core has one paragraph format per quotation. Apply it to all direct
      // text blocks, including when the cursor is in the middle of a quote.
      node.forEach((child, offset) => {
        if (child.isTextblock) add(child, pos + 1 + offset, "quote");
        else skipped++;
      });
    } else skipped++;
    return false;
  });
  return {doc, targets, skipped};
}

function common<T>(items: Target[], get: (item: Target) => T): T | "mixed" {
  const value = get(items[0]!);
  return items.every(item => {
    const next = get(item);
    return next === value || (Array.isArray(value) && JSON.stringify(value) === JSON.stringify(next));
  }) ? value : "mixed";
}

function previewStyle(target: Target, settings: ManuscriptPageSettings, format: ParagraphFormat | undefined, align: Align) {
  const inherited = resolveAcademicStyle(settings, target.role);
  const indent = target.role.startsWith("heading") || target.role==="quote" || target.node.attrs.manuscriptIndent === false ? 0 : settings.firstLineIndentChars;
  return {
    fontFamily: `"${inherited.latinFontFamily}", "${inherited.fontFamily}", serif`,
    color: inherited.color, fontWeight: inherited.bold ? 700 : 400, fontSize: inherited.fontSizePt + "pt", textIndent: indent + "em",
    lineHeight: inherited.lineSpacing, textAlign: align ?? defaultAcademicAlignment(target.role),
    marginTop: inherited.paragraphSpacing.before / 20 + "pt", marginBottom: inherited.paragraphSpacing.after / 20 + "pt",
    ...paragraphFormatCss(format),
  };
}

export function WordParagraphSettings({writing,editor, zh, onClose}: Props) {
  const t = (cn:string,en:string) => zh ? cn : en;
  const [{doc, targets, skipped}] = useState(() => readSelection(editor));
  const [patch, setPatch] = useState<ParagraphFormatPatch>({});
  const [alignment, setAlignment] = useState<Align>();
  const [reset, setReset] = useState(false);
  const [error, setError] = useState("");
  const title = t("段落设置","Paragraph settings");
  const mixed = t("混合", "Mixed"), inherit = t("继承", "Inherit");
  const valid = validParagraphFormatPatch(patch);
  const dirty = reset || alignment !== undefined || !!Object.keys(patch).length;

  function result(target: Target) {
    const base = reset ? undefined : target.format;
    return valid && Object.keys(patch).length ? patchParagraphFormat(base, patch) : base;
  }
  function field<K extends keyof ParagraphFormat>(key: K) {
    if (key in patch) return patch[key] ?? undefined;
    if (!reset && targets.length) return common(targets, item => item.format?.[key]);
    return undefined;
  }
  function apply() {
    if (!valid || !targets.length || !dirty) return;
    if (editor.state.doc !== doc) {
      setError(t("文稿已更改，请重新选择段落。", "The manuscript changed. Select the paragraphs again."));
      return;
    }
    const tr = closeHistory(editor.state.tr);
    for (const target of targets) {
      const format = result(target);
      if (JSON.stringify(format ?? {}) !== JSON.stringify(target.format ?? {})) {
        tr.setNodeAttribute(target.pos, "paragraphFormat", format && Object.keys(format).length ? format : null);
      }
      if (alignment !== undefined && alignment !== (target.align ?? null)) tr.setNodeAttribute(target.pos, "textAlign", alignment);
    }
    if (tr.docChanged) editor.view.dispatch(tr.setMeta("skipTrailingNode",true));
    onClose();
  }
  function distance(key: "left" | "right" | "before" | "after", label: string) {
    const value = field(key);
    return <div className="tt-paragraph-distance">
      <label>{label}
        <input type="number" min={key === "left" || key === "right" ? -1584 : 0} max={1584} step={0.05}
          value={typeof value === "number" ? value / 20 : ""} placeholder={value === "mixed" ? mixed : inherit}
          onChange={event => setPatch({...patch,[key]: event.target.value === "" ? null : Math.round(event.target.valueAsNumber * 20)})} />
      </label>
      <button type="button" className="tt-btn" disabled={value === undefined} aria-label={t("继承", "Inherit ") + label}
        onClick={() => setPatch({...patch,[key]:null})}>↺</button>
    </div>;
  }
  const alignValue = alignment === undefined && targets.length ? common(targets, item => item.align) : alignment;
  const first = field("firstLine"), chars = field("firstLineChars");
  const unit = chars === "mixed" || first === "mixed" ? "mixed" : chars !== undefined ? "chars" : first !== undefined ? "pt" : "";
  function indent(value: number, asChars: boolean) {
    setPatch(asChars ? {...patch, firstLine:null, firstLineChars:value} : {...patch, firstLine:value, firstLineChars:null});
  }
  const indentNumber = unit === "pt" ? Number(first) / 20 : Number(chars) / 100;
  const [direction,setDirection] = useState<"first"|"hanging">(() => indentNumber < 0 ? "hanging" : "first");
  const rule = field("lineRule"), line = field("line");
  const tabs = field("tabs");
  const stopList = Array.isArray(tabs) ? tabs : [];
  function editStop(index: number, update: Partial<ParagraphTab>) {
    setPatch({...patch, tabs: stopList.map((item,i) => i === index ? {...item, ...update} : item)});
  }
  return <WordToolDialog writing={writing} zh={zh} title={title} close={onClose} className="tt-paragraph">
    <form onSubmit={event => { event.preventDefault(); apply(); }}>
      {!targets.length ? <p role="alert">{t("请选择正文、标题或块引文。", "Select body text, headings or quotations.")}</p> : <>
        <p>{t(`已选 ${targets.length} 段`, targets.length === 1 ? "1 paragraph" : `${targets.length} paragraphs`)}
          {skipped > 0 && t(`，跳过 ${skipped} 处表格、图片等`, ` · ${skipped} tables, figures or breaks skipped`)}
          {t("。未编辑的项目保留原值。", ". Unedited properties are preserved.")}</p>
        <div className="tt-format-grid">
          <label>{t("对齐方式","Alignment")}<select value={alignValue ?? ""} onChange={event => setAlignment((event.target.value || null) as Align)}>
            <option disabled value="mixed">{mixed}</option><option value="">{inherit}</option>
            <option value="left">{t("左对齐","Left")}</option><option value="center">{t("居中","Center")}</option>
            <option value="right">{t("右对齐","Right")}</option><option value="justify">{t("两端对齐","Justify")}</option>
          </select></label>
          {distance("left",t("左缩进（磅）","Left indent (pt)"))}
          {distance("right",t("右缩进（磅）","Right indent (pt)"))}
          <label>{t("特殊缩进","Special indent")}<select value={unit === "" || unit === "mixed" ? unit : direction} onChange={event => {
            const next = event.target.value;
            if (!next) setPatch({...patch, firstLine:null, firstLineChars:null});
            else {
              const asChars = unit === "chars";
              const amount = Number.isFinite(indentNumber) ? Math.abs(indentNumber) : 0;
              setDirection(next === "first" ? "first" : "hanging");
              indent((next === "first" ? 1 : -1) * Math.round(amount * (asChars ? 100 : 20)), asChars);
            }
          }}>
            <option disabled value="mixed">{mixed}</option><option value="">{inherit}</option>
            <option value="first">{t("首行缩进","First line")}</option><option value="hanging">{t("悬挂缩进","Hanging")}</option>
          </select></label>
          {(unit === "pt" || unit === "chars") && <>
            <label>{t("缩进量","Indent by")}
              <input type="number" min={0} max={unit === "pt" ? 1584 : 100}
                step={unit === "pt" ? 0.05 : 0.01} value={Number.isFinite(indentNumber) ? Math.abs(indentNumber) : ""}
                onChange={event => indent((direction === "first" ? 1 : -1) * Math.round(Math.max(0,event.target.valueAsNumber) * (unit === "pt" ? 20 : 100)), unit === "chars")} />
            </label>
            <label>{t("单位","Indent unit")}<select value={unit} onChange={event => {
              const asChars = event.target.value === "chars";
              indent(Math.round(indentNumber * (asChars ? 100 : 20)), asChars);
            }}>
              <option value="pt">{t("磅","Points")}</option><option value="chars">{t("字符","Characters")}</option>
            </select></label>
          </>}
        </div>
        <div className="tt-format-grid">
          {distance("before",t("段前（磅）","Before (pt)"))}
          {distance("after",t("段后（磅）","After (pt)"))}
          <label>{t("行距","Line spacing")}<select value={rule ?? ""} onChange={event => {
            const next = event.target.value as ParagraphFormat["lineRule"];
            setPatch({...patch,lineRule:next || null,line:next ? 240 : null});
          }}>
            <option disabled value="mixed">{mixed}</option><option value="">{inherit}</option>
            <option value="auto">{t("倍数","Multiple")}</option><option value="exact">{t("固定值（磅）","Exactly (pt)")}</option>
            <option value="atLeast">{t("最小值（磅）","At least (pt)")}</option>
          </select></label>
          {rule && rule !== "mixed" && <label>{t("行距值","Line value")}
            <input type="number" min={1/(rule === "auto" ? 240 : 20)} max={rule === "auto" ? 10 : 1584} step="any"
              value={typeof line === "number" && Number.isFinite(line) ? line / (rule === "auto" ? 240 : 20) : ""} placeholder={line === "mixed" ? mixed : ""}
              onChange={event => setPatch({...patch,lineRule:rule,line:Math.round(event.target.valueAsNumber * (rule === "auto" ? 240 : 20))})} />
          </label>}
        </div>
        <details className="tt-academic">
          <summary>{t("换行和分页","Line and page breaks")}</summary>
          <div className="tt-format-grid">{(Object.keys(flags) as (keyof typeof flags)[]).map(key =>
            <label key={key}>{flags[key][zh ? 0 : 1]}<select value={String(field(key) ?? "")}
              onChange={event => setPatch({...patch,[key]:event.target.value === "" ? null : event.target.value === "true"})}>
              <option disabled value="mixed">{mixed}</option><option value="">{inherit}</option>
              <option value="true">{t("是","On")}</option><option value="false">{t("否","Off")}</option>
            </select></label>)}</div>
        </details>
        <details className="tt-academic">
          <summary>{t("制表位","Tab stops")} · {tabs === "mixed" ? mixed : tabs ? tabs.length : inherit}</summary>
          <p>{t("按位置递增。修改后整组替换，前导符和对齐以 Word 输出为准。",
            "Use increasing positions. Edits replace the set. Check leaders and alignment in Word.")}</p>
          {stopList.map((tab,index) => <div className="tt-tab-row" key={index}>
            <label>{t("位置（磅）","Position (pt)")}<input type="number" min={0} max={1584} step={0.05} value={tab.pos / 20}
              onChange={event => editStop(index,{pos:Math.round(Number(event.target.value)*20)})} /></label>
            <label>{t("制表对齐","Tab alignment")}<select value={tab.align}
              onChange={event => editStop(index,{align:event.target.value as ParagraphTab["align"]})}>
              <option value="left">{t("左","Left")}</option><option value="center">{t("居中","Center")}</option>
              <option value="right">{t("右","Right")}</option><option value="decimal">{t("小数点","Decimal")}</option>
              <option value="clear">{t("清除此处","Clear")}</option>
            </select></label>
            <label>{t("前导符","Leader")}<select value={tab.leader ?? "none"}
              onChange={event => editStop(index,{leader:event.target.value as NonNullable<ParagraphTab["leader"]>})}>
              <option value="none">{t("无","None")}</option><option value="dot">····</option>
              <option value="hyphen">----</option><option value="underscore">____</option>
            </select></label>
            <button type="button" className="tt-btn" aria-label={t("移除制表位 ","Remove stop ") + (index+1)}
              onClick={() => setPatch({...patch,tabs:stopList.filter((_,i) => i !== index)})}>×</button>
          </div>)}
          <div className="tt-font-tools">
            <button type="button" className="tt-btn" disabled={stopList.length >= 64 || stopList.at(-1)?.pos === 31680}
              onClick={() => setPatch({...patch,tabs:[...stopList,{pos:Math.min(31680,(stopList.at(-1)?.pos ?? 0) + 720),align:"left"}]})}>
              {t("添加制表位","Add tab stop")}</button>
            <button type="button" className="tt-btn" onClick={() => setPatch({...patch,tabs:null})}>{t("继承制表位","Inherit tab stops")}</button>
          </div>
        </details>
        {valid && <section aria-label={t("段落预览","Paragraph preview")} className="tt-paragraph-preview">
          {targets.slice(0,3).map(target => <div key={target.pos} style={previewStyle(target,doc.attrs.pageSettings,
            result(target), alignment === undefined ? target.align ?? null : alignment)}>
            {Array.from(target.node.textContent).slice(0,120).join("") || t("段落预览文字。","Sample paragraph.")}
          </div>)}
        </section>}
        {(!valid || error) && <p role="alert">{error || t("请检查缩进、行距或制表位顺序。","Check indentation, spacing and tab stop order.")}</p>}
        <div className="tt-format-actions">
          <button type="button" className="tt-btn" onClick={() => {setReset(true);setPatch({});setAlignment(null);}}>
            {t("恢复段落继承","Restore inheritance")}</button>
          <button type="submit" className="tt-btn" disabled={!dirty || !valid || !!error}>{t("应用","Apply")}</button>
        </div>
      </>}
    </form>
  </WordToolDialog>;
}
