import {useCallback,useEffect,useRef,useState} from "react";
import type {SharedProjectsApi,SharedProjectView} from "./shared-projects-api.ts";
import {Conversation} from "./member-discussions.tsx";
import {useLiveSharedRead} from "./use-live-shared-read.ts";
import type {DiscussionGroup} from "../../backend/src/contracts/member-discussions.ts";

export type RevokeAccess={busy:boolean;run:(member:string)=>Promise<void>;memberId?:string|undefined};
type Props={api:SharedProjectsApi;share:SharedProjectView;account:string;zh:boolean;revoke?:RevokeAccess|undefined;onInvited:(id:string)=>void;ownerPane?:"members"|"collaboration"|null|undefined};
export function ProjectMembers({share,zh,revoke,state,busy,invite,remove}:Pick<Props,"share"|"zh"|"revoke"> & {
  state?:DiscussionGroup|null;busy?:boolean;invite?:(member:string)=>void;remove?:(invitation:string)=>void;
}){
  if(!share.members?.length)return null;
  const disabled=busy || revoke?.busy;
  const canInvite=state?.state==="none" ? state.canCreate : state?.state==="joined" && state.owner;
  return <ul className="project-share-members" aria-label={zh?"课题成员":"Project members"}>
    {share.members.filter(member=>!revoke?.memberId || member.id===revoke.memberId).map(member=>{
      const participant=state?.state==="joined" && state.members.find(m=>m.id===member.id);
      return <li key={member.id}><bdi>{member.login}</bdi>
        {participant ? <>
          <small>{participant.pending ? (zh?"待加入讨论":"Invitation pending") : (zh?"已加入讨论":"In discussion")}</small>
          {participant.invitation && remove && <button type="button" className="button button--quiet" disabled={disabled}
            aria-label={(participant.pending ? (zh?"撤回邀请 · ":"Cancel invitation · ") : (zh?"移出讨论 · ":"Remove from discussion · "))+member.login}
            onClick={()=>remove(participant.invitation!)}>{participant.pending ? (zh?"撤回邀请":"Cancel invitation") : (zh?"移出讨论":"Remove from discussion")}</button>}
        </> : canInvite && invite && <button type="button" className="button" disabled={disabled}
          aria-label={(zh?"邀请讨论 · ":"Invite to discuss · ")+member.login} onClick={()=>invite(member.id)}>{zh?"邀请讨论":"Invite to discuss"}</button>}
        {revoke && <button type="button" className="button button--quiet" disabled={disabled}
          aria-label={(zh?"撤销访问 · ":"Revoke access · ")+member.login} onClick={()=>void revoke.run(member.id)}>{zh?"撤销访问":"Revoke access"}</button>}
      </li>;
    })}
  </ul>;
}

export function ProjectDiscussionGroup({initiallyOpen=false,...props}:Props & {initiallyOpen?:boolean}){
  const [open,setOpen]=useState(initiallyOpen),label=props.zh?"课题讨论群":"Project discussion group";
  return <section aria-label={label} className="shared-page-annotations">
    {!initiallyOpen && <button type="button" aria-expanded={open} className="button" onClick={()=>setOpen(!open)}>{label}</button>}
    {(open || initiallyOpen) && <Group key={props.account+":"+props.share.id} inline={initiallyOpen} {...props}/>}
  </section>;
}

