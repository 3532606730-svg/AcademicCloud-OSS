import { contentdmApi, contentdmCollections, contentdmCopy, contentdmImage, type ContentdmKey } from "../directory/contentdm-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const keys = ["uwm_agsl_asia", "nccu_republican_clips", "nccu_luo_papers"] as const;
const descriptions = {
  uwm_agsl_asia: {
    name: "UWM · AGSL Digital Photo Archive — Asia and Middle East",
    nativeName: "美国地理学会图书馆 · 亚洲及中东老照片",
    portal: "https://uwm.edu/lib-collections/ags-asia-middle-east/",
    fields: "title!dataa!creato!rights!identi",
    labels: { title: "Title", creator: "Photographer", date: "Date of Photograph", container: "Original Collection",
      viewing: ["City/Place", "Digital ID", "Original Item ID", "Original Item Location", "Original Item Medium"],
      rights: ["Rights", "Rights Holder"] },
    guidance: "Search AGSL's named Asia and Middle East collection. Dates describe the photographs. Check the rights of each image. Research viewing does not authorize publication."
  },
  nccu_luo_papers: {
    name: "National Chengchi University · Luo Jialun's papers",
    nativeName: "政治大学图书馆 · 罗家伦文稿",
    portal: "https://da.lib.nccu.edu.tw/dp-1.html",
    fields: "title!creato!date!source!rightsa!identi",
    labels: { title: "文章標題", creator: "主要作者", date: "刊載/發表日期(西元)", container: "發表刊物/收入著作",
      viewing: ["典藏號", "完稿日期", "全文影像", "實體閱覽"], rights: ["全文影像", "實體閱覽", "數位版權"] },
    guidance: "Search the Luo Jialun papers within NCCU Digital Collections. Prefix a query with text: to search the library’s indexed final transcriptions where available. Results link to the source and omit transcript text. The recorded publication date can differ from the date of composition. Public image access depends on the individual record."
  },
  nccu_republican_clips: {
    name: "National Chengchi University · Pre-1949 press clippings",
    nativeName: "政治大学图书馆 · 民国38年前重要剪报",
    portal: "https://da.lib.nccu.edu.tw/dp-14.html",
    fields: "title!creato!date!source!ad",
    labels: { title: "新聞標題", creator: "著者/訊頭", date: "刊載日期", container: "報紙名稱",
      viewing: ["紀錄號碼", "原件或重製", "分類號", "全文影像", "實體閱覽"], rights: ["全文影像", "實體閱覽", "典藏單位"] },
    guidance: "Search the library's pre-1949 newspaper clippings. Newspaper date and author/news dateline come from the original record. Online image access and physical reading are separate."
  }
};
export const contentdmEntries: GlobalDatabaseCatalogEntry[] = keys.map(key => {
  const spec = descriptions[key];
  return { key, name: spec.name, nativeName: spec.nativeName, region: "chinese", domain: spec.name,
    officialPortalUrl: spec.portal, authModel: "free", provenanceTier: "academic_database", defaultFederated: false, wireFormat: "json",
    authGuidance: spec.guidance + " Use page:<collection>:<record>/<page number> with the returned record ID to check the institutional IIIF manifest.",
    capabilities: { bibliographicSearch: "supported", abstractRetrieval: "unsupported", fulltextSearch: key === "nccu_luo_papers" ? "partial" : "unsupported",
      fulltextRead: "unsupported", originalAccess: "partial", pageLocator: "partial", citationVerification: "partial" },
    manifest: validateSourceManifest({ version: 1, label: spec.name, baseUrl: contentdmCollections[key].origin,
      search: {method:"GET",path:contentdmApi,params:{},auth:{kind:"none"},pageSize:8,maxPages:1,pagination:{kind:"none"}},
      results: {items:"/records",fields:{id:"/pointer",title:"/title"}}, licence:{cache:"none",aiProcessing:"allowed",fulltext:"link"} }) };
});

