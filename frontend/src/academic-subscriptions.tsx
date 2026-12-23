import { useEffect, useState } from "react";
import { ProjectTarget } from "./bibliography-project-target.tsx";
import { BibliographySourceLink, sourcePageUrl } from "./bibliography-source-link.tsx";
import type { ManuscriptsApi, ResearchProjectSummary } from "./manuscript-api.ts";
import type { AcademicSubscription, AcademicSubscriptionItem, V1WorkstationApi } from "./v1-workstation-api.ts";

export function AcademicSubscriptions({ api, manuscripts, zh }: {
  api: V1WorkstationApi;
  manuscripts?: ManuscriptsApi | undefined;
  zh: boolean;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [subscriptions, setSubscriptions] = useState<AcademicSubscription[]>([]);
  const [items, setItems] = useState<AcademicSubscriptionItem[]>([]);
  const [project, setProject] = useState<ResearchProjectSummary>();
  const [title, setTitle] = useState("");
  const [query, setQuery] = useState("");
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const busy = loading || !!pending;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
    void Promise.all([api.listSubscriptions(), api.listSubscriptionItems()]).then(([list, discoveries]) => {
      if (cancelled) return;
      setSubscriptions(list);
      setItems(discoveries);
    }).catch(() => {
      if (!cancelled) setLoadFailed(true);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [api, reload]);

  async function run(action: string, change: () => Promise<void>) {
    if (busy) return;
    setPending(action);
    setError("");
    setNotice("");
    try {
      await change();
    } catch {
      setError(t("未能确认操作结果，请刷新后重试。", "Could not confirm the result. Refresh before retrying."));
    } finally {
      setPending("");
    }
  }

  async function create() {
    const queryOrUrl = query.trim();
    if (!queryOrUrl) return;
    const feed = /^(?:[a-z][\w+.-]*:\/\/|\/\/|https?:)/iu.test(queryOrUrl);
    if (feed && !sourcePageUrl(queryOrUrl)?.startsWith("https://")) {
      setError(t("请使用公开的 HTTPS 订阅地址。", "Enter a public HTTPS feed URL."));
      return;
    }
    if (!feed && queryOrUrl.normalize("NFC").length > 300) {
      setError(t("检索词最多 300 个字符。", "Use up to 300 characters for a search."));
      return;
    }
    const { subscription } = await api.createSubscription({
      title: title.trim() || (feed ? new URL(queryOrUrl).hostname : queryOrUrl.slice(0, 240)),
      kind: feed ? "rss_feed" : "keyword", queryOrUrl,
    });
    setSubscriptions(list => [subscription, ...list]);
    setTitle("");
    setQuery("");
    setNotice(t("已添加订阅。点击「立即检查」获取文献。", "Subscription added. Select Check now to find papers."));
  }

  async function check(sub: AcademicSubscription) {
    const { status, newItems } = await api.checkSubscriptionNow(sub.id);
    if (status === "ok") setNotice(t(`新增 ${newItems} 条文献`, `${newItems} new items`));
    else if (status === "partial") setError(t(`部分来源未响应，已新增 ${newItems} 条文献。`, `Some sources failed. Added ${newItems} items.`));
    else setError(t("检查失败，请核对订阅内容或稍后重试。", "Check failed. Verify the subscription or try again later."));
    setReload(n => n + 1);
  }

  async function toggle(sub: AcademicSubscription) {
    const updated = await api.setSubscriptionActive(sub.id, !sub.active);
    setSubscriptions(list => list.map(entry => entry.id === sub.id ? updated : entry));
  }

  async function triage(item: AcademicSubscriptionItem, input: Parameters<V1WorkstationApi["triageSubscriptionItem"]>[1]) {
    const updated = await api.triageSubscriptionItem(item.id, input);
    setItems(list => list.map(entry => entry.id === item.id ? updated : entry));
  }

  const queryLabel = t("检索词或 HTTPS 订阅地址", "Keywords or HTTPS feed URL");
  const titleLabel = t("订阅名称（可选）", "Name (optional)");
  return <section>
    <form className="workstation-activity__actions" onSubmit={event => {
      event.preventDefault();
      void run("create", create);
    }}>
      <input aria-label={queryLabel} placeholder={queryLabel} value={query} required maxLength={2048}
        disabled={pending === "create"} onChange={event => setQuery(event.target.value)} />
      <input aria-label={titleLabel} placeholder={titleLabel} value={title} maxLength={240}
        disabled={pending === "create"} onChange={event => setTitle(event.target.value)} />
      <button className="button button--primary" disabled={busy || loadFailed || !query.trim()}>{t("新增订阅", "Add subscription")}</button>
    </form>
    <p className="workstation-activity__meta">{t("点击「立即检查」时，检索词会发送至订阅的学术数据库，RSS 或 Atom 订阅则访问对应地址。",
      "Check now sends keywords to the subscribed databases or fetches the RSS or Atom feed.")}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error} <button type="button" className="button" disabled={busy} onClick={() => {
      setError("");
      setReload(n => n + 1);
    }}>{t("刷新列表", "Refresh list")}</button></p>}
    {loading ? <p role="status">{t("正在读取订阅…", "Loading subscriptions…")}</p> : loadFailed ?
      <p role="alert">{t("订阅列表读取失败。", "Could not load subscriptions.")} <button type="button" className="button"
        onClick={() => setReload(n => n + 1)}>{t("重试", "Retry")}</button></p> : <>
      {!subscriptions.length && <p>{t("暂无订阅。", "No subscriptions yet.")}</p>}
      {subscriptions.map(sub => <div className="workstation-activity__row" key={sub.id}>
        <div>
          <strong>{sub.title}</strong>
          <div className="workstation-activity__meta">{[
            sub.title !== sub.queryOrUrl && sub.queryOrUrl,
            !sub.active && t("已暂停", "Paused"),
            sub.lastStatus === "error" && t("上次检查失败", "Last check failed"),
            sub.lastStatus === "partial" && t("上次仅部分来源可用", "Some sources failed last time"),
            sub.lastCheckedAt ? new Date(sub.lastCheckedAt).toLocaleString(zh ? "zh-CN" : "en-US") : t("尚未检查", "Never checked"),
          ].filter(Boolean).join(" · ")}</div>
        </div>
        <div className="workstation-activity__actions">
          {sub.active && <button type="button" className="button" disabled={busy} onClick={() => void run(sub.id, () => check(sub))}>
            {pending === sub.id ? t("检查中…", "Checking…") : t("立即检查", "Check now")}</button>}
          <button type="button" className="button" disabled={busy} onClick={() => void run("toggle", () => toggle(sub))}>
            {sub.active ? t("暂停", "Pause") : t("恢复订阅", "Resume")}</button>
        </div>
      </div>)}
      {!!subscriptions.length && <h3>{t("近期文献", "Recent papers")}</h3>}
      {!!subscriptions.length && !items.length && <p>{t("暂无文献。", "No papers yet.")}</p>}
      {manuscripts && items.some(item => item.triageStatus === "unread") && <ProjectTarget api={manuscripts}
        selected={project} select={setProject} busy={busy} zh={zh} />}
      {items.map(item => <div className="workstation-activity__row" key={item.id}>
        <div>
          <strong>{item.title}</strong>
          <div className="workstation-activity__meta">{[item.creators.join(", "), item.publishedDate, item.sourceLabel,
            item.triageStatus === "project" && t("已加入课题", "Added to project"),
            item.triageStatus === "inbox" && t("已在待整理", "Already to sort"),
            item.triageStatus === "dismissed" && t("已忽略", "Dismissed")].filter(Boolean).join(" · ")}</div>
        </div>
        <div className="workstation-activity__actions">
          <BibliographySourceLink url={item.url} zh={zh} />
          {item.triageStatus === "unread" && <>
            {manuscripts && <button type="button" className="button" disabled={busy || !project}
              onClick={() => project && void run(item.id, () => triage(item, { status: "project", projectId: project.id }))}>
              {t("加入课题", "Add to project")}</button>}
            <button type="button" className="button" disabled={busy} onClick={() => void run(item.id, () => triage(item, { status: "dismissed" }))}>
              {t("忽略", "Dismiss")}</button>
          </>}
          {item.triageStatus === "dismissed" && <button type="button" className="button" disabled={busy}
            onClick={() => void run(item.id, () => triage(item, { status: "unread" }))}>{t("恢复", "Restore")}</button>}
        </div>
      </div>)}
    </>}
  </section>;
}