function Group({api,share,account,zh,inline,revoke,onInvited,ownerPane}:Props & {inline:boolean}){
  const showRoster=ownerPane===undefined || ownerPane==="members";
  const showConversation=ownerPane===undefined || ownerPane==="collaboration";
  const read=useCallback((signal:AbortSignal)=>api.groups.state(account,share.id,signal),[api,share.id,account,share.revision]);
  const {value:state,failed,refresh}=useLiveSharedRead(read);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const [ending,setEnding]=useState(false),[remove,setRemove]=useState(""),[active,setActive]=useState<{id:string;grant:string}|null>(null);
  const attempt=useRef<{action:string;id:string}|null>(null);
  useEffect(()=>{setRemove("");setEnding(false);},[revoke?.memberId]);
  useEffect(()=>{
    if(!state)return;
    if(state.state!=="joined"){setActive(null);return;}
    setActive(prev=>prev?.grant===state.grant ? prev : showConversation ? {id:state.id,grant:state.grant} : null);
  },[state,showConversation]);
  async function change(action:string,work:(key:string)=>Promise<unknown>){
    if(busy || !state)return;
    setBusy(true);setNotice("");
    if(attempt.current?.action!==action)attempt.current={action,id:crypto.randomUUID()};
    try{await work(attempt.current.id);attempt.current=null;setRemove("");setEnding(false);}
    catch{setNotice(zh?"操作未确认，请核对最新的课题和成员状态。":"Action unconfirmed. Check the current project and membership.");}
    finally{setBusy(false);refresh();}
  }
  const current=!state || (state.state==="joined" && state.grant===active?.grant) ? active : null;
  const target=state?.state==="joined"?{discussion:state.id,grant:state.grant}:null;
  const members=<ProjectMembers share={share} zh={zh} revoke={revoke} state={state} busy={busy} remove={setRemove}
    invite={recipient=>void change("invite:"+recipient,async key=>{
      const result=target ? await api.groups.invite(account,share.id,target,recipient,key)
        : await api.groups.create(account,share.id,key,recipient);
      if(result.state!=="joined" || !result.members.some(m=>m.id===recipient))throw new Error("invitation_unconfirmed");
      onInvited(recipient);
    })}/>;
  const removing=state?.state==="joined" ? state.members.find(member=>member.invitation===remove) : undefined;
  const Roster=ownerPane==="members" ? "div" : "details";
  return <>
    {!state && <p role="status">{failed ? (zh?"无法核对讨论权限。":"Could not check discussion access.") : (zh?"正在读取讨论…":"Loading discussion…")}</p>}
    {showRoster && state?.state!=="joined" && members}
    {ownerPane==="collaboration" && state?.state==="none" && state.canCreate && <p>{zh?"可在“管理成员”中邀请课题成员加入讨论。":"Invite a collaborator to discuss from Manage members."}</p>}
    {state?.state==="none" && !state.canCreate && <p>{zh?"目前没有给你的讨论群邀请。":"No current group invitation."}</p>}
    {state?.state==="invited" && <><p>{zh?"收到课题讨论群邀请。加入后可读随后发送的消息。":"You are invited. You can read messages sent after you join."}</p>
      <div className="ms-row-form">{(["accept","decline"] as const).map(action=><button type="button" key={action} disabled={busy}
        className={action==="accept"?"button button--primary":"button button--quiet"}
        onClick={()=>void change(action,()=>api.groups.respond(account,share.id,state.id,state.invitation,action))}>
        {action==="accept"?(zh?"加入讨论群":"Join group"):(zh?"婉拒邀请":"Decline invitation")}</button>)}</div></>}
    {showRoster && state?.state==="joined" && target && <Roster className="group-members-panel" {...(!inline && {open:true})}>
      {ownerPane===undefined && <summary>{state.owner ? (zh?"课题协作者":"Project collaborators") : (zh?"讨论群成员":"Group members")} · {state.owner ? share.members?.length : state.members.length}</summary>}
      {state.owner ? members : <>
        <ul aria-label={zh?"讨论群成员":"Group members"}>{state.members.map(m=><li key={m.id}>{m.login}</li>)}</ul>
        <button type="button" className="button button--quiet" disabled={busy} onClick={()=>setRemove(state.grant)}>{zh?"退出讨论群":"Leave group"}</button></>}
      {state.owner && !revoke?.memberId && <>{ending?<p>{zh?"结束后，所有成员都无法再打开这些群消息和引用。":"Ending the group closes these messages and references for everyone."}
        <button type="button" className="button" disabled={busy} onClick={()=>void change("close",()=>api.groups.close(account,share.id,target))}>{zh?"确认结束讨论群":"Confirm end group"}</button>
        <button type="button" className="button button--quiet" disabled={busy} onClick={()=>setEnding(false)}>{zh?"保留讨论群":"Keep group"}</button></p>:
        <button type="button" className="button button--quiet" disabled={busy} onClick={()=>setEnding(true)}>{zh?"结束讨论群":"End group"}</button>}</>}
      {remove && (!state.owner || removing) && <p>{removing?.pending
        ? (zh?`撤回给 ${removing.login} 的讨论邀请，保留课题访问权。`:`Cancel the invitation for ${removing.login} and keep their project access.`)
        : (zh?"退出讨论后将无法再读旧消息和引用，课题访问权保留。":"Leaving the discussion closes its messages and references. Project access remains.") }
        <button type="button" className="button" disabled={busy} onClick={()=>void change("remove:"+remove,()=>api.groups.remove(account,share.id,target,remove))}>{zh?"确认":"Confirm"}</button>
        <button type="button" className="button button--quiet" disabled={busy} onClick={()=>setRemove("")}>{zh?"取消":"Cancel"}</button></p>}
    </Roster>}
    {state?.state==="joined" && state.owner && state.members.some(m=>m.pending) &&
      <p className="ms-muted-note">{zh?"受邀成员只能看到加入讨论后发送的消息。":"Invitees can only read messages sent after they join."}</p>}
    {notice && <p role="status">{notice}</p>}
    {current && <div hidden={!showConversation || !state}><Conversation key={current.grant} showHeading={!inline} visible={showConversation && Boolean(state)} api={api.discussions} account={account} id={current.id} lost={refresh}
      group={{grant:current.grant,reference:api.groups.reference}} zh={zh}/></div>}
  </>;
}