type Row = Record<string, unknown>;
function invalid(): never { throw new ResearchSourceRequestError("invalid_response"); }
function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Row;
}
const field = (value: unknown) => typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
function selected(key: ContentdmKey, query: string) {
  if (!query.startsWith("page:")) return null;
  const match = /^page:([a-z0-9]+:\d{1,9})\/([1-9]\d{0,4})$/u.exec(query);
  if (!match) return invalid();
  const copy = contentdmCopy(key, match[1]!);
  if (!copy) return invalid();
  return { ...copy, id: match[1]!, number: Number(match[2]) };
}
export function contentdmPath(key: ContentdmKey, query: string) {
  const copy = selected(key, query);
  if (copy) return new URL(copy.manifest).pathname;
  const bodySearch = key === "nccu_luo_papers" && query.startsWith("text:");
  const term = (bodySearch ? query.slice(5) : query).trim();
  if (!term || term.length > 300 || /[\p{Cc}^!/+%?#\\]/u.test(term)) return invalid();
  const tail = "/nosort/8/1/1/0/0/0/0/0/json";
  const command = "dmQuery/" + contentdmCollections[key].alias + "/" + (bodySearch ? "descri" : "CISOSEARCHALL") + "^" + term.replace(/\s+/gu, "+") +
    "^all^and/" + descriptions[key].fields + tail;
  return contentdmApi + "?" + new URLSearchParams({ q: command });
}
function record(account: string, key: ContentdmKey, id: string, title: string): SourceRecord {
  const copy = contentdmCopy(key, id);
  if (!copy || !title) return invalid();
  return { sourceAccountId:account, nativeId:id, title, url:copy.record, date:null, creators:[], container:null, doi:null, snippet:null,
    originalConditions:{viewing:[],rights:[]} };
}
function catalogue(key: ContentdmKey, data: Row, account: string, limit: number) {
  const {alias} = contentdmCollections[key], total = object(data.pager).total;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 || !Array.isArray(data.records)
    || data.records.length !== Math.min(8, total)) return invalid();
  const seen = new Set<string>();
  const records = data.records.map((value: unknown) => {
    const row = object(value);
    if (row.collection !== "/" + alias || !Number.isSafeInteger(row.pointer) || row.parentobject !== -1) return invalid();
    const id = alias + ":" + row.pointer;
    if (seen.has(id)) return invalid();
    seen.add(id);
    const item = record(account, key, id, field(row.title));
    const conditions = item.originalConditions!;
    item.creators = field(row.creato) ? [field(row.creato)] : [];
    if (key === "uwm_agsl_asia") {
      item.date = field(row.dataa) || null;
      if (field(row.rights)) conditions.rights.push(field(row.rights));
      if (field(row.identi)) conditions.viewing.push("Digital ID · " + field(row.identi));
      conditions.iiifManifestUrl = contentdmCopy(key, id)!.manifest;
    } else {
      const access = field(key === "nccu_luo_papers" ? row.rightsa : row.ad);
      item.date = field(row.date) || null;
      item.container = field(row.source) || null;
      if (access) conditions.viewing.push("全文影像 · " + access);
      if (key === "nccu_luo_papers" && field(row.identi)) conditions.viewing.push("典藏號 · " + field(row.identi));
      if (access === "開放") conditions.iiifManifestUrl = contentdmCopy(key, id)!.manifest;
    }
    return item;
  });
  return { records: records.slice(0, limit), total };
}
function page(key: ContentdmKey, data: Row, selection: NonNullable<ReturnType<typeof selected>>, account: string) {
  if (data["@type"] !== "sc:Manifest" || data["@id"] !== selection.canonical || !Array.isArray(data.metadata)) return invalid();
  const fields = new Map<string, string>();
  for (const value of data.metadata) {
    const row=object(value);
    if(typeof row.label === "string" && typeof row.value === "string") fields.set(row.label,field(row.value));
  }
  const photo = key === "uwm_agsl_asia";
  const labels = descriptions[key].labels;
  const title=fields.get(labels.title);
  if (!title || title !== field(data.label)) return invalid();
  const item = record(account, key, selection.id, title), conditions = item.originalConditions!;
  const creator = fields.get(labels.creator);
  item.creators=creator?[creator]:[];
  item.date=fields.get(labels.date) || null;
  item.container=fields.get(labels.container) || null;
  for (const label of labels.viewing) if (fields.get(label)) conditions.viewing.push(label + " · " + fields.get(label));
  for (const label of labels.rights) {
    if (fields.get(label)) conditions.rights.push(label + " · " + fields.get(label));
  }
  if (!photo && fields.get("全文影像") !== "開放") return {records:[item],total:1};
  if (!Array.isArray(data.sequences) || data.sequences.length !== 1) return invalid();
  const canvases=object(data.sequences[0]).canvases;
  if (!Array.isArray(canvases) || selection.number>canvases.length) return invalid();
  const canvas=object(canvases[selection.number-1]);
  if (canvas["@type"]!=="sc:Canvas" || !Array.isArray(canvas.images) || canvas.images.length!==1) return invalid();
  const annotation=object(canvas.images[0]), resource=object(annotation.resource), service=object(resource.service);
  const image=String(service["@id"])+"/full/!800,800/0/default.jpg";
  const canvasRoot=String(service["@id"]).replace("/iiif/2/","/iiif/")+"/canvas/";
  if (!contentdmImage(key,image) || typeof canvas["@id"]!=="string" || !canvas["@id"].startsWith(canvasRoot)
    || annotation.on!==canvas["@id"] || annotation.motivation!=="sc:painting" || resource["@type"]!=="dctypes:Image"
    || resource["@id"]!==service["@id"]+"/full/full/0/default.jpg" || service.protocol!=="http://iiif.io/api/image"
    || (photo && canvases.length === 1 && service["@id"] !== contentdmCollections[key].iiif+"/iiif/2/"+selection.id)) return invalid();
  conditions.iiifManifestUrl=selection.manifest;
  conditions.iiifPage={number:selection.number,count:canvases.length,label:field(canvas.label),imageUrl:image};
  return {records:[item],total:1};
}
export function contentdmList(key: ContentdmKey) {
  return {namespace: contentdmCollections[key].alias, transport:()=>({baseUrl:contentdmCollections[key].origin,responseFormat:"json" as const}),
    path:(query:string)=>contentdmPath(key,query),
    search(body: Buffer, query: string, limit: number, account: string) {
      let data: Row;
      try { data=object(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(body))); } catch { return invalid(); }
      const selection=selected(key,query);
      return selection?page(key,data,selection,account):catalogue(key,data,account,limit);
    }
  };
}
