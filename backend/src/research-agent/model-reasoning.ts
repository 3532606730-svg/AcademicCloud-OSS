import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SourceVersion, AgentRunState, Json } from "./contracts.js";
import { CHAT_REASONING_SIGNATURE } from "./provider-model.js";
import type { ResearchAgentPrincipal, ResearchAgentStore } from "./store.js";
import type { ResearchReadEvidence } from "./read-tools.js";
import { isStrictEvidenceScope } from "./contracts.js";
import { sameDialogueScope } from "./scoped-dialogue.js";
import { sameResearchSource } from "./project-scope.js";
import { isLibraryListing } from "./v1-workstation-contract.js";

const PAGE = 65_536;
// Readings one after another share lane zero with the lead. Exclude their reserved
// step namespace before counting or paginating, retaining legacy foreground IDs.
const foregroundRows = ` FROM research_agent_model_steps s JOIN research_agent_model_step_outputs o USING(account_id,run_id,step_id)
  WHERE s.account_id=? AND s.run_id=? AND s.state='completed'
    AND s.local_branch=0 AND s.research_branch=0 AND s.step_id NOT GLOB 'investigate-*'`;
// Provider steps store one compact public text block, optionally after the thinking block.
// A turn can announce its plan while discovering tools. Select only this block. Never serialize signatures, tool inputs, results or terminal answers.
const activityRows = foregroundRows + ` AND s.tool_calls>0
    AND json_extract(o.output_json,'$[#-1].reason')='tool_calls'
    AND json_extract(o.output_json,'$[#-2].kind')='tool_call'
    AND (json_extract(o.output_json,'$[0].kind')='text_delta' OR
      (json_extract(o.output_json,'$[0].kind')='reasoning' AND json_extract(o.output_json,'$[1].kind')='text_delta'))`;
