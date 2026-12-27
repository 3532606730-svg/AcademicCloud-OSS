import { useEffect, useId, useRef, useState } from "react";
import type { DownloadAuthorization } from "./api.ts";
import { describeError } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import { drivePreviewKind, type DrivePreviewFile } from "./drive-preview-capabilities.ts";
import { MAX_DOCX_PREVIEW_BYTES, readBoundedPreviewBody, parseDocxPreview, type WordPreviewBlock, type WordPreviewParagraph } from "./drive-docx-preview.ts";
import "./drive-preview.css";

export interface DrivePreviewDialogProps {
  file: DrivePreviewFile;
  authorize: (disposition: "inline" | "attachment") => Promise<DownloadAuthorization>;
  initialPdf?: ReturnType<typeof startPdfPreview>;
  onClose: () => void;
  onDownload: () => void;
  returnFocus?: HTMLElement | null;
}

type PreviewState = { phase: "loading" }
  | { phase: "ready"; url: string }
  | { phase: "word"; blocks: WordPreviewBlock[] }
  | { phase: "unavailable"; reason: "legacy" | "unsupported" | "large" }
  | { phase: "failed"; error: unknown };

// Start the authorized request in the open gesture, before React reconciles the
// file list. Keep its result only for this click. An abandoned render must not
// leave an unhandled rejection or allow reuse on a different file or retry.
export function startPdfPreview(file: DrivePreviewFile, authorize: DrivePreviewDialogProps["authorize"]) {
  if (drivePreviewKind(file) !== "pdf") return null;
  return { file, result: (async (): Promise<PreviewState> => {
    try { return { phase: "ready", url: (await authorize("inline")).url }; }
    catch (error) { return { phase: "failed", error }; }
  })() };
}

function Paragraph({ paragraph }: { paragraph: WordPreviewParagraph }) {
  const runs = paragraph.runs.map((run, index) => {
    let text = <span key={index}>{run.text}</span>;
    if (run.italic) text = <em key={index}>{text}</em>;
    if (run.bold) text = <strong key={index}>{text}</strong>;
    return text;
  });
  return paragraph.heading ? <h3>{runs}</h3> : <p>{runs.length ? runs : <br />}</p>;
}

export function DrivePreviewDialog({ file, authorize, initialPdf, onClose, onDownload, returnFocus }: DrivePreviewDialogProps) {
  const { language, t } = useLanguage();
  const zh = language === "zh-CN";
  const titleId = useId();
  const dialogRef = useModalDialog(onClose, false, returnFocus);
  const authorizeRef = useRef(authorize);
  authorizeRef.current = authorize;
  const kind = drivePreviewKind(file);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PreviewState>({ phase: "loading" });

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    if (kind === "legacy-word" || kind === "unsupported") {
      setState({ phase: "unavailable", reason: kind === "legacy-word" ? "legacy" : "unsupported" });
      return () => { current = false; controller.abort(); };
    }
    setState({ phase: "loading" });
    const timeout = window.setTimeout(() => controller.abort(new Error("preview_unavailable")), 30_000);
    void (async () => {
      try {
        if (kind === "pdf" && initialPdf?.file === file && attempt === 0) {
          const result = await initialPdf.result;
          controller.signal.throwIfAborted();
          if (current) setState(result);
        } else if (kind === "docx") {
          if (file.sizeBytes > MAX_DOCX_PREVIEW_BYTES) {
            if (current) setState({ phase: "unavailable", reason: "large" });
            return;
          }
          const authorization = await authorizeRef.current("attachment");
          controller.signal.throwIfAborted();
          if ((authorization.sizeBytes ?? 0) > MAX_DOCX_PREVIEW_BYTES) {
            if (current) setState({ phase: "unavailable", reason: "large" });
            return;
          }
          const response = await fetch(authorization.url, { method: "GET", credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal });
          const archive = await readBoundedPreviewBody(response, MAX_DOCX_PREVIEW_BYTES, controller.signal);
          const blocks = await parseDocxPreview(archive, controller.signal);
          if (current) setState({ phase: "word", blocks });
        } else {
          const authorization = await authorizeRef.current("inline");
          controller.signal.throwIfAborted();
          if (current) setState({ phase: "ready", url: authorization.url });
        }
      } catch (error) {
        if (current) setState(error instanceof Error && error.message === "preview_too_large"
          ? { phase: "unavailable", reason: "large" } : { phase: "failed", error });
      } finally {
        window.clearTimeout(timeout);
      }
    })();
    return () => { current = false; window.clearTimeout(timeout); controller.abort(); };
  }, [file.id, file.displayName, file.mediaType, file.sizeBytes, file.version, kind, attempt, initialPdf]);

  const unavailable = state.phase === "unavailable" ? state.reason === "legacy"
    ? (zh ? "此 Word 格式请下载后查看。" : "Download this Word format to view it.")
    : state.reason === "large"
      ? (zh ? "文件较大，请下载后查看。" : "This file is too large for preview. Download it to view.")
      : (zh ? "此文件格式请下载后查看。" : "Download this file format to view it.") : "";

  return <dialog ref={dialogRef} className="drive-preview" aria-labelledby={titleId}>
    <header className="drive-preview__header">
      <div><span className="drive-preview__label">{zh ? "文件预览" : "File preview"}</span><h2 id={titleId}>{file.displayName}</h2></div>
      <button className="button button--quiet" type="button" onClick={onClose} aria-label={t("preview.closeAria")}>{t("preview.close")}</button>
    </header>
    <div className="drive-preview__body" aria-busy={state.phase === "loading"}>
      {state.phase === "loading" && <p className="drive-preview__status" role="status">{zh ? "正在载入预览…" : "Loading preview…"}</p>}
      {state.phase === "unavailable" && <p className="drive-preview__status" role="status">{unavailable}</p>}
      {state.phase === "failed" && <div className="drive-preview__status">
        <p role="alert">{describeError(state.error, language)}</p>
        <button className="button button--quiet" type="button" onClick={() => setAttempt(value => value + 1)}>{zh ? "重试预览" : "Retry preview"}</button>
      </div>}
      {state.phase === "ready" && (kind === "image"
        ? <img src={state.url} alt={t("preview.imageAlt", { name: file.displayName })} referrerPolicy="no-referrer" onError={() => setState({ phase: "failed", error: new Error("preview_unavailable") })} />
        : <iframe src={state.url} title={t("preview.frameTitle", { name: file.displayName })} referrerPolicy="no-referrer" onError={() => setState({ phase: "failed", error: new Error("preview_unavailable") })} />)}
      {state.phase === "word" && <article className="drive-preview__word" aria-label={zh ? "Word 文本预览" : "Word text preview"}>
        {state.blocks.map((block, index) => block.kind === "paragraph" ? <Paragraph key={index} paragraph={block} />
          : <div className="drive-preview__table" key={index}><table><tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell.map((paragraph, paragraphIndex) => <Paragraph key={paragraphIndex} paragraph={paragraph} />)}</td>)}</tr>)}</tbody></table></div>)}
      </article>}
    </div>
    <footer className="drive-preview__footer">
      {state.phase === "word" && <span>{zh ? "文本预览；完整排版请下载原文件。" : "Text preview. Download the original for full formatting."}</span>}
      <button className="button" type="button" onClick={onDownload}>{t("menu.download")}</button>
    </footer>
  </dialog>;
}
