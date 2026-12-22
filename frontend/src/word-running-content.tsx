import { useState } from "react";
import {
  formatRunningNumber, isRunningContent, sectionRunningContent, resolveRunningLine,
  type RunningContent, type RunningElements, type RunningLine, type RunningLineKey, type RunningLineFormat,
} from "@academiccloud/compute-contracts/manuscript-page-layout";

type Props = {
  title: string;
  zh: boolean;
  enabled: RunningElements;
  content: RunningContent;
  inherited?: RunningContent;
  onChange: (next: RunningContent) => void;
};
const positions: Record<RunningLineKey, [string, string]> = {
  header: ["标准页眉", "Standard header"], footer: ["标准页脚", "Standard footer"],
  firstHeader: ["首页页眉", "First-page header"], firstFooter: ["首页页脚", "First-page footer"],
  evenHeader: ["偶数页眉", "Even-page header"], evenFooter: ["偶数页脚", "Even-page footer"],
};
const formats = { decimal: "1, 2, 3", lowerRoman: "i, ii, iii", upperRoman: "I, II, III", lowerLetter: "a, b, c", upperLetter: "A, B, C" };

export function WordRunningContent({ title, zh, enabled, content, inherited, onChange }: Props) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [position, setPosition] = useState<RunningLineKey>("header");
  const first = position.startsWith("first");
  const even = position.startsWith("even");
  const header = position === "header" || position.endsWith("Header");
  const active = (header ? enabled.header : enabled.footer) && (!first || enabled.differentFirstPage);
  const line = content[position];
  const mode = !line ? "auto" : line.parts.length ? "custom" : "blank";
  const align = line?.align ?? (header ? "right" : "center");
  const parts = line?.parts ?? [];
  const effective = sectionRunningContent(inherited, content);
  const format = effective[position]?.format ?? {};
  const valid = isRunningContent(effective);

  function setLine(value?: RunningLine) {
    const next = { ...content };
    if (value) next[position] = value;
    else delete next[position];
    onChange(next);
  }
  function setParts(next: RunningLine["parts"]) {
    setLine({ ...line, align, parts: next });
  }
  function setFormat<K extends keyof RunningLineFormat>(key: K, value: RunningLineFormat[K]) {
    const next = { ...format };
    if (value === undefined) delete next[key];
    else next[key] = value;
    setLine({ align, parts, format: next });
  }
  function swap(index: number) {
    const next = [...parts];
    next.splice(index, 2, parts[index + 1]!, parts[index]!);
    setParts(next);
  }

  // A fixed twelve-page example keeps the preview independent of pagination.
  // The first sheet has priority and even pages follow the printed number.
  const start = effective.start ?? 1;
  const evenNumber = start + (start % 2 ? 1 : 2);
  const number = first ? start : even ? evenNumber : start + (start % 2 ? 2 : 1);
  function sample(key: RunningLineKey) {
    const value = resolveRunningLine(effective, key, title);
    const { fontSizePt, color, bottomBorder } = value.format ?? {};
    return <div style={{
      textAlign: value.align, color,
      fontSize: fontSizePt && fontSizePt + "pt",
      borderBottom: bottomBorder && bottomBorder.widthEighths / 8 + "pt solid " + bottomBorder.color,
      paddingBottom: bottomBorder && bottomBorder.spacePt + "pt",
    }}>{value.parts.map(part =>
      typeof part === "string" ? part : part.field === "page" ? formatRunningNumber(number, effective.numberFormat) : "12").join("")}</div>;
  }
  return <details className="tt-academic tt-running">
    <summary>{t("页眉、页脚与页码", "Headers, footers and page numbers")}</summary>
    <div className="tt-format-grid">
      <label>{t("起始页码", "Start at")}
        <input type="number" min={0} max={32767} step={1} placeholder={inherited ? t("接续前节", "Continue") : "1"} value={content.start ?? ""}
          onChange={event => {
            const next = { ...content };
            if (event.target.value === "") delete next.start;
            else next.start = event.target.valueAsNumber;
            onChange(next);
          }} />
      </label>
      <label>{t("页码格式", "Number format")}
        <select value={content.numberFormat ?? ""} onChange={event => {
          const next = { ...content };
          if (!event.target.value) delete next.numberFormat;
          else next.numberFormat = event.target.value as NonNullable<RunningContent["numberFormat"]>;
          onChange(next);
        }}>
          <option value="">{inherited ? t("沿用前节", "Inherit") : t("自动", "Automatic")}</option>
          {Object.entries(formats).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
      </label>
    </div>
    <div className="tt-format-grid">
      <label>{t("位置", "Position")}
        <select value={position} onChange={event => setPosition(event.target.value as RunningLineKey)}>
          {Object.entries(positions).map(([key, labels]) => <option key={key} value={key}>{labels[zh ? 0 : 1]}</option>)}
        </select>
      </label>
      <label>{t("行内容", "Line mode")}
        <select value={mode} onChange={event => {
          if (event.target.value === "auto") setLine();
          else setParts(event.target.value === "blank" ? [] : [""]);
        }}>
          <option value="auto">{inherited ? t("沿用前节", "Inherit") : even ? t("沿用标准", "Use standard") : t("自动", "Automatic")}</option>
          <option value="custom">{t("自定义", "Custom")}</option>
          <option value="blank">{t("空行", "Blank")}</option>
        </select>
      </label>
      {mode === "custom" && <label>{t("对齐方式", "Alignment")}
        <select value={align} onChange={event => setLine({ ...line, align: event.target.value as RunningLine["align"], parts })}>
          <option value="left">{t("左对齐", "Left")}</option>
          <option value="center">{t("居中", "Center")}</option>
          <option value="right">{t("右对齐", "Right")}</option>
        </select>
      </label>}
    </div>
    {mode === "custom" && <>
      <div className="tt-running-parts">
        {parts.map((part, index) => <div className="tt-running-part" key={index}>
          {typeof part === "string" ? <input type="text" dir="auto" aria-label={t("文字 ", "Text ") + (index + 1)}
            placeholder={t("输入文字", "Enter text")} value={part} maxLength={512}
            onChange={event => setParts(parts.map((value, i) => i === index ? event.target.value : value))} /> :
            <span>{part.field === "page" ? t("页码", "Page number") : t("总页数", "Page count")}</span>}
          <button type="button" className="tt-btn" disabled={index === 0} aria-label={t("上移第 ", "Move up part ") + (index + 1)}
            onClick={() => swap(index - 1)}>↑</button>
          <button type="button" className="tt-btn" aria-label={t("删除第 ", "Remove part ") + (index + 1)}
            onClick={() => setParts(parts.filter((_, i) => i !== index))}>×</button>
        </div>)}
      </div>
      <div className="tt-font-tools">
        <button type="button" className="tt-btn" disabled={parts.length >= 32} onClick={() => setParts([...parts, ""])}>{t("添加文字", "Add text")}</button>
        <button type="button" className="tt-btn" disabled={parts.length >= 32} onClick={() => setParts([...parts, { field: "page" }])}>{t("添加页码", "Add page number")}</button>
        <button type="button" className="tt-btn" disabled={parts.length >= 32} onClick={() => setParts([...parts, { field: "pages" }])}>{t("添加总页数", "Add page count")}</button>
      </div>
    </>}
    {line && <details>
      <summary>{t("行格式", "Line formatting")}</summary>
      <div className="tt-format-grid">
        <label>{t("行字号（磅）", "Line size (pt)")}
          <input type="number" min={4} max={72} step={0.5} placeholder={t("自动", "Automatic")}
            value={format.fontSizePt ?? ""} onChange={event => setFormat("fontSizePt",
              event.target.value === "" ? undefined : event.target.valueAsNumber)} />
        </label>
        <div className="tt-font-tools">
          <label>{t("本行文字颜色", "Line text color")}
            <input type="color" value={format.color ?? "#000000"} onChange={event => setFormat("color", event.target.value.toUpperCase())} />
          </label>
          <button type="button" className="tt-btn" disabled={!format.color} onClick={() => setFormat("color", undefined)}>
            {t("自动颜色", "Automatic color")}
          </button>
        </div>
        <div className="tt-font-tools">
          <label><input type="checkbox" checked={!!format.bottomBorder} onChange={event => setFormat("bottomBorder",
            event.target.checked ? { widthEighths: 4, spacePt: 4, color: "#CCCCCC" } : undefined)} />
            {t("底线", "Bottom border")}
          </label>
        </div>
      </div>
    </details>}
    {!valid ? <div role="alert">{t("请检查起始页码及各行内容及格式。字号为 4–72 磅，步长 0.5 磅。每行最多 32 段、512 字符，不能包含控制字符。",
      "Check the starting number and line contents and formatting. Use 4–72 pt in half-point increments. Up to 32 parts and 512 characters per line, without control characters.")}</div> :
      <section aria-label={t("页眉页脚预览", "Header and footer preview")}>
        <p>{first ? t("首页", "First page") : even ? t("偶数页", "Even page") : t("标准页", "Standard page")} · {t("以 12 页为例", "12-page example")}</p>
        <div className="tt-running-sheet">
          {enabled.header && sample(first && enabled.differentFirstPage ? "firstHeader" : even || number % 2 === 0 ? "evenHeader" : "header")}
          <hr />
          {enabled.footer && sample(first && enabled.differentFirstPage ? "firstFooter" : even || number % 2 === 0 ? "evenFooter" : "footer")}
        </div>
        {!active && <p>{t("此位置未启用。内容将保留，启用后显示。", "This position is disabled. Its content is retained until enabled.")}</p>}
      </section>}
    <button type="button" className="tt-btn" onClick={() => onChange({})}>{inherited ? t("页眉页脚与页码沿用前节", "Inherit headers, footers and numbering") : t("恢复自动页眉页脚与页码", "Reset headers, footers and numbering")}</button>
  </details>;
}