const NOTE_CHARS = 4000;
function publicNote(text:string) {
  const kept: string[]=[];
  let code=false;
  for (const line of text.trim().split("\n")) {
    if (/^\s*```/u.test(line)) { code=!code; continue; }
    // A line with internal names, identifiers or arguments is left out as a whole instead of rewriting a model statement.
    if (!code && !/[{}]|[a-z0-9]+_[a-z0-9]+|\b(?:sourceId|resourceId|artifactId|libraryId|projectId|physicalPage|toolCallId|receiptId|runId|stepId|toolName)\b|[a-f0-9]{24,}/iu
      .test(line.replace(/https?:\/\/[^\s)\]>]+/giu,""))) kept.push(line);
  }
  const note=kept.join("\n").replace(/\n{3,}/gu,"\n\n").trim();
  return /\p{L}/u.test(note) ? note.length>NOTE_CHARS ? note.slice(0,NOTE_CHARS-1).toWellFormed()+"…" : note : null;
}
const rows = foregroundRows + ` AND s.dialect=?
    AND json_extract(o.output_json,'$[0].kind')='reasoning' AND json_type(o.output_json,'$[0].text')='text'
    AND length(json_extract(o.output_json,'$[0].text'))>0 AND (s.dialect='anthropic' OR json_extract(o.output_json,'$[0].signature')=?)`;
type Locator = {resourceId:string;sourceId:string;artifactId?:string;artifactVersionId?:string};
type ResolvedSource = {source:SourceVersion;libraryId:string|null};
/** Without source it asks for the Library as a whole. */
type CheckCurrentSource = (actual:{source?:SourceVersion;libraryId:string|null})=>void;
interface Authority {
  workspace(principal:ResearchAgentPrincipal,run:AgentRunState):Promise<boolean>;
  review(principal:ResearchAgentPrincipal,run:AgentRunState,callId:string,sourceRead:(name:string,result:Json)=>Promise<boolean|null>):Promise<boolean>;
  member(account:string,library:string): Promise<boolean>;
  source(principal:ResearchAgentPrincipal,locator:Locator):Promise<ResolvedSource|null>;
}
const object = (value:unknown):value is Record<string,unknown> => !!value && typeof value==="object" && !Array.isArray(value);
/** A private, read-only projection of the public thinking field on an authenticated provider reply. */
export class ResearchModelReasoning {
  constructor(private readonly db:SqliteDatabase,private readonly store:ResearchAgentStore,
    private readonly evidence:Pick<ResearchReadEvidence,"withDeviceEvidence"|"revalidateForApproval">,private readonly authority:Authority) {}
  private dialect(run:AgentRunState) {
    if(run.envelope.devicePageOcr || run.envelope.retainedDesktopOcrId) return null;
    const wire=run.envelope.provider.dialect;
    return wire==="openai_chat_completions" ? "openai" : wire==="anthropic_messages" ? "anthropic" : null;
  }
  count(p:ResearchAgentPrincipal,run:AgentRunState) {
    const dialect=this.dialect(run);
    if (!dialect) return 0;
    return this.db.prepare<[string,string,string,string],{n:number}>("SELECT count(*) n"+rows)
      .get(p.accountId,run.envelope.runId,dialect,CHAT_REASONING_SIGNATURE)!.n;
  }
  activityCount(p:ResearchAgentPrincipal,run:AgentRunState) {
    if (run.envelope.devicePageOcr || run.envelope.retainedDesktopOcrId) return 0;
    return this.db.prepare<[string,string],{n:number}>("SELECT count(*) n"+activityRows).get(p.accountId,run.envelope.runId)!.n;
  }
  async activity(p:ResearchAgentPrincipal,runId:string) {
    const run=this.store.load(p,runId);
    const activity:string[]=[];
    if (run.envelope.devicePageOcr || run.envelope.retainedDesktopOcrId) return {activity};
    const notes=this.db.prepare<[string,string],{started:string;receipts:string;text:string}>(`SELECT s.started_at started,
      s.evidence_receipt_ids_json receipts, substr(CASE WHEN json_extract(o.output_json,'$[0].kind')='text_delta'
        THEN json_extract(o.output_json,'$[0].text') ELSE json_extract(o.output_json,'$[1].text') END,1,${2*NOTE_CHARS}) text`
      +activityRows+" ORDER BY s.rowid").all(p.accountId,runId);
    if (!notes.length || !await this.historyAllowed(p,run,true)) return {activity};
    const permits=await this.dependencies(p,run,undefined,true);
    for (const row of notes) {
      const note=typeof row.text==="string" && publicNote(row.text);
      if (note && note!==activity.at(-1) && await permits(row.started,JSON.parse(row.receipts))) activity.push(note);
    }
    this.store.load(p,runId);
    return {activity};
  }
  async read(p:ResearchAgentPrincipal,runId:string,offset:number) {
    const empty={steps:[] as {stepId:string;text:string}[],nextOffset:null as number|null};
    const run=this.store.load(p,runId),dialect=this.dialect(run);
    if (!dialect) return empty;
    const params:[string,string,string,string]=[p.accountId,runId,dialect,CHAT_REASONING_SIGNATURE];
    const steps=this.db.prepare<typeof params,{id:string;chars:number;started:string;receipts:string}>("SELECT s.step_id id,s.started_at started,s.evidence_receipt_ids_json receipts,length(json_extract(o.output_json,'$[0].text')) chars"+rows+" ORDER BY s.rowid").all(...params);
    // Fit complete small steps into one response. A very long step continues at a Unicode character boundary.
    const selected:{id:string;start:number;length:number;started:string;receipts:string}[]=[];
    let cursor=0,remaining=PAGE;
    for(const step of steps) {
      for(let start=0;start<step.chars;start+=PAGE,cursor++) {
        const length=Math.min(PAGE,step.chars-start);
        if(cursor<offset || remaining<length) continue;
        if(cursor!==offset+selected.length) continue;
        selected.push({id:step.id,start,length,started:step.started,receipts:step.receipts});
        remaining-=length;
      }
    }
    if(!selected.length) return empty;
    if(!await this.historyAllowed(p,run,false)) return empty;
    const permits=await this.dependencies(p,run);
    const read=this.db.prepare<[number,number,...typeof params,string],{text:string}>("SELECT substr(json_extract(o.output_json,'$[0].text'),?,?) text"+rows+" AND s.step_id=?");
    const visible:{stepId:string;text:string}[]=[];
    for(const chunk of selected) {
      if(!await permits(chunk.started,JSON.parse(chunk.receipts) as string[])) continue;
      visible.push({stepId:chunk.id,text:read.get(chunk.start+1,chunk.length,...params,chunk.id)!.text});
    }
    this.store.load(p,runId);
    return {steps:visible,nextOffset:offset+selected.length<cursor ? offset+selected.length : null};
  }
  private async historyAllowed(p:ResearchAgentPrincipal,run:AgentRunState,excludePrivateOcr:boolean) {
    const history=this.store.getConversation(p,run.envelope.conversationId).messages;
    // Prior assistant answers may have been included in this turn.
    for(const message of history) {
      if(message.turnId===run.envelope.turnId) break;
      if(message.role!=="assistant" || !message.runId || !message.content || message.state!=="complete") continue;
      const previous=this.store.load(p,message.runId);
      // Only immutable mismatches prove that a strict turn could not have inherited this answer.
      // Re-projecting with today's permissions would also drop evidence revoked after dispatch.
      if (isStrictEvidenceScope(run.envelope.scope) && !sameDialogueScope(previous.envelope, run.envelope)) continue;
      const permits=await this.dependencies(p,previous,undefined,excludePrivateOcr);
      if(!await permits(null,this.store.receiptIds(p,message.runId))) return false;
    }
    return true;
  }
  /** Recheck search-derived dialogue even when a turn only saw titles or locators. */
  async permitsSearchHistory(p: ResearchAgentPrincipal, run: AgentRunState, checkCurrent?: CheckCurrentSource) {
    const searches = this.db.prepare<[string,string],{id:string}>(`SELECT call_id id FROM research_agent_tool_calls
      WHERE account_id=? AND run_id=? AND state='succeeded'
      AND tool_name IN ('list_deep_research_runs','global_hybrid_search','list_project_sources','search_indexed_passages')`)
      .all(p.accountId,run.envelope.runId);
    if (!searches.length) return true;
    try {
      const permits = await this.dependencies(p,run,searches,false,checkCurrent);
      return await permits(null,[]);
    } catch { return false; }
  }
  private async dependencies(p:ResearchAgentPrincipal,run:AgentRunState, selected?: {id:string;finished?:string}[],excludePrivateOcr=false,checkCurrent?:CheckCurrentSource) {
    const {workspace,scope,runId}=run.envelope;
    const library=scope.kind==="library" ? scope.libraryId : workspace.navigation.libraryId;
    if(run.envelope.devicePageOcr || run.envelope.retainedDesktopOcrId || !await this.authority.workspace(p,run)
      || library && !await this.authority.member(p.accountId,library)) return ()=>false;
    const versions=new Map<string,Promise<ResolvedSource|null>>();
    const verify=async(values:readonly unknown[],requireOriginalLibrary=true)=>{
      const sources=new Map<string,Locator>();
      const add=(value:unknown):boolean=>{
        if(!object(value)) return false;
        const src=object(value.source)?value.source:object(value.locator)?value.locator:value;
        const resourceId=src.resourceId??src.fileId;
        if(typeof resourceId!=="string" || typeof src.sourceId!=="string") return false;
        if ((src.artifactId !== undefined || src.artifactVersionId !== undefined)
          && (typeof src.artifactId !== "string" || typeof src.artifactVersionId !== "string")) return false;
        const locator={resourceId,sourceId:src.sourceId,...(typeof src.artifactId==="string"&&typeof src.artifactVersionId==="string"&&{artifactId:src.artifactId,artifactVersionId:src.artifactVersionId})};
        sources.set(JSON.stringify(locator),locator);
        return true;
      };
      if(!values.every(add)) return false;
      const locators=[...sources.values()];
      for(let i=0;i<locators.length;i+=4) {
        const verified=await Promise.all(locators.slice(i,i+4).map(async locator=>{
          const key=JSON.stringify(locator);
          let valid=versions.get(key);
          if(!valid) {
            valid=this.authority.source(p,locator).then(actual=>{
              if (!actual || actual.source.sourceId!==locator.sourceId || actual.source.resourceId!==locator.resourceId
                || (locator.artifactId && !sameResearchSource(actual.source,locator as SourceVersion))) return null;
              checkCurrent?.(actual);
              return actual;
            });
            versions.set(key,valid);
          }
          const actual=await valid;
          return !!actual && (!requireOriginalLibrary || !library || actual.libraryId===library);
        }));
        if(!verified.every(Boolean)) return false;
      }
      return true;
    };
    if (!await verify([...(workspace.reader?[workspace.reader.source]:[]),...workspace.navigation.selectedHoldings??[]])) return ()=>false;
    const checkSources=async(name:string,data:Json):Promise<boolean|null>=>{
      if(!object(data)) return null;
      // A replay of the original search checks its original grants. Also check each
      // edition against the next turn, including results outside the ranked window.
      // Collections and mixed results must still go through their original handler.
      if (checkCurrent) {
        if (name==="global_hybrid_search") {
          const hits=Array.isArray(data.hits) ? data.hits.filter(hit=>object(hit) &&
            (hit.kind==="library_page" || hit.kind==="library_holding")) : [];
          const books=object(data.cloudHoldings) ? data.cloudHoldings.items : undefined;
          // A list of a whole Library names no edition. Its Library is checked instead of every title.
          const listing=isLibraryListing(data);
          if (listing) checkCurrent({libraryId:typeof data.libraryId==="string" ? data.libraryId : null});
          const lists=[listing ? undefined : data.items,data.sources,data.libraryPageMatches,data.devicePageMatches,books].filter(Array.isArray);
          if (!await verify([...hits,...lists.flat()],false)) return false;
        }
        if (name==="list_project_sources" && Array.isArray(data.sources)
          && !await verify(data.sources.filter(row=>object(row) && row.ownership!=="unsupported"),false)) return false;
      }
      // Stored Library-only windows preserve their source locator even if the ranking or result format later changes.
      // Mixed search results use the original handler, which also checks current private project and collection authority.
      if(name==="global_hybrid_search" && library && !data.collectionId && !data.libraryCoverage && !data.sources) {
        const hits=data.hits, books=object(data.cloudHoldings)?data.cloudHoldings.items:undefined;
        if(!Array.isArray(hits) || !hits.every(hit=>object(hit) && (hit.kind==="library_page" || hit.kind==="library_holding"))) return null;
        if (Array.isArray(data.devicePageMatches) && data.devicePageMatches.some(page=>object(page)
          && !["shared_machine_ocr","shared_native_text","native_text"].includes(String(page.representation)))) return null;
        const lists=[data.libraryPageMatches,data.devicePageMatches,books].filter(list=>list!==undefined);
        if(!lists.every(Array.isArray)) return null;
        const sources=[...hits,...lists.flat()];
        if(!sources.length) return null;
        return verify(sources);
      }
      if(name==="global_hybrid_search" && library && data.observation==="current_library_search" && Array.isArray(data.items) && data.items.length)
        return verify(data.items);
      if(name==="search_indexed_passages" && (library || checkCurrent) && Array.isArray(data.documents) && data.documents.length) {
        // The registered passage handler rechecks the original search scope, which
        // can span Libraries. A navigation Library alone cannot describe it.
        if(!await verify(data.documents,scope.kind==="library")) return false;
      }
      return null;
    };
    const calls=selected ?? this.db.prepare<[string,string],{id:string;finished:string}>("SELECT call_id id,finished_at finished FROM research_agent_tool_calls WHERE account_id=? AND run_id=? AND state='succeeded' ORDER BY finished_at,rowid").all(p.accountId,runId);
    const checked=new Set<string>(),receipts=new Set<string>();
    return async (before:string|null,ids:readonly string[])=>{
      try {
        for(const call of calls) {
          if(before && call.finished && call.finished>before) break;
          if(checked.has(call.id)) continue;
          if(!await this.authority.review(p,run,call.id,checkSources)) return false;
          checked.add(call.id);
        }
        const unseen=ids.filter(id=>!receipts.has(id));
        if(excludePrivateOcr && unseen.some(id=>this.store.receiptForPrincipal(p,runId,id).origin.kind==="private_ocr")) return false;
        if(unseen.length) await this.evidence.withDeviceEvidence(p,runId,unseen,()=>{
          for(const id of unseen) this.evidence.revalidateForApproval(p,runId,id);
        });
        unseen.forEach(id=>receipts.add(id));
        return true;
      } catch { return false; }
    };
  }
}
