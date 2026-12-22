import { WordToolDialog, type WordToolContext } from "./word-tool-dialog.tsx";
import { useState } from "react";
import {
  DEFAULT_MANUSCRIPT_TOC, manuscriptTocEntries, validManuscriptTocSettings,
  type ManuscriptBlockNode, type ManuscriptTocSettings,
} from "@academiccloud/compute-contracts/manuscript-types";
import "./manuscript-toc.css";

type Settings = ManuscriptTocSettings;
type PreviewProps = {
  blocks: readonly ManuscriptBlockNode[];
  zh: boolean;
  settings: Settings;
  jump?: (id: string) => void;
  edit?: (() => void) | undefined;
};

export function tocDescription(settings: Settings, zh: boolean) {
  const {minLevel, maxLevel, pageNumbers, hyperlinks} = settings;
  return [zh ? "目录" : "Table of contents", minLevel === maxLevel ? "H" + minLevel : `H${minLevel}–H${maxLevel}`,
    pageNumbers ? (zh ? "显示页码" : "Page numbers") : (zh ? "无页码" : "No page numbers"),
    hyperlinks ? (zh ? "超链接" : "Links") : (zh ? "无链接" : "No links")].join(" · ");
}

export function ManuscriptToc({blocks, zh, settings, jump, edit}: PreviewProps) {
  const entries = manuscriptTocEntries(blocks, settings);
  const title = zh ? "目录" : "Table of contents";
  return <nav className="ms-toc" aria-label={title} title={tocDescription(settings, zh)}>
    {edit && <button type="button" className="tt-btn ms-toc-edit no-print" onClick={edit}>{zh ? "编辑目录" : "Edit table of contents"}</button>}
    {entries.length ? <ol>{entries.map(entry =>
      <li key={entry.id} style={{paddingInlineStart: (entry.level - settings.minLevel) * 1.5 + "em"}}>
        {jump && settings.hyperlinks
          ? <button type="button" dir="auto" onClick={event => { event.stopPropagation(); jump(entry.id); }}>{entry.text}</button>
          : <span dir="auto">{entry.text}</span>}
      </li>)}</ol> : <small>{zh ? "添加所选级别的标题后，目录会自动更新。" : "Add headings in the selected range to populate this table."}</small>}
  </nav>;
}

type DialogProps = WordToolContext & Pick<PreviewProps, "blocks" | "zh"> & {
  current: Settings | undefined;
  close: () => void;
  apply: (settings: Settings | null) => void;
};

export function TocDialog({writing,blocks, zh, current, close, apply}: DialogProps) {
  const {minLevel, maxLevel, pageNumbers, hyperlinks} = current ?? DEFAULT_MANUSCRIPT_TOC;
  const [settings, setSettings] = useState<Settings>({minLevel, maxLevel, pageNumbers, hyperlinks});
  const t = (cn: string, en: string) => zh ? cn : en;
  const title = current ? t("编辑目录", "Edit table of contents") : t("插入目录", "Insert table of contents");
  return <WordToolDialog writing={writing} zh={zh} title={title} close={close}>
    <form onSubmit={event => { event.preventDefault(); if (validManuscriptTocSettings(settings)) apply(settings); }}>
      <div className="tt-format-grid">
        {(["minLevel", "maxLevel"] as const).map(key => <label key={key}>
          {key === "minLevel" ? t("起始级别", "From level") : t("截止级别", "Through level")}
          <select value={settings[key]} onChange={event => {
            const level = Number(event.target.value) as Settings["minLevel"];
            setSettings({...settings, [key]:level, ...(key === "minLevel" && level > settings.maxLevel ? {maxLevel:level}
              : key === "maxLevel" && level < settings.minLevel ? {minLevel:level} : {})});
          }}>{[1,2,3].map(n => <option key={n} value={n}>H{n}</option>)}</select>
        </label>)}
      </div>
      <div className="tt-font-tools">
        {(["hyperlinks", "pageNumbers"] as const).map(key => <label key={key}>
          <input type="checkbox" checked={settings[key]} onChange={event => setSettings({...settings, [key]:event.target.checked})}/>
          {key === "hyperlinks" ? t("链接到标题", "Link to headings") : t("显示页码", "Show page numbers")}
        </label>)}
      </div>
      {settings.pageNumbers && <p>{t("页码在排版后生成。", "Page numbers are determined during pagination.")}</p>}
      <section className="ms-toc-preview" aria-label={t("目录预览", "Contents preview")}>
        <ManuscriptToc blocks={blocks} settings={settings} zh={zh}/>
      </section>
      <div className="tt-format-actions">
        {current && <button type="button" className="tt-btn" onClick={() => apply(null)}>{t("移除目录","Remove table of contents")}</button>}
        <button type="submit" className="tt-btn">{current ? t("应用","Apply") : title}</button>
      </div>
    </form>
  </WordToolDialog>;
}
