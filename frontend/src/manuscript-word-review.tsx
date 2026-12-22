import { WordReviewPosition } from "./word-review-position.tsx";
import type { ManuscriptComment, ManuscriptTrackChange, V1WorkstationApi } from "./v1-workstation-api.ts";
import { wordCommentTarget,wordRangeLocator } from "./manuscript-word-tracking.ts";
import { describeWordFormatChange } from "./manuscript-word-format.ts";
import { manuscriptToTiptapJson } from "./tiptap-manuscript-bridge.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { manuscriptCellText, wordReviewTime, addWordComment, setWordThreadDone, decideWordRevision, decideWordMove, decideWordParagraphBreak, decideWordFormatting, validWordReview, type ManuscriptBlockNode, type WordReview, type WordReviewAnchor,
  type WordReviewComment, type WordReviewRevision } from "@academiccloud/compute-contracts/manuscript-types";

function EarlierReviews({api, manuscriptId, zh,copy,busy}: {
  api:V1WorkstationApi; manuscriptId:string; zh:boolean; busy:boolean;
  copy:((comment:ManuscriptComment,selection:boolean)=>boolean)|undefined;
}) {
  const [unplaced,setUnplaced]=useState<string|null>(null);
  const [comments,setComments]=useState<ManuscriptComment[]>([]);
  const [changes,setChanges]=useState<ManuscriptTrackChange[]>([]);
  const [loadingFailed,setLoadingFailed]=useState(false);
  const [saveFailed,setSaveFailed]=useState(false);
  const [saving,setSaving]=useState(false);
  const t=(cn:string,en:string)=>zh ? cn : en;
  useEffect(()=>{
    let current=true;
    const failed=()=>{if (current) setLoadingFailed(true);};
    void api.listManuscriptComments(manuscriptId).then(rows=>{if(current) setComments(rows);},failed);
    void api.listTrackChanges(manuscriptId).then(rows=>{if(current) setChanges(rows);},failed);
    return ()=>{current=false;};
  },[api,manuscriptId]);
  async function save(operation:()=>Promise<void>) {
    if (saving) return;
    setSaving(true);
    setSaveFailed(false);
    try { await operation(); }
    catch { setSaveFailed(true); }
    finally { setSaving(false); }
  }
  function resolve(comment:ManuscriptComment) {
    return save(async()=>{
      const updated=await api.resolveManuscriptComment(manuscriptId,comment.id,comment.status==="open" ? "resolved" : "open");
      setComments(rows=>rows.map(row=>row.id===updated.id ? updated : row));
    });
  }
  function decide(id:string,status:"accepted"|"rejected") {
    return save(async()=>{
      const updated=await api.decideTrackChange(manuscriptId,id,status);
      setChanges(rows=>rows.map(row=>row.id===updated.id ? updated : row));
    });
  }
  return <>
    {loadingFailed && <p role="alert">{t("部分历史记录读取失败，请重新打开审阅面板。","Could not load all earlier records. Reopen the review panel to retry.")}</p>}
    {saveFailed && <p role="alert">{t("审阅状态保存失败，请核对后重试。","Could not save the review decision. Check the record and retry.")}</p>}
    {!!comments.length && <strong>{t("历史批注","Earlier comments")} ({comments.length})</strong>}
    {comments.map(c=><div className="shared-review-thread" key={c.id}>
      {c.anchorQuote && <blockquote>{c.anchorQuote}</blockquote>}
      <div>{c.body}</div>
      {copy && <button type="button" className="tt-btn" disabled={busy || saving}
        onClick={()=>setUnplaced(copy(c,false) ? null : c.id)}>{t("复制为 Word 批注…","Copy as Word comment…")}</button>}
      {copy && unplaced===c.id && <div>
        <small>{t("无法唯一定位原引。请在正文中重新选中文字，再确认引用。","The original passage is missing or ambiguous. Select the intended text in the draft.")}</small>
        <button type="button" className="tt-btn" disabled={busy || saving} onClick={()=>{if(copy(c,true)) setUnplaced(null);}}>
          {t("使用当前选区…","Use current selection…")}
        </button>
      </div>}
      <button type="button" className="tt-btn" disabled={saving} onClick={()=>void resolve(c)}>
        {c.status==="open" ? t("标记已解决","Resolve") : t("重新打开","Reopen")}
      </button>
    </div>)}
    {!!changes.length && <>
      <strong>{t("替换审阅记录","Replacement review records")} ({changes.length})</strong>
      <p>{t("此处标记审阅意见，不会修改正文。","Decisions here only mark review status and leave the text unchanged.")}</p>
      {changes.map(tc=><div className="shared-review-thread" key={tc.id}>
        <div><del>{tc.beforeText}</del> → <ins>{tc.afterText}</ins></div>
        {tc.status==="pending" ? <>
          <button type="button" className="tt-btn" disabled={saving} onClick={()=>void decide(tc.id,"accepted")}>{t("标记认可","Mark accepted")}</button>
          <button type="button" className="tt-btn" disabled={saving} onClick={()=>void decide(tc.id,"rejected")}>{t("标记不认可","Mark rejected")}</button>
        </> : <small>{tc.status==="accepted" ? t("已认可","Accepted") : t("未认可","Rejected")}</small>}
      </div>)}
    </>}
  </>;
}

