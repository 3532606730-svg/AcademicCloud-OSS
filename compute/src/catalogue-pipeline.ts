import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, freemem } from "node:os";
import { promisify } from "node:util";
import type { ComputeWorkerOutcome } from "./worker.js";

type Load = { availableMiB:number; gpuFreeMiB?:number; cpuBusy:number; processors:number };
export function catalogueWidth(limit:number, load:Load):number {
  // Each full PDF.js range buffer can approach 1 GiB. Leave headroom for the OS,
  // a single shared vision runtime and per-claim heartbeat processes.
  const memory=Math.max(1,Math.floor((load.availableMiB-1024)/1280));
  const cpu=load.cpuBusy>0.95 ? 1 : load.cpuBusy>0.8 ? 2 : Math.max(1,load.processors);
  const video=load.gpuFreeMiB===undefined ? 2 : load.gpuFreeMiB<512 ? 1 :
    load.gpuFreeMiB<1800 ? 2 : load.gpuFreeMiB<3500 ? 4 : 8;
  return Math.max(1, Math.min(8,limit,memory,cpu,video));
}
const exec=promisify(execFile);
function cpuTimes() {
  let idle=0,total=0;
  for (const cpu of cpus()) {
    idle+=cpu.times.idle;
    for(const t of Object.values(cpu.times)) total+=t;
  }
  return {idle,total};
}
export function pipelineCapacity(env=process.env) {
  const setting=env.ACADEMICCLOUD_CATALOGUE_PIPELINE?.trim() || "2";
  if (!/^[1-8]$/u.test(setting)) throw new Error("Invalid catalogue pipeline limit");
  const max=Number(setting);
  let previous=cpuTimes(),last=-Infinity, width=1;
  return async () => {
    if (max===1 || performance.now()-last<2500) return width;
    last=performance.now();
    const now=cpuTimes();
    const cpuBusy=now.total===previous.total ? 0 : 1-(now.idle-previous.idle)/(now.total-previous.total);
    previous=now;
    let availableMiB=freemem()/1048576;
    if (process.platform==="linux") {
      const mem=await readFile("/proc/meminfo","utf8").catch(()=>"");
      const kib=Number(/^MemAvailable:\s+(\d+)/mu.exec(mem)?.[1]);
      if (kib>0) availableMiB=kib/1024;
    }
    const args=["--query-gpu=memory.free","--format=csv,noheader,nounits"];
    let gpuFreeMiB:number|undefined;
    for (const bin of process.platform==="linux"?["/usr/lib/wsl/lib/nvidia-smi","nvidia-smi"]:["nvidia-smi"]) {
      try {
        const {stdout}=await exec(bin,args,{timeout:1200,windowsHide:true,maxBuffer:4096});
        const free=Math.min(...stdout.trim().split(/\s+/u).map(Number));
        if (Number.isFinite(free)) gpuFreeMiB=free;
        break;
      } catch { /* No GPU counter: keep at most one lookahead. */ }
    }
    width=catalogueWidth(max,{availableMiB,cpuBusy,processors:availableParallelism(),...(gpuFreeMiB!==undefined && {gpuFreeMiB})});
    return width;
  };
}

export interface CataloguePipeline {
  capacity:()=>Promise<number>;
  completed:(outcome:ComputeWorkerOutcome)=>void;
  sliceMs?:number;
}

// A single outstanding claim at a time avoids racing Core's oldest-job selection.
// Only a successful first job admits lookahead. A cold-start failure costs one attempt.
export async function runCataloguePipeline(pipeline:CataloguePipeline,
  run:(claimed:()=>void)=>Promise<ComputeWorkerOutcome|null>,signal?:AbortSignal) {
  const started=performance.now(),active=new Set<Promise<void>>();
  let last:ComputeWorkerOutcome|null=null, stopped=false,firstError:unknown, width=1;
  let pending=false, wake=()=>{};
  const launch=()=>{
    pending=true;
    const task=run(()=>{pending=false;wake();}).then(result=>{
      if (!result) { stopped=true; return; }
      last=result;
      if (result.failureDiagnostic?.detail==="server_start_failed" ||
          (result.result.state==="failed" && result.result.errorCode==="compute_internal_error")) stopped=true;
      pipeline.completed(result);
    }).catch(error=>{firstError??=error;stopped=true;}).finally(()=>{active.delete(task);wake();});
    active.add(task);
  };
  try {
    while (!signal?.aborted && !stopped) {
      if (last && performance.now()-started >= (pipeline.sliceMs??300_000)) break;
      if (!pending && last) width=Math.max(1,Math.min(8,await pipeline.capacity()));
      if (signal?.aborted || stopped) break;
      if (!pending && active.size<width) launch();
      if (!active.size) continue;
      await new Promise<void>(resolve=>{wake=resolve;});
    }
  } finally { await Promise.allSettled(active); }
  if (firstError!==undefined) throw firstError;
  return last as ComputeWorkerOutcome|null;
}
