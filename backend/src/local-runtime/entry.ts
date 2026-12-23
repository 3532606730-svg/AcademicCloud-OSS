import { waitForHost } from "./host-request.js";
import { openLocalWorkstation, UpgradeBackupError } from "./workstation.js";
import { BackupSpaceError } from "../operations/database-backup.js";
import { CitationService, type OfflineCitation } from "../citation/citation-service.js";
import { currentResearchRunSignal } from "../research-agent/run-executor.js";

// This executable accepts only a private child_process IPC channel. It never binds a port.
if (!process.send || process.versions.node.split(".")[0] !== "24") throw new Error("device_core_requires_node24_ipc");
type Workstation = Awaited<ReturnType<typeof openLocalWorkstation>>;
let workstation: Workstation | undefined;
/** Requests under way. The host decides their order; here they run side by side like those of any web server. */
let active = 0;
let opening = false;
let stopped = false;
let nonce = 0;
let decision: { id:string; controller:AbortController } | undefined;
/** Pages on their way to a recognition service. They wait for an outside answer and hold nothing else up. */
const servicePages = new Map<string, AbortController>();
const pendingHost = new Map<number, (value: unknown) => void>();
function requestHost(type:string, accountId?:string, kind?:string, input?:unknown, signal = currentResearchRunSignal()): Promise<unknown> {
  if (stopped || !process.connected || signal?.aborted) return Promise.resolve(null);
  return waitForHost(pendingHost, ++nonce, {type, accountId, kind, input}, signal,
    (message, callback) => process.send!(message, callback));
}
const isCurrent = async () => await requestHost("authorize-model") === true;
process.once("disconnect", () => {
  stopped = true;
  decision?.controller.abort();
  for (const page of servicePages.values()) page.abort();
  for (const finish of pendingHost.values()) finish(null);
  if (!active) void workstation?.close();
});