type Props={
  activeMark?:string|undefined;
  onLocate?:(mark:string)=>void;
  history?:{api:V1WorkstationApi; manuscriptId:string};
  mine?:{comments:ReadonlySet<string>;revisions:ReadonlySet<string>};
  editor:Editor;review:WordReview;blocks:readonly ManuscriptBlockNode[];zh:boolean;verifiedReviewer?:()=>Promise<string>};
type CommentRange=Pick<WordReviewComment,"anchor"|"endAnchor">;
type Draft=CommentRange & {fromHistory?:boolean;parentId?:string;text:string;snapshot:Node};
type ReviewEdit={restore?:string;authoredComment?:string;moveFrom?:WordReviewAnchor;undoBreak?:WordReviewRevision;formatted?:ManuscriptBlockNode};

function selectedCommentTarget(editor:Editor) {
  const {selection,doc}=editor.state;
  if (selection instanceof TextSelection && !selection.empty)
    return wordCommentTarget(doc,selection.from,selection.to);
  if (!(selection instanceof CellSelection)) return;
  // The head cell comes first, regardless of drag direction. A rectangle
  // with gaps in reading order cannot be expressed as one Word range.
  const ranges=[...selection.ranges].sort((a,b)=>a.$from.pos-b.$from.pos);
  const from=ranges[0]!.$from.pos+1,to=ranges[ranges.length-1]!.$to.pos-1;
  let cells=0;
  doc.nodesBetween(from,to,node=>{
    if (node.type.name==="tableCell" || node.type.name==="tableHeader") {cells++;return false;}
  });
  if (cells===ranges.length) return wordCommentTarget(doc,from,to);
}

