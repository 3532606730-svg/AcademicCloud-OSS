import assert from "node:assert/strict";
import { mkdir, open, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const sax = createRequire(import.meta.url)("sax");
const oai = "http://www.openarchives.org/OAI/2.0/";
const envelope = "http://www.openarchives.org/OAI/2.0/oai_dc/";
const dc = "http://purl.org/dc/elements/1.1/";
const maxPageBytes = 2_000_000;

type Tag = {local: string; uri: string; attributes: Record<string, {value: string}>};
export type CatalogueRecord = {identifier: string; sets: string[]; deleted: boolean; fields: Record<string, string[]>};
type Element = {tag: Tag; text: string; kind: string};

function parsePage(xml: string) {
  const records: CatalogueRecord[] = [], stack: Element[] = [];
  let record: CatalogueRecord | undefined, request: Element | undefined, token: Element | undefined;
  let date = "", listed = false, error: string | undefined;
  const parser = sax.parser(true, {xmlns:true, strictEntities:true});
  parser.ondoctype = () => { throw new Error("OAI document types are not supported"); };
  parser.onopentag = (tag: Tag) => {
    const parent = stack.at(-1)?.kind;
    let kind = "";
    if (!stack.length) { assert(tag.uri === oai && tag.local === "OAI-PMH"); kind = "root"; }
    else if (tag.uri === oai) {
      if (parent === "root" && ["responseDate","request","error","ListRecords"].includes(tag.local)) kind = tag.local;
      if (parent === "ListRecords" && ["record","resumptionToken"].includes(tag.local)) kind = tag.local;
      if (parent === "record" && ["header","metadata"].includes(tag.local)) kind = tag.local;
      if (parent === "header" && ["identifier","setSpec"].includes(tag.local)) kind = tag.local;
    } else if (parent === "metadata" && tag.uri === envelope && tag.local === "dc") kind = "dc";
    else if (parent === "dc" && tag.uri === dc) kind = "field";
    if (kind === "ListRecords") listed = true;
    if (kind === "record") record = {identifier:"", sets:[], deleted:false, fields:Object.create(null)};
    if (kind === "header") record!.deleted = tag.attributes.status?.value === "deleted";
    stack.push({tag, kind, text:""});
  };
  parser.ontext = parser.oncdata = (text: string) => {
    const element = stack.at(-1);
    if (element) element.text += text;
  };
  parser.onclosetag = () => {
    const el = stack.pop()!, text = el.text.trim();
    if (el.kind === "responseDate") date = text;
    else if (el.kind === "request") request = el;
    else if (el.kind === "error") error = el.tag.attributes.code?.value ?? "unknown";
    else if (el.kind === "resumptionToken") token = el;
    else if (el.kind === "identifier") record!.identifier = text;
    else if (el.kind === "setSpec") record!.sets.push(text);
    else if (el.kind === "field") (record!.fields[el.tag.local] ??= []).push(text);
    else if (el.kind === "record") { assert(record?.identifier); records.push(record); record = undefined; }
  };
  parser.write(xml).close();
  assert(request && date && (listed || error), "Incomplete OAI response");
  return {records, request, token, date, error};
}

async function fetchPage(url: URL) {
  const response = await fetch(url, {signal:AbortSignal.timeout(60_000), redirect:"error"});
  if (!response.ok || !response.body) throw new Error("OAI server returned " + response.status);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    assert(size <= maxPageBytes, "OAI page exceeds size limit");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks));
}

// Offline catalogue builds select a published institution endpoint and set. This is not a user-supplied runtime URL.
export async function harvestDublinCoreSet(options: {
  endpoint: string; set: string; cache?: string; requireDeclaredSize?: boolean; tokenEncoding?: "percent-encoded";
}, consume: (record: CatalogueRecord) => void) {
  const {endpoint, set, cache} = options;
  const base = new URL(endpoint);
  assert(base.protocol === "https:" && !base.username && !base.password && !base.search && !base.hash && set);
  if (cache) await mkdir(cache, {recursive:true});
  let cursor = 0, pages = 0, deleted = 0, from = "", to = "", expected: number | undefined;
  const seenIds = new Set<string>(), seenTokens = new Set<string>();
  let params = new URLSearchParams({verb:"ListRecords", metadataPrefix:"oai_dc", set});
  while (pages < 500) {
    const url = new URL(base);
    url.search = params.toString();
    const path = cache && join(cache, cursor + ".xml");
    let xml: string | undefined;
    if (path) {
      try {
        const file = await open(path);
        try { assert((await file.stat()).size <= maxPageBytes); xml = await file.readFile("utf8"); }
        finally { await file.close(); }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const cached = xml !== undefined;
    const page = parsePage(xml ??= await fetchPage(url));
    assert.equal(page.request.text.trim(), endpoint);
    const echo = page.request.tag.attributes;
    assert.equal(echo.verb?.value, "ListRecords");
    if (pages === 0) {
      assert.equal(echo.set?.value, set); assert.equal(echo.metadataPrefix?.value, "oai_dc");
      from = page.date;
    } else {
      const echoed = echo.resumptionToken?.value;
      assert(echoed, "Missing continuation in response");
      assert.equal(options.tokenEncoding === "percent-encoded" ? decodeURIComponent(echoed) : echoed, params.get("resumptionToken"));
    }
    if (page.error && !(pages === 0 && page.error === "noRecordsMatch" && page.records.length === 0 && !page.token)) {
      throw new Error("OAI ListRecords: " + page.error);
    }
    to = page.date; pages++;
    const attr = page.token?.tag.attributes;
    if (options.requireDeclaredSize && page.token?.text.trim()) {
      assert(attr?.cursor && attr.completeListSize, "Missing expected OAI pagination metadata");
    }
    if (attr?.cursor) assert.equal(Number(attr.cursor.value), cursor);
    if (attr?.completeListSize) {
      const size = Number(attr.completeListSize.value);
      assert(Number.isSafeInteger(size) && size >= 0);
      expected ??= size;
      assert.equal(expected, size, "OAI set size changed during harvest");
    }
    for (const record of page.records) {
      assert(!seenIds.has(record.identifier), "Duplicate OAI identity"); seenIds.add(record.identifier);
      // Repositories can omit setSpec from a withdrawn header. Never promote a tombstone to a catalogue row.
      if (record.deleted) { deleted++; continue; }
      assert(record.sets.includes(set), "OAI record is outside the selected set");
      assert(Object.keys(record.fields).length, "OAI record has no Dublin Core fields");
      consume(record);
    }
    if (path && !cached) await writeFile(path, xml, {encoding:"utf8",flag:"wx"});
    cursor += page.records.length;
    const raw = page.token?.text.trim();
    if (!raw) {
      if (options.requireDeclaredSize || expected !== undefined) assert.equal(cursor, expected);
      return {source:endpoint, set, metadataPrefix:"oai_dc", from, to, pages, count:cursor-deleted, deleted};
    }
    assert(page.records.length > 0 && raw.length <= 16_384, "Invalid OAI continuation");
    const next = options.tokenEncoding === "percent-encoded" ? decodeURIComponent(raw) : raw;
    assert(!seenTokens.has(next), "Repeated OAI continuation"); seenTokens.add(next);
    params = new URLSearchParams({verb:"ListRecords", resumptionToken:next});
  }
  throw new Error("OAI page limit reached before the set was complete");
}
