import type { RecycledAttachment } from "../../backend/src/contracts/errors.ts";
import { useLanguage } from "./i18n-react.tsx";

export function RecycledAttachmentNotice({ link, busy, onDetach }: {
  link: RecycledAttachment;
  busy: boolean;
  onDetach: (link: RecycledAttachment) => void;
}) {
  const { t, language } = useLanguage();
  const zh = language === "zh-CN";
  const message = zh
    ? `“${link.fileName}”仍关联学术记录“${link.recordLabel}”，无法永久删除。`
    : `“${link.fileName}” is still linked to the research record “${link.recordLabel}” and cannot be permanently deleted.`;
  const confirm = zh
    ? `解除“${link.fileName}”与“${link.recordLabel}”的关联？记录将保留，但不能再通过此关联打开原件。文件仍在回收站中。`
    : `Detach “${link.fileName}” from “${link.recordLabel}”? The record will remain, but this link will no longer open the original. The file stays in the recycle bin.`;
  return <span style={{ overflowWrap: "anywhere" }}>{message} {link.canDetach
    ? <button type="button" className="button button--small" disabled={busy}
        onClick={() => { if (window.confirm(confirm)) onDetach(link); }}>{t("records.detach")}</button>
    : zh ? "此附件有多个版本，请先恢复并核对。" : "Restore and review the other versions of this attachment first."}</span>;
}
