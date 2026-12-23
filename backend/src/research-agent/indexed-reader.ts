import { createHash } from "node:crypto";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { MetadataError, type CanonicalMetadataService } from "../metadata/metadata-service.js";
import type { Persistence } from "../persistence/contracts.js";
import { AUTOMATIC_REGISTRY, MAX_AUTOMATIC_SELECTION } from "./automatic-scope.js";
import type { SelectionHandle } from "./contracts.js";
import type { ResearchIndexedPage, SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import type { DocumentSearchService } from "../retrieval/document-search-service.js";
import { RESEARCH_SEARCH_WINDOW } from "../retrieval/indexed-passage-window.js";
import { LIBRARY_PASSAGE_LIMITS } from "../retrieval/document-text-model.js";
import { pageTokens, retrievePassages, tokenize } from "../retrieval/document-retrieval.js";
import { matchAny, queryTerms } from "../retrieval/text-index.js";
import type { AgentErrorCode, AgentRunState, CoreExecutionContext, EvidenceRead, SourceReadReceipt, SourceVersion } from "./contracts.js";
import type { ResearchAgentPrincipal, SourceReadInput } from "./store.js";
import { ResearchProjectScope, ResearchProjectScopeError, sameResearchSource, sourceSearchScope, type ResearchSearchScope } from "./project-scope.js";
import { ResearchPrivateCorrectionSearch, type ResearchCombinedSearchResult } from "./private-correction-search.js";
import type { ResearchSourceReader } from "./source-reader.js";

/** Lookups shared by one recheck batch. A batch runs in one transaction, so a book's authority, current version and page cannot change within it. */
export type RecheckMemo = Map<string, unknown>;
function once<T>(memo: RecheckMemo | undefined, key: string, make: () => T): T {
  if (!memo) return make();
  if (!memo.has(key)) memo.set(key, make());
  return memo.get(key) as T;
}
export const INDEXED_READER_LIMITS = { pages: 20, queryChars: 1000, pageCandidates: 80, candidateBytes: 4*1024*1024, textUnits: 16000, totalBytes: 262144, receiptIds: RESEARCH_SEARCH_WINDOW.max } as const;
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const digest = (text: string) => createHash("sha256").update(text,"utf8").digest("hex");
/** Why one page of a call has no text. The other pages of the call are returned all the same. */
export type PageGap = "no_text"|"own_correction"|"past_end"|"outside_selection"|"changed"|"not_accessible"|"not_available";
export interface UnavailablePage { sourceId:string; page:number; reason:PageGap }
/** These describe the page itself. The others are refusals and still fail a call that read nothing. */
const PAGE_STATES: ReadonlySet<PageGap> = new Set(["no_text","own_correction","past_end"]);
export class ResearchIndexedReadError extends Error {
  constructor(readonly code: AgentErrorCode, readonly details?: { availableTool: "read_private_ocr"; results: { resultId: string; revision: number }[] },
    readonly gap?: PageGap) {
    super(code); this.name="ResearchIndexedReadError";
  }
}
function fail(code: AgentErrorCode, gap?: PageGap): never { throw new ResearchIndexedReadError(code,undefined,gap); }
function pageGap(error: unknown): PageGap | null {
  if (error instanceof ResearchIndexedReadError && error.gap) return error.gap;
  if (!(error instanceof ResearchIndexedReadError || error instanceof ResearchProjectScopeError)) return null;
  switch (error.code) {
    case "source_changed": return "changed";
    case "not_found_or_forbidden": case "tool_not_allowed": return "not_accessible";
    case "context_unavailable": return "not_available";
    default: return null;
  }
}
function object(v: unknown, required: readonly string[], optional: readonly string[]=[]): asserts v is Record<string,unknown> {
  if (typeof v!=="object" || v===null || Array.isArray(v) || ![Object.prototype,null].includes(Object.getPrototypeOf(v) as object|null)) fail("invalid_input");
  const descriptors=Object.getOwnPropertyDescriptors(v), keys=Reflect.ownKeys(descriptors);
  if(required.some(k=>!Object.hasOwn(descriptors,k)) || keys.some(k=>typeof k!=="string" || (!required.includes(k)&&!optional.includes(k)) || !("value" in descriptors[k]!))) fail("invalid_input");
}
function id(v:unknown): asserts v is string { if(typeof v!=="string" || !ID.test(v)) fail("invalid_input"); }
function list(v:unknown,max:number):unknown[] {
  if(!Array.isArray(v)||Object.getPrototypeOf(v)!==Array.prototype||v.length>max) fail("invalid_input");
  const descriptors=Object.getOwnPropertyDescriptors(v);
  if(Reflect.ownKeys(descriptors).length!==v.length+1) fail("invalid_input");
  return Array.from({length:v.length},(_,i)=>{ const d=descriptors[String(i)]; if(!d||!("value" in d)) fail("invalid_input"); return d.value as unknown; });
}
function integer(v:unknown,min:number,max=Number.MAX_SAFE_INTEGER): asserts v is number { if(!Number.isSafeInteger(v)||(v as number)<min||(v as number)>max) fail("invalid_input"); }
function scalar(text:string,at:number):boolean { return at===0||at===text.length||!(/[\uD800-\uDBFF]/u.test(text[at-1]!)&&/[\uDC00-\uDFFF]/u.test(text[at]!)); }
function range(v:unknown): asserts v is {start:number;end:number} {
  object(v,["start","end"]); integer(v.start,0); integer(v.end,v.start,v.start+10_000_000);
}
function source(v:unknown): asserts v is SourceVersion { object(v,["resourceId","artifactId","artifactVersionId","sourceId"]); for(const value of Object.values(v)) id(value); }
export interface IndexedPageReadInput { libraryId:string; source:SourceVersion; physicalPage:number; pageTextId?:string; range?:{start:number;end:number} }
export interface IndexedEvidenceRead extends EvidenceRead { representation: NonNullable<EvidenceRead["representation"]> }
export interface IndexedSearchResult {
  reads: IndexedEvidenceRead[];
  indexedOnly: true;
  /** This adapter excludes authored private pages, but does not index private corrections. */
  limitations: ["private_correction_search_not_implemented"];
  unsupportedAccountResources: number;
}
interface Store {
  inRunTransaction<T>(context:CoreExecutionContext,work:(run:AgentRunState)=>T):T;
  recordReads(context:CoreExecutionContext,input:readonly SourceReadInput[]):SourceReadReceipt[];
  getReceipt(context:CoreExecutionContext,id:string):SourceReadReceipt;
  load(principal:ResearchAgentPrincipal,runId:string):AgentRunState;
  receiptForPrincipal(principal:ResearchAgentPrincipal,runId:string,id:string):SourceReadReceipt;
}
export function parseIndexedPageRead(v:unknown):IndexedPageReadInput {
  object(v,["libraryId","source","physicalPage"],["pageTextId","range"]); id(v.libraryId); source(v.source); integer(v.physicalPage,1,1000000);
  if(v.pageTextId!==undefined) id(v.pageTextId);
  if(v.range!==undefined) range(v.range);
  return {libraryId:v.libraryId,source:{...v.source},physicalPage:v.physicalPage,
    ...(v.pageTextId===undefined?{}:{pageTextId:v.pageTextId}),
    ...(v.range===undefined?{}:{range:{...v.range}})};
}
export function indexedTextRevision(pageTextId:string,textDigest:string,producerRevision:string):string {
  id(pageTextId); if(!/^[a-f0-9]{64}$/u.test(textDigest)) fail("invalid_input");
  return "indexed:"+pageTextId+":"+textDigest+":"+encodeURIComponent(producerRevision);
}
type ReadCurrent={ input:IndexedPageReadInput; page:ResearchIndexedPage; text:string;start:number;end:number };
export type ResearchPageRequest = Pick<IndexedPageReadInput,"source"|"physicalPage"|"pageTextId">;
export interface WorkstationIndexedPage {
  cachedPdf?: {
    run<T>(account:string,library:string,source:SourceVersion,work:()=>T|Promise<T>):Promise<T>;
    title(account:string,library:string,source:SourceVersion):string|null;
  };
  locate?(account:string,resourceId:string,sourceId:string):Promise<{source:SourceVersion;libraryId:string|null}|null>;
  search?<T>(account:string,input:import("../retrieval/indexed-passage-window.js").DevicePassageRequest,work:(window:import("../retrieval/indexed-passage-window.js").DevicePassageWindow)=>Promise<T>):Promise<T>;
  member?(account:string,library:string):Promise<boolean>;
  currentTitle?(account:string,library:string,source:SourceVersion,page:number): string | undefined;
  /** With textId, the reading of that id: a page can have the Library's text and the researcher's own. */
  current(account:string,library:string,source:SourceVersion,page:number,textId?:string): ResearchIndexedPage | null;
  run<T>(account:string,source:SourceVersion,library:string,page:number,read:()=>T,onEmpty?:()=>T,textId?:string):Promise<T|null>;
  /** Fetches the pages that `work` is about to open side by side. */
  together?<T>(account:string,pages:readonly ResearchPageRequest[],work:()=>Promise<T>):Promise<T>;
}
function readerSearchScope(libraryId: string, source: SourceVersion): ResearchSearchScope {
  return { libraryId, projectId: null, collectionRevision: null, sources: [source], wholeSources: [source], selections: [] };
}
/** Actual indexed Core reads only. The model never supplies text, an authority
 * identity or a receipt object. Source text remains ephemeral; receipts are Core-issued. */
export class ResearchIndexedReader {
  constructor(private readonly persistence:Persistence,private readonly metadata:CanonicalMetadataService,
    private readonly search:DocumentSearchService,private readonly repository:SqliteDocumentTextRepository,
    private readonly scopes:ResearchProjectScope,private readonly store:Store, private readonly devicePage?:WorkstationIndexedPage) {}
  private principal(context:CoreExecutionContext):ResearchAgentPrincipal { return {accountId:context.authenticatedAccountId,authRevision:context.authRevision}; }
  private actor(principal:ResearchAgentPrincipal):AuthenticatedAccount {
    const a=this.persistence.repositories.accounts.findById(principal.accountId);
    if(!a||a.state!=="active"||a.authRevision!==principal.authRevision) fail("not_found_or_forbidden");
    return {id:a.id,loginName:a.loginName,role:a.role};
  }
  private actualSource(principal:ResearchAgentPrincipal,libraryId:string,resourceId:string):SourceVersion {
    try {
      const details=this.metadata.getDetails(this.actor(principal),libraryId,resourceId);
      const current=this.persistence.repositories.files.findCurrentDocumentSource(resourceId);
      if(!current||details.file.mediaType!=="application/pdf") fail("source_changed");
      return {resourceId,artifactId:details.holding.artifactId,artifactVersionId:details.holding.versionId,sourceId:current.sourceId};
    } catch(error) { if(error instanceof MetadataError) fail("not_found_or_forbidden"); throw error; }
  }
  private noCorrection(principal:ResearchAgentPrincipal,s:SourceVersion,page:number):void {
    const results=this.repository.researchPrivateCorrections(principal.accountId,s.resourceId,s.sourceId,page);
    if(results.length) throw new ResearchIndexedReadError("context_unavailable",{availableTool:"read_private_ocr",results},"own_correction");
  }
  private windows(scope:ResearchSearchScope,s:SourceVersion,page:ResearchIndexedPage):{start:number;end:number}[] {
    if(scope.wholeSources===null||scope.wholeSources.some(candidate=>sameResearchSource(candidate,s))) return [{start:0,end:page.text.length}];
    const version=indexedTextRevision(page.pageTextId,page.textDigest,page.producerRevision);
    return scope.selections.filter(selection=>sameResearchSource(selection.source,s)&&selection.physicalPage===page.physicalPage&&selection.textRevision===version)
      .map(selection=>({start:selection.start,end:selection.end}));
  }
  private scopeFor(principal:ResearchAgentPrincipal,run:AgentRunState,source:SourceVersion,libraryId?:string,memo?:RecheckMemo):ResearchSearchScope {
    return once(memo,`scope:${libraryId??""}:${source.resourceId}:${source.sourceId}:${source.artifactId}:${source.artifactVersionId}`,()=>{
      const authorized=this.scopes.authorizeSourceForPrincipal(principal,run,source,libraryId);
      return sourceSearchScope(run,source,authorized);
    });
  }
  private current(principal:ResearchAgentPrincipal,run:AgentRunState,input:IndexedPageReadInput,knownScope?:ResearchSearchScope,byteShare?:number,memo?:RecheckMemo):ReadCurrent {
    const scope=knownScope??this.scopeFor(principal,run,input.source,input.libraryId,memo);
    if(!scope||scope.libraryId!==input.libraryId||(scope.sources!==null&&!scope.sources.some(s=>sameResearchSource(s,input.source)))) fail("tool_not_allowed");
    const remote = this.devicePage?.current(principal.accountId,input.libraryId,input.source,input.physicalPage,input.pageTextId)
      ?? this.devicePage?.current(principal.accountId,input.libraryId,input.source,input.physicalPage);
    const actual=remote ? input.source : once(memo,`actual:${input.libraryId}:${input.source.resourceId}`,()=>this.actualSource(principal,input.libraryId,input.source.resourceId));
    if(!sameResearchSource(actual,input.source)) fail("source_changed");
    once(memo,`correction:${actual.resourceId}:${actual.sourceId}:${input.physicalPage}`,()=>this.noCorrection(principal,actual,input.physicalPage));
    // A coordinate read resolves the actual current immutable representation.
    // An explicit opaque ID remains an exact precondition, with no fallback.
    const page=once(memo,`page:${input.libraryId}:${actual.resourceId}:${actual.sourceId}:${input.physicalPage}:${input.pageTextId??""}`,()=>{
      const found=remote ?? this.repository.researchPage(input.libraryId,actual.resourceId,actual.sourceId,input.physicalPage,input.pageTextId??null);
      if (found && input.pageTextId && found.pageTextId !== input.pageTextId) fail("source_changed");
      if(found&&(!found.text.isWellFormed()||digest(found.text)!==found.textDigest)) fail("source_changed");
      return found;
    });
    if(!page&&input.pageTextId===undefined) fail("context_unavailable","no_text");
    if(!page) fail("source_changed");
    // A model cannot know a page's length: a new read's range is shortened to the text that exists and to this call's bounds (16,000 units,
    // and its share of 256 KiB across the call's pages), never across a surrogate pair; the receipt records exactly what was read, so the
    // model can continue from there. A range starting past the text is still refused, and revalidation (no share) reads exact ranges.
    const start=input.range?.start??0;
    let end=Math.min(input.range?.end??page.text.length,page.text.length);
    if(byteShare!==undefined&&start<end){
      end=Math.min(end,start+INDEXED_READER_LIMITS.textUnits);
      for(let bytes=Buffer.byteLength(page.text.slice(start,end),"utf8");bytes>byteShare&&end>start;bytes=Buffer.byteLength(page.text.slice(start,end),"utf8"))
        end=start+Math.max(0,Math.min(end-start-1,Math.floor((end-start)*byteShare/bytes)));
    }
    if(end>start&&end<page.text.length&&!scalar(page.text,end))end--;
    const selected={start,end};
    if(selected.end>page.text.length||selected.start>selected.end||(selected.start===selected.end&&page.text.length!==0)||
      !scalar(page.text,selected.start)||!scalar(page.text,selected.end)) fail("invalid_input",start>0&&start>=page.text.length?"past_end":undefined);
    if(!this.windows(scope,actual,page).some(w=>selected.start>=w.start&&selected.end<=w.end)) fail("context_unavailable","outside_selection");
    const text=page.text.slice(selected.start,selected.end);
    if(text.length>INDEXED_READER_LIMITS.textUnits||Buffer.byteLength(text,"utf8")>INDEXED_READER_LIMITS.totalBytes) fail("budget_exhausted");
    if(text.length && !remote) {
      // Reuse the existing Core passage service's membership/current-generation
      // reload; native/shared representation selection must match this exact row.
      const chunks:{pageTextId:string;start:number;end:number}[]=[];
      for(let at=selected.start;at<selected.end;) {
        let end=Math.min(at+LIBRARY_PASSAGE_LIMITS.passageChars,selected.end);
        if(!scalar(page.text,end)) end--;
        chunks.push({pageTextId:page.pageTextId,start:at,end});at=end;
      }
      // One reload per batch the passage service accepts, not one per chunk.
      let reloaded="";
      for(let index=0;index<chunks.length;) {
        const batch:typeof chunks=[];let chars=0;
        while(index<chunks.length&&batch.length<LIBRARY_PASSAGE_LIMITS.passages&&chars+chunks[index]!.end-chunks[index]!.start<=LIBRARY_PASSAGE_LIMITS.totalChars) {
          chars+=chunks[index]!.end-chunks[index]!.start;batch.push(chunks[index++]!);
        }
        const resolved=this.search.resolvePassages(principal.accountId,input.libraryId,batch);
        if(resolved.length!==batch.length||resolved.some(passage=>passage.sourceId!==actual.sourceId)) fail("source_changed");
        reloaded+=resolved.map(passage=>passage.text).join("");
      }
      if(reloaded!==text) fail("source_changed");
    }
    return {input:{...input,source:actual},page,text,start:selected.start,end:selected.end};
  }
  private receipt(current:ReadCurrent):SourceReadInput {
    return {source:current.input.source,visibility:"source_inherited",
      origin:current.page.derivation==="native_text"
        ?{kind:"native_text",pageTextId:current.page.pageTextId,textDigest:current.page.textDigest,producerRevision:current.page.producerRevision}
        :{kind:"shared_ocr",pageTextId:current.page.pageTextId,textDigest:current.page.textDigest,producerRevision:current.page.producerRevision,corrected:current.page.derivation==="donated_transcription",
          ...(current.page.contributor && {contributor:current.page.contributor})},
      location:{kind:"page_text",physicalPage:current.page.physicalPage,start:current.start,end:current.end},
      contentSha256:digest(current.text),contentBytes:Buffer.byteLength(current.text,"utf8")};
  }
  private publish(context:CoreExecutionContext,current:ReadCurrent[]):IndexedEvidenceRead[] {
    if(current.reduce((n,c)=>n+Buffer.byteLength(c.text,"utf8"),0)>INDEXED_READER_LIMITS.totalBytes) fail("budget_exhausted");
    if(!current.length) return [];
    const receipts=this.store.recordReads(context,current.map(c=>this.receipt(c)));
    if(receipts.length!==current.length) fail("source_changed");
    return current.map((c,i)=>({evidenceId:receipts[i]!.id,receipt:receipts[i]!,text:c.text,
      representation:{kind:c.page.derivation==="native_text"?"native_text":"shared_ocr",truncated:c.page.truncated}}));
  }
  readPage(context:CoreExecutionContext,value:unknown):IndexedEvidenceRead {
    const input=parseIndexedPageRead(value);
    return this.store.inRunTransaction(context,run=>this.publish(context,[this.current(this.principal(context),run,input,undefined,INDEXED_READER_LIMITS.totalBytes)])[0]!);
  }
  /** Binds an advisory browser selection to an exact shared representation. The text is not stored in the run. */
  locateSharedSelection(libraryId: string, source: SourceVersion, physicalPage: number, text: string, accountId?:string): SelectionHandle | null {
    if (!text.trim() || text.length > MAX_AUTOMATIC_SELECTION) return null;
    const page = (accountId && this.devicePage?.current(accountId,libraryId,source,physicalPage)) || this.repository.researchPage(libraryId, source.resourceId, source.sourceId, physicalPage);
    if (!page || digest(page.text) !== page.textDigest) return null;
    const start = page.text.indexOf(text);
    if (start < 0 || page.text.indexOf(text, start + 1) >= 0) return null;
    const end = start + text.length;
    if (!scalar(page.text, start) || !scalar(page.text, end)) return null;
    return { id: "reader_selection", revision: 1, source, physicalPage, textRevision: page.pageTextId, start, end };
  }

  /** Verify a frozen excerpt without publishing text or issuing another evidence receipt. */
  async withVerifiedSelection<T extends object>(context:CoreExecutionContext, work:()=>T):Promise<T> {
    const verify=()=>this.store.inRunTransaction(context,run=>{
      const reader=run.envelope.workspace.reader, selected=reader?.selections[0];
      if (run.envelope.scope.kind!=="reader_selection" || !reader || !selected ||
          selected.physicalPage!==reader.physicalPage || !sameResearchSource(selected.source,reader.source)) fail("context_unavailable");
      this.currentReaderRepresentation(this.principal(context),run,true);
      return work();
    });
    if (!this.devicePage) return verify();
    const {reader,navigation}=this.store.inRunTransaction(context,run=>run.envelope.workspace);
    if (!reader || !navigation.libraryId) fail("context_unavailable");
    return await this.devicePage.run(context.authenticatedAccountId,reader.source,navigation.libraryId,reader.physicalPage,
      verify,()=>fail("context_unavailable"),reader.selections[0]?.textRevision) ?? fail("context_unavailable");
  }
  /** Read the frozen page from current Core rows. UI readiness is advisory. */
  readCurrentPage(context: CoreExecutionContext, privateReader: ResearchSourceReader, selectionOnly = false): EvidenceRead | IndexedEvidenceRead {
    return this.store.inRunTransaction(context, run => {
      const principal = this.principal(context);
      const page = this.currentReaderRepresentation(principal, run, selectionOnly);
      return page.kind === "indexed" ? this.publish(context, [page.current])[0]! : privateReader.readFrozenPageOcr(context, page);
    });
  }
  private currentReaderRepresentation(principal: ResearchAgentPrincipal, run: AgentRunState, selectionOnly = false) {
    const { source, physicalPage, libraryId } = this.scopes.authorizeReaderPageForPrincipal(principal, run);
    const { resourceId, sourceId } = source;
    const scope = libraryId === null ? null : readerSearchScope(libraryId, source);
    // A selection read returns exactly the verified range, whatever the tool set; legacy automatic runs read only shared text.
    if (run.envelope.registryVersion === AUTOMATIC_REGISTRY || selectionOnly) {
      if (libraryId === null || !scope) fail("tool_not_allowed");
      const selected = selectionOnly ? run.envelope.workspace.reader?.selections[0] : undefined;
      if (selectionOnly && !selected) fail("context_unavailable");
      const input = { libraryId, source, physicalPage,
        ...(selected ? { pageTextId: selected.textRevision, range: { start: selected.start, end: selected.end } } : {}) };
      const current = this.current(principal, run, input, scope, INDEXED_READER_LIMITS.totalBytes);
      if (selected && (current.start !== selected.start || current.end !== selected.end)) fail("source_changed");
      return { kind: "indexed" as const, current };
    }
    const [privatePage] = scope === null
      ? this.repository.researchDiscoverAccountPrivate(principal.accountId, resourceId, sourceId, physicalPage, 1)
      : this.repository.researchDiscoverPrivate(principal.accountId, [scope], resourceId, sourceId, physicalPage, 1);
    if (libraryId !== null && scope !== null && !privatePage?.authoritative) {
      try {
        return { kind: "indexed" as const, current: this.current(principal, run, { libraryId, source, physicalPage }, scope, INDEXED_READER_LIMITS.totalBytes) };
      } catch (error) {
        if (!(error instanceof ResearchIndexedReadError) || error.code !== "context_unavailable" || error.details) throw error;
      }
    }
    if (!privatePage?.textAvailable) fail("context_unavailable");
    return { kind: "private_ocr" as const, source, physicalPage, resultId: privatePage.resultId, resultRevision: privatePage.revision };
  }
  /** Reject an old answer if a still-readable result has been superseded by the Reader's current representation. */
  revalidateDialoguePage(principal: ResearchAgentPrincipal, runId: string, receiptId: string, privateReader: ResearchSourceReader): SourceReadReceipt {
    return this.persistence.runInTransaction(() => {
      const run = this.store.load(principal, runId), receipt = this.store.receiptForPrincipal(principal, runId, receiptId);
      const selected = this.currentReaderRepresentation(principal, run), origin = receipt.origin;
      if (selected.kind === "private_ocr") {
        if (origin.kind !== "private_ocr" || origin.resultId !== selected.resultId || origin.resultRevision !== selected.resultRevision) fail("source_changed");
        return privateReader.revalidateForApproval(principal, runId, receiptId).receipt;
      }
      if (!("pageTextId" in origin) || origin.pageTextId !== selected.current.page.pageTextId) fail("source_changed");
      return this.validate(principal, run, receipt).receipt;
    });
  }
  /** Prepares a verified projection; no receipt/charge is minted until the
   * mixed search publishes its one ordered Core batch. */
  preparePage(context:CoreExecutionContext,value:unknown):{text:string;input:SourceReadInput;representation:IndexedEvidenceRead["representation"]} {
    const input=parseIndexedPageRead(value);
    return this.store.inRunTransaction(context,run=>{
      const current=this.current(this.principal(context),run,input);
      return {text:current.text,input:this.receipt(current),representation:{kind:current.page.derivation==="native_text"?"native_text":"shared_ocr",truncated:current.page.truncated}};
    });
  }
  correctionSearch(privateReader:ResearchSourceReader):ResearchPrivateCorrectionSearch {
    return new ResearchPrivateCorrectionSearch(this.repository,this.scopes,this.store,this,privateReader);
  }
  searchWithCorrections(context:CoreExecutionContext,value:unknown,privateReader:ResearchSourceReader):Promise<ResearchCombinedSearchResult> {
    return this.correctionSearch(privateReader).searchPassages(context,value);
  }
  private pageInputs(value:unknown, passages=false):IndexedPageReadInput[] {
    object(value,["pages"]);
    const pages=list(value.pages,passages ? RESEARCH_SEARCH_WINDOW.max : INDEXED_READER_LIMITS.pages);
    if(!pages.length) fail("invalid_input");
    const inputs=pages.map(parseIndexedPageRead);
    if (passages && inputs.some(input=>!input.range || !input.pageTextId)) fail("invalid_input");
    return inputs;
  }
  private readBatch(context:CoreExecutionContext,inputs:IndexedPageReadInput[],allowed?: (run: AgentRunState) => boolean):IndexedEvidenceRead[] {
    const share = Math.floor(INDEXED_READER_LIMITS.totalBytes / inputs.length), memo:RecheckMemo = new Map();
    return this.store.inRunTransaction(context,run=>{
      if (allowed && !allowed(run)) fail("tool_not_allowed");
      return this.publish(context,inputs.map(input=>this.current(this.principal(context),run,input,undefined,share,memo)));
    });
  }
  readPages(context:CoreExecutionContext,value:unknown):IndexedEvidenceRead[] {
    return this.readBatch(context,this.pageInputs(value));
  }
  async readToolPages(context: CoreExecutionContext, value: unknown, mayReadDeviceSources?: (run: AgentRunState) => boolean,
    mode: "pages" | "passages" = "pages"): Promise<IndexedEvidenceRead[]> {
    const inputs = this.pageInputs(value,mode === "passages"), device = this.devicePage;
    if (!device) return this.readBatch(context,inputs);
    const principal = this.principal(context);
    this.store.inRunTransaction(context, run => {
      if (!mayReadDeviceSources?.(run) || !["auto","library","objects","project"].includes(run.envelope.scope.kind)) fail("tool_not_allowed");
      for (const input of inputs) {
        const grant = this.scopes.deviceSourceScope(principal,run,input.source,input.libraryId);
        const allowed = sourceSearchScope(run,input.source,grant);
        if (!allowed.wholeSources?.length && !allowed.selections.some(selection => selection.physicalPage === input.physicalPage &&
          (!input.range || selection.start <= input.range.start && input.range.start < selection.end))) fail("context_unavailable");
      }
    });
    // Bind each remote page before entering SQLite. Publish the batch only when every requested source and range is still valid.
    const bind = async (index: number): Promise<IndexedEvidenceRead[]> => {
      if (context.signal.aborted) fail("cancelled");
      const input = inputs[index];
      if (!input) return this.readBatch(context,inputs,mayReadDeviceSources);
      if (device.current(principal.accountId,input.libraryId,input.source,input.physicalPage,input.pageTextId)) return bind(index+1);
      const result = await device.run(principal.accountId,input.source,input.libraryId,input.physicalPage,()=>bind(index+1),undefined,input.pageTextId);
      return result ?? fail(input.pageTextId ? "source_changed" : "context_unavailable");
    };
    return bind(0);
  }
  /** Reads every page of a call that can be read and names the others with a reason. Each page keeps its own checks and receipt.
   * A call that reads nothing and contains only refusals fails with the first refusal. */
  async readAvailablePages(context: CoreExecutionContext, value: unknown, mayReadDeviceSources?: (run: AgentRunState) => boolean):
    Promise<{ reads: IndexedEvidenceRead[]; unavailable: UnavailablePage[] }> {
    const inputs = this.pageInputs(value), device = this.devicePage, principal = this.principal(context);
    const refused = new Map<number, { error: unknown; reason: PageGap }>();
    const refuse = (index: number, error: unknown) => {
      const reason = pageGap(error);
      if (!reason) throw error;
      refused.set(index,{ error, reason });
    };
    const read = () => {
      const share = Math.floor(INDEXED_READER_LIMITS.totalBytes / inputs.length), memo:RecheckMemo = new Map();
      return this.store.inRunTransaction(context,run=>{
        if (device && !mayReadDeviceSources?.(run)) fail("tool_not_allowed");
        const current = inputs.flatMap((input,index)=>{
          if (refused.has(index)) return [];
          try { return [this.current(principal,run,input,undefined,share,memo)]; }
          catch (error) { refuse(index,error); return []; }
        });
        return this.publish(context,current);
      });
    };
    if (device) this.store.inRunTransaction(context, run => {
      if (!mayReadDeviceSources?.(run) || !["auto","library","objects","project"].includes(run.envelope.scope.kind)) fail("tool_not_allowed");
      for (const [index,input] of inputs.entries()) {
        try {
          const grant = this.scopes.deviceSourceScope(principal,run,input.source,input.libraryId);
          const allowed = sourceSearchScope(run,input.source,grant);
          if (!allowed.wholeSources?.length && !allowed.selections.some(selection => selection.physicalPage === input.physicalPage &&
            (!input.range || selection.start <= input.range.start && input.range.start < selection.end))) fail("context_unavailable","outside_selection");
        } catch (error) { refuse(index,error); }
      }
    });
    // Bind each remote page before entering SQLite. A page the host cannot supply is named and the next one is bound.
    const bind = async (index: number): Promise<IndexedEvidenceRead[]> => {
      if (context.signal.aborted) fail("cancelled");
      const input = inputs[index];
      if (!input) return read();
      if (!device || refused.has(index) || device.current(principal.accountId,input.libraryId,input.source,input.physicalPage,input.pageTextId)) return bind(index+1);
      const skip = (gap?: PageGap) => {
        refuse(index,new ResearchIndexedReadError(input.pageTextId ? "source_changed" : "context_unavailable",undefined,input.pageTextId ? undefined : gap));
        return bind(index+1);
      };
      return await device.run(principal.accountId,input.source,input.libraryId,input.physicalPage,()=>bind(index+1),()=>skip("no_text"),input.pageTextId) ?? skip();
    };
    const wanted = inputs.filter((_,index)=>!refused.has(index));
    const reads = await (device?.together ? device.together(principal.accountId,wanted,()=>bind(0)) : bind(0)), missing = [...refused].sort(([a],[b])=>a-b);
    if (!reads.length && !missing.some(([,{reason}])=>PAGE_STATES.has(reason))) throw missing[0]![1].error;
    return { reads, unavailable: missing.map(([index,{reason}])=>({ sourceId:inputs[index]!.source.sourceId, page:inputs[index]!.physicalPage, reason })) };
  }
  searchPassages(context:CoreExecutionContext,value:unknown):IndexedSearchResult {
    object(value,["query"],["libraryId","projectId","limit"]);
    if(typeof value.query!=="string"||!value.query.trim()||value.query.length>INDEXED_READER_LIMITS.queryChars||!value.query.isWellFormed()||value.query.includes("\0")) fail("invalid_input");
    if(value.libraryId!==undefined) id(value.libraryId); if(value.projectId!==undefined) id(value.projectId);
    const limit=value.limit??INDEXED_READER_LIMITS.pages; integer(limit,1,INDEXED_READER_LIMITS.pages);
    const query=value.query.trim(),terms=queryTerms(query);
    if(!terms.length) fail("invalid_input");
    const filters={...(value.libraryId===undefined?{}:{libraryId:value.libraryId}),...(value.projectId===undefined?{}:{projectId:value.projectId})};
    return this.store.inRunTransaction(context,run=>{
      const principal=this.principal(context),resolved=this.scopes.resolveSearch(context,run,filters);
      this.repository.refreshIndex();
      const windows=new Map<string,{page:ResearchIndexedPage;scope:ResearchSearchScope;source:SourceVersion;start:number;end:number}>();
      const rankedPages:{page:ResearchIndexedPage;scope:ResearchSearchScope}[]=[],selectedPages:{page:ResearchIndexedPage;scope:ResearchSearchScope}[]=[];
      let serial=0,candidateBytes=0;
      for(const scope of resolved.scopes) {
        const pages=this.repository.researchSearchPages({accountId:principal.accountId,libraryId:scope.libraryId,match:matchAny(terms),sources:scope.wholeSources,limit:INDEXED_READER_LIMITS.pageCandidates});
        rankedPages.push(...pages.map(page=>({page,scope})));
        rankedPages.sort((a,b)=>a.page.rank-b.page.rank||a.page.pageTextId.localeCompare(b.page.pageTextId));
        rankedPages.splice(INDEXED_READER_LIMITS.pageCandidates);
        // Every selection page is read before lexical ranking. Query words on
        // other pages/outside its range cannot consume its candidate budget.
        for(const selection of scope.selections) {
          if(scope.wholeSources?.some(s=>sameResearchSource(s,selection.source))) continue;
          if(this.repository.researchPrivateCorrections(principal.accountId,selection.source.resourceId,selection.source.sourceId,selection.physicalPage).length) continue;
          const page=this.repository.researchPage(scope.libraryId,selection.source.resourceId,selection.source.sourceId,selection.physicalPage);
          if(page&&!selectedPages.some(p=>p.page.pageTextId===page.pageTextId)) selectedPages.push({page,scope});
        }
      }
      const allPages=[...rankedPages,...selectedPages.filter(p=>!rankedPages.some(r=>r.page.pageTextId===p.page.pageTextId))];
      for(const {page,scope} of allPages) {
          const s=this.actualSource(principal,scope.libraryId,page.resourceId);
          if(s.sourceId!==page.sourceId) fail("source_changed");
          if(!page.text.isWellFormed()||digest(page.text)!==page.textDigest) fail("source_changed");
          for(const w of this.windows(scope,s,page)) {
            if(w.end>page.text.length||!scalar(page.text,w.start)||!scalar(page.text,w.end)) fail("source_changed");
            candidateBytes+=Buffer.byteLength(page.text.slice(w.start,w.end),"utf8");
            if(candidateBytes>INDEXED_READER_LIMITS.candidateBytes) fail("budget_exhausted");
            windows.set("window-"+ ++serial,{page,scope,source:s,...w});
          }
      }
      const candidates:{key:string;start:number;end:number;score:number}[]=[];
      const questionTokens=new Set(tokenize(query));
      for(const [key,w] of windows) {
        const text=w.page.text.slice(w.start,w.end);
        // Existing general retrieval omits short noisy pages. An explicit
        // selection is already located evidence, so short selections remain searchable.
        if([...text.replace(/\s/gu,"")].length<20&&pageTokens(text).some(t=>questionTokens.has(t))) candidates.push({key,start:0,end:text.length,score:1});
      }
      const retrieved=retrievePassages([...windows].map(([key,w])=>({page:w.page.physicalPage,text:w.page.text.slice(w.start,w.end),document:key})),query);
      candidates.push(...retrieved.map(p=>({key:p.document!,start:p.start,end:p.end,score:p.score})));
      candidates.sort((a,b)=>b.score-a.score||a.key.localeCompare(b.key)||a.start-b.start);
      const picked:ReadCurrent[]=[],perResource=new Map<string,number>();
      for(const c of candidates) {
        if(picked.length>=limit) break;
        const w=windows.get(c.key)!,start=w.start+c.start,end=w.start+c.end;
        if((perResource.get(w.source.resourceId)??0)>=3||picked.some(p=>p.page.pageTextId===w.page.pageTextId&&p.start<end&&start<p.end)) continue;
        const current=this.current(principal,run,{libraryId:w.scope.libraryId,source:w.source,physicalPage:w.page.physicalPage,pageTextId:w.page.pageTextId,range:{start,end}},w.scope);
        if(picked.reduce((n,p)=>n+p.text.length,0)+current.text.length>12000) continue;
        picked.push(current);perResource.set(w.source.resourceId,(perResource.get(w.source.resourceId)??0)+1);
      }
      return {reads:this.publish(context,picked),indexedOnly:true,limitations:["private_correction_search_not_implemented"],unsupportedAccountResources:resolved.unsupportedAccountResources+resolved.accountSources.length};
    });
  }
  private validate(principal:ResearchAgentPrincipal,run:AgentRunState,receipt:SourceReadReceipt,memo?:RecheckMemo):IndexedEvidenceRead {
    if(receipt.visibility!=="source_inherited"||!["native_text","shared_ocr"].includes(receipt.origin.kind)||receipt.location.kind!=="page_text") fail("source_changed");
    if(receipt.origin.kind!=="native_text"&&receipt.origin.kind!=="shared_ocr") fail("source_changed");
    const { source } = receipt, { physicalPage, start, end } = receipt.location;
    const { pageTextId } = receipt.origin;
    let libraryId: string, scope: ResearchSearchScope | undefined;
    const open = run.envelope.workspace.reader;
    if (run.envelope.scope.kind === "reader_page" || run.envelope.scope.kind === "reader_selection" ||
      (run.envelope.scope.kind === "auto" && this.devicePage && open && sameResearchSource(open.source,source) && open.physicalPage === physicalPage)) {
      const authorized = this.scopes.authorizeReaderPageForPrincipal(principal, run, { source, physicalPage });
      if (authorized.libraryId === null) fail("source_changed");
      if (run.envelope.scope.kind === "reader_selection" && !run.envelope.workspace.reader?.selections.some(selected =>
        selected.textRevision === pageTextId && selected.start === start && selected.end === end)) fail("source_changed");
      libraryId = authorized.libraryId;
      scope = readerSearchScope(libraryId, source);
    } else {
      scope = this.scopeFor(principal, run, source, undefined, memo);
      libraryId = scope?.libraryId ?? fail("tool_not_allowed");
    }
    const current=this.current(principal,run,{libraryId,source,physicalPage,pageTextId:receipt.origin.pageTextId,range:{start,end}},scope,undefined,memo);
    const expected=this.receipt(current);
    if(JSON.stringify(expected.origin)!==JSON.stringify(receipt.origin)||expected.contentSha256!==receipt.contentSha256||expected.contentBytes!==receipt.contentBytes) {
      // Origin key ordering is irrelevant; compare real fields below instead.
      if(expected.origin.kind!==receipt.origin.kind||!("pageTextId" in expected.origin)||expected.origin.pageTextId!==receipt.origin.pageTextId||
        (expected.origin.kind==="shared_ocr" && receipt.origin.kind==="shared_ocr" &&
          (expected.origin.corrected!==receipt.origin.corrected || expected.origin.contributor!==receipt.origin.contributor))||
        expected.origin.textDigest!==receipt.origin.textDigest||expected.origin.producerRevision!==receipt.origin.producerRevision||
        expected.contentSha256!==receipt.contentSha256||expected.contentBytes!==receipt.contentBytes) fail("source_changed");
    }
    return {evidenceId:receipt.id,receipt,text:current.text,representation:{kind:current.page.derivation==="native_text"?"native_text":"shared_ocr",truncated:current.page.truncated}};
  }
  revalidate(context:CoreExecutionContext,receiptId:unknown,memo?:RecheckMemo):IndexedEvidenceRead {
    id(receiptId);
    return this.store.inRunTransaction(context,run=>this.validate(this.principal(context),run,this.store.getReceipt(context,receiptId),memo));
  }
  revalidateReceipts(context:CoreExecutionContext,receiptIds:unknown):SourceReadReceipt[] {
    const values=list(receiptIds,INDEXED_READER_LIMITS.receiptIds);
    for(const value of values) id(value);
    const ids=values as string[];
    if(new Set(ids).size!==ids.length) fail("invalid_input");
    const memo:RecheckMemo=new Map();
    return this.store.inRunTransaction(context,run=>ids.map(value=>this.validate(this.principal(context),run,this.store.getReceipt(context,value),memo).receipt));
  }
  /** Pure read for the human approval route while the run has no execution lease. */
  revalidateForApproval(principal:ResearchAgentPrincipal,runId:string,receiptId:unknown):IndexedEvidenceRead {
    id(runId);id(receiptId);
    return this.persistence.runInTransaction(()=>{
      const run=this.store.load(principal,runId),receipt=this.store.receiptForPrincipal(principal,runId,receiptId);
      return this.validate(principal,run,receipt);
    });
  }
}
