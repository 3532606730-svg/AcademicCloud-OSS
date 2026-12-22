import { pageSamples } from "./search-page-samples.mjs";
import { requestAccountJson } from "./cloud-account.mjs";

export const DEVICE_TEXT_PAGE_SIZE = 100;
const documentKey = (fileId, sourceId) => fileId + "\0" + sourceId;
const isSearchDocument = document => typeof document?.fileId === "string" && typeof document.sourceId === "string"
  && typeof document.title === "string" && Number.isSafeInteger(document.hitPages) && Array.isArray(document.pages)
  && document.pages.every(page => Number.isSafeInteger(page?.page) && page.page > 0 && typeof page.snippet === "string" && Array.isArray(page.highlights));

/** Search the two authorized indexes for the same Library. Only the shared Core supplies corpus coverage. */
export async function searchLibraryText(libraryId, query, mode, readDevice, connection, resourceIds, searchWindow = {}, browseDevice) {
  const offline = connection?.authority.state !== "online";
  const allowed = resourceIds && new Set(resourceIds);
  const path = "/api/libraries/" + libraryId + "/text-search";
  async function readShared(exact = mode === "exact") {
    const search = { q:query, ...(exact && {mode:"exact"}), ...(searchWindow.offset && {offset:searchWindow.offset}),
      ...(searchWindow.limit && {limit:searchWindow.limit}) };
    const options = { ...connection, maxResponseBytes: 2 * 1024 * 1024 };
    if (resourceIds) {
      const scoped = await requestAccountJson({ ...options, method: "POST", path, body: JSON.stringify({ ...search, resourceIds }) });
      if (exact && scoped.statusCode === 400 && scoped.body?.error !== "invalid_query") return readShared(false);
      // Older Core builds expose only GET. Apply the selection before projecting their page locators.
      if (scoped.statusCode !== 404 && scoped.statusCode !== 405) return scoped;
    }
    const response = await requestAccountJson({ ...options, method: "GET", path: path + "?" + new URLSearchParams(search) });
    return exact && response.statusCode === 400 && response.body?.error !== "invalid_query" ? readShared(false) : response;
  }
  const offset = searchWindow.offset ?? 0;
  const deviceOffset = searchWindow.devicePageOffset;
  const deviceOnly = offline || deviceOffset !== undefined;
  // The first screen includes device-only matches. Later screens can only
  // overlay corrections from the shared editions being displayed.
  const [initial, remote] = await Promise.all([
    offset || (deviceOnly && browseDevice) ? null : readDevice().catch(() => null),
    deviceOnly ? null : readShared(),
  ]);
  if (connection && !await connection.current()) return { statusCode: 404, body: { error: "not_found" } };
  const unsupported = remote?.statusCode === 400 && remote.body?.error === "invalid_query" &&
    (initial?.hits.length > 0 || !!initial?.indexState);
  if (remote && remote.statusCode >= 400 && remote.statusCode < 500 && ![408,429].includes(remote.statusCode) && !unsupported) return remote;
  const shared = remote?.statusCode === 200 && Array.isArray(remote.body?.documents) && remote.body.documents.every(isSearchDocument)
    && Number.isSafeInteger(remote.body.coverage?.pdfHoldings)
    ? remote.body : null;
  // Device offsets count physical pages in stable edition order. Never continue a
  // shared document window in that order or send a device offset to the server.
  const window = !shared && !offset && browseDevice
    ? await browseDevice(deviceOffset ?? 0).catch(() => null) : null;
  if (!shared && browseDevice && connection && !await connection.current()) return {statusCode:404,body:{error:"not_found"}};
  if (!shared && (browseDevice ? !window : !initial)) return { statusCode: 503, body: { error: "text_search_unavailable" } };
  // Offsets always count authorized shared editions, never device-only matches.
  const total = shared?.totalDocuments, next = shared?.nextOffset;
  const end = offset + (shared?.documents.length ?? 0);
  const paged = shared?.offset === offset && Number.isSafeInteger(total) && total >= 0 &&
    (end <= total || !shared.documents.length) && (end < total ? next === end && end > offset : next === null);
  if (offset && !paged) return { statusCode: 503, body: { error: "text_search_unavailable" } };
  const legacyExact = mode === "exact" && shared && shared.mode !== "exact";
  const documents = new Map();
  for (const document of shared?.documents ?? []) {
    if (allowed && !allowed.has(document.fileId)) continue;
    const pages = new Map();
    for (const page of document.pages) {
      // Older cloud indexes fold variants even for exact requests. Never accept an unverified snippet.
      if (mode === "exact" && !page.snippet.normalize("NFC").includes(query.normalize("NFC"))) continue;
      // Only a verified device hit below may label a displayed excerpt as local.
      const {fromDevice: _origin, ...sharedPage} = page;
      pages.set(page.page, { ...sharedPage, sharedRepresentation: page.machineOcr ? "shared_machine_ocr" : "shared_native_text" });
    }
    if (pages.size) documents.set(documentKey(document.fileId, document.sourceId), {
      ...document, libraryId, pages, ...(legacyExact && {hitPages:pages.size, atLeast:true}),
    });
  }
  const local = offset ? (documents.size ? await readDevice([...documents.values()].map(({fileId,sourceId}) =>
    ({source:{resourceId:fileId,sourceId}}))).catch(() => null) : {hits:[]}) : window ?? initial;
  if (offset && !await connection.current()) return { statusCode:404,body:{error:"not_found"} };
  const deviceCounts = new Map();
  for (const { locator, title, hitPages, snippet, quoteRange, matchRange, matchKind, machineOcr, correctionRevision } of local?.hits ?? []) {
    const key = documentKey(locator.fileId, locator.sourceId);
    if (offset && !documents.has(key)) continue;
    if (hitPages) deviceCounts.set(key, hitPages);
    let document = documents.get(key);
    if (!document) {
      document = { fileId: locator.fileId, sourceId: locator.sourceId, libraryId: locator.libraryId ?? null,
        title, current: true, hitPages: 0, pages: new Map() };
      documents.set(key, document);
    }
    if (!document.source && locator.source) document.source = locator.source;
    const previous = document.pages.get(locator.physicalPage);
    if (previous && !correctionRevision && machineOcr && !previous.machineOcr) continue;
    // Cloud only returns a few sample pages. The unseen matches may include this device page.
    if (!previous && document.hitPages > document.pages.size) document.atLeast = true;
    document.pages.set(locator.physicalPage, { page: locator.physicalPage, snippet, ...(quoteRange && { quoteRange }), highlights: matchRange ? [matchRange] : [],
      matchKind, ...(machineOcr && { machineOcr: true }), ...(correctionRevision && { correctionRevision }),
      ...(previous?.sharedRepresentation && { sharedRepresentation: previous.sharedRepresentation }), fromDevice: true });
  }
  for (const [key,count] of deviceCounts) {
    const document = documents.get(key);
    if (document.hitPages && count > document.pages.size) document.atLeast = true;
    document.hitPages = Math.max(document.hitPages, count);
  }
  const indexes = { device: local?.indexState ?? (local ? "available" : "unavailable"),
    cloud: legacyExact ? "partial" : shared ? "available" : offline ? "offline" : unsupported ? "unsearchable" : "unavailable" };
  return { statusCode: 200, body: {
    ...(deviceOffset !== undefined && !offline
      ? local?.indexState ? {indexes:{device:local.indexState}} : {}
      : {indexes}),
    ...(window && {devicePages:{offset:deviceOffset ?? 0,nextOffset:window.more ? (deviceOffset ?? 0) + DEVICE_TEXT_PAGE_SIZE : null}}),
    ...(paged && !legacyExact && {offset,totalDocuments:total,nextOffset:next}),
    ...(shared ? { coverage: shared.coverage } : { scope: "device_index" }),
    documents: [...documents.values()].map(document => ({ ...document,
      hitPages: Math.max(document.hitPages, document.pages.size), pages: [...document.pages.values()] })) } };
}

