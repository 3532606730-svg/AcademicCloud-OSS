import { useEffect, useRef, useState, type ReactNode } from "react";
import { naojKey } from "../../backend/src/directory/naoj-rare-books-links.ts";
import { bavariaKey } from "../../backend/src/directory/bavarian-east-asia-links.ts";
import { bodleian, collectionLinks, imageAllowed, matchesCollectionImage, type CollectionImage } from "../../backend/src/directory/collection-image.ts";
import type { FederatedSearchResponse, ResearchSourcesApi } from "./research-sources-api.ts";

export { collectionLinks };

type RecordMatch = FederatedSearchResponse["academicDatabaseResults"][number];
type Source = RecordMatch["matchedSources"][number];
type CopyProps = {
  source: Source; search: NonNullable<ResearchSourcesApi["federatedSearch"]>; zh: boolean;
  saveImage?: ((image: CollectionImage) => ReactNode) | undefined;
};

export function CollectionCopy({ source, search, zh, saveImage }: CopyProps) {
  const { key, nativeId: id } = source;
  const links = collectionLinks(key, id);
  if (!links?.manifest || !links.record || links.record !== source.url || links.manifest !== source.originalConditions?.iiifManifestUrl) return null;
  return <CopyPages key={links.manifest} source={source} search={search} zh={zh} manifest={links.manifest} saveImage={saveImage} />;
}

function CopyPages({ source, search, zh, manifest, saveImage }: CopyProps & { manifest: string }) {
  const { key, nativeId: id } = source;
  const [detail, setDetail] = useState<{ source: Source; edition: string }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const conditions = (detail?.source ?? source).originalConditions!;
  const page = conditions.iiifPage;
  const [position, setPosition] = useState(String(page?.number ?? 1));
  const t = (cn: string, en: string) => zh ? cn : en;

  function close() {
    active.current?.abort();
    active.current = null;
    setDetail(undefined);
    setFailed(false);
    setBusy(false);
    setPosition(String(source.originalConditions?.iiifPage?.number ?? 1));
  }

  async function locate(number: number) {
    if (active.current || !Number.isSafeInteger(number) || number < 1 || (page && number > page.count)) return;
    const query = key === bodleian ? (number === 1 ? id : id + "/" + number)
      : (key === bavariaKey ? "image:" : "page:") + id + "/" + number;
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    setFailed(false);
    try {
      const result = await search({ query, databaseKeys: [key], includeConfiguredSources: false,
        includePublicWeb: false, maxResultsPerSource: 1 }, request.signal);
      if (request.signal.aborted) return;
      const record = result.academicDatabaseResults[0];
      const match = record?.matchedSources.find(item => item.key === key && item.nativeId === id && item.url === source.url);
      const image = match?.originalConditions?.iiifPage;
      if (!record || !match || !result.sourceStatuses.some(status => status.key === key && status.status === "ok")
        || match.originalConditions?.iiifManifestUrl !== manifest || image?.number !== number
        || !Number.isSafeInteger(image.count) || image.count < number) {
        setFailed(true);
        return;
      }
      setDetail({ source: match, edition: [record.creators.join(", "), record.date, record.container].filter(Boolean).join(" · ") });
      setPosition(String(number));
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (active.current === request) { active.current = null; setBusy(false); }
    }
  }

  const viewer = key === naojKey && page && source.url + "/" + page.number;
  const imageUrl = viewer && conditions.files?.some(file => file.url === viewer) ? viewer : page?.imageUrl;
  const image = page && imageUrl && { key, nativeId: id, number: page.number, count: page.count, label: page.label, imageUrl };
  return <div className="collection-copy">
    {!page ? <button type="button" className="button button--quiet" disabled={busy} onClick={() => void locate(1)}>
      {t("查看版本与影像", "View edition and images")}
    </button> : <>
      {detail?.edition && <p>{detail.edition}</p>}
      <p>{conditions.rights.join(" · ") || t("馆方清单未注明权利，请查原件。", "Check the library record for rights.")}</p>
      <p>{t("第 " + page.number + " 幅，共 " + page.count + " 幅", "Image " + page.number + " of " + page.count)} · {page.label}</p>
      {viewer && conditions.files?.some(file => file.url === viewer) && <p><a href={viewer} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("在国书数据库打开此幅", "Open this page in the NIJL viewer")}</a></p>}
      {page.imageUrl && imageAllowed(key, id, page.imageUrl) && <p><a href={page.imageUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("在馆方打开本幅影像", "Open this image at the library")}</a></p>}
      <p><a href={manifest} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方 IIIF 影像清单", "Library IIIF image manifest")}</a></p>
      {!busy && !failed && image && matchesCollectionImage(image, source.url) && saveImage?.(image)}
      <form onSubmit={event => { event.preventDefault(); void locate(Number(position)); }}>
        <label>{t("影像序号", "Image number")}<input type="number" value={position} min={1} max={page.count} required disabled={busy}
          onChange={event => setPosition(event.target.value)} /></label>
        <button className="button button--quiet" disabled={busy}>{t("转到此幅", "Go to image")}</button>
      </form>
    </>}
    {failed && <p role="alert">{t("未能核实所选影像，请重试。", "Could not verify the selected image. Try again.")}</p>}
    {(detail || busy) && <button type="button" className="button button--quiet" onClick={close}>
      {busy ? t("取消", "Cancel") : t("返回检索结果", "Back to results")}
    </button>}
  </div>;
}
