import { usesV40Tools } from "./research-instructions.js";
import { selectedWholeSource } from "./contracts.js";
import type { AgentRunState, CoreExecutionContext, Json } from "./contracts.js";
import type { RegisteredResearchTool } from "./tool-registry.js";

type SelectedSource = {resourceId:string; sourceId:string; libraryId:string};
type PageLocator = (context:CoreExecutionContext,fileId:string,page:number)=>SelectedSource|null;
type ProposalSource = (action:string,fileId:string,page:number|null)=>SelectedSource|null;

// Resolve a run-scoped locator, never a grant. The Reader must still verify the current original.
// A page read can bind a new draft but cannot expose private lists, revisions or mapping rules.
export function automaticProposalSource(run:AgentRunState, context:CoreExecutionContext, read?:PageLocator):ProposalSource {
  const {reader,navigation}=run.envelope.workspace;
  return (action,fileId,page)=>{
    if (reader && navigation.libraryId && reader.source.resourceId===fileId)
      return {...reader.source,libraryId:navigation.libraryId};
    if (!usesV40Tools(run.envelope.registryVersion) ||
        (action!=="save_document_translation" && action!=="save_classical_transcription") ||
        typeof page!=="number" || !Number.isSafeInteger(page) || page<1) return null;
    return read?.(context,fileId,page) ?? null;
  };
}

export type DeviceTranscriptionTarget = (
  | {kind:"records"; translations?:true; corpus?:true; projectId?:string; fileId?:string}
  | {kind:"mapping"; fileId:string; libraryId:string; sourceId?:string}
  | {kind:"draft"; runId:string; callId:string; fileId:string; projectScope?:string}
  | {kind:"revision"; runId:string; callId:string; translationId:string; projectScope?:string}
  | {kind:"proposal"; proposalId:string; runId?:string; proposalSource?:ProposalSource}
  | {kind:"decisions"; runId:string; proposalSource?:ProposalSource}
) & {selectedSource?: SelectedSource};
export type DeviceTranscriptionAccess = <T>(accountId:string, target:DeviceTranscriptionTarget, work:()=>T|Promise<T>)=>Promise<T>;