/** The Agent gets locators only. Source text requires a subsequent authorized page read. */
export function libraryTextLocators(result, limit) {
  if (result.statusCode !== 200) return { pages: [], indexes: { cloud: "unavailable", device: "unavailable" } };
  const groups = result.body.documents.map(document =>
    document.pages.map(page => ({document,page})));
  const candidates = groups.flat();
  const sample = candidates.length > limit
    ? pageSamples(groups, limit, item => item.page.matchKind === "exact") : candidates;
  const pages = sample.map(({document,page}) => {
    const representation = page.fromDevice ? page.correctionRevision ? "account_private_ocr_correction"
      : page.machineOcr ? "windows_ocr_unverified" : "native_text" : page.sharedRepresentation;
    const version = document.source;
    const source = version?.resourceId === document.fileId && version.sourceId === document.sourceId
      && [version.artifactId,version.artifactVersionId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id))
      ? {resourceId:document.fileId,sourceId:document.sourceId,artifactId:version.artifactId,artifactVersionId:version.artifactVersionId} : null;
    return { ...(source && {source}), title: document.title, libraryId: document.libraryId, resourceId: document.fileId, sourceId: document.sourceId, physicalPage: page.page,
      representation, ...(page.matchKind && { matchKind: page.matchKind }), ...(page.correctionRevision && { correctionRevision: page.correctionRevision }),
      ...(page.fromDevice && page.sharedRepresentation && { sharedRepresentation: page.sharedRepresentation }) };
  });
  return { pages, indexes: result.body.indexes };
}
