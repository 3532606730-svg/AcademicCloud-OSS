import { useEffect, useRef, useState } from "react";

import { desktopHost } from "./desktop-host.ts";
import type { DesktopRetentionApi, DesktopRetentionRequest } from "./local-ocr-api.ts";
import { useLanguage } from "./i18n-react.tsx";

type Page = { physicalPage: number; language: string; engineVersion: string };
type Source = { resourceId: string; sourceId: string };
/** Core takes a backup in parts of this size. */
const PAGES_PER_REQUEST = 32;
const STATES: Record<DesktopRetentionRequest["state"], [string, string]> = {
  pending: ["旧申请，待本人确认", "Earlier request, awaiting your confirmation"],
  approved: ["待备份", "Ready for backup"],
  rejected: ["已拒绝", "Rejected"],
  withdrawn: ["已撤回", "Withdrawn"],
  expired: ["已过期", "Expired"],
  stored: ["已私有留存", "Saved privately"],
};
const sameEngine = (left: Page, right: Page) => left.language === right.language && left.engineVersion === right.engineVersion;

export function DesktopOcrRetentionPanel({ api, entry }: {
  api: DesktopRetentionApi; entry: Source & { key: string; title: string };
}) {
  const { language } = useLanguage(), zh = language === "zh-CN";
  const compute = desktopHost()?.compute;
  const [available, setAvailable] = useState<Page[] | null>(null);
  const [selection, setSelection] = useState<Page[]>([]);
  const [requests, setRequests] = useState<DesktopRetentionRequest[]>([]);
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [label, setLabel] = useState("");
  const [action, setAction] = useState<string | null>(null);
  const [readVersion, setReadVersion] = useState(0);
  const idempotency = useRef(new Map<string, string>());
  const read = useRef<AbortController | null>(null);
  const source = { resourceId: entry.resourceId, sourceId: entry.sourceId };

  useEffect(() => {
    let live = true;
    void compute?.retentionPages?.(entry.key).then(pages => { if (live) setAvailable(pages ?? []); })
      .catch(() => { if (live) setAvailable([]); });
    return () => { live = false; };
  }, [compute, entry.key]);
  useEffect(() => {
    const controller = new AbortController();
    read.current = controller;
    setLoading(true); setError("");
    void api.requests({ resourceId: entry.resourceId, sourceId: entry.sourceId }, undefined, controller.signal).then(page => {
      if (!controller.signal.aborted) { setRequests(page.items); setNextAfter(page.nextAfter); }
    }).catch(() => {
      if (!controller.signal.aborted) setError(zh ? "无法读取备份记录。请检查连接后刷新。" : "Could not read backups. Check your connection and refresh.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { read.current?.abort(); };
  }, [api, entry.resourceId, entry.sourceId, readVersion, zh]);

  function toggle(page: Page) {
    setSelection(selected => selected.some(item => item.physicalPage === page.physicalPage)
      ? selected.filter(item => item.physicalPage !== page.physicalPage)
      : [...selected, page]);
  }

  async function submit() {
    const first = selection[0];
    if (!first || action || loading) return;
    const all = [...selection].sort((a, b) => a.physicalPage - b.physicalPage);
    setAction("submit"); setError(""); setLabel("");
    try {
      for (let start = 0; start < all.length; start += PAGES_PER_REQUEST) {
        const pages = all.slice(start, start + PAGES_PER_REQUEST), key = pages.map(page => page.physicalPage).join(",");
        const clientRequestId = idempotency.current.get(key) ?? crypto.randomUUID();
        idempotency.current.set(key, clientRequestId);
        const request = await api.submit({ ...source, clientRequestId, engineVersion: first.engineVersion, language: first.language,
          physicalPages: pages.map(page => page.physicalPage), consent: true });
        if (request.resourceId !== source.resourceId || request.sourceId !== source.sourceId ||
            request.physicalPages.length !== pages.length || !pages.every(page => request.physicalPages.includes(page.physicalPage))) throw new Error("source_changed");
        if (request.state !== "stored") {
          if (request.state !== "approved") throw new Error("backup_unavailable");
          const saved = await compute?.retainOcr?.(entry.key, request.id);
          if (!saved?.ok) throw new Error("backup_unconfirmed");
        }
        idempotency.current.delete(key);
        // Saved pages leave the selection, so a retry goes on with the rest.
        setSelection(selected => selected.filter(page => !pages.includes(page)));
        if (all.length > PAGES_PER_REQUEST) setLabel(zh ? `已备份 ${start + pages.length} / ${all.length} 页…` : `${start + pages.length} of ${all.length} pages backed up…`);
      }
      setLabel(zh ? "已备份，仅本人可读。" : "Backed up for your private use.");
      setReadVersion(version => version + 1);
    } catch { setError(zh ? "备份结果待确认。请刷新记录或重试。" : "Submission could not be confirmed. Refresh or retry this request."); }
    finally { setAction(null); }
  }

  async function change(request: DesktopRetentionRequest, upload: boolean) {
    if (action || loading) return;
    setAction(request.id); setError(""); setLabel("");
    try {
      if (upload) {
        const plan = request.state === "pending" ? await api.confirm(request.id) : request;
        if (plan.id !== request.id || plan.resourceId !== source.resourceId || plan.sourceId !== source.sourceId || plan.state !== "approved") throw new Error("source_changed");
        const result = await compute?.retainOcr?.(entry.key, plan.id);
        if (!result?.ok) {
          const missing = result && result.code === "local_pages_missing";
          setError(missing ? (zh ? "本机对应识别页已变更或移除。" : "The selected OCR pages changed or were removed from this device.")
            : (zh ? "无法确认已上传。请刷新状态并核对原件权限。" : "Upload could not be confirmed. Refresh the request and check source access."));
          return;
        }
        setLabel(zh ? "所选页已保存到云端，仅本人可读。" : "Selected pages saved privately in AcademicCloud.");
      } else {
        await api.withdraw(request.id);
        setLabel(zh ? "申请已撤回。" : "Request withdrawn.");
      }
      setReadVersion(version => version + 1);
    } catch { setError(zh ? "操作结果待确认。请刷新状态。" : "The operation could not be confirmed. Refresh its status."); }
    finally { setAction(null); }
  }

  async function loadMore() {
    if (!nextAfter || action || loading) return;
    setLoading(true); setError("");
    const controller = new AbortController();
    read.current?.abort(); read.current = controller;
    try {
      const page = await api.requests(source, nextAfter, controller.signal);
      if (!controller.signal.aborted) { setRequests(items => [...items, ...page.items]); setNextAfter(page.nextAfter); }
    } catch { if (!controller.signal.aborted) setError(zh ? "暂时无法读取更多记录。" : "Could not read more requests."); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }

  const first = selection[0];
  return <section className="dw-card dw-retention" aria-label={zh ? "OCR 私有留存" : "Private OCR retention"}>
    <div className="dw-card-head">
      <h3>{zh ? "OCR 私有留存" : "Private OCR retention"} · <bdi>{entry.title}</bdi></h3>
      <button type="button" className="button button--small button--quiet" disabled={loading || Boolean(action)}
        onClick={() => setReadVersion(value => value + 1)}>{zh ? "刷新备份记录" : "Refresh backups"}</button>
    </div>
    {available === null ? <p role="status">{zh ? "正在读取本机识别页…" : "Reading device OCR pages…"}</p>
      : available.length ? <>
        <fieldset className="dw-retention-pages" disabled={Boolean(action) || loading}>
          <legend>{zh ? "选择同一语言和引擎版本的 PDF 物理页" : "Select physical PDF pages with one OCR language and engine version"}</legend>
          <button type="button" className="button button--small button--quiet" onClick={() => {
            const engine = first ?? available[0]!, same = available.filter(page => sameEngine(engine, page));
            setSelection(selection.length === same.length ? [] : same);
          }}>{first && selection.length === available.filter(page => sameEngine(first, page)).length
            ? (zh ? "取消全选" : "Clear selection") : (zh ? "全选" : "Select all")}</button>
          <div>{available.map(page => {
            const checked = selection.some(item => item.physicalPage === page.physicalPage);
            return <label key={page.physicalPage} title={page.engineVersion}>
              <input type="checkbox" checked={checked}
                disabled={!checked && !!first && !sameEngine(first, page)}
                onChange={() => toggle(page)} />
              {zh ? `第 ${page.physicalPage} 页` : `Page ${page.physicalPage}`} · {page.language}
            </label>;
          })}</div>
        </fieldset>
        {first && <div className="dw-retention-consent">
          <span>{zh ? "仅本人可读，不会公开或提交审核。" : "Only you can read this backup. It is not submitted for publication."}</span>
          <button type="button" className="button button--small button--primary" disabled={Boolean(action) || loading}
            onClick={() => void submit()}>{zh ? "备份所选页" : "Back up selected pages"}</button>
        </div>}
      </> : <p>{zh ? "此原件在本机没有可留存的识别文字。" : "This device has no OCR text for this original."}</p>}
    {loading && <p role="status">{zh ? "正在读取备份记录…" : "Reading backups…"}</p>}
    {!!requests.length && <ul className="dw-cache-list">
      {requests.map(request => <li key={request.id} className="dw-cache-item">
        <div className="dw-cache-meta">
          <strong>{STATES[request.state][zh ? 0 : 1]}</strong>
          <small>{zh ? "PDF 页 " : "PDF pages "}{request.physicalPages.join(", ")} · {new Date(request.requestedAt).toLocaleString(language)}</small>
        </div>
        <div className="dw-cache-actions">
          {(request.state === "approved" || request.state === "pending") && <button type="button" className="button button--small" disabled={Boolean(action) || loading}
            onClick={() => void change(request, true)}>{zh ? "确认并备份" : "Confirm backup"}</button>}
          {(request.state === "approved" || request.state === "pending") && <button type="button" className="button button--small button--quiet"
            disabled={Boolean(action) || loading} onClick={() => void change(request, false)}>{zh ? "撤回申请" : "Withdraw request"}</button>}
        </div>
      </li>)}
    </ul>}
    {nextAfter && <button type="button" className="button button--small button--quiet" disabled={Boolean(action) || loading}
      onClick={() => void loadMore()}>{zh ? "更多记录" : "More records"}</button>}
    {error && <p role="alert">{error}</p>}
    {label && <p role="status">{label}</p>}
  </section>;
}