process.on("message", async raw => {
  if (raw && typeof raw === "object" && "type" in raw && (raw.type === "directory" || raw.type === "device-evidence")) {
    const reply = raw as { nonce?: number; directory?: unknown };
    if (typeof reply.nonce === "number") pendingHost.get(reply.nonce)?.(reply.directory);
    return;
  }
  if (raw && typeof raw === "object" && "type" in raw && raw.type === "model-authority") {
    const reply = raw as {nonce?:number; allowed?:boolean};
    if (typeof reply.nonce === "number") pendingHost.get(reply.nonce)?.(reply.allowed === true);
    return;
  }
  if (!raw || typeof raw !== "object" || !("id" in raw) || !Number.isSafeInteger(raw.id)) return;
  const msg = raw as { id: number; action?: string; input?: unknown };
  const respond = (result: unknown) => {
    if (!stopped && process.connected) process.send?.({ id: msg.id, ...result as object }, () => {});
  };
  // An independent slow read must not queue the user's Stop button behind itself.
  if (msg.action === "cancel-run" && workstation) {
    const {runId,body}=(msg.input ?? {}) as {runId?:unknown;body?:unknown};
    if (typeof runId!=="string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(runId)) { respond({ok:false}); return; }
    try { respond({ok:true,value:await workstation.request({method:"POST",path:`/api/research-agent/runs/${runId}/cancel`,body})}); }
    catch { respond({ok:false,code:"device_core_unavailable"}); }
    return;
  }
  if (msg.action === "cancel-ocr-decision") {
    const {decisionId} = (msg.input ?? {}) as {decisionId?:unknown};
    const match = decision && decision.id === decisionId && !decision.controller.signal.aborted;
    if (match) decision?.controller.abort();
    respond({ok:true,value:!!match});
    return;
  }
  if (msg.action === "ocr-service-cancel") {
    servicePages.get((msg.input as {pageId?:string} | undefined)?.pageId ?? "")?.abort();
    respond({ok:true,value:true});
    return;
  }
  if (msg.action === "ocr-service-page" && workstation) {
    const { pageId, ...input } = msg.input as { pageId: string } & Parameters<Workstation["readWithService"]>[0];
    if (typeof pageId !== "string" || !/^[a-f0-9-]{36}$/iu.test(pageId) || servicePages.has(pageId) || servicePages.size >= 16) { respond({ok:false}); return; }
    const controller = new AbortController();
    servicePages.set(pageId, controller);
    try { respond({ok:true,value:await workstation.readWithService(input, controller.signal)}); }
    catch { respond({ok:false,code:"device_core_unavailable"}); }
    finally { servicePages.delete(pageId); }
    return;
  }
  const deciding = msg.action === "ocr-decision" || msg.action === "ocr-review";
  if (active >= 64 || opening || (deciding && decision)) { respond({ ok: false, code: "device_core_busy" }); return; }
  active++;
  try {
    let value: unknown;
    if (msg.action === "open" && !workstation) {
      opening = true;
      workstation = await openLocalWorkstation(msg.input as Parameters<typeof openLocalWorkstation>[0], {
        onUpgrade: () => respond({type:"upgrade-started"}),
        isCurrent, readDirectory: (id, includeMatrix, refresh) => requestHost("get-directory", id, includeMatrix ? "capability-matrix" : "directory", refresh===true),
        deviceEvidence: (id,kind,input) => requestHost("get-device-evidence",id,kind,input)});
      value = true;
    } else if (msg.action === "status" && workstation) value = await workstation.status();
    else if (msg.action === "model-policies" && workstation) value = workstation.setModelPolicies(msg.input);
    else if (msg.action === "request" && workstation) value = await workstation.request(msg.input);
    else if (deciding && workstation) {
      const input = msg.input as Parameters<Workstation["ocrDecision"]>[0] & {decisionId:string};
      if (typeof input?.decisionId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(input.decisionId))
        throw new Error("invalid_decision_id");
      decision = {id:input.decisionId,controller:new AbortController()};
      const signal = AbortSignal.any([decision.controller.signal,AbortSignal.timeout(30_000)]);
      try {
        const authorize=async () => await requestHost("authorize-ocr-model",undefined,undefined,undefined,signal) === true;
        value = msg.action === "ocr-review"
          ? await workstation.ocrReview(msg.input as Parameters<Workstation["ocrReview"]>[0],signal,authorize)
          : await workstation.ocrDecision(input,signal,authorize);
      } finally { decision = undefined; }
    }
    else if (msg.action === "desktop-ocr-actuator" && workstation) value = await workstation.request(msg.input,undefined,true);
    else if (msg.action === "project-targets" && workstation) value = workstation.projectTargets(msg.input);
    else if (msg.action === "transcription-targets" && workstation) {
      const {request,cached} = msg.input as {request:unknown;cached:unknown};
      value = workstation.transcriptionTargets(request,cached);
    }
    else if (msg.action === "search-page-labels" && workstation) value = workstation.searchPageLabels(msg.input);
    else if (msg.action === "reader-target" && workstation) value = workstation.readerTarget(msg.input);
    else if (msg.action === "reader-page-targets" && workstation) {
      const { request, after } = msg.input as { request: unknown; after?: string };
      value = workstation.readerPageTargets(request, after);
    }
    else if ((msg.action === "collection-reference" || msg.action === "personal-records") && workstation) {
      const {resourceId,grant} = msg.input as {resourceId:string;grant:import("./reader.js").HoldingProof};
      value = msg.action === "collection-reference" ? workstation.registerCollectionReference(resourceId,grant) : workstation.personalRecords(resourceId,grant);
    }
    else if (msg.action === "reader-citation" && workstation) {
      const {snapshot,request} = msg.input as {snapshot:OfflineCitation;request:unknown};
      value = CitationService.fromOffline(snapshot,request);
    }
    else if (msg.action === "reader-reference" && workstation) {
      const {target,grant} = msg.input as {target:{resourceId:string;sourceId:string};grant:import("./reader.js").ReaderGrant};
      value = workstation.registerReaderReference(target,grant);
    }
    else if (msg.action === "reader-request" && workstation) {
      const { request, grant } = msg.input as {request:unknown;grant?:Parameters<typeof workstation.request>[1]};
      value = await workstation.request(request, grant);
    }
    else throw new Error("invalid_device_command");
    respond({ ok: true, value });
  } catch (error) {
    const code = msg.action === "open" && error instanceof BackupSpaceError
      ? (error.location === "temporary" ? "device_upgrade_temp_space" : "device_upgrade_space")
      : msg.action === "open" && error instanceof UpgradeBackupError ? "device_upgrade_backup_failed" : "device_core_unavailable";
    respond({ ok: false, code });
  }
  finally {
    active--;
    if (msg.action === "open") opening = false;
    if (stopped && !active) await workstation?.close().catch(() => {});
  }
});
