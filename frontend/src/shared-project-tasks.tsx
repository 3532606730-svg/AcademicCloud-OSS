import { useLiveSharedRead } from "./use-live-shared-read.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AssignmentStatus, CreateSharedTask, NamedTaskSelection, SharedMaterialTarget } from "../../backend/src/contracts/shared-projects.ts";
import { useAssistantBroker } from "./assistant-context.tsx";
import type { OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import type { SharedCollaborator, SharedProjectsApi, SharedProjectView } from "./shared-projects-api.ts";

type Props={api:SharedProjectsApi;account:string;share:SharedProjectView;zh:boolean;onOpen?:((p:OpenSourcePageTarget)=>void)|undefined};
const label=(s:AssignmentStatus,zh:boolean)=>zh?({open:"待领取",claimed:"进行中",completed:"已完成"})[s]:({open:"Open",claimed:"In progress",completed:"Completed"})[s];
export function SelectedTaskStatus({api,account,selection,zh}:{api:SharedProjectsApi;account:string;selection:NamedTaskSelection;zh:boolean}){
  const read=useCallback((s:AbortSignal)=>api.taskStatus(account,selection,s),[api,account,selection]);
  return <CurrentStatus read={read} zh={zh}/>;
}
function CurrentStatus({read,zh}:{read:(signal:AbortSignal)=>Promise<import("../../backend/src/contracts/shared-projects.ts").TaskStatusView>;zh:boolean}){
  const {value}=useLiveSharedRead(read);
  return <p role="status">{value?(zh?"任务状态":"Task status")+" · "+label(value.status,zh)+" · v"+value.revision:
    (zh?"尚无法核实所选任务。":"Cannot currently verify the selected task.")}</p>;
}

export function HistoricalTaskStatus({lookup,runId,zh}:{lookup:NonNullable<import("./agent-session.ts").AgentSessionApi["resolveSharedTask"]>;runId:string;zh:boolean}){
  const [open,setOpen]=useState(false),read=useCallback((s:AbortSignal)=>lookup(runId,s),[lookup,runId]);
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>{zh?"核对任务现状":"Recheck task status"}</summary>{open && <CurrentStatus read={read} zh={zh}/>}</details>;
}
export function SharedProjectTasks(props:Props & {collaborator:SharedCollaborator}){
  const {share,account,zh}=props,[open,setOpen]=useState(false);
  const peer=props.collaborator;
  if(!share.material || share.members?.length===0)return null;
  return <section className="shared-page-annotations" aria-label={zh?"共同课题分工":"Shared project assignments"}>
    <button type="button" className="button button--quiet" aria-expanded={open} onClick={()=>setOpen(!open)}>{zh?"共同任务":"Shared tasks"}</button>
    {open && <Assignments key={JSON.stringify([account,share.id,share.revision,peer.id,share.material.sourceId])}
        {...props} reader={peer.id} peerLogin={peer.login} source={share.material.sourceId} file={share.material.fileId}/>}
  </section>;
}

function Assignments({api,account,share,zh,onOpen,reader,peerLogin,source,file}:Props & {reader:string;peerLogin:string;source:string;file:string}){
  const assistant=useAssistantBroker(),[title,setTitle]=useState(""),[page,setPage]=useState("1"),[assign,setAssign]=useState<CreateSharedTask["assign"]>("open");
  const [before,setBefore]=useState(""),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const key=useRef<string|null>(null),active=useRef(false);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
  const scope:SharedMaterialTarget={readerId:reader,sourceId:source,revision:share.revision};
  const read=useCallback((s:AbortSignal)=>api.tasks(account,share.id,{readerId:reader,sourceId:source,revision:share.revision},before,s),[api,account,share.id,reader,source,share.revision,before]);
  const {value,refresh}=useLiveSharedRead(read);
  const selected=(id:string):NamedTaskSelection=>({...scope,shareId:share.id,taskId:id});
  async function change(id?:string,version?:number,action?:"claim"|"complete"){
    if(!value || busy)return;
    setBusy(true);setNotice("");
    try {
      if(id && version && action)await api.advanceTask(account,share.id,scope,id,version,action);
      else {key.current??=crypto.randomUUID();await api.createTask(account,share.id,scope,{title,physicalPage:Number(page),assign,requestId:key.current});
        key.current=null;if(active.current){setTitle("");setBefore("");}}
    } catch {if(active.current)setNotice(zh?"请核对权限、页码或最新任务状态后再试。":"Check access, the PDF page and the latest task status, then retry.");}
    finally {if(active.current){setBusy(false);refresh();}}
  }
  async function open(id:string,physicalPage:number){
    try{await api.taskStatus(account,selected(id));if(active.current && navigator.onLine && !document.hidden)onOpen?.({resourceId:file,sourceId:source,physicalPage});}
    catch {if(active.current)refresh();}
  }
  return <>{value?<><ul>{value.items.map(task=><li key={task.id}>
    <strong>{task.title}</strong> · {label(task.status,zh)} · {zh?"创建人":"Created by"} {task.author}{task.assignee && <> · {zh?"承办人":"Assigned to"} {task.assignee}</>}
    {onOpen && <button type="button" onClick={()=>void open(task.id,task.physicalPage)}>{zh?"原件第 "+task.physicalPage+" 页":"Open PDF page "+task.physicalPage}</button>}
    {task.status==="open" && <button type="button" disabled={busy} onClick={()=>void change(task.id,task.revision,"claim")}>{zh?"领取任务":"Claim task"}</button>}
    {task.status==="claimed" && task.mine && <button type="button" disabled={busy} onClick={()=>void change(task.id,task.revision,"complete")}>{zh?"标为完成":"Mark completed"}</button>}
    {assistant?.available && <button type="button" onClick={()=>assistant.ask({scope:"task",namedTask:selected(task.id),send:false,
      message:zh?"核对所选共同任务的当前状态。":"Check the current status of the selected shared task."})}>{zh?"在助手中核对任务":"Check task in assistant"}</button>}
  </li>)}</ul>{value.before && <button type="button" onClick={()=>setBefore(value.before!)}>{zh?"更早任务":"Earlier tasks"}</button>}{before && <button onClick={()=>setBefore("")}>{zh?"最新任务":"Latest tasks"}</button>}
    <form className="shared-page-compose" onSubmit={e=>{e.preventDefault();void change();}}>
      <label>{zh?"任务内容":"Task description"}<input required maxLength={240} value={title} onChange={e=>{key.current=null;setTitle(e.target.value);}}/></label>
      <label>{zh?"依据原件页":"Source PDF page"}<input required type="number" min={1} max={1000000} value={page} onChange={e=>{key.current=null;setPage(e.target.value);}}/></label>
      <label>{zh?"承办人":"Assign to"}<select value={assign} onChange={e=>{key.current=null;setAssign(e.target.value as CreateSharedTask["assign"]);}}>
        <option value="open">{zh?"任一方领取":"Either collaborator may claim"}</option><option value="me">{zh?"本人":"Me"}</option><option value="peer">{peerLogin}</option>
      </select></label>
      <button className="button" disabled={busy || !title.trim()}>{zh?"创建共同任务":"Create shared task"}</button>
    </form></>:<p role="status">{zh?"联网核对共同任务。":"Connect to verify shared tasks."}</p>}
    {notice && <p role="status">{notice}</p>}
  </>;
}
