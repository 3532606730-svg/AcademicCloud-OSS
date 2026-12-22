import { useEffect, useRef, useState, type ReactNode } from "react";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";

const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
class ImportInputError extends Error {}

export function BibliographyImportForm({ api, projectId, zh, onImported, files, onFilesChange, projectPicker, onBusy }: {
  api: V1WorkstationApi; projectId: string; zh: boolean;
  onImported?: ((projectId: string) => Promise<void>) | undefined;
  files?: readonly File[];
  onFilesChange?: (files: File[]) => void;
  projectPicker?: ReactNode;
  onBusy?: (busy: boolean) => void;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [input, setInput] = useState("");
  const [ownFiles, setOwnFiles] = useState<File[]>([]);
  const [notice, setNotice] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const submitting = useRef(false);
  const stopRequested = useRef(false);
  const cursors = useRef(new Map<File | null, number>());
  const currentProject = useRef(projectId);
  currentProject.current = projectId;
  const pending = files ?? ownFiles;
  const changeFiles = onFilesChange ?? setOwnFiles;
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { cursors.current.clear(); }, [projectId]);
  useEffect(() => {
    for (const file of cursors.current.keys()) {
      if (file && !pending.includes(file)) cursors.current.delete(file);
    }
  }, [pending]);

  async function submit() {
    if (!projectId || submitting.current) return;
    submitting.current = true;
    stopRequested.current = false;
    setBusy(true); onBusy?.(true); setErrors([]); setNotice("");
    const failed: string[] = [];
    const completed = new Set<File | null>();
    let imported = 0, duplicates = 0, skipped = 0;
    const summary = () => t(`新增 ${imported} 条，重复 ${duplicates} 条，跳过无效条目 ${skipped} 条。`,
      `Added ${imported} · Duplicates ${duplicates} · Skipped ${skipped}`);
    const current = () => active.current && currentProject.current === projectId;
    const entries = [...(input.trim() ? [null] : []), ...pending];
    for (const file of entries) {
      if (!current() || stopRequested.current) break;
      const label = file?.name ?? t("粘贴内容", "Pasted reference");
      try {
        if (file && (!file.size || file.size > MAX_IMPORT_BYTES)) throw new ImportInputError(t("请选择 8 MiB 以内的非空书目文件。", "Choose a non-empty bibliography file of up to 8 MiB."));
        const raw = file ? (await file.text()).trim() : input.trim();
        if (!current() || stopRequested.current) break;
        const structured = /^[{[@]/u.test(raw) || /^TY\s*-\s*/mu.test(raw);
        const identifier = !structured && raw && !raw.includes("\n");
        if (raw.length > MAX_IMPORT_BYTES || new Blob([JSON.stringify(identifier ? { projectId, identifier: raw } : { projectId, rawText: raw, offset: raw.length })]).size > MAX_IMPORT_BYTES) {
          throw new ImportInputError(t("书目超过单次 8 MiB 的传输上限，请拆分输入。", "This bibliography exceeds the 8 MiB request limit. Split the input into smaller files."));
        }
        let offset = cursors.current.get(file) ?? 0;
        let valid = 0;
        while (current() && !stopRequested.current) {
          const result = await api.importBibliography(identifier ? { projectId, identifier: raw } : { projectId, rawText: raw, offset });
          if (!current()) break;
          imported += result.importedCount;
          if (result.duplicateCount === undefined || result.skippedCount === undefined || result.nextOffset === undefined) {
            throw new ImportInputError(t("此版本未返回分批导入回执。请更新工作站后重试，已保存的书目会自动去重。", "Update the workstation to continue this import. A retry checks previously saved references."));
          }
          duplicates += result.duplicateCount;
          skipped += result.skippedCount;
          valid += result.parsedCount;
          setNotice(summary());
          if (result.nextOffset == null) {
            if (!valid && !cursors.current.has(file)) throw new ImportInputError(t("没有查到可导入的题录。", "No reference could be resolved."));
            cursors.current.delete(file);
            completed.add(file);
            break;
          }
          if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset || result.nextOffset > raw.length) throw new Error("Invalid import cursor");
          offset = result.nextOffset;
          cursors.current.set(file, offset);
        }
      } catch (error) {
        failed.push(label + " · " + (error instanceof ImportInputError ? error.message : t("未确认导入，输入已保留。", "Import unconfirmed. Input retained.")));
      }
    }
    if (current()) {
      changeFiles(pending.filter(file => !completed.has(file)));
      if (completed.has(null)) setInput("");
      setErrors(failed);
      const stopped = stopRequested.current && completed.size !== entries.length;
      setNotice(summary() + (stopped ? t(" 已暂停，可继续导入。", " · Paused. Resume to continue.") : ""));
      if (imported && onImported) await onImported(projectId).catch(() => { if (active.current) setErrors(value => [...value, t("书目已保存，重新打开课题可刷新清单。", "References saved. Reopen the project to refresh its list.")]); });
    }
    submitting.current = false;
    if (active.current) { setBusy(false); onBusy?.(false); }
  }
  return <div className="bibliography-import-form">
    {!files && <label>{t("打开采集文件或书目文件", "Open a capture or bibliography file")}
      <input type="file" multiple accept=".json,.bib,.ris" disabled={busy} onChange={e => {
        setOwnFiles([...pending, ...Array.from(e.currentTarget.files ?? [])]); e.currentTarget.value = ""; setNotice("");
      }}/>
    </label>}
    <label>{t("待导入书目", "Bibliography to import")}
      <textarea rows={3} disabled={busy} value={input} onChange={e => { cursors.current.delete(null); setInput(e.target.value); setNotice(""); }}
        placeholder={t("粘贴 DOI、ISBN、HTTPS 网址或 BibTeX、RIS、CSL-JSON、Zotero 书目", "Paste a DOI, ISBN, HTTPS URL, BibTeX, RIS, CSL-JSON or Zotero reference")}/>
    </label>
    {!files && pending.length > 0 && <ul>{pending.map((file, i) => <li key={i}>{file.name} <button type="button" disabled={busy}
      aria-label={t("移除 ", "Remove ") + file.name} onClick={() => changeFiles(pending.filter((_, index) => i !== index))}>{t("移除", "Remove")}</button></li>)}</ul>}
    {(!!input.trim() || pending.length > 0 || !projectPicker) && <>{projectPicker}
      <button type="button" className="button" onClick={() => void submit()} disabled={busy || !projectId || (!input.trim() && !pending.length)}>
        {busy ? t("正在导入…", "Importing…") : t("解析并导入项目", "Parse & Import")}
      </button>
      {busy && <button type="button" onClick={() => { stopRequested.current = true; }}>{t("本批结束后暂停", "Pause after this batch")}</button>}</>}
    {notice && <p role="status">{notice}</p>}
    {errors.length > 0 && <ul role="alert">{errors.map((error, i) => <li key={i}>{error}</li>)}</ul>}
  </div>;
}
