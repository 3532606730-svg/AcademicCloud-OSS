import { fontFace } from "@academiccloud/compute-contracts/manuscript-page-layout";
import type { AgentRunState, Json } from "./contracts.js";
import type { ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

export type DeviceFontCheck = (accountId:string, names:string[], external:boolean) => Promise<unknown>;
type Fields = Record<string,Json>;
const record = (value:Json | undefined):value is Fields => !!value && typeof value==="object" && !Array.isArray(value);
const key = (name:string) => name.normalize("NFC").toLowerCase();

function currentDraft(run:AgentRunState, value:Fields) {
  const {workspace:{navigation},scope}=run.envelope;
  const {word,manuscriptId,researchProjectId}=navigation;
  if (!word) return false;
  if (word.editionId) {
    const edition=value.edition;
    return scope.kind==="auto" && record(edition) && edition.id===word.editionId &&
      edition.sharedId===(word.sharedId??null) && edition.revision===word.revision;
  }
  const manuscript=value.manuscript;
  return (scope.kind==="auto" || (scope.kind==="project" && scope.projectId===researchProjectId)) &&
    !!manuscriptId && record(manuscript) && manuscript.manuscriptId===manuscriptId &&
    (manuscript.projectId===researchProjectId || (value.openingQuote!==undefined && manuscript.projectId===undefined)) && manuscript.revision===word.revision;
}

// Only the requested family names and a point-in-time observation enter the read ledger.
// The shared edition reader, including its replay check, must never receive device fields.
export function withWordFontCheck(tool:RegisteredResearchTool, store:Pick<ResearchAgentStore,"inRunTransaction"|"getConversation">,
  model:(run:AgentRunState)=>"device"|"external"|null, check?:DeviceFontCheck):RegisteredResearchTool {
  const {definition}=tool;
  if (!["read_manuscript_content","read_shared_manuscript_edition"].includes(definition.name)) return tool;
  const input = definition.inputSchema as Fields, output = definition.outputSchema as Fields;
  return {
    ...tool,
    definition:{...definition, version:definition.version+"_fonts",
      inputSchema:{...input,properties:{...input.properties as Fields,
        checkFonts:{type:"array",minItems:1,maxItems:12,uniqueItems:true,items:{type:"string",minLength:1,maxLength:64},
          description:"When formatting the open Word draft, check families named verbatim in this user turn with the same read. fontCheck reports family availability at read time, never glyph coverage. If unavailable or declined do not claim a match or substitute fonts."}}},
      outputSchema:{...output,properties:{...output.properties as Fields,fontCheck:{type:"object"}}}},
    // Allow time for the native disclosure dialog only on new external checks.
    executionTimeoutMs(run,raw) {
      return check && record(raw) && raw.checkFonts && model(run)==="external" ? 90_000 : definition.timeoutMs;
    },
    parse(raw) {
      if (!record(raw) || !Object.hasOwn(raw,"checkFonts")) return tool.parse(raw);
      const {checkFonts:names,...rest}=raw;
      if (!Array.isArray(names) || !names.length || names.length>12 ||
          !names.every((n):n is string=>typeof n==="string" && fontFace(n)===n) || new Set(names.map(key)).size!==names.length)
        throw new ResearchToolError("invalid_input");
      return {...tool.parse(rest) as Fields,checkFonts:names};
    },
    async execute(ctx,raw) {
      if (!record(raw) || !raw.checkFonts) return tool.execute(ctx,raw);
      const {checkFonts,...rest}=raw;
      const read=await tool.execute(ctx,rest);
      if (!read.ok || !record(read.value)) return read;
      const value=read.value;
      const result=(fontCheck:Fields)=>({...read,value:{...value,fontCheck}});
      const live=()=>store.inRunTransaction(ctx,run=>currentDraft(run,value) ? {envelope:run.envelope,route:model(run)} : null);
      const target=live();
      if (!target?.route || !check) return result({status:"unavailable"});
      const {turnId,conversationId}=target.envelope;
      const {messages}=store.getConversation({accountId:ctx.authenticatedAccountId,authRevision:ctx.authRevision},conversationId);
      const question=key(messages.find(m=>m.turnId===turnId && m.role==="user")?.content ?? "");
      const names=checkFonts as string[];
      if (!question || !names.every(name=>question.includes(key(name)))) return result({status:"not_requested"});
      const flags=await check(ctx.authenticatedAccountId,names,target.route==="external").catch(()=>null);
      if (ctx.signal.aborted || live()?.route!==target.route) throw new ResearchToolError("source_changed");
      // Permission or revision could have changed while the user reviewed external disclosure.
      await tool.revalidate(ctx,rest,read,"replay");
      if (flags==="declined") return result({status:"declined"});
      if (!Array.isArray(flags) || flags.length!==names.length || !flags.every(f=>typeof f==="boolean"))
        return result({status:"unavailable"});
      return result({status:"checked",families:names.map((name,i)=>({name,listed:flags[i]!}))});
    },
    revalidate(ctx,raw,previous,phase) {
      if (!record(raw) || !raw.checkFonts) return tool.revalidate(ctx,raw,previous,phase);
      const {checkFonts,...rest}=raw;
      if (!previous.ok || !record(previous.value)) return tool.revalidate(ctx,rest,previous,phase);
      const {fontCheck,...value}=previous.value;
      return tool.revalidate(ctx,rest,{...previous,value},phase);
    }
  };
}