export function ManuscriptWordReview({editor,review,blocks,zh,verifiedReviewer,mine,history,onLocate,activeMark}:Props) {
  const t=(cn:string,en:string)=>zh ? cn : en;
  const [error,setError]=useState("");
  const [draft,setDraft]=useState<Draft|null>(null);
  const [checking,setChecking]=useState(false);
  const request=useRef(0);
  useEffect(()=>()=>{request.current++;},[]);
  const valid=useMemo(()=>validWordReview(review,blocks),[review,blocks]);
  const positions=useMemo(()=>new Map(blocks.map((b,i)=>[b.id,i])),[blocks]);
  function excerpt({anchor,endAnchor}:CommentRange) {
    if (!endAnchor && anchor.start===anchor.end)
      return <WordReviewPosition value={anchor.context} start={anchor.start} zh={zh}/>;
    const first=anchor.context.slice(anchor.start,anchor.end);
    if (!endAnchor) return "“"+first+"”";
    const index=positions.get(anchor.blockId)!;
    const block=blocks[index];
    const adjacent=anchor.row===undefined ? index+1===positions.get(endAnchor.blockId) :
      anchor.row===endAnchor.row ? anchor.column!+1===endAnchor.column :
      block?.type==="table" && anchor.row+1===endAnchor.row && endAnchor.column===0 &&
      anchor.column!+1===block.rows[anchor.row]?.length;
    return "“"+first+(adjacent ? "\n" : "\n…\n")+endAnchor.context.slice(0,endAnchor.end)+"”";
  }
  const replies=useMemo(()=>{
    const byParent=new Map<string,WordReviewComment[]>();
    for (const c of review.comments) if (c.parentId!==undefined) {
      const thread=byParent.get(c.parentId) ?? [];
      thread.push(c);
      byParent.set(c.parentId,thread);
    }
    return byParent;
  },[review]);
  const stale=t("原文位置已变化，请先撤销相关编辑。","The original range has changed. Undo the conflicting edit first.");
  function apply({anchor,endAnchor}:CommentRange,next?:WordReview,{restore,authoredComment,moveFrom,undoBreak,formatted}:ReviewEdit={}) {
    const {locate}=wordRangeLocator(editor.state.doc);
    const range=valid && locate(anchor);
    if (!range) {setError(stale);return;}
    if (range.containsNote && restore!==undefined) {
      setError(t("此处包含注释标记，不能随正文一起删除。","This range contains a note reference. It cannot be deleted with the text."));
      return;
    }
    const last=endAnchor ? locate(endAnchor) : range;
    if (!last || (endAnchor && (range.to>=last.from || restore!==undefined))) {setError(stale);return;}
    let {from}=range,{to}=last;
    const tr=editor.state.tr;
    if (next) {
      closeHistory(tr);
      if (authoredComment) tr.setMeta("authoredComment",authoredComment);
      if (moveFrom) {
        const source=locate(moveFrom);
        if (!source || source.from!==source.to || range.containsNote) {setError(stale);return;}
        // Preserve all marks and record both edits in a single undo step.
        const moved=tr.doc.slice(from,to);
        tr.delete(from,to);
        from=tr.mapping.map(source.from);
        tr.replace(from,from,moved);
        to=from+moved.size;
      } else if (formatted) {
        // Convert only the decided block. Copy marks, leaving text, note atoms and IDs untouched.
        const source=editor.schema.nodeFromJSON(manuscriptToTiptapJson({
          schemaVersion:1,pageSettings:tr.doc.attrs.pageSettings,blocks:[formatted],
        }));
        const target=wordRangeLocator(source).locate(anchor);
        if (!target || source.textBetween(target.from,target.to,"","\u0000")!==tr.doc.textBetween(from,to,"","\u0000")) {
          setError(stale);return;
        }
        source.nodesBetween(target.from,target.to,(node,pos)=>{
          if (!node.isText) return;
          const start=from+Math.max(0,pos-target.from),end=Math.min(to,from+pos+node.nodeSize-target.from);
          tr.removeMark(start,end);
          for (const mark of node.marks) tr.addMark(start,end,mark);
        });
      } else if (undoBreak) {
        const pos=tr.doc.resolve(from);
        if (pos.depth!==1 || pos.parent.type.name!=="paragraph") {setError(stale);return;}
        if (undoBreak.kind==="insert") {
          if (pos.end()!==from || tr.doc.nodeAt(from+1)?.attrs.manuscriptBlockId!==undoBreak.paragraphBreak) {
            setError(stale);return;
          }
          tr.join(from+1);
        } else {
          tr.split(from,1,[{type:pos.parent.type,attrs:{...pos.parent.attrs,manuscriptBlockId:undoBreak.paragraphBreak}}]);
        }
      }
      if (restore!==undefined) tr.insertText(restore,from,to);
      tr.setDocAttribute("wordReview",next).setMeta("skipTrailingNode",true).setMeta("wordReviewDecision",true);
    }
    tr.setSelection(TextSelection.create(tr.doc,from,restore===undefined ? to : from+restore.length));
    editor.view.dispatch(tr.scrollIntoView());
    if (next && editor.state.doc.attrs.wordReview!==next) {setError(stale);return;}
    if (next) editor.view.dispatch(closeHistory(editor.state.tr));
    else editor.view.focus();
    setError("");
    return true;
  }
  function begin(parent?:WordReviewComment) {
    const {doc}=editor.state;
    const target=parent ? {anchor:parent.anchor,...(parent.endAnchor && {endAnchor:parent.endAnchor})} :
      selectedCommentTarget(editor);
    if (!target) {
      setError(t("请在正文或同一表格内连续选择文字，首尾均需选中文字，避开链接和注释标记。","Select text continuously in the body or one table, including text at both ends. Avoid links and note markers."));
      return;
    }
    setError("");
    setDraft({...target,snapshot:doc,text:"",...(parent && {parentId:parent.id})});
  }
  function copyEarlier(comment:ManuscriptComment,selectionOnly:boolean) {
    const {doc}=editor.state;
    let target:CommentRange|undefined;
    if (selectionOnly) {
      target=selectedCommentTarget(editor);
    } else {
      // Older notes have no range, cell identity or version. Never search other
      // blocks or pick an arbitrary occurrence when the passage repeats.
      const block=blocks[positions.get(comment.blockId) ?? -1];
      const quote=comment.anchorQuote;
      if (quote?.trim() && block && "children" in block) {
        const context=manuscriptCellText(block.children);
        const start=context.indexOf(quote);
        if (start>=0 && context.lastIndexOf(quote)===start) {
          const range=wordRangeLocator(doc).locate({blockId:comment.blockId,context,start,end:start+quote.length});
          if (range) target=wordCommentTarget(doc,range.from,range.to);
        }
      }
    }
    if (!target || !apply(target)) return false;
    setDraft({...target,fromHistory:true,snapshot:doc,text:comment.body});
    return true;
  }
  async function submit() {
    if (!draft || !draft.text.trim() || !verifiedReviewer || checking) return;
    const {snapshot,fromHistory:_fromHistory,...entry}=draft;
    if (!snapshot.eq(editor.state.doc)) {setError(stale);return;}
    const attempt=++request.current;
    setChecking(true);
    let author:string;
    try { author=await verifiedReviewer(); }
    catch {
      if (attempt===request.current) setError(t("无法核对账号的登录名，未添加批注。请重新联网并检查登录状态后重试。","Could not verify the account’s login name. Reconnect and check your sign-in, then retry."));
      return;
    } finally { if (attempt===request.current) setChecking(false); }
    if (attempt!==request.current || editor.isDestroyed) return;
    if (!snapshot.eq(editor.state.doc)) {setError(stale);return;}
    const comment:WordReviewComment={...entry,id:crypto.randomUUID(),author,text:draft.text.trim(),done:false,...wordReviewTime()};
    const next=addWordComment(review,comment);
    if (!next) {setError(stale);return;}
    if (!validWordReview(next,blocks)) {setError(t("批注内容或选区已失效，请核对后重试。","Check the comment text and original selection before retrying."));return;}
    if (apply(comment,next,{authoredComment:comment.id})) setDraft(null);
  }
  function decide(r:WordReviewRevision,accept:boolean) {
    if (r.kind==="move") {
      const result=decideWordMove(blocks,review,r.id,accept);
      if (!result || !r.moveFrom) {
        setError(t("无法确定移动后其他审阅内容的位置，请先处理重叠的审阅内容。","Resolve overlapping review items before moving the text back."));
        return;
      }
      apply(r,result.wordReview,accept ? undefined : {moveFrom:r.moveFrom});
      return;
    }
    if (r.kind==="format") {
      const result=decideWordFormatting(blocks,review,r.id,accept);
      const formatted=result?.blocks[positions.get(r.anchor.blockId)!];
      if (!result || !formatted) {setError(stale);return;}
      apply(r,result.wordReview,accept ? undefined : {formatted});
      return;
    }
    if (r.paragraphBreak) {
      const result=decideWordParagraphBreak(blocks,review,r.id,accept);
      if (!result) {setError(stale);return;}
      apply(r,result.wordReview,accept ? undefined : {undoBreak:r});
      return;
    }
    const next=decideWordRevision(review,r.id,accept);
    if (!next) {
      setError(t("拒绝后无法确定其他审阅内容的位置。请保留原稿，在 Word 中处理冲突。","Rejecting would leave another review item without a reliable position. Keep the original and resolve this overlap in Word."));
      return;
    }
    apply(r,next,accept ? undefined : {restore:r.kind==="delete" ? r.text : ""});
  }
  function toggle(c:WordReviewComment) {
    const next=setWordThreadDone(review,c.id,!c.done);
    if (next) apply(c,next);
  }
  function byline(item:WordReviewComment|WordReviewRevision,group:"comments"|"revisions") {
    const date=item.dateUtc ?? item.date;
    const own=mine?.[group].has(item.id);
    return <div><small>{own ? t("本人","You") : t("文件署名","File author")}</small> · <bdi>{item.author || t("未知作者","Unknown author")}</bdi>
      {date && <small> · <time dateTime={date}>{item.dateUtc ? new Date(date).toLocaleString(zh?"zh-CN":"en") : date.replace("T"," ").replace(/Z$/u,"")}</time></small>}</div>;
  }
  const activeCard=useRef<HTMLElement>(null);
  useEffect(()=>{activeCard.current?.scrollIntoView?.({block:"nearest"});},[activeMark]);
  const jump=(target:CommentRange & {id:string},kind:"comment"|"revision")=><button type="button" className="tt-btn" disabled={!valid}
    onClick={()=>{if(apply(target)) onLocate?.(kind+":"+target.id);}}>{t("定位","Locate")}</button>;
  const card={border:"1px solid var(--border-subtle, #ddd)",borderRadius:4,padding:8,overflowWrap:"anywhere"} as const;
  const actions={display:"flex",flexWrap:"wrap",gap:4,marginTop:6} as const;
  const threads=review.comments.filter(c=>c.parentId===undefined);
  const composer=draft && <div style={{overflowWrap:"anywhere"}}>
    {draft.fromHistory && <p>{t("保存后将以当前账号新建批注，随文稿共享或导出。原历史记录保持不变。","Saving creates a new comment under your account. It will be included when sharing or exporting the draft. The earlier record stays unchanged.")}</p>}
    <em style={{whiteSpace:"pre-wrap"}}>{excerpt(draft)}</em>
    <textarea autoFocus rows={3} style={{width:"100%",boxSizing:"border-box",resize:"vertical"}}
      aria-label={draft.parentId ? t("回复内容","Reply text") : t("批注内容","Comment text")}
      disabled={checking} value={draft.text} onChange={e=>setDraft({...draft,text:e.target.value})} />
    <div style={actions}>
      <button type="button" className="tt-btn" disabled={checking || !draft.text.trim() || !valid} onClick={()=>void submit()}>
        {checking ? t("核对账号…","Checking account…") : draft.parentId ? t("保存回复","Save reply") : t("保存批注","Save comment")}
      </button>
      <button type="button" className="tt-btn" onClick={()=>{request.current++;setChecking(false);setDraft(null);setError("");}}>{t("取消","Cancel")}</button>
    </div>
  </div>;
  return <>
    <strong>{t("Word 审阅","Word review")}</strong>
    {(!valid || error) && <div role="alert">{!valid ? stale : error}</div>}
    {verifiedReviewer && <>
      <small>{t("批注和回复随私稿保存，不发送通知。","Comments and replies are saved in this private manuscript. No notifications are sent.")}</small>
      <button type="button" className="tt-btn" disabled={!valid || !!draft} onClick={()=>begin()}>{t("批注所选文字","Comment on selection")}</button>
      {draft && !threads.some(c=>c.id===draft.parentId) && composer}
    </>}
    <strong>{t("Word 修订","Word revisions")} ({review.revisions.length})</strong>
    {review.revisions.map(r=><article key={r.id} style={card} {...(activeMark==="revision:"+r.id && {ref:activeCard,"aria-current":true})}>
      {byline(r,"revisions")}
      <div style={{whiteSpace:"pre-wrap"}}>{r.kind==="move"
        ? <>{t("移动","Moved")} <q>{r.text}</q>{r.moveFrom && <div>{t("原位","Original position")} · {excerpt({anchor:r.moveFrom})}</div>}
          <small>{t("接受保留现位，拒绝移回原位。","Accept to keep the text here. Reject to move it back.")}</small></>
        : r.kind==="format"
        ? <>{describeWordFormatChange(r.formatChange,zh)} “{r.text}”</>
        : r.kind==="insert"
        ? <>{t("插入","Inserted")} <ins>{r.paragraphBreak ? t("段落标记 ¶（分段）","paragraph mark ¶ (split)") : r.text}</ins></>
        : <>{t("删除","Deleted")} <del>{r.paragraphBreak ? t("段落标记 ¶（合并段落）","paragraph mark ¶ (join)") : r.text}</del></>}</div>
      <div style={actions}>{jump(r,"revision")}
        {r.moveFrom && <button className="tt-btn" type="button" disabled={!valid} onClick={()=>{if(apply({anchor:r.moveFrom!})) onLocate?.("revision:"+r.id);}}>{t("定位原位","Locate original position")}</button>}
        <button className="tt-btn" type="button" disabled={!valid} onClick={()=>decide(r,true)}>{t("接受","Accept")}</button>
        <button className="tt-btn" type="button" disabled={!valid} onClick={()=>decide(r,false)}>{t("拒绝","Reject")}</button>
      </div>
    </article>)}
    <strong>{t("Word 批注","Word comments")} ({threads.length})</strong>
    {threads.map(c=><article key={c.id} style={card} {...(activeMark==="comment:"+c.id && {ref:activeCard,"aria-current":true})}>
      <small>{c.done ? t("已解决","Resolved") : t("未解决","Open")}</small>
      <div><em style={{whiteSpace:"pre-wrap"}}>{excerpt(c)}</em></div>
      {byline(c,"comments")}
      <div style={{whiteSpace:"pre-wrap"}}>{c.text}</div>
      {replies.get(c.id)?.map(r=><div key={r.id} style={{marginInlineStart:10,marginTop:6}}>
        {byline(r,"comments")}<div style={{whiteSpace:"pre-wrap"}}>{r.text}</div>
      </div>)}
      <div style={actions}>{jump(c,"comment")}
        {verifiedReviewer && !c.done && <button className="tt-btn" type="button" disabled={!valid || !!draft} onClick={()=>begin(c)}>{t("回复","Reply")}</button>}
        <button className="tt-btn" type="button" disabled={!valid || draft?.parentId===c.id} onClick={()=>toggle(c)}>{c.done ? t("重新打开","Reopen") : t("标记已解决","Resolve")}</button>
      </div>
      {draft?.parentId===c.id && composer}
    </article>)}
    {history && <EarlierReviews {...history} zh={zh} busy={!valid || !!draft} copy={verifiedReviewer ? copyEarlier : undefined}/>}
  </>;
}
