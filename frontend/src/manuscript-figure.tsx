import { WordToolDialog, type WordToolContext } from "./word-tool-dialog.tsx";
import { useMemo, useState } from "react";
import {
  MAX_MANUSCRIPT_BYTES, manuscriptFigureSize, resizeManuscriptFigure, validManuscriptFigure,
  type ManuscriptDocumentV1, type ManuscriptFigure,
} from "@academiccloud/compute-contracts/manuscript-types";
import { pageGeometry } from "@academiccloud/compute-contracts/manuscript-page-layout";
import "./manuscript-figure.css";

export function FigurePreview({figure: candidate, edit, zh}: {figure: unknown; edit?: (() => void) | undefined; zh: boolean}) {
  const figure = useMemo(() => validManuscriptFigure(candidate) ? candidate : null, [candidate]);
  if (!figure) return <span>{zh ? "图片无效" : "Invalid image"}</span>;
  return <figure className="ms-figure" style={{textAlign:figure.align}}>
    <img src={figure.src} alt={figure.alt} draggable={false}
      style={{width:figure.widthTwips / 20 + "pt", aspectRatio:figure.widthTwips + "/" + figure.heightTwips}} />
    {figure.caption && <figcaption dir="auto">{figure.caption}</figcaption>}
    {edit && <button type="button" className="tt-btn no-print" onClick={edit}>{zh ? "编辑图片" : "Edit picture"}</button>}
  </figure>;
}

function initialFigure(src: string, doc: ManuscriptDocumentV1): ManuscriptFigure | undefined {
  const size = manuscriptFigureSize(src);
  if (!size) return;
  const {sheet,margins} = pageGeometry(doc.pageSettings);
  const {count, space} = doc.pageSettings.columns ?? {count:1, space:0};
  const width = (sheet.width - margins.left - margins.right - margins.gutter - (count - 1) * space) / count;
  const scale = Math.min(15, width / size.width, (sheet.height - margins.top - margins.bottom) / size.height);
  return {type:"figure", id:"blk_" + crypto.randomUUID().slice(0,12), src, caption:"", alt:"", align:"center",
    widthTwips:Math.max(1, Math.round(size.width * scale)), heightTwips:Math.max(1, Math.round(size.height * scale))};
}

const mm = (twips:number) => String(Math.round(twips * 25.4 / 1440 * 100) / 100);

export function FigureDialog({writing,doc, current, zh, close, apply}: WordToolContext & {
  doc: ManuscriptDocumentV1;
  current: ManuscriptFigure | undefined;
  zh: boolean;
  close: () => void;
  apply: (figure: ManuscriptFigure | null) => void;
}) {
  const [draft, setDraft] = useState(current);
  const [width, setWidth] = useState(current ? mm(current.widthTwips) : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const t = (cn:string,en:string) => zh ? cn : en;
  const title = current ? t("编辑图片","Edit picture") : t("插入图片","Insert picture");
  const tooLarge = t("嵌入图片后整篇文稿超过 8 MiB。请压缩图片后重试。", "The embedded manuscript exceeds 8 MiB. Compress the picture and try again.");
  const invalid = t("请选择有效的本机 PNG 或 JPEG 图片。", "Choose a valid local PNG or JPEG file.");

  function choose(file: File) {
    setError("");
    setDraft(undefined);
    if (4 * Math.ceil(file.size / 3) > MAX_MANUSCRIPT_BYTES) return setError(tooLarge);
    if (!["image/png","image/jpeg"].includes(file.type)) return setError(invalid);
    const reader = new FileReader();
    setBusy(true);
    reader.onloadend = async () => {
      const figure = typeof reader.result === "string" && initialFigure(reader.result, doc);
      try {
        if (!figure || !validManuscriptFigure(figure)) return setError(invalid);
        // Decode the raster locally before committing it, including files with damaged pixel data.
        const bitmap = new Image();
        bitmap.src = figure.src;
        await bitmap.decode?.();
      } catch {
        return setError(invalid);
      } finally {
        setBusy(false);
      }
      setWidth(mm(figure.widthTwips));
      setDraft(figure);
    };
    reader.readAsDataURL(file);
  }

  function submit() {
    if (!draft) return;
    let next = draft;
    try {
      if (width !== mm(draft.widthTwips)) next = resizeManuscriptFigure(draft, Math.round(Number(width) * 1440 / 25.4));
      if (!validManuscriptFigure(next)) return setError(t("请检查题注、替代文字和图片格式。", "Check the caption, alternative text and image format."));
    } catch {
      return setError(t("请检查图片宽度和等比高度。", "Check the width and proportional height."));
    }
    const blocks = current ? doc.blocks.map(b => b.id === current.id ? next : b) : [...doc.blocks, next];
    if (new TextEncoder().encode(JSON.stringify({...doc, blocks})).length > MAX_MANUSCRIPT_BYTES) return setError(tooLarge);
    apply(next);
  }

  return <WordToolDialog writing={writing} zh={zh} title={title} close={close} className="ms-figure-dialog">
    <form onSubmit={event => { event.preventDefault(); submit(); }}>
      {!current && <label>{t("本机图片","Local picture")} (PNG / JPEG)
        <input type="file" accept="image/png,image/jpeg" disabled={busy} onChange={event => {
          const file = event.target.files?.[0];
          if (file) choose(file);
        }}/>
      </label>}
      {draft && <>
        <section className="ms-figure-preview"><FigurePreview figure={draft} zh={zh}/></section>
        <label>{t("题注","Caption")}<input maxLength={1000} value={draft.caption} onChange={e => setDraft({...draft, caption:e.target.value})}/></label>
        <label>{t("替代文字","Alternative text")}<input maxLength={500} value={draft.alt} onChange={e => setDraft({...draft, alt:e.target.value})}/></label>
        <div className="tt-format-grid">
          <label>{t("等比宽度 (mm)","Width (mm, proportional)")}
            <input type="number" required min="0.01" max="558.8" step="any" value={width} onChange={e => setWidth(e.target.value)}/>
          </label>
          <label>{t("对齐","Alignment")}
            <select value={draft.align} onChange={e => setDraft({...draft, align:e.target.value as ManuscriptFigure["align"]})}>
              <option value="left">{t("左对齐","Left")}</option><option value="center">{t("居中","Center")}</option><option value="right">{t("右对齐","Right")}</option>
            </select>
          </label>
        </div>
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="tt-format-actions">
        {current && <button type="button" className="tt-btn" onClick={() => apply(null)}>{t("删除图片","Remove picture")}</button>}
        <button className="tt-btn" type="submit" disabled={!draft || busy}>{current ? t("应用","Apply") : title}</button>
      </div>
    </form>
  </WordToolDialog>;
}
