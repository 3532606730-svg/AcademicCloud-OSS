import { useEffect, useRef, useState } from "react";
import { WINDOWS_PAGE_ENGINE } from "@academiccloud/compute-contracts";

import { desktopHost } from "./desktop-host.ts";
import type { DesktopRetentionApi, DesktopRetentionRequest } from "./local-ocr-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import "./settings-list.css";

type Page = { physicalPage: number; language: string; engineVersion: string; engine?: string; corrected?: true };
type Source = { resourceId: string; sourceId: string };
/** Core takes a backup in parts of this size, and one part holds pages that one engine read in one language. */
const PAGES_PER_REQUEST = 32;
/** 50 requests come at once. A book of a hundred thousand pages is out of reach. */
const LISTINGS = 60;

function parts(pages: Page[]): Page[][] {
  const groups = Map.groupBy([...pages].sort((a, b) => a.physicalPage - b.physicalPage), page => [page.engine, page.language, page.engineVersion].join(" "));
  return [...groups.values()].flatMap(group => Array.from({ length: Math.ceil(group.length / PAGES_PER_REQUEST) }, (_, index) =>
    group.slice(index * PAGES_PER_REQUEST, (index + 1) * PAGES_PER_REQUEST)));
}

/** Copies the recognised text of one document, the researcher's corrections included, into the own account. One button does it. */
export function DesktopOcrRetentionPanel({ api, entry }: { api: DesktopRetentionApi; entry: Source & { key: string; title: string } }) {
  const { language } = useLanguage(), zh = language === "zh-CN";
  const compute = desktopHost()?.compute;
  const [pages, setPages] = useState<Page[]>();
  const [requests, setRequests] = useState<DesktopRetentionRequest[]>();
  const [progress, setProgress] = useState<{ done: number; all: number }>();
  const [message, setMessage] = useState<{ kind: "status" | "alert"; text: string }>();
  const [version, setVersion] = useState(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const { resourceId, sourceId, key } = entry;

  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      const local = await compute?.retentionPages?.(key).catch(() => null) ?? [];
      const saved: DesktopRetentionRequest[] = [];
      let after: string | undefined;
      for (let i = 0; i < LISTINGS; i++) {
        const listing = await api.requests({ resourceId, sourceId }, after, controller.signal);
        saved.push(...listing.items);
        if (!listing.nextAfter) break;
        after = listing.nextAfter;
      }
      if (!controller.signal.aborted) { setPages(local); setRequests(saved); }
    }
    void read().catch(() => {
      if (!controller.signal.aborted) setMessage({ kind: "alert", text: zh ? "读不到备份记录，请检查网络后重试。" : "Could not read the backups. Check your connection and try again." });
    });
    return () => controller.abort();
  }, [api, compute, key, resourceId, sourceId, version, zh]);

  const covered = new Set(requests?.filter(request => request.state === "stored").flatMap(request => request.physicalPages));
  const missing = pages?.filter(page => !covered.has(page.physicalPage)) ?? [];
  const open = requests?.filter(request => request.state === "approved" || request.state === "pending") ?? [];

  async function backUp(selected: Page[]) {
    if (progress || !selected.length) return;
    setMessage(undefined);
    let done = 0;
    setProgress({ done, all: selected.length });
    try {
      // An earlier backup that never finished is dropped: its pages are part of this one.
      for (const request of open) await api.withdraw(request.id).catch(() => {});
      for (const part of parts(selected)) {
        const [{ engine = WINDOWS_PAGE_ENGINE, language: tag, engineVersion }] = part as [Page, ...Page[]];
        const physicalPages = part.map(page => page.physicalPage), corrected = part.filter(page => page.corrected).map(page => page.physicalPage);
        const request = await api.submit({ resourceId, sourceId, clientRequestId: crypto.randomUUID(), engineVersion, language: tag, physicalPages, consent: true,
          ...(engine !== WINDOWS_PAGE_ENGINE && { engine }), ...(corrected.length && { correctedPages: corrected }) });
        if (request.resourceId !== resourceId || request.sourceId !== sourceId || request.physicalPages.length !== part.length ||
            !physicalPages.every(page => request.physicalPages.includes(page))) throw new Error("source_changed");
        if (request.state !== "stored") {
          if (request.state !== "approved") throw new Error("backup_unavailable");
          const saved = await compute?.retainOcr?.(key, request.id);
          if (!saved?.ok) throw new Error(saved?.code ?? "backup_unconfirmed");
        }
        done += part.length;
        if (alive.current) setProgress({ done, all: selected.length });
      }
      if (alive.current) setMessage({ kind: "status", text: zh ? "已备份，只有你能读到。" : "Backed up. Only you can read it." });
    } catch (error) {
      const changed = error instanceof Error && error.message === "local_pages_missing";
      if (alive.current) setMessage({ kind: "alert", text: (zh ? `已备份 ${done} 页，其余没有完成。` : `${done} pages backed up. The rest is not finished. `)
        + (changed ? (zh ? "有些页刚刚重新识别或校订过，请再点一次。" : "Some pages were read again or corrected in the meantime. Start once more.") : (zh ? "请检查网络后再点一次，会接着备份。" : "Check your connection and start again; it goes on from there.")) });
    } finally {
      if (alive.current) { setProgress(undefined); setVersion(value => value + 1); }
    }
  }

  return <section className="dw-card dw-retention" aria-label={zh ? "备份识别文字" : "Backup of recognized text"}>
    <h3><bdi>{entry.title}</bdi></h3>
    {!pages || !requests ? !message && <p role="status">{zh ? "正在查看有哪些文字…" : "Looking up the text…"}</p>
      : !pages.length ? <p>{zh ? "这份文献还没有识别文字，不需要备份。" : "This document has no recognized text to back up."}</p>
      : <>
        <p>{missing.length ? (zh ? `共 ${pages.length} 页识别文字，${missing.length} 页还没有备份。` : `${missing.length} of ${pages.length} pages of recognized text are not backed up yet.`)
          : (zh ? `${pages.length} 页识别文字都已备份。` : `All ${pages.length} pages of recognized text are backed up.`)}{" "}
          <small>{zh ? "备份包括你的校订，保存在你自己的账户里，别人看不到。" : "The backup includes your corrections. It stays in your own account, and nobody else can see it."}</small></p>
        {progress ? <p role="status">{zh ? `正在备份 ${progress.done} / ${progress.all} 页…` : `Backing up ${progress.done} of ${progress.all} pages…`}</p>
          : missing.length ? <button type="button" className="button button--small button--primary" onClick={() => void backUp(missing)}>{missing.length < pages.length ? (zh ? "备份其余的页" : "Back up the remaining pages") : (zh ? "备份" : "Back up")}</button>
          : <button type="button" className="settings-link" onClick={() => void backUp(pages)}>{zh ? "识别或校订有更新，重新备份" : "Text has changed: back up again"}</button>}
      </>}
    {message && <p role={message.kind}>{message.text}{" "}
      {!requests && <button type="button" className="settings-link" onClick={() => { setMessage(undefined); setVersion(value => value + 1); }}>{zh ? "重试" : "Retry"}</button>}</p>}
  </section>;
}