export function deviceTranscriptionTool(tool: RegisteredResearchTool, access: DeviceTranscriptionAccess | undefined,
  current: (context:CoreExecutionContext)=>AgentRunState, mayReadDeviceSources: (run:AgentRunState)=>boolean,
  deviceModel?: (run:AgentRunState)=>boolean,
  readLocator?: PageLocator): RegisteredResearchTool {
  const name=tool.definition.name;
  const mapping = name === "read_document_page_mappings" || name === "save_document_page_mapping";
  if (!access || (!mapping && !["read_classical_transcriptions","search_academic_corpus","save_classical_transcription",
    "read_document_translations","save_document_translation","revise_document_translation","commit_confirmed_operation"].includes(name))) return tool;
  const authorize = access;
  const run = <T>(context:CoreExecutionContext, raw:Json, work:()=>T|Promise<T>) => {
    const active=current(context), input=raw as Record<string,Json>, accountId=context.authenticatedAccountId;
    // Exact editions are authorized inside the scoped page resolver, after checking the run's evidence.
    if (name==="read_document_page_mappings" && (input.artifactVersionId!==undefined ||
        (usesV40Tools(active.envelope.registryVersion) && input.physicalPage!==undefined &&
          (active.envelope.scope.kind==="auto" || active.envelope.scope.kind==="library")))) return work();
    if (!mayReadDeviceSources(active)) return work();
    const scope=active.envelope.scope;
    if (scope.kind==="objects" && name==="read_classical_transcriptions") {
      if (!deviceModel?.(active) || input.projectId!==undefined || typeof input.fileId!=="string" ||
          !selectedWholeSource(active.envelope,input.fileId)) return work();
      return authorize(accountId,{kind:"records",fileId:input.fileId},work);
    }
    if ((scope.kind === "reader_page" || scope.kind === "reader_selection") && name === "read_document_page_mappings") {
      const { reader, navigation: { libraryId } } = active.envelope.workspace;
      if (!reader || !libraryId || input.libraryId !== libraryId || input.fileId !== reader.source.resourceId ||
          (input.sourceId !== undefined && input.sourceId !== reader.source.sourceId) ||
          (input.physicalPage !== undefined && input.physicalPage !== reader.physicalPage)) return work();
      const { resourceId, sourceId } = reader.source;
      return authorize(accountId, { kind:"mapping", fileId:resourceId, libraryId, sourceId,
        selectedSource:{resourceId, sourceId, libraryId} }, work);
    }
    // An external model's grant covers the selected material. An automatic turn without a matching
    // verified target may still use the ordinary tool, but never adds cached private originals to it.
    let selection: {selectedSource?: SelectedSource} = {};
    const externalAutomatic = deviceModel && !deviceModel(active) && scope.kind !== "project";
    if (externalAutomatic) {
      const { reader, navigation } = active.envelope.workspace;
      if (scope.kind !== "auto") return work();
      const proposalSource=automaticProposalSource(active,context,readLocator);
      if (name==="commit_confirmed_operation" && typeof input.proposalId==="string")
        return authorize(accountId,{kind:"proposal",proposalId:input.proposalId,runId:context.runId,proposalSource},work);
      const fileId=name==="revise_document_translation" ? reader?.source.resourceId : input.fileId;
      const source=typeof fileId==="string" && proposalSource(name,fileId,typeof input.physicalPage==="number" ? input.physicalPage : null);
      if (source) selection={selectedSource:source};
      else if (!navigation.researchProjectId || input.projectId !== navigation.researchProjectId) return work();
    }
    if (name==="commit_confirmed_operation" && typeof input.proposalId==="string")
      return authorize(accountId,{kind:"proposal",...selection,proposalId:input.proposalId,runId:context.runId},work);
    if (mapping) {
      const { fileId, libraryId, sourceId } = input;
      if (typeof fileId !== "string" || typeof libraryId !== "string" ||
          !(scope.kind === "auto" || (scope.kind === "library" && scope.libraryId === libraryId)) ||
          (externalAutomatic && !selection.selectedSource)) return work();
      if (name === "read_document_page_mappings") return authorize(accountId, {
        kind:"mapping", fileId, libraryId, ...(typeof sourceId === "string" && {sourceId}), ...selection,
      }, work);
      if (typeof sourceId !== "string" || (selection.selectedSource &&
          (selection.selectedSource.libraryId !== libraryId || selection.selectedSource.sourceId !== sourceId))) return work();
      return authorize(accountId,{kind:"draft",runId:context.runId,callId:context.toolCallId,fileId,
        selectedSource:{resourceId:fileId,libraryId,sourceId}},work);
    }
    if (scope.kind!=="auto" && scope.kind!=="project") return work();
    if (scope.kind==="project" && input.projectId!==undefined && input.projectId!==scope.projectId) return work();
    const projectId=scope.kind==="project" ? scope.projectId : input.projectId;
    if (name==="save_document_translation") {
      // A standalone translation needs no PDF grant. A bound translation names one
      // exact edition, verified from the Reader or a page read in this turn.
      const {fileId,libraryId,sourceId}=input;
      if (typeof fileId!=="string" || typeof libraryId!=="string" || typeof sourceId!=="string") return work();
      const selected=selection.selectedSource;
      if (externalAutomatic && (!selected || selected.libraryId!==libraryId || selected.sourceId!==sourceId)) return work();
      return authorize(accountId,{kind:"draft",runId:context.runId,callId:context.toolCallId,fileId,
        selectedSource:{resourceId:fileId,libraryId,sourceId},
        ...(scope.kind==="project" && {projectScope:scope.projectId})},work);
    }
    if (name==="save_classical_transcription") {
      if (typeof input.fileId!=="string") return work();
      // Reuse the same page binding for uncached originals.
      const {reader,navigation}=active.envelope.workspace;
      const open=scope.kind==="auto" && reader?.source.resourceId===input.fileId && navigation.libraryId
        ? {resourceId:input.fileId,libraryId:navigation.libraryId,sourceId:reader.source.sourceId} : undefined;
      const prior=deviceModel?.(active) && typeof input.physicalPage==="number"
        ? readLocator?.(context,input.fileId,input.physicalPage) : null;
      const selectedSource=selection.selectedSource ?? prior ?? open;
      return authorize(accountId,{kind:"draft",...(selectedSource && {selectedSource}),runId:context.runId,callId:context.toolCallId,fileId:input.fileId,
        ...(scope.kind==="project" && {projectScope:scope.projectId})},work);
    }
    if (name==="revise_document_translation") {
      if (typeof input.translationId!=="string") return work();
      return authorize(accountId,{kind:"revision",...selection,runId:context.runId,callId:context.toolCallId,translationId:input.translationId,
        ...(scope.kind==="project" && {projectScope:scope.projectId})},work);
    }
    return authorize(accountId,{kind:"records",...selection,...(name==="read_document_translations" && {translations:true}),
      ...(name==="search_academic_corpus" && {corpus:true}),
      ...(typeof projectId==="string" && {projectId}),
      ...(typeof input.fileId==="string" && {fileId:input.fileId})},work);
  };
  return {...tool,execute:(ctx,raw)=>run(ctx,raw,()=>tool.execute(ctx,raw)),
    ...(tool.recover && {recover:(ctx,raw)=>run(ctx,raw,()=>tool.recover!(ctx,raw))}),
    revalidate:(ctx,raw,previous,phase)=>previous.ok
      ? run(ctx,raw,()=>tool.revalidate(ctx,raw,previous,phase)) : tool.revalidate(ctx,raw,previous,phase)};
}
