import { useEffect, useState } from "react";
import type { LocalOcrPage, OcrContribution, OcrContributionsApi } from "./local-ocr-api.ts";
import { useLanguage } from "./i18n-react.tsx";

const labels = {
  pending: ["待审核", "Pending"], approved: ["已批准", "Approved"], rejected: ["已拒绝", "Rejected"],
  revoked: ["已撤销", "Revoked"], withdrawn: ["已撤回", "Withdrawn"],
};

export function contributionLabel(row: OcrContribution, zh: boolean) {
  return [row.contributor, zh ? `第 ${row.physicalPage} 页` : `Page ${row.physicalPage}`,
    row.version > 0 && `v${row.version}`, row.current ? (zh ? "当前公共版本" : "Current public version") : labels[row.state][zh ? 0 : 1],
    new Date(row.createdAt).toLocaleString(zh ? "zh-CN" : "en")].filter(Boolean).join(" · ");
}

export function samePage(a: LocalOcrPage, b: LocalOcrPage) {
  return a.resourceId === b.resourceId && a.sourceId === b.sourceId && a.physicalPage === b.physicalPage;
}

type Props = {api: OcrContributionsApi; page: LocalOcrPage};
export function ContributionVersions({api, page, view = "history"}: Props & {view?: "mine" | "history"}) {
  const zh = useLanguage().language === "zh-CN";
  const [items, setItems] = useState<OcrContribution[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [query, setQuery] = useState<{after?: string}>({});
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const {resourceId, sourceId, physicalPage} = page;
  useEffect(() => {
    const controller = new AbortController();
    const scope = {resourceId, sourceId, physicalPage};
    setBusy(true); setFailed(false);
    if (!query.after) { setItems([]); setNext(null); }
    void api.list(view, scope, query.after, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result.items.every(row => samePage(row, scope) && (view === "mine" || row.state === "approved" || row.state === "revoked"))) throw new Error("page_mismatch");
      setItems(old => [...old, ...result.items]);
      setNext(result.nextAfter);
    }).catch(() => {
      if (!controller.signal.aborted) { setItems([]); setNext(null); setFailed(true); }
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [api, view, resourceId, sourceId, physicalPage, query]);
  async function withdraw(row: OcrContribution) {
    setBusy(true);
    try {
      const result = await api.decide(row, "withdraw");
      if (result.id !== row.id || result.state !== "withdrawn") throw new Error("state_changed");
      setQuery({});
    } catch { setFailed(true); setBusy(false); }
  }
  return <section>
    <strong>{view === "mine" ? (zh ? "我的投稿" : "My submissions") : (zh ? "公共版本历史" : "Public version history")}</strong>
    {items.map(row => <details key={row.id}><summary>{contributionLabel(row, zh)}</summary>
      {(view === "mine" || row.state !== "revoked") && <pre dir="auto">{row.text}</pre>}
      {view === "mine" && row.state === "pending" && <button type="button" disabled={busy} onClick={() => void withdraw(row)}>{zh ? "撤回投稿" : "Withdraw submission"}</button>}
    </details>)}
    {busy && <p role="status">{zh ? "正在读取…" : "Loading…"}</p>}
    {!busy && !failed && !items.length && <p>{zh ? "暂无记录。" : "No records yet."}</p>}
    {failed && <p role="alert">{zh ? "无法核实记录，请刷新。" : "Could not verify records. Refresh to try again."}</p>}
    <button type="button" disabled={busy} onClick={() => setQuery({})}>{zh ? "刷新" : "Refresh"}</button>
    {next && <button type="button" disabled={busy} onClick={() => setQuery({after:next})}>{zh ? "更多版本" : "More versions"}</button>}
  </section>;
}

export function OcrContributionPanel(props: Props & {text?: string | undefined}) {
  const {resourceId, sourceId, physicalPage} = props.page;
  return <PageContribution key={JSON.stringify([resourceId,sourceId,physicalPage,props.text])} {...props} />;
}

function PageContribution({api, page, text}: Props & {text?: string | undefined}) {
  const zh = useLanguage().language === "zh-CN";
  const [open, setOpen] = useState(false);
  const [consent, setConsent] = useState(false);
  const [id] = useState(() => crypto.randomUUID());
  const [state, setState] = useState<"idle" | "busy" | "sent" | "failed">("idle");
  const {resourceId, sourceId, physicalPage} = page;
  async function submit() {
    if (!consent || !text?.trim() || state === "busy" || state === "sent") return;
    setState("busy");
    try {
      const row = await api.submit({clientRequestId:id, resourceId, sourceId, physicalPage, text, consent:true});
      if (!samePage(row, page)) throw new Error("page_mismatch");
      setConsent(false); setState("sent");
    } catch { setState("failed"); }
  }
  return <details className="ocr-submission" onToggle={event => { setOpen(event.currentTarget.open); setConsent(false); }}>
    <summary>{zh ? "公共 OCR 贡献与版本" : "Shared OCR contributions and versions"}</summary>
    {open && <>
      {text?.trim() && state !== "sent" && <>
        <p>{zh ? `第 ${physicalPage} 页投稿预览` : `Submission preview for page ${physicalPage}`}</p>
        <pre dir="auto" tabIndex={0}>{text}</pre>
        <label><input type="checkbox" checked={consent} disabled={state === "busy"} onChange={e => setConsent(e.target.checked)} />
          {zh ? "我同意将上述整页文字和署名提交给 Owner 审核。批准后，获授权的馆藏读者可查看文字、署名和版本历史。"
            : "I agree to submit this full page and my name for Owner review. Once approved, authorized library readers can see the text, attribution and version history."}</label>
        <button type="button" className="button button--small" disabled={!consent || state === "busy"} onClick={() => void submit()}>{zh ? "提交公共贡献" : "Submit for publication"}</button>
      </>}
      {state === "failed" && <p role="alert">{zh ? "投稿结果待确认，请核对我的投稿或重试。" : "Submission unconfirmed. Check your submissions or retry."}</p>}
      {state === "sent" && <p role="status">{zh ? "已提交，请在下方查看状态。" : "Submitted. Check its status below."}</p>}
      <ContributionVersions key={state === "sent" ? id : "mine"} api={api} page={page} view="mine"/>
      <ContributionVersions api={api} page={page}/>
    </>}
  </details>;
}
